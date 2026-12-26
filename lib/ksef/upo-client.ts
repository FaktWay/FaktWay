/**
 * Klient KSeF API do pobierania Urzędowych Poświadczeń Odbioru (UPO).
 *
 * Wymaga `service_role` (ładowanie credentials z DB) — używać wyłącznie
 * w Inngest / API routes po stronie serwera, nie w Client Components.
 */

import type { KsefEnvironment } from '@/types/ksef';

import { bodyWithinTimeout } from '@/lib/http/body-within-timeout';
import { WZORZEC_NUMERU_KSEF } from '@/lib/invoices/tytul-przelewu';
import { getTenantKsefCredentials, type KsefCredentialsError } from '@/lib/supabase/admin-queries';
import { KsefAuthRejectedError, KsefTokenRejectedError } from './auth-errors';
import { requireMatchingKsefEnvironment } from './claim-environment';

import { getKsefBaseUrl, isKsefLocalPause, KsefApiError, ksefErrorCodes, parseRetryAfterMs } from './client';
import { ksefPauseLengthMs, ksefPausedUntil, recordKsefRateLimit } from './rate-limit-pause';
import { ksefRateLimiter } from './rate-limiter';
import { ksefSessionCache } from './session-cache';
import { UPO_CREDENTIALS_REJECTED, UPO_NO_CREDENTIALS } from './upo-limits';

const DEFAULT_TIMEOUT_MS = 30_000;

/** KSeF: „Nie znaleziono UPO dla podanych kryteriów” (HTTP 400 w `open-api.json`), czyli jeszcze go nie ma. */
const KSEF_UPO_NOT_FOUND = 21178;
/** KSeF: „Błąd walidacji danych wejściowych” (HTTP 400): zły format numeru KSeF albo numeru sesji. */
const KSEF_INPUT_INVALID = 21405;
const KSEF_NUMBER = new RegExp(`^(?:${WZORZEC_NUMERU_KSEF})$`);

/**
 * Kod wyniku „firma w pauzie po 429 z KSeF” (L1a). To NIE `KSEF_PAUSED`
 * (wyłącznik operatora, klasa hold): pauza mija sama po `Retry-After`.
 * Runner (`download-upo.ts`) porównuje ten sam napis.
 */
const KSEF_RATE_LIMIT_PAUSE = 'KSEF_RATE_LIMIT_PAUSE';

export interface UpoDownloadResult {
  success: true;
  upoXml: string;
  upoXmlHash: string; // SHA-256
  upoId?: string;
  acceptanceTimestamp: string;
}

export interface UpoDownloadError {
  success: false;
  error: string;
  errorCode?: string;
  retryable: boolean;
  /** Pauza firmy po 429 (`errorCode: 'KSEF_RATE_LIMIT_PAUSE'`): ile ms zostało do jej końca. */
  retryAfterMs?: number;
}

export type UpoDownloadResponse = UpoDownloadResult | UpoDownloadError;

/** KSeF nie ma jeszcze UPO tej faktury: przejściowe, do ponowienia. */
const UPO_NOT_READY: UpoDownloadError = {
  success: false,
  error: 'UPO nie zostało jeszcze wygenerowane przez KSeF',
  errorCode: 'UPO_NOT_READY',
  retryable: true,
};

/**
 * Firma nie ma czym zalogować się do KSeF i naprawi to tylko klient (te same dwa powody co w
 * `history-sync/errors.ts`). Po `reason`, nie po treści: nasz błąd odczytu też wymienia w treści
 * `ksef_credentials_encrypted`, a on ma alarmować.
 */
function credentialsMissing(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'KsefCredentialsError') return false;
  const { reason } = error as KsefCredentialsError;
  return reason === 'missing' || reason === 'not-verified';
}

/**
 * Statusy `GET /auth/rev2/{ref}`, które usunie tylko klient (tabela statusów w `open-api.json` KSeF 2.0):
 * 415 brak uprawnień, 425 unieważnione przez użytkownika, 460 certyfikat, 480 blokada.
 */
const CLIENT_AUTH_STATUSES: readonly number[] = [415, 425, 460, 480];
/** Te statusy opisują też błąd naszego żądania (450: wyzwanie, szyfrowanie, kodowanie albo czas tokena), więc decyduje szczegół. */
const CLIENT_AUTH_DETAILS: Readonly<Record<number, RegExp>> = {
  450: /^(nieprawidłowy token|token unieważniony|token nieaktywny|token poza okresem ważności|token nie może być użyty w kontekście)/i,
  470: /osoby zmarłej/i,
};

