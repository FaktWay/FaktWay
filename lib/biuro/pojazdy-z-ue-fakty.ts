import type { SupabaseClient } from '@supabase/supabase-js';

import { otworzKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { monthRange } from '@/lib/expenses/month';
import { czytajPojazdyZUe, type PojazdZUe } from '@/lib/expenses/pojazd-z-ue';
import { czytajFakty, type FaktyPojazdu } from '@/lib/ksiegowosc/pojazd-z-ue-fakty';

/** Sprawa samochodu z UE w „Miesiącu klienta” z faktami zapisanymi przez biuro (00264). */
export interface SprawaPojazdu extends PojazdZUe {
  fakty: FaktyPojazdu;
  /** Znacznik ostatniego zapisu słowami bazy; zapis odsyła go, żeby nie skasować cudzych faktów. */
  zmienionoO: string | null;
}

/**
 * Samochody z UE z datą dokumentu w miesiącu, czekające i załatwione. `null` to błąd odczytu:
 * nie może wyglądać jak brak spraw, bo część terminów to tylko 14 dni.
 */
export async function czytajSprawyPojazdow(tenantId: string, miesiac: string): Promise<SprawaPojazdu[] | null> {
  const otwarty = await otworzKlienta(tenantId);
  if (!otwarty.ok) return null;
  try {
    return await sprawyZBazy(otwarty.client, tenantId, miesiac);
  } catch (e) {
    console.error('[biuro] fakty o samochodzie z UE:', e instanceof Error ? e.message : e);
    return null;
  }
}

/** Klient z sesji z tą firmą w nagłówku: wiersze innej firmy odcina RLS (00258). */
export async function sprawyZBazy(client: SupabaseClient, tenantId: string, miesiac: string): Promise<SprawaPojazdu[]> {
  const { from, to } = monthRange(miesiac);
  const pojazdy = await czytajPojazdyZUe(client, tenantId, from, to);
  if (pojazdy.length === 0) return [];
  const { data, error } = await client
    .from('pojazdy_z_ue').select('expense_id, fakty, fakty_zmieniono_o').eq('tenant_id', tenantId).in('expense_id', pojazdy.map((p) => p.expenseId));
  if (error) throw new Error(error.message);
  const wiersze = new Map((data as { expense_id: string; fakty: unknown; fakty_zmieniono_o: string | null }[]).map((w) => [w.expense_id, w]));
  return pojazdy.map((p) => {
    const w = wiersze.get(p.expenseId);
    if (!w) throw new Error('sprawa zniknęła między odczytami');
    return { ...p, fakty: czytajFakty(w.fakty), zmienionoO: w.fakty_zmieniono_o ?? null };
  });
}
