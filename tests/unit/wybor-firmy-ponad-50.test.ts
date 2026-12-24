import type { SupabaseClient } from '@supabase/supabase-js';
import { expect, it } from 'vitest';

import { readMobileActiveFirm } from '@/lib/api/mobile/konto';
import { wybierzFirme } from '@/lib/supabase/wybor-firmy';

import { memoryClient } from './helpers/baza-w-pamieci';

/**
 * Osoba z 60 firmami (biuro rachunkowe). Strona szukała ostatniej firmy wśród
 * 50 najnowszych, a telefon wśród wszystkich, więc otwierały inną.
 */
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OSTATNIA = id(3);
const NAJNOWSZA = id(60);
const db = (zmiana: { bez?: string } = {}) => memoryClient({
  users: [{ id: 'u-1', last_active_tenant_id: OSTATNIA }],
  memberships: Array.from({ length: 60 }, (_, i) => ({
    id: `m-${i + 1}`, user_id: 'u-1', organization_id: id(i + 1), role: 'accountant',
    status: id(i + 1) === zmiana.bez ? 'revoked' : 'active',
    joined_at: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  })),
}) as unknown as SupabaseClient;

it('telefon wybiera ostatnio używaną firmę (punkt odniesienia)', async () => {
  expect(await readMobileActiveFirm(db(), 'u-1')).toBe(OSTATNIA);
});

it('strona wybiera tę samą firmę, choć nie ma jej wśród 50 najnowszych', async () => {
  expect(await wybierzFirme(db(), 'u-1')).toEqual({ status: 'wybrana', firma: OSTATNIA });
});

it('firma z ciasteczka spoza 50 najnowszych zostaje', async () => {
  expect(await wybierzFirme(db(), 'u-1', id(5))).toEqual({ status: 'wybrana', firma: id(5) });
});

it('odebrany dostęp spoza 50 najnowszych: strona bierze najnowszą firmę', async () => {
  expect(await wybierzFirme(db({ bez: OSTATNIA }), 'u-1', OSTATNIA)).toEqual({ status: 'wybrana', firma: NAJNOWSZA });
});

it.each([['firmy z ciasteczka', id(5)], ['ostatniej firmy', undefined]])(
  'błąd sprawdzenia %s to błąd, a nie cicha zmiana firmy',
  async (_opis, obecna) => {
    const prawdziwa = db();
    const klient = { from: (tabela: string) => {
      const q = prawdziwa.from(tabela) as unknown as Record<string, unknown>;
      if (tabela === 'memberships') q.maybeSingle = async () => ({ data: null, error: { code: '57014' } });
      return q;
    } } as unknown as SupabaseClient;
    expect(await wybierzFirme(klient, 'u-1', obecna)).toEqual({ status: 'blad', kod: '57014' });
  },
);
