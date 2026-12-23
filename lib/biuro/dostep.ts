/**
 * Dostęp do panelu biura (Z-019): flaga `biuroEnabled` i praca w biurze.
 *
 * Biura zalogowanego oddaje `moje_biura()` (00243), to samo źródło co polityki
 * RLS. Właściciel firmy klienta dostaje pustą listę, więc panelu nie widzi.
 */

import { cache } from 'react';
import { notFound } from 'next/navigation';

import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { getGlobalFlag } from '@/lib/feature-flags/global-flags';
import { createClient } from '@/lib/supabase/server';

/**
 * Raz na żądanie: ramka, strona i menu dzielą jeden odczyt. Błąd `moje_biura`
 * rzuca. Awaria odczytu flagi zamyka panel, jak przy każdej fladze globalnej.
 */
export const maDostepDoBiura = cache(async (): Promise<boolean> => {
  if (!(await getGlobalFlag('biuroEnabled'))) return false;
  const client = (await createClient()) as unknown as KlientRpc;
  const { data, error } = await client.rpc('moje_biura', {});
  if (error || !Array.isArray(data)) {
    console.error('[biuro] dostęp:', error?.message ?? 'odpowiedź funkcji nie jest listą');
    throw new Error('Nie udało się sprawdzić dostępu do panelu biura');
  }
  return data.length > 0;
});

/**
 * Woła ją ramka i KAŻDA strona `/biuro`: przy przejściu między zakładkami
 * ramka się nie renderuje, więc sama nie wystarcza.
 */
export async function wymagajDostepuDoBiura(): Promise<void> {
  if (!(await maDostepDoBiura())) notFound();
}

/** Do menu: awaria sprawdzenia chowa link, a nie psuje całego paska. */
export async function pokazPanelBiura(): Promise<boolean> {
  try {
    return await maDostepDoBiura();
  } catch {
    return false;
  }
}