/**
 * KSeF sprawdził certyfikat albo token i odmówił z winy, którą naprawi klient. Lista jest jawna:
 * po naszym błędzie w podpisie cisza objęłaby wszystkie firmy naraz, więc status spoza listy,
 * nieznany szczegół, status od 500 i sam błąd HTTP przy logowaniu dalej alarmują.
 */
function credentialsRejected(error: unknown): boolean {
  let status: number;
  let details: readonly string[];
  if (error instanceof KsefAuthRejectedError) ({ code: status, details } = error);
  else if (error instanceof KsefTokenRejectedError) ({ authStatus: status, authDetails: details } = error);
  else return false;
  if (CLIENT_AUTH_STATUSES.includes(status)) return true;
  const known = CLIENT_AUTH_DETAILS[status];
  return known !== undefined && details.length > 0 && details.every((text) => known.test(text.trim()));
}

function resolveEnv(env?: KsefEnvironment): KsefEnvironment {
  return requireMatchingKsefEnvironment(env);
}

/**
 * Wynik „firma w pauzie po 429” (L1a, Z-010): bez żądania do KSeF albo po 429 z żądania UPO, do ponowienia po
 * końcu pauzy. Komunikat mówi o limicie KSeF, nie o certyfikacie — 429 przy
 * logowaniu nie znaczy, że poświadczenia są złe.
 */
function rateLimitPaused(remainingMs: number): UpoDownloadError {
  const ms = Number.isFinite(remainingMs) ? Math.max(0, Math.ceil(remainingMs)) : 0;
  return {
    success: false,
    error: `KSeF chwilowo ogranicza zapytania tej firmy (429). UPO pobierze się samo po pauzie (jeszcze ${Math.ceil(ms / 1000)} s)`,
    errorCode: KSEF_RATE_LIMIT_PAUSE,
    retryable: true,
    retryAfterMs: ms,
  };
}

/** Pozostały czas pauzy firmy (ms) albo `null`, gdy firma nie jest w pauzie. */
async function pauseRemainingMs(env: KsefEnvironment, nip: string): Promise<number | null> {
  const until = await ksefPausedUntil(env, nip);
  return until === null ? null : until - Date.now();
}

/**
 * Pobiera UPO z KSeF API.
 *
 * KSeF 2.0 udostępnia UPO pojedynczej faktury wyłącznie w zasobach sesji:
 * `GET /sessions/{sessionRef}/invoices/ksef/{ksefNumber}/upo`
 * (CIRFMF/ksef-api, „sesja — sprawdzenie stanu i pobranie UPO”). Wcześniejsza
 * ścieżka `/invoices/{ksefNumber}/upo` nie istnieje w API (AUD-17).
 */
