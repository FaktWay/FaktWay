/**
 * Wyłącznik podpowiedzi produktów z katalogu w proformie, zaliczce i korekcie
 * (plan kompletnej aplikacji, krok 2.6). WŁĄCZNIK, nie hamulec: flaga
 * `catalogHintsDocumentsEnabled` w `global_feature_flags` (jak `grossPricesEnabled`,
 * bez migracji). Brak wiersza, `false`, zły typ albo błąd odczytu znaczą, że
 * formularze tych dokumentów mają zwykłe pola, bez podpowiedzi. Zwykła faktura
 * VAT ma podpowiedź od części 2a i wyłącznika nie czyta.
 */

import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';

import { FLAGA_PODPOWIEDZI_DOKUMENTOW } from './podpowiedz-dokumenty';

/** Dla ekranów: czy pokazać podpowiedź katalogu. Błąd odczytu = nie („nie wiem” to nie „tak”). */
export async function podpowiedziDokumentowDostepne(): Promise<boolean> {
  try {
    return await getGlobalFlagForExecution(FLAGA_PODPOWIEDZI_DOKUMENTOW);
  } catch {
    return false;
  }
}
