import { cookies } from 'next/headers';
import type { SupabaseClient } from '@supabase/supabase-js';

import { ACTIVE_ORG_COOKIE, isUuid } from './active-org';

/**
 * Aktywna firma, gdy przeglądarka nie ma jeszcze ciasteczka `ksef.active_org`.
 * Jedna reguła dla proxy i dla akcji logowania.
 */

type Klient = Pick<SupabaseClient, 'from'>;
type WyborFirmy = { status: 'wybrana'; firma: string } | { status: 'brak-firm' } | { status: 'blad'; kod: string | null };

/**
 * Ostatnio używana firma, a bez niej ta, do której ktoś dołączył najpóźniej.
 * `obecna` (firma z ciasteczka) zostaje, gdy dalej jest na liście.
 */
export async function wybierzFirme(klient: Klient, userId: string, obecna?: string): Promise<WyborFirmy> {
  const { data, error } = await klient
    .from('memberships')
    .select('organization_id, joined_at')
    .eq('user_id', userId)
    .eq('status', 'active')
    .order('joined_at', { ascending: false })
    .limit(50);
  if (error) return { status: 'blad', kod: error.code ?? null };
  const firmy = (data ?? []).map((wiersz) => wiersz.organization_id as string);
  if (firmy.length === 0) return { status: 'brak-firm' };
  if (obecna !== undefined && firmy.includes(obecna)) return { status: 'wybrana', firma: obecna };

  const profil = await klient.from('users').select('last_active_tenant_id').eq('id', userId).maybeSingle();
  // Bez profilu wybór i tak się udaje, tylko może to być inna firma niż ostatnio.
  if (profil.error) console.warn('[wybór firmy] odczyt ostatniej firmy nieudany', { code: profil.error.code ?? null });
  const ostatnia = firmy.find((firma) => firma === profil.data?.last_active_tenant_id);
  return { status: 'wybrana', firma: ostatnia ?? firmy[0]! };
}

export function ciasteczkoFirmy(firma: string) {
  return {
    name: ACTIVE_ORG_COOKIE,
    value: firma,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
  } as const;
}

/** Tyle logowanie czeka na wybór firmy. */
const LIMIT_WYBORU_MS = 2_000;

/**
 * Wołaj w akcji logowania przed `redirect()`. Stronę po takim przekierowaniu
 * pobiera sam Next i gubi jej `Set-Cookie`, więc bez tego przeglądarka
 * zaczynałaby pracę bez firmy. Nie rzuca: gdy wybór się nie uda, firmę ustawi
 * proxy przy następnym wejściu.
 */
export async function zapamietajFirmePoLogowaniu(klient: Klient, userId: string): Promise<void> {
  let zegar: ReturnType<typeof setTimeout> | undefined;
  try {
    const ciasteczka = await cookies();
    if (isUuid(ciasteczka.get(ACTIVE_ORG_COOKIE)?.value)) return;
    const limit = new Promise<null>((gotowe) => {
      zegar = setTimeout(() => gotowe(null), LIMIT_WYBORU_MS);
    });
    const wybor = await Promise.race([wybierzFirme(klient, userId).catch(() => null), limit]);
    if (wybor?.status === 'wybrana') ciasteczka.set(ciasteczkoFirmy(wybor.firma));
  } catch {
    // Zostaje wybór w proxy.
  } finally {
    clearTimeout(zegar);
  }
}
