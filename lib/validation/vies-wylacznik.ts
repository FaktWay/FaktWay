/**
 * Wyłącznik sprawdzania numeru VAT-UE w VIES w formularzu faktury (krok 2.3,
 * PR3a). WŁĄCZNIK, nie hamulec: flaga `viesFormEnabled` w
 * `global_feature_flags`, bez migracji. Brak wiersza, `false`, zły typ albo błąd
 * odczytu znaczą „wyłączone”. Decyzja agenta zamiast księgowej (do
 * potwierdzenia przed włączeniem u klientów): treść komunikatów o stawce 0 %
 * WDT. Odczyt wprost z bazy, bez pamięci podręcznej.
 */

import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { GlobalFlag } from '@/lib/feature-flags/types';

export const FLAGA_VIES_FORMULARZA = 'viesFormEnabled' as const satisfies GlobalFlag;

export const VIES_FORMULARZA_WYLACZONE =
  'Sprawdzanie numeru VAT-UE w VIES nie jest jeszcze dostępne w FaktWay. Numer możesz sprawdzić samodzielnie w serwisie VIES Komisji Europejskiej.';

/** Odczyt rozstrzygający. Błąd odczytu albo zły typ rzuca: „nie wiem” to nie „tak”. */
export async function czyViesFormularzaWlaczony(): Promise<boolean> {
  return getGlobalFlagForExecution(FLAGA_VIES_FORMULARZA);
}

/** Dla ekranów: czy pokazać przycisk. Błąd odczytu = nie. */
export async function viesFormularzaDostepny(): Promise<boolean> {
  try {
    return await czyViesFormularzaWlaczony();
  } catch {
    return false;
  }
}
