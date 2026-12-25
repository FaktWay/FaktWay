/** Pytanie programu o jedną korektę, dla jej strony w przeglądarce (Z-076). Niczego nie liczy: regułę ma `korekty.ts`. */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { PytanieOKorekte } from '@/lib/ksiegowosc/korekty';

type CzytajPytanie = (client: SupabaseClient, tenantId: string, korekta: { id: string; dataWystawienia: string }) => Promise<PytanieOKorekte | { komunikat: string } | null>;

/**
 * `null`: program o nic nie pyta; `komunikat`: pytań nie da się teraz odczytać.
 * Ewidencja i KPiR nie pytają jeszcze o korekty, więc nie ma czego szukać i strona nie czyta całego roku. Odczyt dojdzie
 * w części, która podłącza regułę do ksiąg i VAT. Do tego czasu `zapiszOdpowiedz` też odmawia (nie ma takiego pytania).
 */
export const czytajPytanieOKorekte: CzytajPytanie = async () => null;

/** Miesiąc, z którym strona zapisuje odpowiedź: `zapiszOdpowiedz` szuka pytania tylko w jego własnych miesiącach, więc bierzemy go z nich. */
export const miesiacZapisu = (p: Pick<PytanieOKorekte, 'faktura' | 'miesiace'>): string => {
  const wystawienia = p.faktura.dataWystawienia.slice(0, 7);
  return p.miesiace.includes(wystawienia) ? wystawienia : (p.miesiace.at(-1) ?? wystawienia);
};