export async function downloadUpoFromKsef(
  tenantId: string,
  ksefNumber: string,
  opts?: {
    env?: KsefEnvironment;
    timeoutMs?: number;
    /** Faza 23 sekcja 3: zapis do audit_logs (fire-and-forget). */
    invoiceId?: string;
    /** Numer sesji KSeF, w której faktura dostała numer. Bez niego UPO nie da się pobrać. */
    sessionReferenceNumber?: string | null;
  },
): Promise<UpoDownloadResponse> {
  if (!opts?.sessionReferenceNumber) {
    return {
      success: false,
      error:
        'Brak numeru sesji KSeF dla tej faktury — UPO trzeba pobrać ręcznie w Aplikacji Podatnika KSeF',
      errorCode: 'NO_SESSION_REFERENCE',
      retryable: false,
    };
  }
  const sessionReferenceNumber = opts.sessionReferenceNumber;
  const env = resolveEnv(opts?.env);
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const auditStart = Date.now();
  const auditInvoiceId = opts?.invoiceId;

  // Helper: fire-and-forget audit, w czystym wnętrzu downloadUpoFromKsef nie
  // używamy ksefFetch (raw `fetch` z streamingiem) — audit ręcznie.
  const writeAudit = (status: number, errorMsg?: string) => {
    void (async () => {
      try {
        const { logAuditSystem } = await import('@/lib/audit/log-system');
        await logAuditSystem({
          action: 'ksef.upo.download',
          tenantId,
          userId: null,
          entityType: auditInvoiceId ? 'invoice' : 'ksef',
          entityId: auditInvoiceId,
          metadata: {
            ksefNumber,
            httpStatus: status,
            durationMs: Date.now() - auditStart,
            ...(errorMsg ? { error: errorMsg } : {}),
          },
        });
      } catch (e) {
        console.error('[ksef.audit] upo download log failed', e);
      }
    })();
  };

  // LIM-05: zegar żądania UPO kasuje dopiero `finally` na końcu, po
  // przeczytaniu treści odpowiedzi. Tam też czekamy na zapis pauzy po 429.
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let pauseWrite: Promise<unknown> | undefined;
  try {
    let auth;
    try {
      auth = await getTenantKsefCredentials(tenantId);
    } catch (credErr) {
      if (credentialsMissing(credErr)) {
        return {
          success: false,
          error: 'Brak aktywnej sesji KSeF — sprawdź certyfikat',
          errorCode: UPO_NO_CREDENTIALS,
          retryable: false,
        };
      }
      return {
        success: false,
        error: credErr instanceof Error ? credErr.message : 'Unknown error',
        retryable: false,
      };
    }

    // L1a: firma w pauzie po 429 — żadnego żądania do KSeF (MF wydłuża
    // blokadę przy powtórkach). Przed logowaniem: przy sesji w pamięci
    // `getSession` nie pyta KSeF, więc bramka w `ksefFetch` by tego nie złapała.
    const pausedBeforeSession = await pauseRemainingMs(env, auth.nip);
    if (pausedBeforeSession !== null) return rateLimitPaused(pausedBeforeSession);

    let session;
    try {
      session = await ksefRateLimiter.enqueue(auth.nip, () =>
        ksefSessionCache.getSession(auth, env),
      );
    } catch (sessionErr) {
      // 429 przy logowaniu albo odświeżeniu sesji: prawdziwy (pauzę zapisał
      // już `ksefFetch`, kontekst NIP z `getSession`) albo lokalny z pauzy.
      // To limit KSeF, nie zły certyfikat — UPO wraca po pauzie.
      if ((sessionErr instanceof KsefApiError && sessionErr.status === 429) || isKsefLocalPause(sessionErr)) {
        const remaining = await pauseRemainingMs(env, auth.nip);
        const fromError = (sessionErr as { retryAfterMs?: number | null }).retryAfterMs;
        return rateLimitPaused(remaining ?? ksefPauseLengthMs(fromError));
      }
      return {
        success: false,
        error: 'Brak aktywnej sesji KSeF — sprawdź certyfikat',
        ...(credentialsRejected(sessionErr) ? { errorCode: UPO_CREDENTIALS_REJECTED } : {}),
        retryable: false,
      };
    }

    // Drugi odczyt tuż przed żądaniem UPO: samo żądanie idzie surowym `fetch`
    // (poza bramką `ksefFetch`), a pauza mogła się zacząć w trakcie logowania
    // albo czekania w kolejce firmy (429 innego zadania tej firmy).
    const pausedBeforeUpo = await pauseRemainingMs(env, auth.nip);
    if (pausedBeforeUpo !== null) return rateLimitPaused(pausedBeforeUpo);

    const baseUrl = getKsefBaseUrl(env);
    const upoEndpoint = `${baseUrl}/sessions/${encodeURIComponent(sessionReferenceNumber)}/invoices/ksef/${encodeURIComponent(ksefNumber)}/upo`;

    // LIM-05: limit obejmuje żądanie i całą treść odpowiedzi (kody błędu albo
    // XML UPO). KSeF, który wysłał nagłówki i stanął, kończy się po
    // `timeoutMs` tym samym `TIMEOUT` co brak nagłówków (`catch` niżej),
    // zamiast trzymać job UPO do 300 s (limit ciszy undici).
    const controller = new AbortController();
    timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

    const response = bodyWithinTimeout(
      await fetch(upoEndpoint, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          Accept: 'application/xml',
        },
        signal: controller.signal,
        redirect: 'error',
      }),
      controller.signal,
    );

    if (!response.ok) {
      if (response.status === 404) {
        writeAudit(response.status, `HTTP ${response.status}`);
        return UPO_NOT_READY;
      }

      if (response.status === 401) {
        writeAudit(response.status, `HTTP ${response.status}`);
        ksefSessionCache.invalidate(auth.nip, env);
        return {
          success: false,
          error: 'Sesja KSeF wygasła',
          errorCode: 'SESSION_EXPIRED',
          retryable: true,
        };
      }

      if (response.status === 429) {
        // L1a: 429 z samego żądania UPO zatrzymuje całą firmę na pełny
        // `Retry-After` (to żądanie omija `ksefFetch`, więc zapis jest tutaj).
        // Z-010: wynik to ta sama pauza co wyżej, a nie błąd. Runner czeka bez
        // `failed` i bez zużycia próby. Treści nie czytamy (niczego nie zmienia,
        // a zawieszona dałaby `TIMEOUT`, czyli próbę), więc zamykamy połączenie.
        // Na zapis w Redisie (do ok. 1 s) czeka `finally`; `catch` tylko na
        // wszelki wypadek, bo funkcja z umowy nie rzuca.
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        pauseWrite = recordKsefRateLimit(env, auth.nip, retryAfterMs).catch(() => undefined);
        void response.body?.cancel().catch(() => undefined);
        writeAudit(response.status, `HTTP ${response.status}`);
        return rateLimitPaused(ksefPauseLengthMs(retryAfterMs));
      }

      // Treść odpowiedzi czytamy tylko po kody KSeF. Komunikat idzie do
      // `upo_receipts.last_error`, komunikatu błędu joba (log workera,
      // `inngest_run_log`, Sentry po wyczerpaniu prób), więc treść nigdy:
      // może nieść dane kontrahenta (F-093-UPO).
      const codes = ksefErrorCodes(await response.text());
      // Audyt po treści: jedna próba to jeden wiersz. Zawieszona treść daje
      // tylko wiersz 408 z `catch` i `TIMEOUT` do ponowienia.
      writeAudit(response.status, `HTTP ${response.status}`);
      // Z-010: brak UPO przychodzi z KSeF jako 400 z kodem 21178, nie jako 404.
      if (response.status === 400 && codes.includes(KSEF_UPO_NOT_FOUND)) return UPO_NOT_READY;
      return {
        success: false,
        error: upoHttpErrorMessage(response.status, codes),
        // Sam 21405 to za mało, żeby zamknąć wpis: winny może być numer sesji albo nasze żądanie.
        errorCode: response.status === 400 && codes.includes(KSEF_INPUT_INVALID) && !KSEF_NUMBER.test(ksefNumber)
          ? 'KSEF_NUMBER_INVALID'
          : `HTTP_${response.status}`,
        retryable: response.status >= 500,
      };
    }

    const upoXml = await response.text();
    const upoXmlHash = await sha256(upoXml);
    const acceptanceTimestamp = extractAcceptanceTimestamp(upoXml);
    const upoId = extractUpoId(upoXml);

    writeAudit(response.status);

    return {
      success: true,
      upoXml,
      upoXmlHash,
      upoId,
      acceptanceTimestamp,
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      writeAudit(408, 'timeout');
      return {
        success: false,
        error: `UPO — przekroczono limit czasu żądania (${timeoutMs} ms)`,
        errorCode: 'TIMEOUT',
        retryable: true,
      };
    }
    const message = error instanceof Error ? error.message : 'Unknown error';
    writeAudit(0, message);
    return {
      success: false,
      error: `Błąd pobierania UPO: ${message}`,
      retryable: true,
    };
  } finally {
    clearTimeout(timeoutHandle);
    // Wynik dopiero po zapisie pauzy: ponowienie w innym procesie ją widzi.
    await pauseWrite;
  }
}

