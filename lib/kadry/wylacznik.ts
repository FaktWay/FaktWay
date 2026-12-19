import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { GlobalFlag } from '@/lib/feature-flags/types';

/**
 * Wyłącznik modułu kadr i płac (plan kadr i płac, krok K1, sekcja 7).
 * WŁĄCZNIK, nie hamulec: flaga `kadryEnabled` w `global_feature_flags`.
 * Brak wiersza, `false` albo zły typ znaczą, że moduł jest zamknięty (strony
 * dają 404, akcje i zadania odmawiają). Migracji nie ma: wiersz zakłada
 * operator dopiero po odhaczeniu warunków B1-B5 (sekcja 7 planu), do tego
 * czasu brak wiersza wystarcza. Odczyt wprost z bazy, bez pamięci podręcznej,
 * więc włączenie i wyłączenie działa od następnej akcji.
 *
 * Ścieżka operatora: `INSERT`/`UPDATE` wiersza `kadryEnabled` w
 * `global_feature_flags` kluczem serwisowym; wyłączenie to `enabled = false`.
 * Każde wejście do modułu (strona, akcja, zadanie, API) zaczyna od tego pytania.
 */
export const FLAGA_KADR = 'kadryEnabled' as const satisfies GlobalFlag;

/** Odczyt rozstrzygający dla akcji i zadań. Błąd odczytu rzuca: „nie wiem” to nie „tak”. */
export async function czyKadryWlaczone(): Promise<boolean> {
  return getGlobalFlagForExecution(FLAGA_KADR);
}

/** Dla ekranów: czy pokazać stronę albo wejście. Błąd odczytu = nie. */
export async function kadryDostepne(): Promise<boolean> {
  try {
    return await czyKadryWlaczone();
  } catch {
    return false;
  }
}
