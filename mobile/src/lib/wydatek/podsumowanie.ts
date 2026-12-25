/**
 * Dwie liczby miesiąca nad listą Kosztów (Z-143): wydatki i VAT do odliczenia z
 * `GET /wydatki/podsumowanie`. Telefon ich nie liczy: ma najwyżej 200 kosztów i nie zna zasad
 * odliczania. Bez React Native: czyta go `tests/unit/mobile-wydatki-podsumowanie.test.ts`.
 */
import { bezDlugichMyslnikow, KOMUNIKATY } from '../api/bledy';
import type { WydatkiPodsumowanieOdpowiedz } from '../api/kontrakt-wydatki-podsumowanie';

export const SCIEZKA_PODSUMOWANIA = 'wydatki/podsumowanie';

export const BRAK_KWOTY = 'Brak kwoty';

/** `miesiac` (RRRR-MM) nazywa podpis „wydatki w grudniu”: z odpowiedzi, a bez niej z dzisiejszego dnia. */
export type SumyMiesiaca = { miesiac: string } & (
  | { rodzaj: 'ladowanie' }
  | { rodzaj: 'kwoty'; wydatkiGr: number; vatDoOdliczeniaGr: number }
  /** W miejscu obu liczb „Brak kwoty”; `ponow`: nie doszła odpowiedź, więc drugie pytanie ma sens. */
  | { rodzaj: 'brak'; zdanie: string; ponow: boolean }
);

const zKropka = (zdanie: string) => (/[.!?]$/.test(zdanie) ? zdanie : `${zdanie}.`);

/**
 * Po nieudanym pytaniu i bez sieci kwot nie ma, nawet gdy poprzednie są w pamięci: koszty mogły się
 * od tego czasu zmienić, a nad listą nie widać, z kiedy są sumy.
 */
export function sumyMiesiaca(
  odczyt: { stan: 'ladowanie' | 'gotowe' | 'blad'; dane?: WydatkiPodsumowanieOdpowiedz; blad?: string },
  konto: { dzis: string; maFirme: boolean; stan: 'ladowanie' | 'gotowe' | 'blad'; blad?: string; bezSieci: boolean },
): SumyMiesiaca {
  const miesiac = odczyt.dane?.miesiac ?? konto.dzis.slice(0, 7);
  const brak = (zdanie: string, ponow: boolean): SumyMiesiaca => ({ miesiac, rodzaj: 'brak', zdanie: zKropka(bezDlugichMyslnikow(zdanie)), ponow });
  // Bez drugiego „Spróbuj ponownie”: ma je już zdanie o braku internetu pod kartą.
  if (konto.bezSieci) return brak(KOMUNIKATY.polaczenie, false);
  if (!konto.maFirme) {
    // Bez firmy nie ma o co pytać: konto się wczytuje, nie wczytało się albo nie ma żadnej firmy.
    if (konto.stan === 'ladowanie') return { miesiac, rodzaj: 'ladowanie' };
    return konto.stan === 'blad' ? brak(konto.blad ?? KOMUNIKATY.serwer, true) : brak('Wydatki policzymy, gdy konto będzie miało firmę', false);
  }
  if (odczyt.blad) return brak(odczyt.blad, true);
  if (!odczyt.dane) return { miesiac, rodzaj: 'ladowanie' };
  const { sumy } = odczyt.dane;
  return sumy.ok ? { miesiac, rodzaj: 'kwoty', ...sumy.dane } : brak(sumy.blad, false);
}
