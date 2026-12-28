import type { ParametryRoku } from '@/lib/ksiegowosc/parametry';

/** Stopa Funduszu Pracy z testu: 2,45 %. */
export const STOPA_FUNDUSZU_PRACY_PB = 245;

/**
 * Kopia parametrów roku ze stopą Funduszu Pracy podaną przez test (Z-023). W `lib/ksiegowosc/parametry` ma ją
 * tylko rok z zatwierdzoną regułą (2026: R-0096-v2, 2027: pusta), a testy pełnych składek mają liczyć to samo
 * w każdym roku. `null`: stopy brak.
 */
export function zeStopaFunduszuPracy<P extends ParametryRoku | null>(p: P, stopaPb: number | null = STOPA_FUNDUSZU_PRACY_PB): P {
  if (!p) return p;
  const liczby = { ...p.zus.liczby, stopaFunduszPracy: { ...p.zus.liczby.stopaFunduszPracy, wartosc: stopaPb } };
  return { ...p, zus: { ...p.zus, liczby } };
}
