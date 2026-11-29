import { PARAMETRY_KADR } from '@/lib/kadry/parametry';
import { policzRachunek } from '@/lib/kadry/rachunek/silnik';
import type { Rachunek, WejscieRachunku } from '@/lib/kadry/rachunek/typy';
import { PARAMETRY_ZUS, type ParametryZus } from '@/lib/kadry/zus/parametry';
import type { RachunekZatwierdzony } from '@/lib/kadry/zus/deklaracja';

import { REJESTR_PODPISANY, wejscie } from './pomocnicze';

const PODPIS = { kto: 'Księgowa Testowa', data: '2026-11-29' };

/**
 * Rejestr ZUS z podpisami i danymi schematu WYŁĄCZNIE do testów: ten sam obiekt
 * produkcyjny, tylko z wypełnionym schematem i podpisami (jak `podpisz` dla K3).
 * Wartości schematu poniżej są atrapami testowymi, nie schematem ZUS.
 */
export const ZUS_PODPISANY: Readonly<Record<number, ParametryZus>> = {
  2026: {
    ...PARAMETRY_ZUS[2026],
    platnik: { ...PARAMETRY_ZUS[2026].platnik, sprawdzila: PODPIS },
    kedu: {
      przestrzenNazw: 'urn:faktway:test:kedu',
      wersjaSchematu: 'test-1',
      kodTytuluZlecenieJedyny: 'KOD-TEST',
      sprawdzila: PODPIS,
    },
  },
};

export const KADRY_PODPISANE = REJESTR_PODPISANY;
export { PARAMETRY_KADR };

export function rachunekZlecenia(n: Partial<WejscieRachunku> = {}): Rachunek {
  const w = policzRachunek(wejscie(n), REJESTR_PODPISANY);
  if (!w.ok) throw new Error(`atrapa: ${w.odmowa.powod}`);
  return w.rachunek;
}

let licznik = 0;
export function zatwierdzony(
  osobaId: string,
  n: Partial<WejscieRachunku> = {},
  dodatkowo: Partial<RachunekZatwierdzony> = {},
): RachunekZatwierdzony {
  licznik += 1;
  const w = wejscie(n);
  const wynik = rachunekZlecenia(n);
  return {
    rachunekId: `r-${licznik}`,
    osobaId,
    korygujeId: null,
    dataPrzychodu: wynik.dataPrzychodu,
    typUmowy: w.typUmowy,
    tytul: w.tytul,
    wynik,
    ...dodatkowo,
  };
}
