import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { GlobalFlag } from '@/lib/feature-flags/types';

/**
 * Wyłącznik noty odsetkowej (krok 2.9; D37 ma wysoką pewność co do stawek,
 * ale ujęcie przychodu w KPiR to decyzja agenta do potwierdzenia przez
 * księgową). WŁĄCZNIK, nie hamulec: flaga `interestNotesEnabled` w
 * `global_feature_flags` (wiersz wyłączony z migracji 00234). Brak wiersza,
 * `false` albo zły typ znaczą, że FaktWay nie wystawia not odsetkowych.
 * Odczyt wprost z bazy, bez pamięci podręcznej.
 */
export const FLAGA_NOTY_ODSETKOWEJ = 'interestNotesEnabled' as const satisfies GlobalFlag;

/** Odczyt rozstrzygający dla akcji. Błąd odczytu rzuca: „nie wiem” to nie „tak”. */
export async function notaOdsetkowaWlaczona(): Promise<boolean> {
  return getGlobalFlagForExecution(FLAGA_NOTY_ODSETKOWEJ);
}

/** Dla ekranów: czy pokazać przycisk. Błąd odczytu = nie. */
export async function notaOdsetkowaDostepna(): Promise<boolean> {
  try {
    return await notaOdsetkowaWlaczona();
  } catch {
    return false;
  }
}
