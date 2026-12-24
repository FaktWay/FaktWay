/**
 * Kontrakt API ksiąg i eksportu z telefonu (plan aplikacji mobilnej, M10d część 2):
 * KPiR raportu, ewidencja albo KPiR modułu z plikami JPK_EWP i JPK_PKPIR oraz
 * ręczny eksport dla księgowej. Czyta go też aplikacja przez Metro
 * (`mobile/src/lib/api/kontrakt-ksiegi.ts`), więc plik nie ma importów (pilnuje
 * `tests/unit/mobile-api-ksiegi.test.ts`).
 *
 * Wszystkie kwoty, sumy, udziały, terminy, zdania o brakach i pliki liczy serwer
 * tą samą drogą co strona (`reports/kpir`, `reports/ewidencja`, `reports/exports`).
 * Kwoty raportu KPiR w złotych (jak model strony), kwoty ewidencji i KPiR modułu
 * w groszach (`…Gr`), daty RRRR-MM-DD.
 */

// ─── KPiR raportu (`GET /api/mobile/v1/raport-kpir?miesiac=RRRR-MM`) ─────

/** Wpis księgi raportu: przychód (faktura) albo koszt (wydatek). */
export interface WpisRaportuKpirTelefonu {
  id: string;
  lp: number;
  rodzaj: 'przychod' | 'koszt';
  data: string;
  /** Uwaga o sprzedaży z wcześniejszego okresu („faktura z 03.09”) albo `null`. */
  uwagaDaty: string | null;
  dokument: string | null;
  kontrahent: string;
  opis: string;
  /** Kolumna księgi: '7', '10', '11', '12', '13', '15', 'brak' (do opisania) albo 'poza'. */
  kolumna: string;
  /** Nazwa kolumny z plakietki strony („Kol. 13: Pozostałe wydatki”). */
  kolumnaNazwa: string;
  /** Czy kwota wchodzi do sum KPiR. */
  wSumie: boolean;
  /** Złote. */
  kwota: number;
  dopisek: string | null;
  dopisekOstrzezenie: boolean;
}

export interface KolumnaKosztowTelefonu {
  /** Klucz kolumny jak `wpisy[].kolumna` ('10', '11', '12', '13', '15'). */
  kolumna: string;
  nazwa: string;
  /** Złote. */
  kwota: number;
  /** Udział w kosztach dodatnich (0 do 1); `null`: kolumna na minusie (korekty). */
  udzial: number | null;
}

export interface KpirRaportOdpowiedz {
  miesiac: string;
  /** Miesiące do wyboru, od najnowszego (od stycznia 2020, najwyżej 24). */
  miesiace: string[];
  dzis: string;
  /** `przyklad`: firma przed weryfikacją KSeF, dane przykładowe jak na stronie (plakietka). */
  tryb: 'przyklad' | 'dane';
  /** Zdanie strony o księdze modułu za ten miesiąc albo `null`. */
  odeslanie: string | null;
  /** Raport wstrzymany (waluta nie do potwierdzenia): zdanie strony, bez kwot. */
  blokada: string | null;
  /** Numery faktur sprzedaży, które blokują raport. */
  blokujace: string[];
  /** Zaliczek ROZ nie odczytano: zdanie nad księgą. */
  zaliczkiBlad: string | null;
  sumy: { przychod: number; koszty: number; dochod: number; marza: number | null } | null;
  kolumny: KolumnaKosztowTelefonu[];
  /** Narastająco po dniach (złote). */
  seria: Array<{ dzien: number; data: string; przychod: number; koszty: number }>;
  /** Koszty poza sumą (do opisania): liczba i kwota. */
  doOpisania: { liczba: number; kwota: number } | null;
  /** VAT w kosztach bez odliczenia (złote). */
  vatBezOdliczenia: number;
  wpisy: WpisRaportuKpirTelefonu[];
}

// ─── Pytania programu (Z-074) ────────────────────────────────────────────────

/**
 * Pole odpowiedzi. Aplikacja rysuje je po `rodzaj`, więc nowe pytanie nie wymaga jej zmiany.
 * Wartości to teksty: `wybor` to `opcje[].wartosc`, `dzien` RRRR-MM-DD, `okres` dwa dni pod
 * kluczami `klucz` i `kluczDo`, `kwota` jak w polu strony („1234,56”), `tekst` do `maks` znaków.
 */
