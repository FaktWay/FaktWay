/**
 * Odmowa API aplikacji na to, co telefon robi dalej (plan aplikacji 4.3,
 * „Stan po M6”). Bez React Native: testy w `tests/unit/mobile-api-klient.test.ts`.
 *
 * - `sesja` (401 `missing_token`, `invalid_token`): odświeżenie sesji i jedno
 *   ponowienie; koniec sesji w telefonie dopiero po nieudanym odświeżeniu.
 * - `kod` (403 `mfa_required`): konto ma 2FA, a ta sesja nie ma kodu.
 * - `firma` (400 `missing_org`, 403 `no_active_org`): wybór firmy od nowa.
 * - `ponow` (429, 503): spróbować później. Nigdy wylogowanie: awaria GoTrue
 *   to 503, nie 401.
 * - `odmowa` (M8: 404, 409, 422 przy fakturach; M9: plik i zasady kosztu):
 *   serwer odmówił z powodu treści albo stanu faktury lub kosztu. Telefon
 *   pokazuje zdanie z serwera (co poprawić), przy `invoice_invalid` pod polem `pole`.
 * - `polaczenie`: brak internetu albo serwer nie odpowiedział.
 * - `serwer`: 500 albo odpowiedź spoza kontraktu.
 */
import { MOBILE_API_ERROR_CODES, type MobileApiErrorCode } from './kontrakt';

export type RodzajBledu = 'sesja' | 'kod' | 'firma' | 'ponow' | 'odmowa' | 'polaczenie' | 'serwer';

export type BladApi = {
  rodzaj: RodzajBledu;
  /** Kod z kontraktu, gdy serwer go podał. */
  kod?: MobileApiErrorCode;
  /** Status HTTP; 0 bez odpowiedzi. */
  status: number;
  /** Z nagłówka `Retry-After` (429, 503). */
  ponowZaSekund?: number;
  /** Zdanie dla klienta: co się stało i co zrobić. */
  komunikat: string;
  /** Przy `invoice_invalid`: pole formularza strony (`buyerName`, `lines.0.name`); przy `contractor_invalid` (M10e) pole kontrahenta (`nip`, `nazwa`); przy `settings_invalid` (M10c) pole ustawień (`nazwa`, `rachunek`, `godzina`); przy `settlement_refused` (M10d) pole pliku JPK albo zapłaty. */
  pole?: string;
};

export const KOMUNIKATY: Record<RodzajBledu, string> = {
  sesja: 'Sesja wygasła. Zaloguj się ponownie.',
  kod: 'Wpisz kod z aplikacji do 2FA, żeby dalej korzystać z konta.',
  firma: 'Nie masz już dostępu do tej firmy. Wybierz firmę jeszcze raz.',
  ponow: 'FaktWay jest chwilowo niedostępny. Spróbuj ponownie za chwilę.',
  odmowa: 'FaktWay nie przyjął tej zmiany. Sprawdź dane i spróbuj ponownie.',
  polaczenie: 'Nie możemy się połączyć. Sprawdź internet i spróbuj ponownie.',
  serwer: 'Coś poszło nie tak po stronie FaktWay. Spróbuj ponownie za chwilę.',
};

/** Dokładniejsze teksty dla kodów, które klient rozpozna. */
const KOMUNIKATY_KODOW: Partial<Record<MobileApiErrorCode, string>> = {
  maintenance: 'Trwa przerwa techniczna FaktWay. Spróbuj ponownie za kilka minut.',
  rate_limited: 'Za dużo zapytań w krótkim czasie. Spróbuj ponownie za chwilę.',
};

const RODZAJ_KODU: Record<MobileApiErrorCode, RodzajBledu> = {
  missing_token: 'sesja',
  invalid_token: 'sesja',
  mfa_required: 'kod',
  missing_org: 'firma',
  no_active_org: 'firma',
  // Faktury (M8): zdanie z serwera mówi, co poprawić; brak klucza to błąd programu w telefonie.
  missing_idempotency_key: 'serwer',
  idempotency_conflict: 'odmowa',
  invoice_invalid: 'odmowa',
  not_found: 'odmowa',
  not_draft: 'odmowa',
  ksef_send_refused: 'odmowa',
  // Wydatki (M9): plik i zasady kosztu mówi serwer; niedokończone wgranie telefon ponawia z tym samym kluczem.
  file_invalid: 'odmowa',
  upload_incomplete: 'ponow',
  expense_invalid: 'odmowa',
  rate_limited: 'ponow',
  maintenance: 'ponow',
  session_verification_failed: 'ponow',
  service_unavailable: 'ponow',
  internal_error: 'serwer',
  // Tylko `POST /logowanie` (M6b), który idzie obok tego klienta (`lib/logowanie/przez-api.ts`).
  invalid_request: 'serwer',
  // Od M10b też złe hasło przy potwierdzeniu usunięcia konta (`konto/usuniecie`): zdanie serwera.
  invalid_credentials: 'odmowa',
  login_unavailable: 'ponow',
  // Tylko `POST /kod` (M6c); ekran kodu ma własne teksty (`lib/logowanie/przez-api.ts`).
  invalid_code: 'serwer',
  mfa_not_required: 'serwer',
  // Należności, przypomnienia, PDF (M10a): zdanie z serwera mówi, co zrobić.
  forbidden: 'odmowa',
  payment_refused: 'odmowa',
  reminder_refused: 'odmowa',
  pdf_unavailable: 'odmowa',
  // Konto (M10b): ekran konta ma własną reakcję na `reauth_required` (ponowne logowanie).
  reauth_required: 'odmowa',
  deletion_blocked: 'odmowa',
  deletion_in_progress: 'odmowa',
  settlement_refused: 'odmowa',
  // Ręczny eksport (M10d część 2): zdanie strony mówi, co zrobić.
  export_refused: 'odmowa',
  // Zapisy ksiąg (M10d część 3): zdanie strony, przy złym polu pod polem formularza.
  ledger_refused: 'odmowa',
  // Rodzaje faktur, ponowienie, szkic (M8b): zdanie strony mówi, co zrobić; ponowienie nic nie zmieni.
  invoice_change_refused: 'odmowa',
  // Kontrahenci (M10e): zdanie z serwera, przy `contractor_invalid` pod polem.
  contractor_invalid: 'odmowa',
  contractor_exists: 'odmowa',
  // Zapisy ustawień (M10c): zdanie z serwera, przy `settings_invalid` pod polem.
  settings_invalid: 'odmowa',
  password_code_required: 'odmowa',
  // Kwoty od biura (Z-046): zdanie serwera, a ekran wczytuje kwoty od nowa.
  amounts_changed: 'odmowa',
  // Odpowiedź na pytanie od biura (Z-052): zdanie serwera; po `question_closed` ekran wczytuje listę od nowa.
  question_closed: 'odmowa',
  question_refused: 'odmowa',
};

