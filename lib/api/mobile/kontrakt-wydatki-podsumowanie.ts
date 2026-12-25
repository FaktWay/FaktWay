/**
 * Kontrakt sum miesiąca w Kosztach aplikacji (Z-143): `GET /api/mobile/v1/wydatki/podsumowanie`.
 * Czyta go też aplikacja przez Metro (`mobile/src/lib/api/kontrakt-wydatki-podsumowanie.ts`),
 * więc plik nie ma importów (pilnuje `tests/unit/mobile-wydatki-podsumowanie.test.ts`).
 */

/** Te same dwie liczby co kafle Wydatków na stronie, w groszach (liczby całkowite). */
export interface SumyWydatkowMiesiaca {
  /** Brutto kosztów miesiąca, które wchodzą do KPiR. */
  wydatkiGr: number;
  /** VAT do odliczenia według zasad JPK_V7M, a nie VAT z dokumentów. */
  vatDoOdliczeniaGr: number;
}

export interface WydatkiPodsumowanieOdpowiedz {
  /** Bieżący miesiąc w czasie polskim, RRRR-MM. */
  miesiac: string;
  /** Obie liczby albo żadna: `blad` to polskie zdanie, dlaczego kwot nie ma (np. koszt w walucie bez kursu). */
  sumy: { ok: true; dane: SumyWydatkowMiesiaca } | { ok: false; blad: string };
}