export type PolePytaniaTelefonu = {
  klucz: string;
  etykieta: string;
  /** Pole widać (i wysyła się) tylko przy tej wartości innego pola. */
  gdy?: { klucz: string; wartosc: string };
} & (
  | { rodzaj: 'wybor'; opcje: Array<{ wartosc: string; nazwa: string }> }
  | { rodzaj: 'dzien' }
  /** `domyslnie`: okres z pliku KSeF, od którego zaczyna puste pole. */
  | { rodzaj: 'okres'; kluczDo: string; domyslnie?: { od: string; do: string } }
  | { rodzaj: 'kwota' }
  | { rodzaj: 'tekst'; maks: number }
);

export interface PytanieTelefonu {
  rodzaj: string;
  /** Czego dotyczy: faktura, szablon faktury cyklicznej, nabywca, koszt, miesiąc albo cała firma. */
  dotyczy: 'faktura' | 'szablon' | 'nabywca' | 'koszt' | 'miesiac' | 'firma';
  dotyczyId: string;
  /** „Faktura FV/11/2027 z 28.10.2027”. */
  tytul: string;
  tresc: string;
  pola: PolePytaniaTelefonu[];
  /** Zapisana odpowiedź po kluczach pól; `null`: pytanie czeka. */
  odpowiedz: Record<string, string> | null;
  odpowiedzTekst: string | null;
}

/** Odpowiedzi ksiąg i VAT: lista stoi obok zdań o brakach; starsza aplikacja jej nie czyta. */
export interface PytaniaTelefonu {
  /** Pytania miesiąca, najpierw te bez odpowiedzi. Brak pola: serwer sprzed Z-074. */
  pytania?: PytanieTelefonu[];
}

/** `POST /api/mobile/v1/ksiegowosc/odpowiedzi`: 201 `ZapisKsiegiOdpowiedz`, odmowa 422 `ledger_refused` z `field`. */
export interface OdpowiedzNaPytanieZadanie {
  /** Miesiąc ekranu, przy którym stoi pytanie (RRRR-MM). */
  miesiac: string;
  rodzaj: string;
  dotyczy: string;
  dotyczyId: string;
  odpowiedz: Record<string, string>;
}

// ─── Ewidencja albo KPiR modułu (`GET /api/mobile/v1/ksiegowosc/ewidencja`) ──

export interface WierszKsiegiTelefonu {
  lp: number;
  data: string;
  dowod: string;
  numerKsef: string | null;
  kontrahent: string;
  /** Kraj i identyfikator kontrahenta („PL 5252248481”) albo `null`. */
  identyfikator: string | null;
  /** Data wpisu do ewidencji (kolumna „Data wpisu” strony); `null` w KPiR modułu. */
  dataWpisu: string | null;
  opis: string | null;
  kwotaGr: number;
  /** Przychód (kolumny 7 i 8, ewidencja) albo koszt. */
  przychod: boolean;
  /** Stawka ryczałtu („8,5%”) albo nazwa kolumny KPiR. */
  kolumna: string;
  uwagi: string | null;
}

export interface WpisRecznyTelefonu {
  id: string;
  tytul: string;
  szczegoly: string;
}

/**
 * Formularze zapisów ksiąg (właściciel i administrator): opcje i granice z tych samych
 * stałych co formularze strony (`STAWKI_JPK_EWP_PB`, `KOLUMNY_KPIR`, `RODZAJE_WPISU`,
 * `SPIS_OD`, `PROFIL_OD_MIN`). Walidację pól robi serwer schematami strony.
 */
export interface FormularzKsiegiTelefonu {
  /** Dzień domyślny: koniec miesiąca albo dziś, jeśli miesiąc trwa. */
  domyslnaData: string;
  /** Dzień domyślny spisu jak na stronie: 31 grudnia poprzedniego roku, dopóki nie ma spisu na początek roku; potem koniec roku albo dziś. */
  domyslnaDataSpisu: string;
  rodzajeDowodu: Array<{ wartosc: 'raport_kasy' | 'inny'; nazwa: string }>;
  /** Stawki ryczałtu (ewidencja), „8,5 %”. */
  stawki: Array<{ pb: number; nazwa: string }>;
  /** Stawka domyślna z ustawień na dzień domyślny albo `null`. */
  domyslnaStawkaPb: number | null;
  /** Kolumny KPiR dla wpisu ręcznego. */
  kolumny: Array<{ kolumna: 'k7' | 'k8' | 'k10' | 'k11' | 'k12' | 'k13'; nazwa: string }>;
  /** Najwcześniejszy dzień wpisu (`PROFIL_OD_MIN`) i spisu (`SPIS_OD`). */
  wpisOd: string;
  spisOd: string;
}

