import { createCipheriv, createHash } from 'node:crypto';

import archiver from 'archiver';

import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { KsefAuth } from './auth';
import { ksefFetch } from './client';
import { generateSessionEncryption, type SessionEncryption } from './encryption';
import { ksefNumericStatusCode } from './normalize-status-code';
import { ksefRateLimiter } from './rate-limiter';
import { ksefSessionCache } from './session-cache';
import { KSEF_DUPLICATE_INVOICE, KSEF_SYSTEM_STATUS_MIN } from './submit';
import type { KsefEnvironment, SessionInvoicesResponse } from '@/types/ksef';

/**
 * SESJA WSADOWA KSeF (krok 2.8 planu kompletnej aplikacji): wiele faktur FA(3)
 * w jednej paczce ZIP, wysłanych jedną sesją zamiast jednej sesji online na
 * fakturę. R1: wysyłka masowa.
 *
 * ZA WYŁĄCZNIKIEM `ksefBatchSessionEnabled` (brak wiersza, `false` albo błąd
 * odczytu = wyłączone). Ten moduł jest warstwą KSeF; nikt go jeszcze nie woła
 * z kolejki ani z ekranu (kolejny PR kroku 2.8). Kształt API pochodzi z
 * dokumentacji CIRFMF/ksef-docs „z pamięci, do potwierdzenia na KSeF TEST”:
 *
 *   1. `POST /sessions/batch` (formularz FA(3), skrót i rozmiar ZIP, opis
 *      części, klucz sesji) -> numer sesji i adresy wgrania części;
 *   2. `PUT` każdej zaszyfrowanej części pod podpisany adres (bez tokena);
 *   3. `POST /sessions/batch/{ref}/close`;
 *   4. `GET /sessions/{ref}` do stanu końcowego, potem lista faktur sesji.
 *
 * Granice są ostrożniejsze niż w dokumentacji (kod odmawia, wywołujący dzieli
 * paczkę): 100 faktur (jedna strona listy sesji, bo wynik dopasowujemy po
 * skrócie XML), część do 50 MiB, najwyżej 50 części.
 *
 * Ponowienie od zera (AGENTS.md, protokół naprawy, p. 5). Efekty zewnętrzne to
 * otwarcie sesji, wgranie części i zamknięcie. Wywołujący zapisuje zamiar po
 * otwarciu (`onSessionOpened`, błąd hooka przerywa przed plikiem), a po awarii
 * NIE otwiera nowej sesji z tymi samymi fakturami, tylko woła
 * `reconcileBatchSession` po numerze sesji (same odczyty). Awaria przed
 * zamknięciem zostawia sesję bez przetwarzania: KSeF nie rusza paczki, dopóki
 * sesja nie jest zamknięta, a niezamknięta wygasa. Wynik na fakturę dopasowany
 * jest po SHA-256 pliku XML, więc dwa takie same pliki w paczce to odmowa.
 *
 * Opisów odrzucenia z KSeF tu nie przenosimy (F-093: treść odpowiedzi mogła
 * powtarzać dane z dokumentu). Tekst dla klienta bierze wywołujący z
 * `checkInvoiceStatusByReference` po `invoiceReferenceNumber`.
 */

export const FLAGA_SESJI_WSADOWEJ = 'ksefBatchSessionEnabled' as const;

export const BATCH_MAX_INVOICES = 100;
export const BATCH_MAX_PARTS = 50;
export const BATCH_PART_SIZE_BYTES = 50 * 1024 * 1024;

const FORM_CODE = { systemCode: 'FA (3)', schemaVersion: '1-0E', value: 'FA' } as const;
const UPLOAD_TIMEOUT_MS = 120_000;
/** Stała data wpisów ZIP: ta sama paczka daje te same bajty. */
const ZIP_ENTRY_DATE = new Date(Date.UTC(2026, 0, 1));

