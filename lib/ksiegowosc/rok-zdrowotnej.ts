import { rokSkladkowyZdrowotnej } from '@/lib/ksiegowosc/parametry';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';

/**
 * Rok, z którego są kwoty składki zdrowotnej za miesiąc RRRR-MM (Z-021).
 * Skala i liniowy: rok składkowy od lutego do stycznia, więc styczeń należy do
 * roku poprzedniego. Ryczałt: rok kalendarzowy, więc styczeń ma kwoty nowego
 * roku (art. 81 ust. 2e-2f ustawy o świadczeniach opieki zdrowotnej).
 */
export function rokZdrowotnej(miesiac: string, forma: WersjaProfilu['forma']): number {
  const rokSkladkowy = rokSkladkowyZdrowotnej(miesiac);
  return forma === 'ryczalt' ? Number(miesiac.slice(0, 4)) : rokSkladkowy;
}
