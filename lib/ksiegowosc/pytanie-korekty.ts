/** Pytanie programu o jedną korektę, dla jej strony w przeglądarce (Z-076). Niczego nie liczy: regułę ma `korekty.ts`. */

import type { SupabaseClient } from '@supabase/supabase-js';

import { czytajFakturyRoku } from '@/lib/ksiegowosc/ewidencja-dane';
import { PIERWSZY_ROK, type PytanieOKorekte } from '@/lib/ksiegowosc/korekty';

/**
 * `null`: program o nic nie pyta; `komunikat`: nie da się teraz sprawdzić, czy pyta. Szuka w tym samym odczycie roku co księga
 * i `zapiszOdpowiedz`, tylko bez pytania NBP o kursy: kurs zmienia kwotę w złotych, a nie to, o co program pyta.
 * Brak kursu nie zatrzymuje też odczytu przy zapisie: daje brak przy fakturze w walucie (`kursy`). O korekty sprzed
 * pierwszego roku modułu nikt nie pyta. Zdanie jest ogólne, bo powód z odczytu mówi o całym roku i bywa w nim numer innej korekty.
 */
export async function czytajPytanieOKorekte(client: SupabaseClient, tenantId: string, korekta: { id: string; dataWystawienia: string }): Promise<PytanieOKorekte | { komunikat: string } | null> {
  const rok = Number(korekta.dataWystawienia.slice(0, 4));
  if (!(rok >= PIERWSZY_ROK)) return null;
  const w = await czytajFakturyRoku(client, tenantId, rok, { kurs: async () => ({ found: false, reason: 'no_table_before' }) });
  if (!w.ok) return { komunikat: `Powód widać w Księgowości, w roku ${rok}.` };
  return w.pytania.find((p): p is PytanieOKorekte => p.rodzaj === 'korekta' && p.dotyczyId === korekta.id) ?? null;
}

/** Miesiąc, z którym strona zapisuje odpowiedź: `zapiszOdpowiedz` szuka pytania tylko w jego własnych miesiącach, więc bierzemy go z nich. */
export const miesiacZapisu = (p: Pick<PytanieOKorekte, 'faktura' | 'miesiace'>): string => {
  const wystawienia = p.faktura.dataWystawienia.slice(0, 7);
  return p.miesiace.includes(wystawienia) ? wystawienia : (p.miesiace.at(-1) ?? wystawienia);
};