/** Sesja wsadowa wyłączona albo nie umiemy tego sprawdzić. */
export class KsefBatchDisabledError extends Error {
  constructor() {
    super(
      'Wysyłka wielu faktur jedną paczką do KSeF jest wyłączona. Faktury wyślesz pojedynczo ' +
        'z listy faktur; włączenie paczek to decyzja operatora.',
    );
    this.name = 'KsefBatchDisabledError';
  }
}

/** Awaria po otwarciu sesji: plik mógł nie dojść albo sesja nie została zamknięta. */
export class KsefBatchUploadError extends Error {
  constructor(
    message: string,
    readonly sessionReferenceNumber: string,
    readonly phase: 'upload' | 'close',
  ) {
    super(message);
    this.name = 'KsefBatchUploadError';
  }
}

export interface BatchItem {
  /** Nasz identyfikator faktury (wynik wraca pod tym kluczem). */
  id: string;
  xml: string;
}

export interface BatchExpectedItem {
  id: string;
  /** SHA-256 pliku XML (UTF-8), Base64. */
  hash: string;
}

export type BatchItemOutcome =
  | { id: string; state: 'accepted'; ksefNumber: string; invoiceReferenceNumber: string; acquisitionTimestamp?: string }
  | {
      id: string;
      state: 'rejected';
      code: number;
      invoiceReferenceNumber: string;
      isDuplicate: boolean;
      originalKsefNumber: string | null;
    }
  /** KSeF przerwał przetwarzanie tej faktury (kod 5xx): do uzgodnienia, nie do ślepego ponowienia. */
  | { id: string; state: 'interrupted'; code: number; invoiceReferenceNumber: string }
  | { id: string; state: 'processing'; invoiceReferenceNumber: string | null }
  /** Sesja odrzucona w całości (kod 4xx sesji, faktury bez wpisu na liście). */
  | { id: string; state: 'session-rejected'; code: number }
  /** KSeF nie wymienił faktury albo odpowiedź jest niepełna: sprawdza człowiek albo następne uzgodnienie. */
  | { id: string; state: 'unknown' };

export interface BatchResult {
  sessionReferenceNumber: string;
  /** Kolejność jak na wejściu. */
  outcomes: BatchItemOutcome[];
}

export interface BatchHooks {
  /** Po otwarciu sesji, PRZED wgraniem pliku: zapis zamiaru z numerem sesji. Błąd przerywa. */
  onSessionOpened?: (session: { sessionReferenceNumber: string }) => Promise<void>;
  /** Po zamknięciu sesji (KSeF zaczyna przetwarzać). Błąd hooka jest tylko logowany. */
  onBatchClosed?: (session: { sessionReferenceNumber: string }) => Promise<void>;
}

export interface BatchOptions {
  /** Odstęp między odpytaniami stanu sesji (domyślnie 2 s). */
  pollIntervalMs?: number;
  /** Ile razy odpytać stan sesji (domyślnie 30). */
  maxPolls?: number;
  /** Rozmiar części przed szyfrowaniem (domyślnie 50 MiB). */
  partSizeBytes?: number;
}

export interface BatchAuditContext {
  tenantId: string;
}

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('base64');

/** Odczyt rozstrzygający, wprost z bazy. Błąd odczytu rzuca: „nie wiem” to nie „tak”. */
export async function czySesjaWsadowaWlaczona(): Promise<boolean> {
  return getGlobalFlagForExecution(FLAGA_SESJI_WSADOWEJ);
}

export function hashBatchXml(xml: string): string {
  return sha256(Buffer.from(xml, 'utf8'));
}

function assertBatchItems(items: readonly BatchItem[]): void {
  if (items.length === 0) throw new Error('Paczka do KSeF nie może być pusta');
  if (items.length > BATCH_MAX_INVOICES) {
    throw new Error(`Paczka do KSeF ma najwyżej ${BATCH_MAX_INVOICES} faktur (podano ${items.length}); podziel ją`);
  }
  const ids = new Set<string>();
  const hashes = new Set<string>();
  for (const item of items) {
    if (!item.id || ids.has(item.id)) throw new Error('Paczka do KSeF: pusty albo powtórzony identyfikator faktury');
    ids.add(item.id);
    if (!item.xml || item.xml.trim() === '') throw new Error(`Paczka do KSeF: faktura ${item.id} nie ma pliku XML`);
    const hash = hashBatchXml(item.xml);
    if (hashes.has(hash)) throw new Error(`Paczka do KSeF: faktura ${item.id} ma ten sam plik XML co inna w paczce`);
    hashes.add(hash);
  }
}

