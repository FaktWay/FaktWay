/**
 * Limit prób pobrania UPO jednej faktury (D1 planu „zero zgubionych faktur”, Z-010).
 *
 * Bez limitu `upo-retry-stale` brał zawsze najstarsze wpisy, więc 50 takich,
 * których nie da się pobrać, zajmowało cały budżet przebiegu i świeże UPO nie
 * były pobierane. Dlatego:
 *
 *  - próba to jedno zlecenie pobrania (przebieg crona albo zdarzenie po
 *    wysyłce), a nie jedno wykonanie zadania: ponowienia pg-boss tego samego
 *    zlecenia nie zwiększają licznika (`attemptsBefore` w zdarzeniu),
 *  - cron bierze najpierw wpisy z najmniejszą liczbą prób. Wpis po
 *    `UPO_MAX_DOWNLOAD_ATTEMPTS` próbach dostaje kod `UPO_RETRY_EXHAUSTED`
 *    i tylko miejsca, które zostały po reszcie, najwyżej raz na dobę
 *    (`last_attempt_at`, 00284). Po długiej awarii KSeF wraca więc sam.
 *    Operator otwiera go od razu przyciskiem „Pobierz UPO ponownie” (/admin/ksef/<id>),
 *  - błąd z listy trwałych zamyka wpis: cron go nie bierze, a runner wysyła alert do Sentry.
 *
 * 429 (pauza firmy, L1a) i kwarantanna `UPO_IDENTITY_MISMATCH` tu nie wchodzą.
 */
// Po zmianie tej liczby potrzebna jest migracja: ten sam próg ma I3X w `ksef_lifecycle_violations` (00286).
export const UPO_MAX_DOWNLOAD_ATTEMPTS = 10;

/** Początek `last_error` wpisu po limicie prób. Cron wraca do niego z wolnych miejsc. */
export const UPO_RETRY_EXHAUSTED = 'UPO_RETRY_EXHAUSTED';

/** Początek `last_error` wpisu zamkniętego błędem trwałym. Cron go nie bierze. */
export const UPO_PERMANENT_ERROR = 'UPO_PERMANENT_ERROR';

/** `last_error` wpisu, który nie zgadza się z fakturą. Automat go nie bierze, najpierw trzeba uzgodnić dane. */
export const UPO_IDENTITY_MISMATCH = 'UPO_IDENTITY_MISMATCH';

/** Po limicie automat próbuje najwyżej raz na tyle czasu, licząc od `last_attempt_at`. */
export const UPO_EXHAUSTED_RETRY_MS = 24 * 60 * 60 * 1000;

/** Czy automat może wziąć wpis po limicie. Brak czasu (wpis sprzed 00284) albo nieczytelny czas: tak. */
export function isExhaustedUpoDue(lastAttemptAt: string | null, nowMs: number): boolean {
  const last = lastAttemptAt === null ? Number.NaN : Date.parse(lastAttemptAt);
  return Number.isNaN(last) || last < nowMs - UPO_EXHAUSTED_RETRY_MS;
}

/** To samo co `isExhaustedUpoDue` jako filtr PostgREST (`or`). */
export function exhaustedUpoDueFilter(nowMs: number): string {
  return `last_attempt_at.is.null,last_attempt_at.lt.${new Date(nowMs - UPO_EXHAUSTED_RETRY_MS).toISOString()}`;
}

/**
 * Jedyne kody (`errorCode` klienta UPO), po których ponawianie nic nie da.
 * Wszystko spoza listy jest przejściowe, bo pomyłka w tę stronę kosztuje jedno
 * zapytanie, a w drugą UPO faktury. Przejściowe są więc m.in. brak UPO
 * (404, 21178), wygasły token (401), brak numeru sesji, brak albo odrzucony
 * certyfikat i brak uprawnień (403): każde z nich klient, KSeF albo my możemy
 * naprawić bez zmiany faktury.
 *
 *  - `KSEF_NUMBER_INVALID`: KSeF odrzucił dane (21405), a numer KSeF faktury nie pasuje
 *    do urzędowego wzorca. Ten sam 21405 przy poprawnym numerze jest przejściowy.
 */
export const UPO_PERMANENT_ERROR_CODES: readonly string[] = ['KSEF_NUMBER_INVALID'];

export function isPermanentUpoError(errorCode: string | undefined): boolean {
  return errorCode !== undefined && UPO_PERMANENT_ERROR_CODES.includes(errorCode);
}

