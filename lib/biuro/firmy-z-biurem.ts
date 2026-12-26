/**
 * Firmy, które prowadzi biuro: jeden wspólny odczyt dla porannych kroków zamiast pytania o każdą firmę.
 * Klucz serwisowy, bo woła to worker. Błąd odczytu rzuca.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { readAllById } from '@/lib/pagination/keyset';
import { createAdminClient } from '@/lib/supabase/admin';

/** `types/database.ts` nie zna jeszcze tabel biura w pełnym kształcie. */
const baza = () => createAdminClient() as unknown as SupabaseClient;

/** Firmy z biurem spośród podanych, w kolejności z bazy. */
export async function firmyZBiurem(aktywne: ReadonlySet<string>): Promise<string[]> {
  if (aktywne.size === 0) return [];
  const klienci = await readAllById<{ id: string; tenant_id: string }>('firmy z biurem', (afterId, limit) => {
    let q = baza().from('biuro_klienci').select('id, tenant_id');
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return klienci.map((k) => k.tenant_id).filter((firma) => aktywne.has(firma));
}

/** Miesiące (RRRR-MM z podanych), w których biuro oznaczyło firmie „Dokumenty kompletne”. Cofnięte oznaczenie się nie liczy. */
export async function kompletneMiesiace(miesiace: readonly string[]): Promise<Map<string, Set<string>>> {
  const wiersze = await readAllById<{ id: string; tenant_id: string; miesiac: string }>('miesiące z kompletem dokumentów', (afterId, limit) => {
    let q = baza()
      .from('biuro_miesiace')
      .select('id, tenant_id, miesiac')
      .in('miesiac', miesiace.map((m) => `${m}-01`))
      .not('dokumenty_komplet_o', 'is', null);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const wynik = new Map<string, Set<string>>();
  for (const { tenant_id, miesiac } of wiersze) {
    wynik.set(tenant_id, (wynik.get(tenant_id) ?? new Set()).add(miesiac.slice(0, 7)));
  }
  return wynik;
}
