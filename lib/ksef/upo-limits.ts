/**
 * D1 (plan „zero zgubionych faktur”): limit prób pobrania UPO jednej faktury.
 *
 * `upo-retry-stale` bierze najstarsze zaległe wpisy (`created_at`), a wpis
 * trwale nieudany (np. 4xx z KSeF, brak sesji) nigdy nie wypadał z tej listy:
 * po tygodniu 50 takich wpisów zajmowało cały budżet przebiegu i świeże UPO
 * nie były pobierane. Po `UPO_MAX_DOWNLOAD_ATTEMPTS` nieudanych próbach wpis
 * zostaje `failed` z kodem `UPO_RETRY_EXHAUSTED` i wypada z crona; dalej
 * tylko operator („Pobierz UPO ponownie” w `/admin/ksef/<id>`), który zeruje
 * licznik. 429 (pauza firmy, L1a) nie zużywa limitu.
 */
export const UPO_MAX_DOWNLOAD_ATTEMPTS = 10;

/** Prefiks `last_error` wpisu, który wyczerpał limit albo dostał błąd trwały. */
export const UPO_RETRY_EXHAUSTED = 'UPO_RETRY_EXHAUSTED';

/** Wpis z wyczerpanym limitem: cron go pomija, ponowić może tylko operator. */
export function upoRetriesExhausted(downloadAttempts: number): boolean {
  return downloadAttempts >= UPO_MAX_DOWNLOAD_ATTEMPTS;
}

/** Liczba prób po nieudanym pobraniu: błąd trwały zamyka wpis od razu. */
export function nextUpoDownloadAttempts(current: number, retryable: boolean): number {
  return retryable ? current + 1 : Math.max(current + 1, UPO_MAX_DOWNLOAD_ATTEMPTS);
}

/** Tekst `last_error` po nieudanej próbie; po wyczerpaniu z kodem. */
export function upoLastError(error: string, attemptsAfter: number): string {
  return upoRetriesExhausted(attemptsAfter) ? `${UPO_RETRY_EXHAUSTED}: ${error}` : error;
}

/** Teksty akcji „Pobierz UPO ponownie” (D1). */
export const OPERATOR_UPO_MESSAGES = {
  notAccepted: 'Faktura nie jest przyjęta w KSeF z numerem w tym środowisku, więc UPO nie ma skąd pobrać.',
  noReceipt: 'Faktura nie ma wiersza UPO. Cron „UPO bez rekordu” zleci pobranie sam po 24 h od przyjęcia.',
  downloaded: 'UPO tej faktury jest już pobrane.',
  mismatch: 'Wpis UPO jest oznaczony jako niespójny z fakturą (UPO_IDENTITY_MISMATCH). Najpierw rozstrzygnij niespójność, potem ponów.',
  queued: 'Zlecono ponowne pobranie UPO. Licznik prób wyzerowany; wynik w karcie faktury po przebiegu workera.',
} as const;
