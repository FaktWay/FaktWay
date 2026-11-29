/**
 * Rejestr parametrów listy płac (K10, I-4): jedyne miejsce z liczbami dla
 * listy płac z umowy o pracę. FAIL-CLOSED: `brakujacePlace` zwraca powód, dla
 * którego silnik nie liczy. Ścieżka operatora: PR z plikiem roku
 * (`lib/kadry/place/parametry/RRRR.ts`) albo z podpisem księgowej w `sprawdzila`.
 */
import { PARAMETRY_PLAC_2026 } from './2026';
import type { NazwaSekcjiPlac, ParametryPlac } from './typy';

export type * from './typy';

export const PARAMETRY_PLAC: Readonly<Record<number, ParametryPlac>> = {
  2026: PARAMETRY_PLAC_2026,
};

const SEKCJE_LISTY: readonly NazwaSekcjiPlac[] = ['placa', 'skladki', 'podatek'];

export type PowodBrakuPlac = 'brak_roku' | 'brak_liczby' | 'niesprawdzone' | 'potracenia_brak_liczby' | 'potracenia_niesprawdzone';

export interface BrakPlac {
  powod: PowodBrakuPlac;
  sekcja?: NazwaSekcjiPlac;
  liczby?: string[];
}

function sekcjaMaBraki(parametry: ParametryPlac, sekcja: NazwaSekcjiPlac): { liczby: string[]; podpisana: boolean } {
  const { liczby, sprawdzila } = parametry[sekcja] as { liczby: Readonly<Record<string, { wartosc: number | null }>>; sprawdzila: unknown };
  const bez = Object.entries(liczby)
    .filter(([, l]) => l.wartosc === null || !Number.isInteger(l.wartosc) || l.wartosc < 0)
    .map(([klucz]) => klucz);
  return { liczby: bez, podpisana: sprawdzila !== null };
}

/** Pierwszy brak blokujący liczenie albo `null`. Sekcja potrąceń liczy się tylko, gdy lista ma potrącenia. */
export function brakujacePlace(rejestr: Readonly<Record<number, ParametryPlac>>, rok: number, zPotraceniami: boolean): BrakPlac | null {
  const parametry = rejestr[rok];
  if (!parametry) return { powod: 'brak_roku' };
  for (const sekcja of SEKCJE_LISTY) {
    const s = sekcjaMaBraki(parametry, sekcja);
    if (s.liczby.length > 0) return { powod: 'brak_liczby', sekcja, liczby: s.liczby };
    if (!s.podpisana) return { powod: 'niesprawdzone', sekcja };
  }
  if (zPotraceniami) {
    const s = sekcjaMaBraki(parametry, 'potracenia');
    if (s.liczby.length > 0) return { powod: 'potracenia_brak_liczby', sekcja: 'potracenia', liczby: s.liczby };
    if (!s.podpisana) return { powod: 'potracenia_niesprawdzone', sekcja: 'potracenia' };
  }
  return null;
}
