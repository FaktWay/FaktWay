import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { GlobalFlag } from '@/lib/feature-flags/types';

/**
 * Wyłącznik skrzynki mailowej na koszty (krok 3.8, część 2). WŁĄCZNIK: flaga
 * `expenseMailboxEnabled` w `global_feature_flags`, bez wiersza z migracji.
 * Brak wiersza, `false` albo błąd odczytu znaczą, że trasa wejścia odmawia
 * `disabled` i niczego nie zapisuje. Odczyt wprost z bazy, bez pamięci
 * podręcznej, więc włączenie i wyłączenie działa od następnej wiadomości.
 */
export const FLAGA_SKRZYNKI_KOSZTOW = 'expenseMailboxEnabled' as const satisfies GlobalFlag;

export async function czySkrzynkaKosztowWlaczona(): Promise<boolean> {
  return getGlobalFlagForExecution(FLAGA_SKRZYNKI_KOSZTOW);
}