/** Plik JPK za rok do końca miesiąca: stan jak karta pliku strony. */
export interface PlikKsiegiTelefonu {
  plik: 'JPK_EWP' | 'JPK_PKPIR';
  /** Zdanie strony: okres, liczba wierszy, sumy, cel złożenia albo powód braku pliku. */
  opis: string;
  /** Zdanie o spisie z natury w pliku (KPiR) albo `null`. */
  spis: string | null;
  rok: number;
  doMiesiaca: number;
  /** Można pobrać: bez braków, są wiersze, rola właściciel, administrator albo księgowa. */
  mozna: boolean;
  /** Dlaczego nie (rola); `null`, gdy brak pliku z powodu danych (wtedy mówi `opis`). */
  powod: string | null;
}

export interface KsiegaTelefonuOdpowiedz extends PytaniaTelefonu {
  /** Obszar `ewidencja` modułu włączony (strona daje inaczej 404). */
  wlaczona: boolean;
  miesiac: string;
  miesiace: string[];
  dzis: string;
  /** `ewidencja` (ryczałt) albo `kpir` (skala, liniowy); `null`, gdy ustalenie się nie udało (`komunikat`). */
  rodzaj: 'ewidencja' | 'kpir' | null;
  /** Księgi nie pokazujemy: zdanie strony (odczyt, KPiR wyłączona, okres przed 2026). */
  komunikat: string | null;
  /** Zdania braków okresu; przy brakach nie ma sum ani pliku. */
  braki: string[];
  /** Faktury poza księgą („Poza ewidencją: …”) albo `null`. */
  pominiete: string | null;
  wiersze: WierszKsiegiTelefonu[];
  /** Podpisane sumy okresu (grosze); `null` przy brakach. */
  sumy: Array<{ podpis: string; kwotaGr: number }> | null;
  podpisSum: string | null;
  /** Zdanie strony, gdy ryczałt w roku nie ma ewidencji (skala, liniowy) albo gdy część wierszy widzi tylko biuro (`zasloniete`). */
  uwaga: string | null;
  /** Są przychody z najmu, których nie ma w `wiersze`; pusta lista nie znaczy wtedy „brak przychodów”. */
  zasloniete?: true;
  wpisyReczne: WpisRecznyTelefonu[];
  spisy: WpisRecznyTelefonu[];
  plik: PlikKsiegiTelefonu | null;
  /** Właściciel albo administrator dodaje i usuwa wpisy ręczne i spisy (M10d część 3). */
  mozeEdytowac: boolean;
  /** Formularze zapisów: `null` bez uprawnień albo gdy księgi nie pokazujemy. */
  formularz: FormularzKsiegiTelefonu | null;
}

/** `POST /api/mobile/v1/ksiegowosc/ewidencja/plik`: dane osoby do pliku nie są zapisywane (D9). */
export interface PlikKsiegiZadanie {
  plik: 'JPK_EWP' | 'JPK_PKPIR';
  rok: number;
  doMiesiaca: number;
  imie: string;
  nazwisko: string;
  /** RRRR-MM-DD. */
  dataUrodzenia: string;
}

/** 200: ten sam plik co „Pobierz” na stronie. Odmowa: 422 `settlement_refused` z `field`. */
export interface PlikKsiegiOdpowiedz {
  nazwa: string;
  xml: string;
}

// ─── Eksport (`/api/mobile/v1/eksport`) ───────────────────────────

export interface FormatEksportuTelefonu {
  format: 'kpir_excel' | 'csv_universal' | 'jpk_fa';
  nazwa: string;
  /** Do czego służy plik („Księga dla księgowej”). */
  opis: string;
}

