import { PARAMETRY_KADR, type ParametryKadr } from '@/lib/kadry/parametry';
import { czyKadryWlaczone } from '@/lib/kadry/wylacznik';
import { odmowa } from './odmowy';
import { policzRachunek } from './silnik';
import type { WejscieRachunku, WynikRachunku } from './typy';

/**
 * Jedyne wejście do rachunku dla akcji, tras i zadań (I-17). Wyłączony obszar
 * kadry albo błąd odczytu flagi to odmowa bez kwot: „nie wiem” nie znaczy „tak”.
 */
export async function policzRachunekZaWylacznikiem(
  wejscie: WejscieRachunku,
  rejestr: Readonly<Record<number, ParametryKadr>> = PARAMETRY_KADR,
): Promise<WynikRachunku> {
  let wlaczone = false;
  try {
    wlaczone = (await czyKadryWlaczone()) === true;
  } catch {
    wlaczone = false;
  }
  if (!wlaczone) return odmowa('kadry_wylaczone');
  return policzRachunek(wejscie, rejestr);
}
