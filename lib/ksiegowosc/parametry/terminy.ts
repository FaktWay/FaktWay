import { liczba } from './liczba';
import type { Terminy } from './typy';

/**
 * Dni miesiąca terminów, posortowane rosnąco po dacie obowiązywania.
 *
 * Termin przypada zawsze w miesiącu po okresie; przesunięcie z soboty,
 * niedzieli i święta robi `lib/ksiegowosc/kalendarz.ts`. Przed pierwszym
 * wierszem nie zgadujemy (`terminyNa` zwraca `null`).
 */
export const TERMINY: readonly Terminy[] = [
  {
    od: '2026-01-01',
    liczby: {
      ryczalt: liczba(20, 'dzien', 'art. 21 ust. 1 ustawy o zryczałtowanym podatku dochodowym', 'wysoka', {
        odczyt: '2026-12-23',
        uwagi:
          'Także za grudzień, nie w terminie zeznania. Art. 21 ust. 1 (t.j. Dz.U. 2025 poz. 843): ' +
          '„w terminie do dnia 20 następnego miesiąca, a za miesiąc grudzień – w terminie do dnia 20 stycznia następnego roku podatkowego”.',
      }),
      zaliczkaPit: liczba(20, 'dzien', 'art. 44 ust. 6 ustawy o podatku dochodowym od osób fizycznych', 'wysoka', {
        odczyt: '2026-11-04',
      }),
      zus: liczba(20, 'dzien', 'art. 47 ust. 1 pkt 4 i ust. 2 ustawy o systemie ubezpieczeń społecznych', 'wysoka', {
        odczyt: '2026-12-23',
        uwagi:
          'Art. 47 ust. 1 pkt 4 (t.j. Dz.U. 2026 poz. 1474): „do 20 dnia następnego miesiąca – dla pozostałych płatników składek”. ' +
          'Dotyczy każdej osoby fizycznej prowadzącej firmę; 15. dzień jest dla płatników z osobowością prawną (pkt 3). ' +
          'Składka zdrowotna, Fundusz Pracy i Fundusz Solidarnościowy: ten sam termin, art. 47 ust. 14.',
      }),
      vatJpk: liczba(
        25,
        'dzien',
        'art. 99 ust. 1 i art. 109 ust. 3b (JPK_V7M) oraz art. 103 ust. 1 (zapłata) ustawy o VAT',
        'wysoka',
        {
          odczyt: '2026-12-23',
          uwagi:
            'T.j. Dz.U. 2026 poz. 1263. Art. 99 ust. 1: „deklaracje podatkowe za okresy miesięczne w terminie do 25. dnia ' +
            'miesiąca następującego po każdym kolejnym miesiącu”. Art. 103 ust. 1: „do obliczania i wpłacania podatku za okresy ' +
            'miesięczne w terminie do 25. dnia miesiąca następującego po miesiącu, w którym powstał obowiązek podatkowy”.',
        },
      ),
    },
    // Dwa klucze: regułę zatwierdziły dwie niezależne sesje księgowej AI (repo FaktWay/ksiegowa).
    // Numery, wersje i skróty reguł stoją w filtr/wzorce/manifest.json, a ich zgodność z rejestrem
    // sprawdza na PR kontrola „Wpis księgowej AI” (docs/runbooks/wpis-ksiegowej.md).
    // Kolejność dat: reguły zatwierdzone 22 grudnia, przepisy odczytane ponownie przy wpisie 23 grudnia.
    sprawdzila: { kto: 'księgowa AI, dwa klucze, R-0007-v3 i R-0020-v3', data: '2026-12-22' },
  },
];