export interface ZadanieEksportuTelefonu {
  id: string;
  nazwaFormatu: string;
  /** „Październik 2026” albo zakres. */
  okres: string;
  /** `completed`, `empty`, `failed`, `generating`, `pending`, `expired` (jak historia strony). */
  stan: string;
  stanNazwa: string;
  /** „12 faktur · 14,2 KB” albo `null`. */
  podsumowanie: string | null;
  /** Powód pod nazwą pliku: błąd albo wyjaśnienie przy „Pusty”. */
  notatka: { tekst: string; blad: boolean } | null;
  /** Gotowy plik do pobrania (`GET /eksport/pliki/{id}`). */
  plik: { id: string; nazwa: string } | null;
  /** Znacznik czasu utworzenia (ISO); dzień w Polsce liczy aplikacja (`dzienZnacznika`). */
  utworzonoO: string;
}

export interface EksportTelefonuOdpowiedz {
  formaty: FormatEksportuTelefonu[];
  miesiac: string;
  miesiace: string[];
  /** Kwartały od bieżącego (w trakcie) wstecz, „2026-Q3”, jak lista strony. */
  kwartaly: Array<{ wartosc: string; nazwa: string }>;
  /** Domyślny kwartał: ostatni zamknięty. */
  kwartal: string;
  /** Domyślny zakres dat „Inny okres”: poprzedni miesiąc (RRRR-MM-DD). */
  zakres: { od: string; do: string };
  /** `false`: urząd skarbowy nie ustawiony (JPK_FA odmówi), `true`: ustawiony, `null`: nie wiemy. */
  urzadUstawiony: boolean | null;
  /** Wstrzymane formaty jednym zdaniem strony albo `null`. */
  wstrzymane: string | null;
  historia: ZadanieEksportuTelefonu[];
}

/**
 * `POST /api/mobile/v1/eksport`: format i okres (miesiąc `RRRR-MM`, kwartał `RRRR-Qn` albo zakres dat
 * `od`, `do` RRRR-MM-DD); zakres pól z reguły formatu (FIR-01), jak na stronie.
 */
export type EksportStartZadanie = { format: 'kpir_excel' | 'csv_universal' | 'jpk_fa' } & (
  | { miesiac: string; kwartal?: never; od?: never; do?: never }
  | { kwartal: string; miesiac?: never; od?: never; do?: never }
  | { od: string; do: string; miesiac?: never; kwartal?: never }
);

/** 201: job utworzony, plik powstaje w tle (stan w historii). Odmowa: 422 `export_refused` ze zdaniem strony. */
export interface EksportStartOdpowiedz {
  jobId: string;
}

/** `GET /api/mobile/v1/eksport/pliki/{id}`: plik gotowego eksportu w Base64. */
export interface EksportPlikOdpowiedz {
  nazwa: string;
  mimeType: string;
  base64: string;
}

// ─── Zapisy ksiąg (M10d część 3) ─────────────────────────────────────────────

/**
 * `POST /api/mobile/v1/ksiegowosc/ewidencja/wpisy`: wpis ręczny w ewidencji ryczałtu (`typ: 'ewidencja'`,
 * ze stawką) albo w KPiR (`typ: 'kpir'`, z kolumną). `kwota` jak w polu strony („1234,56”, zwrot ujemny).
 */
export type WpisKsiegiZadanie =
  | { typ: 'ewidencja'; rodzaj: 'raport_kasy' | 'inny'; dataPrzychodu: string; dokument: string; kwota: string; stawkaPb: number; opis: string | null }
  | { typ: 'kpir'; rodzaj: 'raport_kasy' | 'inny'; dataPrzychodu: string; dokument: string; kwota: string; kolumna: string; opis: string | null };

/** `POST /api/mobile/v1/ksiegowosc/ewidencja/spisy`: spis z natury (K7.4). */
export interface SpisZadanie {
  /** RRRR-MM-DD, od 31 grudnia 2025. */
  data: string;
  kwota: string;
  opis: string | null;
}

/** 201: zapisano. Odmowa: 422 `ledger_refused` z `field` (`dataPrzychodu`, `dokument`, `kwota`, `stawkaPb`, `kolumna`, `data`). */
export interface ZapisKsiegiOdpowiedz {
  zapisano: true;
}

/** 200 po `POST …/wpisy/{id}/usuniecie` i `…/spisy/{id}/usuniecie`. */
export interface UsuniecieKsiegiOdpowiedz {
  usunieto: true;
}
