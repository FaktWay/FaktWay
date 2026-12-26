/**
 * Kontrakt pytań od biura: lista `GET /api/mobile/v1/biuro/pytania` (Z-007) i odpowiedź
 * klienta `POST /api/mobile/v1/biuro/pytania/{id}/odpowiedz` (Z-052). Czyta go też aplikacja przez Metro
 * (`mobile/src/lib/api/kontrakt-pytania.ts`), więc plik nie ma importów
 * (pilnuje `tests/unit/mobile-api-pytania.test.ts`).
 *
 * Trasa z nagłówkiem `X-Active-Org`: pytania są o jedną firmę, nie o całe konto.
 * Kwoty w groszach, liczby całkowite (`…Gr`), zawsze z walutą. Dni RRRR-MM-DD.
 */

export type RodzajPytania =
  /** Koszt ze zdjęcia do sprawdzenia. */
  | 'expense.review'
  /** Czy koszty tego sprzedawcy zawsze opisywać tak samo. */
  | 'expense.rule'
  /** Dokumenty, których w tym miesiącu brakuje: jedno pytanie na miesiąc. */
  | 'expense.missing'
  /** Przelew bez dokumentu. */
  | 'payment.unknown'
  /** Którego auta dotyczy koszt. */
  | 'expense.vehicle';

/**
 * Stałe id odpowiedzi. `payment.unknown` i `expense.vehicle` mają własne listy
 * w ładunku karty, z `nieWiem` zawsze na końcu. `mamRachunek` i `inne` są przy przelewie:
 * po nich czekamy jeszcze na dokument (Z-165).
 */
export const ID_ODPOWIEDZI = {
  zgadzaSie: 'zgadza_sie',
  zawszeTak: 'zawsze_tak',
  pytajZaKazdymRazem: 'pytaj_za_kazdym_razem',
  nieMamDokumentow: 'nie_mam_dokumentow',
  mamRachunek: 'podwykonawca',
  inne: 'inne',
  nieWiem: 'nie_wiem',
} as const;

export interface OdpowiedzDoWyboru {
  id: string;
  /** Napis na przycisku. */
  etykieta: string;
}

/** Sprzedawca, od którego co miesiąc jest dokument, a w tym go nie ma. */
export interface SprzedawcaBezDokumentu {
  nazwa: string;
  /** Zwykła kwota; `null`, gdy jej nie znamy (na przykład koszty w różnych walutach). */
  zwykle: { kwotaGr: number; waluta: string } | null;
}

export interface PytanieOdBiura {
  id: string;
  /**
   * Odsyła się ją razem z odpowiedzią. To wersja karty pytania: poprawka samego kosztu jej
   * nie zmienia, a czy odpowiedź jest jeszcze aktualna, sprawdza serwer.
   */
  wersja: string;
  rodzaj: RodzajPytania;
  /** Jedno zdanie do pokazania. Kwota, kontrahent i data są obok, w osobnych polach. */
  pytanie: string;
  /** `null` razem z `waluta`: pytanie nie jest o jedną kwotę albo kwoty nie znamy. */
  kwotaGr: number | null;
  /** Kod ISO. Inny niż PLN znaczy: kwota z dokumentu, której nikt jeszcze nie przeliczył. */
  waluta: string | null;
  /** Sprzedawca albo odbiorca przelewu; `null`, gdy go nie znamy albo jest ich kilku. */
  kontrahent: string | null;
  /** Dzień z dokumentu albo dzień przelewu; `null`, gdy pytanie nie dotyczy jednego dnia. */
  data: string | null;
  /** Koszt, o który pyta biuro (szczegóły kosztu w aplikacji), albo `null`. */
  kosztId: string | null;
  /** Tylko przy `expense.missing`: wszyscy sprzedawcy, o których jest to jedno pytanie. */
  sprzedawcy: SprzedawcaBezDokumentu[];
  /**
   * Przyciski w kolejności na ekranie. Pusto tylko przy `expense.review`, gdy nie znamy
   * kwoty w złotych: nie ma czego potwierdzić, klient uzupełnia koszt `kosztId`.
   */
  odpowiedzi: OdpowiedzDoWyboru[];
}

/** `GET /api/mobile/v1/biuro/pytania`. */
export interface PytaniaOdpowiedz {
  /** `false`: funkcja wyłączona albo firma bez biura. Lista jest wtedy pusta, a aplikacja nie pokazuje nic. */
  wlaczone: boolean;
  /** Odpowiada właściciel albo administrator firmy spoza jej biura (Z-161); pozostali tylko widzą pytania. */
  mozeOdpowiadac: boolean;
  /** Tylko pytania, które czekają na odpowiedź, od najstarszego. */
  pytania: PytanieOdBiura[];
}

/** Treść `POST /api/mobile/v1/biuro/pytania/{id}/odpowiedz`. */
export interface OdpowiedzNaPytanieZadanie {
  /** `wersja` pytania, które klient ma na ekranie. */
  wersja: string;
  /** `id` z listy `odpowiedzi` tego pytania. */
  odpowiedz: string;
}

/**
 * Odpowiedź jest zapisana. Ponowienie z tą samą odpowiedzią niczego nie zapisuje
 * i też daje 200. Odmowy: 409 `question_closed` (inna odpowiedź jest już zapisana,
 * minął termin albo zmieniła się treść: wczytaj listę od nowa), 422
 * `question_refused`, 403 `forbidden`, 404 `not_found`. 503: nie zapisała się, ponów.
 */
export interface OdpowiedzNaPytanieOdpowiedz {
  zapisana: true;
  /** `true`: ta odpowiedź była zapisana już wcześniej. */
  juzBylo: boolean;
}
