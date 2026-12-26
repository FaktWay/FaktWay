/**
 * Wydatek, którego nie ma na liście 200 najnowszych (Z-153): odczyt po id i to, co ekran pokazuje, zanim go ma.
 * Bez React Native: czyta to `tests/unit/mobile-starszy-koszt.test.ts`.
 */
import type { Koszt } from '../../dane-przykladowe';
import type { BladApi } from '../api/bledy';
import type { Wynik } from '../api/rdzen';

type BezKosztu =
  /** W tej firmie nie ma takiego wydatku albo klient nie ma do niego dostępu. */
  | { rodzaj: 'brak' }
  /** Klient wybrał inną firmę, niż miał przy otwarciu ekranu. */
  | { rodzaj: 'inna-firma' }
  /** Nie wiadomo, czy wydatek jest: odczyt się nie udał i można go ponowić. */
  | { rodzaj: 'blad'; zdanie: string; bezSieci: boolean };

export type Doczytany = { rodzaj: 'koszt'; koszt: Koszt } | BezKosztu;
export type WidokKosztu = Doczytany | { rodzaj: 'ladowanie' };

/** Id wydatku w bazie; o inny tekst (stary link, `NOWY_WYDATEK`) nie ma co pytać, baza odrzuciłaby go błędem. */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Jeden odczyt w firmie ekranu. Odpowiedź, która wróci po zmianie firmy, nie daje wydatku poprzedniej. */
export async function doczytajWydatek(
  id: string,
  firmaEkranu: string,
  z: {
    pobierz: (firma: string, id: string) => Promise<Wynik<Koszt | null>>;
    firmaTeraz: () => string | null | undefined;
    /** Reakcje konta: koniec sesji, kod 2FA, utrata firmy. */
    poBledzie: (b: BladApi) => void;
  },
): Promise<Doczytany> {
  if (z.firmaTeraz() !== firmaEkranu) return { rodzaj: 'inna-firma' };
  if (!UUID.test(id)) return { rodzaj: 'brak' };
  const w = await z.pobierz(firmaEkranu, id);
  if (z.firmaTeraz() !== firmaEkranu) return { rodzaj: 'inna-firma' };
  if (w.ok) return w.dane ? { rodzaj: 'koszt', koszt: w.dane } : { rodzaj: 'brak' };
  z.poBledzie(w.blad);
  return { rodzaj: 'blad', zdanie: w.blad.komunikat, bezSieci: w.blad.rodzaj === 'polaczenie' };
}

/**
 * Co pokazać: wydatek z listy, potem doczytany. Nieudany odczyt nie zabiera wydatku, który ekran już miał (`ostatni`),
 * np. gdy po zmianie daty wypadł z listy, a klient ma otwarty formularz.
 */
export function widokKosztu(z: { naLiscie?: Koszt; doczytany?: Doczytany; ostatni?: Koszt }): WidokKosztu {
  if (z.naLiscie) return { rodzaj: 'koszt', koszt: z.naLiscie };
  if (z.doczytany && z.doczytany.rodzaj !== 'blad') return z.doczytany;
  if (z.ostatni) return { rodzaj: 'koszt', koszt: z.ostatni };
  return z.doczytany ?? { rodzaj: 'ladowanie' };
}

export function zdanieBezKosztu(w: BezKosztu): { tytul: string; opis: string } {
  switch (w.rodzaj) {
    case 'brak':
      return { tytul: 'Nie ma takiego wydatku', opis: 'Mógł zostać usunięty na komputerze albo nie masz już do niego dostępu.' };
    case 'inna-firma':
      return { tytul: 'Ten wydatek jest w innej firmie', opis: 'Po otwarciu wydatku wybrano inną firmę. Zmienisz ją w zakładce Więcej.' };
    case 'blad':
      return { tytul: 'Nie udało się wczytać wydatku', opis: w.zdanie };
  }
}
