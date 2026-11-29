import { liczba } from '@/lib/ksiegowosc/parametry/liczba';
import type { ParametryPpk } from './typy';

/**
 * Parametry PPK 2026 (K12). Sekcja `sprawdzila: null`: żadna kwota dla klienta,
 * dopóki księgowa kadrowa jej nie potwierdzi (plan kadr, brama B4). Wszystkie
 * wpisy „z pamięci, do potwierdzenia” (decyzja agenta zamiast księgowej, opis PR K12).
 */
const ODCZYT = { odczyt: '2026-11-29' } as const;
const USTAWA = 'ustawa o pracowniczych planach kapitałowych';

export const PARAMETRY_PPK_2026: ParametryPpk = {
  rok: 2026,
  ppk: {
    liczby: {
      wplataPodstawowaPracodawcy: liczba(150, 'pb', `${USTAWA}, art. 26 ust. 1 (wpłata podstawowa pracodawcy); z pamięci, do potwierdzenia`, 'srednia', ODCZYT),
      wplataPodstawowaPracownika: liczba(200, 'pb', `${USTAWA}, art. 27 ust. 1 (wpłata podstawowa uczestnika); z pamięci, do potwierdzenia`, 'srednia', ODCZYT),
      wplataDodatkowaPracodawcyMax: liczba(250, 'pb', `${USTAWA}, art. 26 ust. 2 (wpłata dodatkowa pracodawcy, razem z podstawową do czterech procent); z pamięci, do potwierdzenia`, 'srednia', ODCZYT),
      wplataDodatkowaPracownikaMax: liczba(200, 'pb', `${USTAWA}, art. 27 ust. 2 (wpłata dodatkowa uczestnika, razem z podstawową do czterech procent); z pamięci, do potwierdzenia`, 'srednia', ODCZYT),
      wplataObnizonaPracownikaMin: liczba(50, 'pb', `${USTAWA}, art. 27 ust. 3 (obniżona wpłata podstawowa uczestnika); z pamięci, do potwierdzenia`, 'srednia', {
        ...ODCZYT,
        uwagi: 'Dolna granica obniżonej wpłaty podstawowej pracownika.',
      }),
      progObnizeniaWPlacieMinimalnej: liczba(12_000, 'pb', `${USTAWA}, art. 27 ust. 3 (obniżenie, gdy miesięczny przychód nie przekracza stu dwudziestu procent minimalnego wynagrodzenia); z pamięci, do potwierdzenia`, 'srednia', {
        ...ODCZYT,
        uwagi: 'Próg jako wielokrotność płacy minimalnej z rejestru listy płac. Ustawa liczy przychód ze wszystkich źródeł, silnik zna tylko ten z listy, więc obniżoną wpłatę przyjmuje wyłącznie z deklaracji pracownika.',
      }),
      terminPrzelewuDzien: liczba(15, 'dzien', `${USTAWA}, art. 37 ust. 1 (przelew wpłat do instytucji finansowej do piętnastego dnia miesiąca następującego po miesiącu wypłaty wynagrodzenia); z pamięci, do potwierdzenia`, 'srednia', {
        ...ODCZYT,
        uwagi: 'Dzień wolny przesuwa termin na następny dzień roboczy.',
      }),
    },
    sprawdzila: null,
  },
};
