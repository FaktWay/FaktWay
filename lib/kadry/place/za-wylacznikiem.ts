import { czyKadryWlaczone } from '@/lib/kadry/wylacznik';
import { odmowa } from './odmowy';
import { PARAMETRY_PLAC, type ParametryPlac } from './parametry';
import { policzPozycje } from './silnik';
import type { WejsciePlacy, WynikPozycji } from './typy';

/**
 * Jedyne wejście do listy płac dla akcji, tras i zadań (I-17). Wyłączony
 * obszar kadry albo błąd odczytu flagi to odmowa bez kwot: „nie wiem” nie
 * znaczy „tak”.
 */
export async function policzPozycjeZaWylacznikiem(
  wejscie: WejsciePlacy,
  rejestr: Readonly<Record<number, ParametryPlac>> = PARAMETRY_PLAC,
): Promise<WynikPozycji> {
  let wlaczone = false;
  try {
    wlaczone = (await czyKadryWlaczone()) === true;
  } catch {
    wlaczone = false;
  }
  if (!wlaczone) return odmowa('kadry_wylaczone');
  return policzPozycje(wejscie, rejestr);
}
