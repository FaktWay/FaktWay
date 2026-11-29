import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00226 na prawdziwej bazie: stany akceptacji kosztów hurtem dla listy kosztów
 * i portalu księgowej (plan kompletnej aplikacji, krok 6.2, część 5b).
 *
 * Reguła stanu jest ta sama co `expense_acceptance_state` (00214): decyzja
 * dotyczy treści, którą księgowa widziała. Lista działa z RLS czytającego
 * (tylko aktywna firma), funkcja portalu tylko z kluczem serwisowym i tylko
 * dla firmy z argumentu.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey)
  : (null as unknown as SupabaseClient);

const ORG = '00226226-0000-4000-8000-000000000001';
const OTHER_ORG = '00226226-0000-4000-8000-000000000002';
const E_WAIT = '00226226-0000-4000-8000-0000000000e1';
const E_OK = '00226226-0000-4000-8000-0000000000e2';
const E_FIX = '00226226-0000-4000-8000-0000000000e3';
const E_OTHER = '00226226-0000-4000-8000-0000000000e4';
const PASS = 'RlsAkceptacjaListaPass2026Aa!';
const EMAILS = {
  owner: 'rls-akceptacja-lista-owner@ksef-saas.test',
  accountant: 'rls-akceptacja-lista-accountant@ksef-saas.test',
  other: 'rls-akceptacja-lista-other@ksef-saas.test',
} as const;
type Who = keyof typeof EMAILS;
const ids = {} as Record<Who, string>;

function anonClient(activeOrg?: string) {
  return createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: activeOrg ? { headers: { 'x-active-org': activeOrg } } : undefined,
  });
}

