import { PARAMETRY_PPK, type ParametryPpk } from '@/lib/kadry/ppk/parametry';
import type { DeklaracjaPpk } from '@/lib/kadry/ppk/typy';

const PODPIS = { kto: 'Księgowa Testowa', data: '2026-11-29' };

/** Rejestr produkcyjny jest niepodpisany; w testach podpisujemy kopię. */
export const REJESTR_PPK_PODPISANY: Readonly<Record<number, ParametryPpk>> = {
  2026: { ...PARAMETRY_PPK[2026], ppk: { ...PARAMETRY_PPK[2026].ppk, sprawdzila: PODPIS } },
};

export function deklaracja(nadpisania: Partial<DeklaracjaPpk> = {}): DeklaracjaPpk {
  return {
    status: 'zapisany',
    wplatyOd: '2026-01-01',
    dataRezygnacji: null,
    dodatkowaPracownikaPb: 0,
    dodatkowaPracodawcyPb: 0,
    obnizonaPracownikaPb: null,
    ...nadpisania,
  };
}
