import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { GlobalFlag } from '@/lib/feature-flags/types';

/**
 * Wyłącznik kompensaty (krok 2.9, PR3). WŁĄCZNIK, nie hamulec: bez migracji
 * wiersza, więc brak wiersza, `false`, zły typ albo błąd odczytu znaczą, że
 * FaktWay nie oferuje kompensaty. Treść i ujęcie w księgach to decyzja
 * agenta do potwierdzenia przez księgową i prawnika (`UJECIE_KOMPENSATY`).
 */
export const FLAGA_KOMPENSATY = 'offsetStatementsEnabled' as const satisfies GlobalFlag;

/** Odczyt rozstrzygający dla akcji. Błąd odczytu rzuca: „nie wiem” to nie „tak”. */
export async function kompensataWlaczona(): Promise<boolean> {
  return getGlobalFlagForExecution(FLAGA_KOMPENSATY);
}

/** Dla ekranów: czy pokazać przycisk. Błąd odczytu = nie. */
export async function kompensataDostepna(): Promise<boolean> {
  try {
    return await kompensataWlaczona();
  } catch {
    return false;
  }
}