/** Firma nie ma w FaktWay poświadczeń KSeF. */
export const UPO_NO_CREDENTIALS = 'NO_CREDENTIALS';
/** KSeF odmówił logowania: certyfikat albo token odrzucony, cofnięty, zablokowany albo bez uprawnień. */
export const UPO_CREDENTIALS_REJECTED = 'CREDENTIALS_REJECTED';

/**
 * Przyczyny, które usunie tylko klient, wgrywając certyfikat (Z-163). Po limicie prób
 * kod stoi w `last_error` zaraz po `UPO_RETRY_EXHAUSTED`, a strażnik nie robi wtedy alarmu.
 * Każda inna przyczyna zostaje bez kodu i alarmuje.
 */
const CLIENT_CERTIFICATE_CODES: readonly string[] = [UPO_NO_CREDENTIALS, UPO_CREDENTIALS_REJECTED];

/** Czy wpis po limicie prób czeka na certyfikat klienta. Czyta stały kod, nie treść zdania. */
export function waitsForClientCertificate(lastError: unknown): boolean {
  return typeof lastError === 'string' &&
    CLIENT_CERTIFICATE_CODES.some((code) => lastError.startsWith(`${UPO_RETRY_EXHAUSTED} ${code}: `));
}

/**
 * Dlaczego I3X nie alarmuje; `null`: alarmuje. Jedna reguła dla alarmu, raportu i panelu, żeby „czeka na
 * certyfikat klienta” liczyło tylko wpisy, które nowy certyfikat ruszy (bez sesji i z innego środowiska: nie).
 */
export function upoAlarmSilence(rawDetail: unknown, environment: string | null): 'no-session' | 'other-environment' | 'client-certificate' | null {
  const detail = typeof rawDetail === 'object' && rawDetail !== null ? (rawDetail as Record<string, unknown>) : {};
  if (detail.no_session === true) return 'no-session';
  if (environment !== null && typeof detail.ksef_environment === 'string' && detail.ksef_environment !== environment) return 'other-environment';
  return waitsForClientCertificate(detail.last_error) ? 'client-certificate' : null;
}

interface UpoAttemptCount {
  /** `download_attempts` odczytane tuż przed zapisem. */
  current: number;
  /** `download_attempts` z chwili zlecenia; brak w zdarzeniach spoza crona. */
  attemptsBefore: number | undefined;
  /** Które to wykonanie zadania (0 = pierwsze, dalej ponowienia). */
  attempt: number;
}

/**
 * Licznik po próbie z tego zlecenia. `attemptsBefore` jest to samo we wszystkich
 * ponowieniach, więc wynik nie zależy od tego, ile razy zadanie wykonało się od zera.
 * Bez `attemptsBefore` (zdarzenie po wysyłce) liczy się pierwsze wykonanie.
 *
 * Licznik maleje tylko przez „Pobierz UPO ponownie” operatora. `current < attemptsBefore` znaczy
 * więc, że zlecenie wyszło przed wyzerowaniem: jego ponowienia nie mogą przywrócić starego licznika.
 */
export function countUpoAttempt({ current, attemptsBefore, attempt }: UpoAttemptCount): number {
  if (attemptsBefore !== undefined) {
    return current < attemptsBefore ? Math.max(current, 1) : Math.max(current, attemptsBefore + 1);
  }
  return attempt === 0 ? current + 1 : Math.max(current, 1);
}

/** Stan wpisu po nieudanym pobraniu. */
export function failedUpoAttempt(input: UpoAttemptCount & {
  error: string;
  errorCode: string | undefined;
}): { download_attempts: number; last_error: string } {
  const counted = countUpoAttempt(input);
  if (isPermanentUpoError(input.errorCode)) {
    return {
      download_attempts: Math.max(counted, UPO_MAX_DOWNLOAD_ATTEMPTS),
      last_error: `${UPO_PERMANENT_ERROR} ${input.errorCode}: ${input.error}`,
    };
  }
  if (counted < UPO_MAX_DOWNLOAD_ATTEMPTS) return { download_attempts: counted, last_error: input.error };
  const cause = input.errorCode !== undefined && CLIENT_CERTIFICATE_CODES.includes(input.errorCode) ? ` ${input.errorCode}` : '';
  return { download_attempts: counted, last_error: `${UPO_RETRY_EXHAUSTED}${cause}: ${input.error}` };
}