async function userId(email: string): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === email);
    if (hit) return hit.id;
    if (data.users.length < 1000) break;
  }
  const { data, error } = await admin.auth.admin.createUser({ email, password: PASS, email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

async function signedIn(who: Who, org?: string): Promise<SupabaseClient> {
  const client = anonClient(org);
  const { error } = await client.auth.signInWithPassword({ email: EMAILS[who], password: PASS });
  if (error) throw error;
  return client;
}

type Row = { expense_id: string; status: string };

async function lista(client: SupabaseClient, expenseIds: string[]): Promise<Record<string, string>> {
  const { data, error } = await client.rpc('expense_acceptance_list_states', { p_expense_ids: expenseIds });
  if (error) throw error;
  return Object.fromEntries((data as Row[]).map((r) => [r.expense_id, r.status]));
}

async function portal(tenantId: string, expenseIds: string[]): Promise<Record<string, string>> {
  const { data, error } = await admin.rpc('portal_expense_acceptance_states', { p_tenant_id: tenantId, p_expense_ids: expenseIds });
  if (error) throw error;
  return Object.fromEntries((data as Row[]).map((r) => [r.expense_id, r.status]));
}

async function odcisk(client: SupabaseClient, expenseId: string): Promise<string> {
  const { data, error } = await client.rpc('expense_acceptance_state', { p_expense_id: expenseId });
  if (error) throw error;
  return (data as { current_fingerprint: string }).current_fingerprint;
}

async function sprzataj() {
  for (const org of [ORG, OTHER_ORG]) {
    await admin.from('app_notifications').delete().eq('tenant_id', org);
    await admin.from('expense_acceptances').delete().eq('tenant_id', org);
    await admin.from('expenses').delete().eq('tenant_id', org);
    await admin.from('memberships').delete().eq('organization_id', org);
  }
}

const koszt = (id: string, tenant: string, by: string) => ({
  id, tenant_id: tenant, created_by: by, source: 'manual', seller_name: 'Dostawca Testowy sp. z o.o.',
  document_number: `FV ${id.slice(-2)}/2026`, issue_date: '2026-11-02', net_amount: 100, vat_amount: 23, gross_amount: 123,
  kpir_column: 'col_13', category_label: 'Usługi', notes: 'Notatka',
});

describe.skipIf(!hasDatabase)('00226: stany akceptacji kosztów hurtem na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const who of Object.keys(EMAILS) as Who[]) ids[who] = await userId(EMAILS[who]);
    await sprzataj();
    const tenants = await admin.from('tenants').upsert(
      [
        { id: ORG, nip: '9480000238', name: 'Firma Lista Akceptacji 00226' },
        { id: OTHER_ORG, nip: '9480000244', name: 'Inna firma 00226' },
      ],
      { onConflict: 'id' },
    );
    if (tenants.error) throw tenants.error;
    const members = await admin.from('memberships').insert([
      { organization_id: ORG, user_id: ids.owner, role: 'owner', status: 'active' },
      { organization_id: ORG, user_id: ids.accountant, role: 'accountant', status: 'active' },
      { organization_id: OTHER_ORG, user_id: ids.other, role: 'owner', status: 'active' },
    ]);
    if (members.error) throw members.error;
    const inserted = await admin.from('expenses').insert([
      koszt(E_WAIT, ORG, ids.owner),
      koszt(E_OK, ORG, ids.owner),
      koszt(E_FIX, ORG, ids.owner),
      koszt(E_OTHER, OTHER_ORG, ids.other),
    ]);
    if (inserted.error) throw inserted.error;
    const ksiegowa = await signedIn('accountant', ORG);
    const ok = await ksiegowa.rpc('expense_acceptance_decide', {
      p_expense_id: E_OK, p_decision: 'accepted', p_reason: null, p_fingerprint: await odcisk(ksiegowa, E_OK),
    });
    expect(ok.error).toBeNull();
    const fix = await ksiegowa.rpc('expense_acceptance_decide', {
      p_expense_id: E_FIX, p_decision: 'needs_changes', p_reason: 'Brak numeru NIP sprzedawcy.', p_fingerprint: await odcisk(ksiegowa, E_FIX),
    });
    expect(fix.error).toBeNull();
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    await sprzataj();
  });

  it('lista: brak decyzji czeka, decyzje dla bieżącej treści; ten sam wynik widzi właściciel i księgowa', async () => {
    for (const who of ['accountant', 'owner'] as const) {
      expect(await lista(await signedIn(who, ORG), [E_WAIT, E_OK, E_FIX]), who).toEqual({
        [E_WAIT]: 'awaiting', [E_OK]: 'accepted', [E_FIX]: 'needs_changes',
      });
    }
  });

  it('zmiana pola księgowego daje „zmieniony po …”, zmiana notatki i płatności nie zmienia stanu', async () => {
    const owner = await signedIn('owner', ORG);
    const notatka = await admin.from('expenses').update({ notes: 'Inna notatka', paid_at: '2026-11-20' }).eq('id', E_OK);
    expect(notatka.error).toBeNull();
    expect((await lista(owner, [E_OK]))[E_OK]).toBe('accepted');

    const zmiana = await admin.from('expenses').update({ seller_name: 'Inny dostawca' }).in('id', [E_OK, E_FIX]);
    expect(zmiana.error).toBeNull();
    expect(await lista(owner, [E_OK, E_FIX])).toEqual({
      [E_OK]: 'changed_after_acceptance', [E_FIX]: 'changed_after_needs_changes',
    });
  });

  it('lista widzi tylko aktywną firmę: cudzy koszt i firma spoza aktywnej nie wracają', async () => {
    const obcy = await signedIn('other', OTHER_ORG);
    expect(await lista(obcy, [E_WAIT, E_OK, E_FIX, E_OTHER])).toEqual({ [E_OTHER]: 'awaiting' });
    // Księgowa z aktywną firmą ORG pytająca o koszt innej firmy nie dostaje go.
    expect(await lista(await signedIn('accountant', ORG), [E_OTHER])).toEqual({});
  });

  it('lista: ponad 1000 identyfikatorów to błąd, a anon nie wywoła funkcji', async () => {
    const wiele = Array.from({ length: 1001 }, (_, i) => `00226226-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const { error } = await (await signedIn('owner', ORG)).rpc('expense_acceptance_list_states', { p_expense_ids: wiele });
    expect(error).not.toBeNull();
    const anon = await anonClient().rpc('expense_acceptance_list_states', { p_expense_ids: [E_OK] });
    expect(anon.error).not.toBeNull();
  });

  it('portal: stany kosztów firmy z argumentu, cudzej firmy nie zwraca, a użytkownik i anon nie mają EXECUTE', async () => {
    expect(await portal(ORG, [E_WAIT, E_OK, E_FIX, E_OTHER])).toEqual({
      [E_WAIT]: 'awaiting', [E_OK]: 'changed_after_acceptance', [E_FIX]: 'changed_after_needs_changes',
    });
    expect(await portal(OTHER_ORG, [E_OK, E_OTHER])).toEqual({ [E_OTHER]: 'awaiting' });

    const args = { p_tenant_id: ORG, p_expense_ids: [E_OK] };
    expect((await (await signedIn('owner', ORG)).rpc('portal_expense_acceptance_states', args)).error).not.toBeNull();
    expect((await anonClient().rpc('portal_expense_acceptance_states', args)).error).not.toBeNull();
  });

  it('funkcje niczego nie zapisują: decyzje i koszty po odczytach bez zmian', async () => {
    const { data, error } = await admin.from('expense_acceptances').select('expense_id, decision').eq('tenant_id', ORG).order('expense_id');
    expect(error).toBeNull();
    expect(data).toEqual([{ expense_id: E_OK, decision: 'accepted' }, { expense_id: E_FIX, decision: 'needs_changes' }]);
  });
});
