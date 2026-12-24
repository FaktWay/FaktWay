import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it } from 'vitest';

import { wybierzFirme } from '@/lib/supabase/wybor-firmy';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * Którą firmę dostaje osoba z kilkoma firmami, gdy przeglądarka żadnej nie pamięta.
 * Baza w pamięci naprawdę filtruje, sortuje i ucina, więc liczy się kierunek kolejności.
 */
const OSOBA = 'osoba-1';
const czlonkostwo = (firma: string, joined_at: string, pola: Row = {}): Row => ({
  user_id: OSOBA, organization_id: firma, status: 'active', joined_at, ...pola,
});

let tabele: MemoryTables;
const wybierz = (obecna?: string) => wybierzFirme(memoryClient(tabele) as unknown as SupabaseClient, OSOBA, obecna);

beforeEach(() => {
  tabele = {
    users: [{ id: OSOBA, last_active_tenant_id: null }],
    // Najnowsza jest w środku, więc kolejność wstawienia nie da dobrego wyniku.
    memberships: [
      czlonkostwo('srednia', '2026-06-01T10:00:00Z'),
      czlonkostwo('najnowsza', '2026-11-01T10:00:00Z'),
      czlonkostwo('najstarsza', '2026-01-01T10:00:00Z'),
      czlonkostwo('zaproszenie', '2026-12-01T10:00:00Z', { status: 'invited' }),
      czlonkostwo('cudza', '2026-12-02T10:00:00Z', { user_id: 'osoba-2' }),
    ],
  };
});

describe('wybierzFirme: kilka firm', () => {
  it('bez ostatnio używanej: ta, do której osoba dołączyła najpóźniej', async () => {
    expect(await wybierz()).toEqual({ status: 'wybrana', firma: 'najnowsza' });
  });

  it('ostatnio używana, której osoba już nie ma: też najnowsza', async () => {
    tabele.users![0]!.last_active_tenant_id = 'odebrana';
    expect(await wybierz('odebrana')).toEqual({ status: 'wybrana', firma: 'najnowsza' });
  });

  it('ostatnio używana wygrywa z najnowszą, a firma z ciasteczka z obiema', async () => {
    tabele.users![0]!.last_active_tenant_id = 'najstarsza';
    expect(await wybierz()).toEqual({ status: 'wybrana', firma: 'najstarsza' });
    expect(await wybierz('srednia')).toEqual({ status: 'wybrana', firma: 'srednia' });
  });
});
