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

import type { BiuroRow } from './db-types';
import { PANEL_BIURA } from './nawigacja';

type KlientSesji = Awaited<ReturnType<typeof createClient>>;

async function pracujeWBiurze(klient: KlientSesji): Promise<boolean> {
  const { data, error } = await (klient as unknown as KlientRpc).rpc('moje_biura', {});
  if (error || !Array.isArray(data)) {
    console.error('[biuro] dostęp:', error?.message ?? 'odpowiedź funkcji nie jest listą');
    throw new Error('Nie udało się sprawdzić dostępu do panelu biura');
  }
  return data.length > 0;
}

/** Flaga i praca w biurze dla podanego klienta sesji (proxy, logowanie). Błąd `moje_biura` rzuca. */
export async function dostepDoBiura(klient: KlientSesji): Promise<boolean> {
  return (await getGlobalFlag('biuroEnabled')) && (await pracujeWBiurze(klient));
}

/**
 * Raz na żądanie: ramka, strona i menu dzielą jeden odczyt. Błąd `moje_biura`
 * rzuca. Awaria odczytu flagi zamyka panel, jak przy każdej fladze globalnej.
 */
export const maDostepDoBiura = cache(async (): Promise<boolean> => {
  if (!(await getGlobalFlag('biuroEnabled'))) return false;
  return pracujeWBiurze(await createClient());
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

/**
 * Nazwa do menu panelu; RLS oddaje tylko biura zalogowanego. `null` przy kilku
 * biurach i przy błędzie: menu zostaje menu biura, tylko bez nazwy. Wołaj po `pokazPanelBiura`.
 */
export async function nazwaBiura(): Promise<string | null> {
  try {
    const { data, error } = await (await createClient()).from('biura').select('nazwa').limit(2);
    if (error) throw new Error(error.message);
    const biura = (data ?? []) as Pick<BiuroRow, 'nazwa'>[];
    return biura.length === 1 ? biura[0]!.nazwa : null;
  } catch (e) {
    console.error('[biuro] nazwa:', e instanceof Error ? e.message : 'nieznany błąd');
    return null;
  }
}

const PULPIT = '/dashboard';
/** Tyle logowanie czeka na odpowiedź o biurze. */
const LIMIT_SPRAWDZENIA_MS = 2_000;

/**
 * Dokąd po zalogowaniu: pracownik biura zamiast na pulpit klienta trafia do
 * panelu. Strona wskazana w adresie wygrywa. Błąd albo brak odpowiedzi to
 * pulpit, więc logowanie przez to nie pada. `klient` to klient tego logowania.
 */
export async function celPoLogowaniu(klient: KlientSesji, cel: string): Promise<string> {
  if (cel !== PULPIT) return cel;
  let zegar: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>((gotowe) => {
    zegar = setTimeout(() => gotowe(false), LIMIT_SPRAWDZENIA_MS);
  });
  const sprawdzenie = dostepDoBiura(klient).catch(() => false);
  try {
    return (await Promise.race([sprawdzenie, limit])) ? PANEL_BIURA : cel;
  } finally {
    clearTimeout(zegar);
  }
}
