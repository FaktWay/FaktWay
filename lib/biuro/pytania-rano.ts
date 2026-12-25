/**
 * Poranny wpis w dzwonku o pytaniach od biura (Z-134). O przelewie i aucie klient dowiaduje
 * się od razu (`zapytajKlienta`), a sprawdzenie kosztu, stały opis i brakujący dokument
 * powstają po cichu. Woła to `runFloTick` po wszystkich regułach.
 */

import { powiadomOPytaniach } from '@/lib/biuro/powiadomienia';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import { floDb } from '@/lib/flo/db-types';
import { otwartePytania, RODZAJE_PYTAN_DO_KLIENTA, STANY_CZEKAJACE } from '@/lib/flo/functions/pytanie-klienta';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { readAllById } from '@/lib/pagination/keyset';
import { createAdminClient } from '@/lib/supabase/admin';

export interface WynikPytanRano {
  /** Ile firm dostało wpis w tym przebiegu. */
  firmy: number;
  /** Ile firm miało błąd odczytu albo zapisu; nadrobi je następny przebieg. */
  nieudane: number;
}

/**
 * Firma z biurem dostaje jeden wpis z liczbą wszystkich otwartych pytań, gdy któreś powstało po jej
 * ostatnim wpisie. Kluczem wpisu jest dzień, więc drugi przebieg i dwa naraz nic nie dodają.
 *
 * Błąd jednej firmy zgłasza `powiadomOPytaniach` i nie zatrzymuje pozostałych. Rzuca tylko błąd
 * odczytu wspólnego dla wszystkich firm (flagi, firmy z biurem, otwarte karty).
 */
export async function powiadomRanoOPytaniach(tenantIds: readonly string[], teraz: Date): Promise<WynikPytanRano> {
  const wynik: WynikPytanRano = { firmy: 0, nieudane: 0 };
  if (tenantIds.length === 0) return wynik;
  // Bez listy pytań w aplikacji albo przy zatrzymanym agencie klient nie miałby jak odpowiedzieć.
  const [biura, pytania, agentZatrzymany] = await Promise.all([
    getGlobalFlagForExecution('biuroEnabled'),
    getGlobalFlagForExecution('pytaniaKlientaEnabled'),
    getGlobalFlagForExecution('killFloAgent'),
  ]);
  if (!biura || !pytania || agentZatrzymany) return wynik;

  for (const tenantId of await firmyZKartami(new Set(tenantIds))) {
    const wpis = await powiadomOPytaniach(tenantId, async () => {
      const ostatni = await ostatniWpis(tenantId);
      const otwarte = await otwartePytania(tenantId, teraz);
      return otwarte.some((karta) => Date.parse(karta.created_at) > ostatni) ? otwarte.length : 0;
    });
    if (wpis.status === 'blad') wynik.nieudane += 1;
    if (wpis.status === 'zapisane' && wpis.nowe > 0) wynik.firmy += 1;
  }
  return wynik;
}

/** Firmy z biurem, które mają czekającą kartę z rodzajów pytań. Dwa wspólne odczyty zamiast pytania o każdą firmę. */
async function firmyZKartami(aktywne: ReadonlySet<string>): Promise<Set<string>> {
  const db = createAdminClient();
  const klienci = await readAllById<{ id: string; tenant_id: string }>('firmy z biurem', (afterId, limit) => {
    let q = db.from('biuro_klienci').select('id, tenant_id');
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const firmy = klienci.map((k) => k.tenant_id).filter((firma) => aktywne.has(firma));
  const karty = await readAllByIdInList<{ id: string; tenant_id: string }>('otwarte pytania firm z biurem', firmy, (paczka, afterId, limit) => {
    let q = floDb().from('flo_proposals').select('id, tenant_id').in('status', STANY_CZEKAJACE).in('kind', RODZAJE_PYTAN_DO_KLIENTA).in('tenant_id', paczka);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Set(karty.map((k) => k.tenant_id));
}

/** Chwila ostatniego wpisu o pytaniach w tej firmie; 0, gdy jeszcze żadnego nie było. */
async function ostatniWpis(tenantId: string): Promise<number> {
  const { data, error } = await createAdminClient()
    .from('app_notifications')
    .select('created_at')
    .eq('tenant_id', tenantId)
    .eq('kind', 'biuro_pytania')
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(`ostatni wpis o pytaniach: ${error.message}`);
  const wpis = (data ?? [])[0];
  return wpis ? Date.parse(wpis.created_at) : 0;
}
