/**
 * Rejestr parametrów płacowych (K3, I-4): jedyne miejsce z liczbami dla
 * rachunku do umowy zlecenia i o dzieło. FAIL-CLOSED: `brakujaceKadry` zwraca
 * powód, dla którego silnik nie liczy. Ścieżka operatora: PR z plikiem roku
 * (`lib/kadry/parametry/RRRR.ts`) albo z podpisem księgowej w `sprawdzila`.
 */
import { PARAMETRY_KADR_2026 } from './2026';
import type { NazwaSekcjiKadr, ParametryKadr } from './typy';

export type * from './typy';

export const PARAMETRY_KADR: Readonly<Record<number, ParametryKadr>> = {
  2026: PARAMETRY_KADR_2026,
};

export const SEKCJE_KADR: readonly NazwaSekcjiKadr[] = ['placa', 'skladki', 'podatek'];

export type PowodBrakuKadr = 'brak_roku' | 'brak_liczby' | 'niesprawdzone';

export interface BrakKadr {
  powod: PowodBrakuKadr;
  sekcja?: NazwaSekcjiKadr;
  liczby?: string[];
}

/** Pierwszy brak blokujący liczenie roku albo `null`, gdy parametry są kompletne i potwierdzone. */
export function brakujaceKadry(rejestr: Readonly<Record<number, ParametryKadr>>, rok: number): BrakKadr | null {
  const parametry = rejestr[rok];
  if (!parametry) return { powod: 'brak_roku' };
  for (const sekcja of SEKCJE_KADR) {
    const { liczby, sprawdzila } = parametry[sekcja];
    const bez = Object.entries(liczby)
      .filter(([, l]) => l.wartosc === null || !Number.isInteger(l.wartosc) || l.wartosc < 0)
      .map(([klucz]) => klucz);
    if (bez.length > 0) return { powod: 'brak_liczby', sekcja, liczby: bez };
    if (sprawdzila === null) return { powod: 'niesprawdzone', sekcja };
  }
  return null;
}
