import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { GlobalFlag } from '@/lib/feature-flags/types';
import type { RejestrStawekPodrozy } from './stawki';
import { STAWKI_PODROZY_2026 } from './stawki';
import { odmowaPodrozy, policzPodroz, type WejscieKalkulatoraPodrozy, type WynikPodrozy } from './kalkulator';

/**
 * WŁĄCZNIK kalkulatora podróży (krok 3.8 cz. 3): flaga `podrozeSluzboweEnabled`
 * w `global_feature_flags`, bez migracji. Brak wiersza, `false` albo błąd
 * odczytu = odmowa bez kwot. Ścieżka operatora: `INSERT`/`UPDATE` wiersza
 * kluczem serwisowym, po potwierdzeniu stawek przez księgową.
 */
export const FLAGA_PODROZY = 'podrozeSluzboweEnabled' as const satisfies GlobalFlag;

/** Jedyne wejście dla akcji i tras. „Nie wiem” nie znaczy „tak”. */
export async function policzPodrozZaWylacznikiem(
  wejscie: WejscieKalkulatoraPodrozy,
  rejestr: RejestrStawekPodrozy = STAWKI_PODROZY_2026,
): Promise<WynikPodrozy> {
  let wlaczone = false;
  try {
    wlaczone = (await getGlobalFlagForExecution(FLAGA_PODROZY)) === true;
  } catch {
    wlaczone = false;
  }
  if (!wlaczone) {
    return odmowaPodrozy(
      'podroze_wylaczone',
      'Kalkulator podróży służbowych jest jeszcze wyłączony. Rozlicz podróż według regulaminu firmy albo poproś księgową.',
      'Wyłącznik podrozeSluzboweEnabled w global_feature_flags (lib/podroze/wylacznik.ts); włącza Bartosz po potwierdzeniu stawek przez księgową.',
    );
  }
  return policzPodroz(wejscie, rejestr);
}