/** ZIP bez kompresji (XML i tak jest szyfrowany): jeden plik na fakturę. */
export function buildBatchZip(items: readonly BatchItem[]): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const archive = archiver('zip', { store: true });
    const chunks: Buffer[] = [];
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('error', reject);
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    items.forEach((item, i) => {
      archive.append(Buffer.from(item.xml, 'utf8'), {
        name: `faktura-${String(i + 1).padStart(4, '0')}.xml`,
        date: ZIP_ENTRY_DATE,
      });
    });
    void archive.finalize();
  });
}

interface EncryptedPart {
  ordinalNumber: number;
  data: Buffer;
  partSize: number;
  partHash: string;
}

/** Każda część szyfrowana osobno kluczem sesji (AES-256-CBC, PKCS7). */
function splitAndEncrypt(zip: Buffer, encryption: SessionEncryption, partSizeBytes: number): EncryptedPart[] {
  const parts: EncryptedPart[] = [];
  for (let offset = 0, n = 1; offset < zip.length; offset += partSizeBytes, n++) {
    const cipher = createCipheriv('aes-256-cbc', encryption.symmetricKey, encryption.iv);
    const data = Buffer.concat([cipher.update(zip.subarray(offset, offset + partSizeBytes)), cipher.final()]);
    parts.push({ ordinalNumber: n, data, partSize: data.length, partHash: sha256(data) });
  }
  return parts;
}

interface OpenBatchResponse {
  referenceNumber: string;
  partUploadRequests?: Array<{ ordinalNumber: number; method: string; url: string; headers?: Record<string, string> }>;
}