// ============================================================================
// Helpers
// ============================================================================

/** Najwyżej tyle kodów w komunikacie: lista przychodzi z zewnątrz. */
const MAX_CODES_IN_MESSAGE = 10;

/**
 * Komunikat błędu HTTP pobrania UPO: status i kody KSeF, bez treści odpowiedzi.
 * Reguła jak w `lib/ksef/history-sync/errors.ts` („HTTP {status} {ścieżka}
 * kody:{…}”), tylko bez ścieżki: UPO ma jedną. Krótki napis grupuje się
 * w `scripts/ops/kontrola-faktur-ksef.sh` (pierwsze 60 znaków `last_error`):
 * bez przedrostka z `upo-limits.ts` mieści się tam do 5 kodów, dalsze widać w panelu.
 */
function upoHttpErrorMessage(status: number, codes: readonly number[]): string {
  const shown = [...new Set(codes)].slice(0, MAX_CODES_IN_MESSAGE);
  return `KSeF zwrócił HTTP ${status} kody:${shown.length ? shown.join(',') : '-'}`;
}

async function sha256(text: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function extractAcceptanceTimestamp(upoXml: string): string {
  const match = upoXml.match(
    /<(?:DataPrzyjeciaWKsef|AcceptanceTimestamp|DataAkceptacji)>([^<]+)</,
  );
  return match?.[1] ?? new Date().toISOString();
}

function extractUpoId(upoXml: string): string | undefined {
  const match = upoXml.match(/<(?:NumerUPO|UpoNumber|IdUPO)>([^<]+)</);
  return match?.[1];
}
