/**
 * Rejestr parametrów PPK (K12, I-4): jedyne miejsce z liczbami PPK. FAIL-CLOSED:
 * `brakujacePpk` zwraca powód, dla którego silnik nie liczy. Ścieżka operatora:
 * PR z plikiem roku (`lib/kadry/ppk/parametry/RRRR.ts`) albo z podpisem
 * księgowej w polu `sprawdzila`.
 */
import { PARAMETRY_PPK_2026 } from './2026';
import type { ParametryPpk } from './typy';

export type * from './typy';

export const PARAMETRY_PPK: Readonly<Record<number, ParametryPpk>> = {
  2026: PARAMETRY_PPK_2026,
};

export type PowodBrakuPpk = 'brak_roku' | 'brak_liczby' | 'niesprawdzone';

export interface BrakPpk {
  powod: PowodBrakuPpk;
  liczby?: string[];
}

export function brakujacePpk(rejestr: Readonly<Record<number, ParametryPpk>>, rok: number): BrakPpk | null {
  const parametry = rejestr[rok];
  if (!parametry) return { powod: 'brak_roku' };
  const bez = Object.entries(parametry.ppk.liczby)
    .filter(([, l]) => l.wartosc === null || !Number.isInteger(l.wartosc) || l.wartosc < 1)
    .map(([klucz]) => klucz);
  if (bez.length > 0) return { powod: 'brak_liczby', liczby: bez };
  if (parametry.ppk.sprawdzila === null) return { powod: 'niesprawdzone' };
  return null;
}