async function uploadPart(
  sessionRef: string,
  part: EncryptedPart,
  request: NonNullable<OpenBatchResponse['partUploadRequests']>[number],
): Promise<void> {
  let target: URL;
  try {
    target = new URL(request.url);
  } catch {
    throw new KsefBatchUploadError('KSeF podał nieprawidłowy adres wgrania paczki', sessionRef, 'upload');
  }
  if (target.protocol !== 'https:' || target.username || target.password || request.method !== 'PUT') {
    throw new KsefBatchUploadError('KSeF podał niedozwolony adres albo metodę wgrania paczki', sessionRef, 'upload');
  }
  // Adres jest podpisany: token dostępu do KSeF tu nie idzie.
  const headers = Object.fromEntries(
    Object.entries(request.headers ?? {}).filter(([name]) => name.toLowerCase() !== 'authorization'),
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(target, {
      method: 'PUT',
      headers,
      body: new Uint8Array(part.data),
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response.ok) {
      throw new KsefBatchUploadError(
        `Wgranie części ${part.ordinalNumber} paczki do KSeF nieudane (HTTP ${response.status})`,
        sessionRef,
        'upload',
      );
    }
  } catch (e) {
    if (e instanceof KsefBatchUploadError) throw e;
    throw new KsefBatchUploadError(`Wgranie części ${part.ordinalNumber} paczki do KSeF nieudane (sieć)`, sessionRef, 'upload');
  } finally {
    clearTimeout(timer);
  }
}

type SessionListEntry = SessionInvoicesResponse['invoices'][number] & { acquisitionDate?: string | null };

function classify(id: string, entry: SessionListEntry): BatchItemOutcome {
  const code = ksefNumericStatusCode(entry.status?.code);
  const invoiceReferenceNumber = entry.referenceNumber;
  if (!Number.isFinite(code) || code < 200) return { id, state: 'processing', invoiceReferenceNumber };
  if (code === 200) {
    return typeof entry.ksefNumber === 'string' && entry.ksefNumber !== ''
      ? {
          id,
          state: 'accepted',
          ksefNumber: entry.ksefNumber,
          invoiceReferenceNumber,
          ...(entry.acquisitionDate ? { acquisitionTimestamp: entry.acquisitionDate } : {}),
        }
      : { id, state: 'unknown' };
  }
  if (code >= KSEF_SYSTEM_STATUS_MIN) return { id, state: 'interrupted', code, invoiceReferenceNumber };
  if (code >= 400) {
    const original = entry.status?.extensions?.originalKsefNumber;
    return {
      id,
      state: 'rejected',
      code,
      invoiceReferenceNumber,
      isDuplicate: code === KSEF_DUPLICATE_INVOICE,
      originalKsefNumber: typeof original === 'string' ? original : null,
    };
  }
  return { id, state: 'unknown' };
}

async function settleBatch(
  sessionRef: string,
  expected: readonly BatchExpectedItem[],
  accessToken: string,
  env: KsefEnvironment | undefined,
  audit: BatchAuditContext | undefined,
  options: BatchOptions,
): Promise<BatchResult> {
  const { pollIntervalMs = 2000, maxPolls = 30 } = options;
  const auditFor = (action: string) =>
    audit ? { tenantId: audit.tenantId, action, metadata: { sessionRef, batchSize: expected.length } } : undefined;

  let sessionCode = NaN;
  for (let poll = 0; poll < maxPolls; poll++) {
    const status = await ksefFetch<{ status?: { code?: unknown } }>(`/sessions/${encodeURIComponent(sessionRef)}`, {
      accessToken,
      env,
      audit: audit ? { ...auditFor('batch.poll')!, when: 'error' } : undefined,
    });
    sessionCode = ksefNumericStatusCode(status.status?.code);
    // 200 i wyżej to stan końcowy sesji (przetworzona albo odrzucona).
    if (Number.isFinite(sessionCode) && sessionCode >= 200) break;
    if (poll < maxPolls - 1 && pollIntervalMs > 0) await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  const list = await ksefFetch<SessionInvoicesResponse>(
    `/sessions/${encodeURIComponent(sessionRef)}/invoices?pageSize=${BATCH_MAX_INVOICES}`,
    { accessToken, env, audit: auditFor('batch.invoices') },
  );
  const byHash = new Map<string, SessionListEntry>();
  for (const entry of list.invoices ?? []) byHash.set(entry.invoiceHash, entry);

  const terminal = Number.isFinite(sessionCode) && sessionCode >= 200;
  const outcomes = expected.map((item): BatchItemOutcome => {
    const entry = byHash.get(item.hash);
    if (entry) return classify(item.id, entry);
    if (!terminal) return { id: item.id, state: 'processing', invoiceReferenceNumber: null };
    if (sessionCode >= 400) return { id: item.id, state: 'session-rejected', code: sessionCode };
    return { id: item.id, state: 'unknown' };
  });
  return { sessionReferenceNumber: sessionRef, outcomes };
}

/**
 * Wysyła fakturę XML paczką (jedna sesja wsadowa). Odmawia przy wyłączonym
 * wyłączniku, przed pierwszym żądaniem do KSeF.
 */
export async function submitInvoicesBatch(
  items: readonly BatchItem[],
  auth: KsefAuth,
  env?: KsefEnvironment,
  audit?: BatchAuditContext,
  hooks?: BatchHooks,
  options: BatchOptions = {},
): Promise<BatchResult> {
  let enabled: boolean;
  try {
    enabled = await czySesjaWsadowaWlaczona();
  } catch {
    throw new KsefBatchDisabledError();
  }
  if (!enabled) throw new KsefBatchDisabledError();

  assertBatchItems(items);
  const partSizeBytes = options.partSizeBytes ?? BATCH_PART_SIZE_BYTES;
  const zip = await buildBatchZip(items);
  const expected = items.map((i) => ({ id: i.id, hash: hashBatchXml(i.xml) }));

  return ksefRateLimiter.enqueue(auth.nip, async () => {
    const authSession = await ksefSessionCache.getSession(auth, env);
    const accessToken = authSession.accessToken;
    const encryption = await generateSessionEncryption();
    const parts = splitAndEncrypt(zip, encryption, partSizeBytes);
    if (parts.length > BATCH_MAX_PARTS) {
      throw new Error(`Paczka do KSeF ma za dużo części (${parts.length}, najwyżej ${BATCH_MAX_PARTS}); podziel ją`);
    }

    const session = await ksefFetch<OpenBatchResponse>('/sessions/batch', {
      method: 'POST',
      accessToken,
      env,
      body: {
        formCode: FORM_CODE,
        batchFile: {
          fileSize: zip.length,
          fileHash: sha256(zip),
          fileParts: parts.map((p) => ({ ordinalNumber: p.ordinalNumber, partSize: p.partSize, partHash: p.partHash })),
        },
        encryption: {
          encryptedSymmetricKey: encryption.encryptedSymmetricKey,
          initializationVector: encryption.initializationVector,
        },
      },
      audit: audit ? { tenantId: audit.tenantId, action: 'batch.open', metadata: { batchSize: items.length, parts: parts.length } } : undefined,
    });
    const sessionRef = session.referenceNumber;

    // Zamiar z numerem sesji przed plikiem. Błąd = bez wgrania.
    if (hooks?.onSessionOpened) await hooks.onSessionOpened({ sessionReferenceNumber: sessionRef });

    const requests = session.partUploadRequests ?? [];
    const byOrdinal = new Map(requests.map((r) => [r.ordinalNumber, r]));
    if (requests.length !== parts.length || parts.some((p) => !byOrdinal.has(p.ordinalNumber))) {
      throw new KsefBatchUploadError('KSeF podał inne adresy wgrania niż zadeklarowane części paczki', sessionRef, 'upload');
    }
    // Najpierw sprawdź wszystkie adresy, dopiero potem wgrywaj.
    for (const part of parts) {
      const request = byOrdinal.get(part.ordinalNumber)!;
      let ok = false;
      try {
        const u = new URL(request.url);
        ok = u.protocol === 'https:' && !u.username && !u.password && request.method === 'PUT';
      } catch {
        ok = false;
      }
      if (!ok) throw new KsefBatchUploadError('KSeF podał niedozwolony adres albo metodę wgrania paczki', sessionRef, 'upload');
    }
    for (const part of parts) await uploadPart(sessionRef, part, byOrdinal.get(part.ordinalNumber)!);

    try {
      await ksefFetch(`/sessions/batch/${encodeURIComponent(sessionRef)}/close`, {
        method: 'POST',
        accessToken,
        env,
        audit: audit ? { tenantId: audit.tenantId, action: 'batch.close', metadata: { sessionRef } } : undefined,
      });
    } catch {
      throw new KsefBatchUploadError('Zamknięcie sesji wsadowej KSeF nieudane; paczka nie jest przetwarzana', sessionRef, 'close');
    }
    if (hooks?.onBatchClosed) {
      try {
        await hooks.onBatchClosed({ sessionReferenceNumber: sessionRef });
      } catch (e) {
        console.error('[ksef.batch] zapis zamknięcia sesji nieudany', e instanceof Error ? e.message : String(e));
      }
    }

    return settleBatch(sessionRef, expected, accessToken, env, audit, options);
  });
}

/**
 * Wynik wcześniej wysłanej paczki po numerze sesji: same odczyty, bez flagi
 * (wyłączenie w trakcie nie może zostawić wysłanych faktur bez wyniku).
 */
export async function reconcileBatchSession(
  sessionReferenceNumber: string,
  expected: readonly BatchExpectedItem[],
  auth: KsefAuth,
  env?: KsefEnvironment,
  audit?: BatchAuditContext,
  options: BatchOptions = {},
): Promise<BatchResult> {
  return ksefRateLimiter.enqueue(auth.nip, async () => {
    const authSession = await ksefSessionCache.getSession(auth, env);
    return settleBatch(sessionReferenceNumber, expected, authSession.accessToken, env, audit, options);
  });
}
