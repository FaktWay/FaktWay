'use server';

import { z } from 'zod';

import { maDostepDoBiura } from '@/lib/biuro/dostep';
import { czytajOdpowiedziKlienta, type OdpowiedziKlienta } from '@/lib/biuro/odpowiedzi';
import { miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { ActionAuthError, requireVerifiedUser } from '@/lib/supabase/auth-context';

const wejscieSchema = z.object({
  tenantId: z.uuid(),
  /** `RRRR-MM`; przyszły albo zły miesiąc to odmowa, nie miesiąc domyślny. */
  miesiac: z.string().refine((m) => miesiacBiura(m) === m),
});

/** `koniec`: odmowa, której następne pytanie nie zmieni; bez niego to chwilowa awaria. */
export type WynikPytaniaOOdpowiedzi = { success: true; dane: OdpowiedziKlienta } | { success: false; koniec: boolean };

/** Odczyt sekcji „Odpowiedzi klienta” dla otwartej strony (Z-034). Niczego nie zapisuje. */
export async function odpowiedziKlientaAction(wejscie: z.input<typeof wejscieSchema>): Promise<WynikPytaniaOOdpowiedzi> {
  const dane = wejscieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, koniec: true };
  try {
    await requireVerifiedUser();
    if (!(await maDostepDoBiura())) return { success: false, koniec: true };
    const wynik = await czytajOdpowiedziKlienta(dane.data.tenantId, dane.data.miesiac);
    return wynik.ok ? { success: true, dane: wynik.dane } : { success: false, koniec: wynik.powod === 'brak_dostepu' };
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, koniec: true };
    console.error('[biuro] odpowiedzi klienta, odpytanie:', e instanceof Error ? e.message : e);
    return { success: false, koniec: false };
  }
}
