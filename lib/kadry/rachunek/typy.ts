/**
 * Typy rachunku do umowy zlecenia i o dzieło (K3). Wszystkie kwoty w groszach
 * (liczby całkowite, I-1). Dane osobowe (imię, PESEL, data urodzenia) tu nie
 * wchodzą: wiek i status wynikają z oświadczeń, które wywołujący zamienia na
 * pola poniżej (I-11).
 */

export type TypUmowy = 'zlecenie' | 'dzielo';
export type RodzajKosztow = 'zwykle' | 'autorskie';
export type TytulZlecenia = 'jedyny' | 'uczen_student' | 'emeryt_rencista' | 'inny_tytul';

export interface Dotychczas {
  /** Podstawa składek emerytalnej i rentowej od początku roku ze wszystkich tytułów (limit roczny). */
  podstawaLimituSpolecznychGr: number;
  /** Koszty autorskie od początku roku (limit roczny). */
  kosztyAutorskieGr: number;
  /** Podstawa zaliczki od początku roku u tego płatnika (zaokrąglona do pełnych złotych). */
  podstawaZaliczkiGr: number;
  /** Przychód zwolniony z podatku jako ulga dla młodych od początku roku. */
  przychodZwolnionyGr: number;
}

export interface WejscieRachunku {
  typUmowy: TypUmowy;
  /** RRRR-MM-DD, dzień wypłaty. */
  dataWyplaty: string;
  /** RRRR-MM-DD, jeśli kwota była postawiona do dyspozycji wcześniej niż wypłacona. */
  dataPostawieniaDoDyspozycji: string | null;
  przychodGr: number;
  /** `null` = brak oświadczenia o kosztach: brak kwoty. */
  koszty: RodzajKosztow | null;
  /** Tylko zlecenie. `null` = brak oświadczenia o tytule ubezpieczenia: brak kwoty. */
  tytul: TytulZlecenia | null;
  /** Podstawa składek z innego tytułu (etat, działalność); wymagana dla `inny_tytul`. */
  podstawaInnegoTytuluGr: number | null;
  /** Umowa z własnym pracodawcą zmienia kwalifikację; `null` = brak informacji. */
  naRzeczWlasnegoPracodawcy: boolean | null;
  /** Dobrowolne ubezpieczenie chorobowe; wymagane tylko tam, gdzie tytuł je dopuszcza. */
  chorobowe: boolean | null;
  /** Oświadczenie o uldze dla młodych; `null` = brak oświadczenia: brak kwoty. */
  ulgaDlaMlodych: boolean | null;
  /** Liczba godzin pracy w minutach, jeśli znana (do ostrzeżenia o stawce godzinowej). */
  minuty?: number | null;
  dotychczas: Dotychczas;
}

export interface Ostrzezenie {
  kod: 'ponizej_stawki_godzinowej';
  tekst: string;
}

export interface Rachunek {
  rok: number;
  dataPrzychodu: string;
  przychodGr: number;
  podstawaSpolecznaGr: number;
  emerytalnaGr: number;
  rentowaGr: number;
  chorobowaGr: number;
  podstawaZdrowotnejGr: number;
  zdrowotnaGr: number;
  kosztyGr: number;
  podstawaZaliczkiGr: number;
  zaliczkaGr: number;
  zwolnionyZPitGr: number;
  nettoGr: number;
  ostrzezenia: Ostrzezenie[];
}

export type PowodOdmowy =
  | 'kadry_wylaczone'
  | 'brak_roku'
  | 'brak_liczby'
  | 'niesprawdzone'
  | 'nieprawidlowe_dane'
  | 'brak_tytulu'
  | 'brak_podstawy_innego_tytulu'
  | 'brak_decyzji_chorobowe'
  | 'brak_ulgi_dla_mlodych'
  | 'brak_rodzaju_kosztow'
  | 'brak_informacji_o_pracodawcy'
  | 'wlasny_pracodawca'
  | 'przychod_do_progu'
  | 'limit_kosztow_autorskich'
  | 'limit_ulgi_dla_mlodych';

export interface Odmowa {
  powod: PowodOdmowy;
  /** Dla klienta: nazwa dokumentu i co zrobić. Bez cyfr i bez porad (D8, I-15). */
  komunikat: string;
  /** Dla operatora: gdzie to uzupełnić. */
  operator: string;
}

export type WynikRachunku = { ok: true; rachunek: Rachunek } | { ok: false; odmowa: Odmowa };