/** Kod błędu z ciała `{ error: { code } }`, gdy jest w kontrakcie. */
export function kodBledu(cialo: unknown): MobileApiErrorCode | undefined {
  if (typeof cialo !== 'object' || cialo === null) return undefined;
  const blad = (cialo as { error?: unknown }).error;
  if (typeof blad !== 'object' || blad === null) return undefined;
  const kod = (blad as { code?: unknown }).code;
  return (MOBILE_API_ERROR_CODES as readonly unknown[]).includes(kod) ? (kod as MobileApiErrorCode) : undefined;
}

/** Bez kodu z kontraktu (np. odpowiedź bramki przed aplikacją) decyduje sam status. */
export function rodzajBledu(status: number, kod?: MobileApiErrorCode): RodzajBledu {
  if (kod) return RODZAJ_KODU[kod];
  if (status === 0) return 'polaczenie';
  if (status === 401) return 'sesja';
  if (status === 429 || status === 502 || status === 503 || status === 504) return 'ponow';
  return 'serwer';
}

/** `Retry-After` w sekundach (liczba albo data HTTP); `undefined`, gdy brak albo nieczytelny. */
export function sekundyPonowienia(naglowek: string | null | undefined, teraz = Date.now()): number | undefined {
  if (!naglowek) return undefined;
  const liczba = Number(naglowek);
  if (Number.isFinite(liczba) && liczba >= 0) return Math.ceil(liczba);
  const data = Date.parse(naglowek);
  return Number.isNaN(data) ? undefined : Math.max(0, Math.ceil((data - teraz) / 1000));
}

/**
 * Zdania serwera bywają wspólne ze stroną i mają długie myślniki („NIP firmy — 10 cyfr”);
 * w aplikacji ich nie piszemy (ZASADY-DESIGNU.md, sekcja 8), więc zamieniamy je na dwukropek.
 */
export function bezDlugichMyslnikow(tekst: string): string {
  return tekst.replace(/\s+[—–]\s+/g, ': ').replace(/[—–]/g, '-');
}

/** Pole tekstowe z `{ error: { [klucz]: string } }`, gdy jest. */
function poleBledu(cialo: unknown, klucz: 'message' | 'field'): string | undefined {
  const blad = typeof cialo === 'object' && cialo !== null ? (cialo as { error?: unknown }).error : undefined;
  const wartosc = typeof blad === 'object' && blad !== null ? (blad as Record<string, unknown>)[klucz] : undefined;
  return typeof wartosc === 'string' && wartosc.trim() ? wartosc : undefined;
}

export function bladApi(status: number, cialo: unknown, retryAfter?: string | null): BladApi {
  const kod = kodBledu(cialo);
  const rodzaj = rodzajBledu(status, kod);
  // Odmowa z powodu treści: tylko serwer wie, co poprawić (te same zdania co na stronie).
  const zSerwera = rodzaj === 'odmowa' ? poleBledu(cialo, 'message') : undefined;
  const komunikatSerwera = zSerwera ? bezDlugichMyslnikow(zSerwera) : undefined;
  // M10d: `settlement_refused` z polem pliku JPK_V7M albo zapłaty spoza wyliczenia (`email`, `kwota`, `dataZaplaty`).
  const zPolem = kod === 'ledger_refused' || kod === 'invoice_invalid' || kod === 'contractor_invalid' || kod === 'settings_invalid' || kod === 'settlement_refused';
  const pole = zPolem ? poleBledu(cialo, 'field') : undefined;
  return {
    rodzaj,
    kod,
    status,
    ponowZaSekund: sekundyPonowienia(retryAfter),
    komunikat: komunikatSerwera ?? ((kod && KOMUNIKATY_KODOW[kod]) || KOMUNIKATY[rodzaj]),
    ...(pole ? { pole } : {}),
  };
}

/** Błąd bez odpowiedzi serwera (sieć) albo z własnej decyzji telefonu. */
export function bladTelefonu(rodzaj: RodzajBledu, komunikat = KOMUNIKATY[rodzaj]): BladApi {
  return { rodzaj, status: 0, komunikat };
}
