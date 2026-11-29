/**
 * Typy listy płac z umowy o pracę (K10). Wszystkie kwoty w groszach (liczby
 * całkowite, I-1). Dane osobowe tu nie wchodzą (I-11): pozycja jest związana
 * z pracownikiem tylko identyfikatorem w warstwie zapisu.
 */

export type KosztyPracownika = 'zwykle' | 'podwyzszone';
export type RodzajPotracenia = 'alimenty' | 'egzekucja' | 'zaliczka_pieniezna' | 'kara_porzadkowa';

export interface Potracenie {
  rodzaj: RodzajPotracenia;
  /** Kwota żądana w groszach, liczba całkowita dodatnia. */
  kwotaGr: number;
}

export interface DotychczasPracownika {
  /** Podstawa składek emerytalnej i rentowej od początku roku ze wszystkich tytułów (limit roczny). */
  podstawaLimituSpolecznychGr: number;
  /** Podstawa zaliczki od początku roku u tego płatnika, w pełnych złotych. */
  podstawaZaliczkiGr: number;
  /** Przychód zwolniony z podatku jako ulga dla młodych od początku roku. */
  przychodZwolnionyGr: number;
}

export interface WejsciePlacy {
  /** RRRR-MM, okres, za który jest wynagrodzenie. */
  okres: string;
  /** RRRR-MM-DD. */
  dataWyplaty: string;
  /** Wynagrodzenie zasadnicze z umowy za pełny miesiąc. */
  wynagrodzenieGr: number;
  /** Premie i dodatki za okres, wchodzą do podstawy składek i podatku. */
  dodatkiGr: number;
  etat: { licznik: number; mianownik: number };
  /** Dzień rozpoczęcia pracy z umowy, RRRR-MM-DD. */
  umowaOd: string;
  /** Dzień końca umowy albo `null` dla czasu nieokreślonego. */
  umowaDo: string | null;
  /** `null` = brak oświadczenia o kosztach: brak kwoty. */
  koszty: KosztyPracownika | null;
  /** `null` = brak informacji o PIT-2: brak kwoty. */
  pit2Zlozony: boolean | null;
  /** `null` = brak oświadczenia w sprawie ulgi dla młodych: brak kwoty. */
  ulgaDlaMlodych: boolean | null;
  /** Stopa składki wypadkowej płatnika w punktach bazowych; `null` = nie podano: brak kwoty. */
  stopaWypadkowaPb: number | null;
  dotychczas: DotychczasPracownika;
  potracenia: Potracenie[];
  /**
   * Wpłaty PPK finansowane przez pracodawcę (K12): przychód pracownika, który
   * zwiększa podstawę zaliczki, ale nie składek ZUS. Brak pola znaczy zero.
   */
  przychodZPpkPracodawcyGr?: number;
}

export interface Ostrzezenie {
  kod: 'fp_fgsp_bez_sprawdzenia_wieku';
  tekst: string;
}

export interface PotraceniePotracone {
  rodzaj: RodzajPotracenia;
  zadanoGr: number;
  potraconoGr: number;
  niepotraconoGr: number;
}

export interface SkladkiPracodawcy {
  emerytalnaGr: number;
  rentowaGr: number;
  wypadkowaGr: number;
  funduszPracyGr: number;
  fgspGr: number;
  razemGr: number;
}

export interface PozycjaListy {
  okres: string;
  rok: number;
  bruttoGr: number;
  podstawaSpolecznaGr: number;
  emerytalnaPracownikGr: number;
  rentowaPracownikGr: number;
  chorobowaPracownikGr: number;
  podstawaZdrowotnejGr: number;
  zdrowotnaGr: number;
  kosztyGr: number;
  podstawaZaliczkiGr: number;
  zaliczkaGr: number;
  zwolnionyZPitGr: number;
  nettoGr: number;
  potracenia: PotraceniePotracone[];
  potraconeRazemGr: number;
  doWyplatyGr: number;
  pracodawca: SkladkiPracodawcy;
  kosztPracodawcyGr: number;
  ostrzezenia: Ostrzezenie[];
}

export type PowodOdmowyListy =
  | 'kadry_wylaczone'
  | 'brak_roku'
  | 'brak_liczby'
  | 'niesprawdzone'
  | 'potracenia_brak_liczby'
  | 'potracenia_niesprawdzone'
  | 'nieprawidlowe_dane'
  | 'brak_oswiadczenia_o_kosztach'
  | 'brak_informacji_podatkowej'
  | 'brak_ulgi_dla_mlodych'
  | 'brak_stopy_wypadkowej'
  | 'ponizej_minimalnej'
  | 'niepelny_miesiac'
  | 'przelom_roku'
  | 'prog_przy_zmniejszeniu_zaliczki'
  | 'limit_ulgi_dla_mlodych';

export interface OdmowaListy {
  powod: PowodOdmowyListy;
  /** Dla klienta: nazwa dokumentu i co zrobić. Bez cyfr i bez porad (D8, I-15). */
  komunikat: string;
  /** Dla operatora: gdzie to uzupełnić. */
  operator: string;
}

export type WynikPozycji = { ok: true; pozycja: PozycjaListy } | { ok: false; odmowa: OdmowaListy };
