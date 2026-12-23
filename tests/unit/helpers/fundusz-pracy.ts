import type { ParametryRoku } from '@/lib/ksiegowosc/parametry';

/** Stopa Funduszu Pracy z testu: 2,45 %. */
export const STOPA_FUNDUSZU_PRACY_PB = 245;

/**
 * Kopia parametrów roku ze stopą Funduszu Pracy podaną przez test (Z-023). Składka na Fundusz Pracy nie ma
 * zatwierdzonej reguły, więc jej stopa w `lib/ksiegowosc/parametry` może być pusta, a testy pełnych składek
 * mają wtedy liczyć to samo. `null`: stopy brak.
 */
export function zeStopaFunduszuPracy<P extends ParametryRoku | null>(p: P, stopaPb: number | null = STOPA_FUNDUSZU_PRACY_PB): P {
  if (!p) return p;
  const liczby = { ...p.zus.liczby, stopaFunduszPracy: { ...p.zus.liczby.stopaFunduszPracy, wartosc: stopaPb } };
  return { ...p, zus: { ...p.zus, liczby } };
}
