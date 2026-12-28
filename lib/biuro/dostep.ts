/**
 * Dostęp do panelu biura (Z-019): flaga `biuroEnabled` i praca w biurze.
 *
 * Biura zalogowanego oddaje `moje_biura()` (00243), to samo źródło co polityki
 * RLS. Właściciel firmy klienta dostaje pustą listę, więc panelu nie widzi.
 */

import { cache } from 'react';
import { notFound } from 'next/navigation';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { getGlobalFlag } from '@/lib/feature-flags/global-flags';
import { inListChunks } from '@/lib/pagination/in-list';
import { isBypassAllowedEnv } from '@/lib/security/environment';
import { createClient } from '@/lib/supabase/server';

import type { BiuroKlientRow, BiuroPracownikRow, BiuroRow } from './db-types';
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
 * Czy firma jest klientem biura zalogowanego i ma on do niej dostęp, czyli czy jej „Miesiąc klienta” się otworzy (Z-177). To samo źródło
 * co na tej stronie, `moi_klienci_biura()` (00277), zawężone do jednej firmy. Jeden odczyt; awaria chowa link, a nie psuje strony dokumentu.
 */
export async function klientBiura(tenantId: string): Promise<boolean> {
  try {
    if (!(await getGlobalFlag('biuroEnabled'))) return false;
    const { data, error } = await ((await createClient()) as unknown as SupabaseClient).rpc('moi_klienci_biura').eq('tenant_id', tenantId);
    if (error || !Array.isArray(data)) throw new Error(error?.message ?? 'odpowiedź funkcji nie jest listą');
    return data.length > 0;
  } catch (e) {
    console.error('[biuro] klient biura:', e instanceof Error ? e.message : 'nieznany błąd');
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

/**
 * Firmy z podanej listy, które nie są klientami biura zalogowanego (Z-070). RLS oddaje tylko
 * klientów jego biur, a `tenant_id` jest w tabeli unikalne, więc partia mieści się w jednej
 * odpowiedzi. Błąd daje pustą listę: klient biura nie może wyglądać jak własna firma pracownika.
 */
export async function firmyPozaBiurem<T extends { organizationId: string }>(firmy: readonly T[]): Promise<T[]> {
  if (firmy.length === 0) return [];
  try {
    const klient = await createClient();
    const partie = await Promise.all(
      inListChunks(firmy.map((f) => f.organizationId)).map(async (ids) => {
        const { data, error } = await klient.from('biuro_klienci').select('tenant_id').in('tenant_id', ids);
        if (error || !data) throw new Error(error?.message ?? 'brak odpowiedzi');
        return (data as Pick<BiuroKlientRow, 'tenant_id'>[]).map((w) => w.tenant_id);
      }),
    );
    const klienci = new Set(partie.flat());
    return firmy.filter((f) => !klienci.has(f.organizationId));
  } catch (e) {
    console.error('[biuro] własne firmy:', e instanceof Error ? e.message : 'nieznany błąd');
    return [];
  }
}

export type BiuroDemo = Pick<BiuroRow, 'id' | 'nazwa' | 'logo_storage_key'>;

/**
 * Biuro z ekranu „Dane demo” (Z-040) albo `null`. Jeden warunek dla menu,
 * strony i zapisu: środowisko na pewno nie jest produkcją, panel biura jest
 * dostępny, a zalogowany jest właścicielem dokładnie jednego biura z `demo = true`.
 * Nie rzuca: błąd odczytu też zamyka ekran. Na produkcji nie pyta bazy.
 */
export const biuroDemo = cache(async (): Promise<BiuroDemo | null> => {
  if (!isBypassAllowedEnv()) return null;
  try {
    if (!(await maDostepDoBiura())) return null;
    const klient = await createClient();
    const { data: sesja, error: bladSesji } = await klient.auth.getUser();
    if (bladSesji || !sesja.user) throw new Error(bladSesji?.message ?? 'brak sesji');

    // Polityka RLS oddaje też wiersze współpracowników, stąd warunek na osobę.
    const praca = await klient.from('biuro_pracownicy').select('biuro_id').eq('user_id', sesja.user.id).eq('rola', 'wlasciciel');
    if (praca.error) throw new Error(praca.error.message);
    const idBiur = ((praca.data ?? []) as Pick<BiuroPracownikRow, 'biuro_id'>[]).map((w) => w.biuro_id);
    if (idBiur.length === 0) return null;

    const { data, error } = await klient.from('biura').select('id, nazwa, logo_storage_key').in('id', idBiur).eq('demo', true).limit(2);
    if (error) throw new Error(error.message);
    const biura = (data ?? []) as BiuroDemo[];
    return biura.length === 1 ? biura[0]! : null;
  } catch (e) {
    console.error('[biuro] dane demo:', e instanceof Error ? e.message : 'nieznany błąd');
    return null;
  }
});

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
