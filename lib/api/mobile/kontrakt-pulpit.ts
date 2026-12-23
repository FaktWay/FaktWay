/**
 * Kontrakt Pulpitu aplikacji (Z-044): `GET /api/mobile/v1/pulpit`. Czyta go też
 * aplikacja przez Metro (`mobile/src/lib/api/kontrakt-pulpit.ts`), więc plik nie
 * ma importów (pilnuje `tests/unit/mobile-api-pulpit.test.ts`).
 *
 * Wszystko liczy serwer tymi samymi funkcjami co `GET /analizy` i strona.
 * Kwoty w groszach, liczby całkowite (`…Gr`), daty RRRR-MM-DD w czasie polskim.
 * Terminów i podatków tu nie ma: podaje je `GET /ksiegowosc`.
 */

/** Część odpowiedzi: dane albo polskie zdanie strażnika (jak `CzescTelefonu` w `kontrakt-wiecej.ts`). */
export type CzescPulpitu<T> = { ok: true; dane: T } | { ok: false; blad: string };

/** Bieżący miesiąc: przychód netto, koszty jak w KPiR i ich różnica; to samo co `wynik` z `GET /analizy`. */
export interface WynikMiesiacaPulpitu {
  przychodGr: number;
  kosztyGr: number;
  /** Ujemny, gdy koszty są większe od przychodu. */
  wynikGr: number;
}

export interface PunktPulpitu {
  dzien: string;
  /** Wynik od 1. dnia miesiąca do końca tego dnia. */
  wynikGr: number;
}

/** Firma potwierdziła KSeF: prawdziwe dane, każda część osobno. */
export interface PulpitFirmy {
  /** `synchronizacja`: historia sprzedaży z KSeF dopiero się pobiera, liczby mogą się jeszcze zmienić. */
  tryb: 'synchronizacja' | 'prawdziwe';
  /** Bieżący miesiąc, RRRR-MM. */
  miesiac: string;
  /**
   * Od kiedy koszty z KSeF są pełne; `null`, gdy zastrzeżenia nie ma (jak w `GET /analizy`).
   * Znacznik ISO w UTC, nie data: dzień do pokazania bierze się z czasu polskiego.
   */
  kosztyKsefOd: string | null;
  wynik: CzescPulpitu<WynikMiesiacaPulpitu>;
  /**
   * Po jednym punkcie na dzień od 1. do dziś. Ostatni jest równy `wynik.wynikGr`,
   * więc zawiera też dokumenty miesiąca z datą późniejszą niż dziś.
   */
  narastajaco: CzescPulpitu<PunktPulpitu[]>;
  /**
   * Średni wynik z 6 zakończonych miesięcy okna, licząc od pierwszego miesiąca
   * z dokumentem w tym oknie; `null`, gdy żaden z nich nie ma dokumentu (firma
   * w pierwszym miesiącu albo po przerwie dłuższej niż okno). Przy trybie
   * `synchronizacja` albo `kosztyKsefOd` innym niż `null` wcześniejsze miesiące
   * mogą nie mieć kompletu dokumentów: ekran nie porównuje wtedy wyniku ze średnią.
   */
  srednia: CzescPulpitu<{ wynikGr: number | null }>;
  /** Faktury sprzedaży tego miesiąca przyjęte w KSeF (z korektami, jak kafel strony). */
  fakturyWKsef: CzescPulpitu<{ liczba: number }>;
}

/** KSeF niepotwierdzony w tym środowisku: sam tryb, żadnej liczby; ekran bierze własny przykład. */
export interface PulpitPrzykladowy {
  tryb: 'przyklad';
  miesiac: null;
  kosztyKsefOd: null;
  wynik: null;
  narastajaco: null;
  srednia: null;
  fakturyWKsef: null;
}

export type PulpitOdpowiedz = PulpitFirmy | PulpitPrzykladowy;
