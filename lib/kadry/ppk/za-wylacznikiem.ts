import { czyKadryWlaczone } from '@/lib/kadry/wylacznik';
import { PARAMETRY_PLAC, type ParametryPlac } from '@/lib/kadry/place/parametry';
import type { WejsciePlacy } from '@/lib/kadry/place/typy';
import { odmowaPpk } from './odmowy';
import { PARAMETRY_PPK, type ParametryPpk } from './parametry';
import { policzListeZPpk } from './silnik';
import type { DeklaracjaPpk, WynikListyZPpk } from './typy';

/**
 * Jedyne wejście do PPK dla akcji, tras i zadań (I-17). Wyłączony obszar kadry
 * albo błąd odczytu flagi to odmowa bez kwot: „nie wiem” nie znaczy „tak”.
 */
export async function policzListeZPpkZaWylacznikiem(
  wejscie: WejsciePlacy,
  deklaracja: DeklaracjaPpk,
  rejestrPlac: Readonly<Record<number, ParametryPlac>> = PARAMETRY_PLAC,
  rejestrPpk: Readonly<Record<number, ParametryPpk>> = PARAMETRY_PPK,
): Promise<WynikListyZPpk> {
  let wlaczone = false;
  try {
    wlaczone = (await czyKadryWlaczone()) === true;
  } catch {
    wlaczone = false;
  }
  if (!wlaczone) return odmowaPpk('kadry_wylaczone');
  return policzListeZPpk(wejscie, deklaracja, rejestrPlac, rejestrPpk);
}
