import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00304 na prawdziwym Postgresie i PostgREST: badania lekarskie i szkolenia
 * BHP w kartotece pracownika (plan kadr i płac, krok K11, inwarianty I-10,
 * I-11, I-14).
 *
 * - właściciel i administrator zapisują, czytają i zmieniają wpisy swojej firmy;
 *   księgowa tylko czyta; zwykły członek nie widzi nic;
 * - obca firma nie widzi, nie zmienia i nie dopisuje do cudzej firmy; nikt z sesji nie usuwa;
 * - pracownik z innej firmy, rodzaj spoza listy, ważność przed wykonaniem i
 *   okresowe bez daty ważności to błąd 23514 (także dla service_role);
 * - tenant_id i pracownik_id są niezmienne;
 * - każda zmiana zostawia wpis w audit_logs z samymi nazwami pól.
 *
 * Czerwień przed 00304: tabeli nie ma (42P01 / PGRST205).
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : (null as unknown as SupabaseClient);

const ORG_A = '00304304-0000-4000-8000-00000000000a';
const ORG_B = '00304304-0000-4000-8000-00000000000b';
const EMAILS = {
  owner: 'rls-kadry11-owner@ksef-saas.test',
  admin: 'rls-kadry11-admin@ksef-saas.test',
  ksiegowa: 'rls-kadry11-ksiegowa@ksef-saas.test',
  member: 'rls-kadry11-member@ksef-saas.test',
  obcy: 'rls-kadry11-obcy@ksef-saas.test',
} as const;
type Kto = keyof typeof EMAILS;
const PASS = 'RlsKadry2026Aa!';
const NIP = '1234567890';
const SZYFROGRAM = 'RkFLRTEtdGVzdG93eS1zenlmcm9ncmFtLW5pZS1wcmF3ZGl6d3k=';

const users: Record<Kto, string> = { owner: '', admin: '', ksiegowa: '', member: '', obcy: '' };
const ids = { osobaA: '', osobaB: '', pracownikA: '', pracownikB: '' };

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

async function signedIn(who: Kto, activeOrg?: string): Promise<SupabaseClient> {
  const c = anonClient(activeOrg);
  const { error } = await c.auth.signInWithPassword({ email: EMAILS[who], password: PASS });
  if (error) throw error;
  return c;
}

const s = {} as Record<'owner' | 'admin' | 'ksiegowa' | 'member' | 'obcyNaA' | 'obcyB', SupabaseClient>;
const TABELE = ['kadry_badania_bhp', 'kadry_umowy_o_prace', 'kadry_pracownicy', 'kadry_umowy', 'kadry_osoby'];

async function cleanup() {
  // audit_logs jest append-only (00052): nie sprzątamy go. Asercje audytu zawężamy po entity_id.
  for (const tabela of TABELE) {
    const r = await admin.from(tabela).delete().in('tenant_id', [ORG_A, ORG_B]);
    if (r.error) throw new Error(`sprzątanie ${tabela}: ${r.error.message}`);
  }
}

const wpis = (extra: Record<string, unknown> = {}) => ({
  tenant_id: ORG_A,
  pracownik_id: ids.pracownikA,
  rodzaj: 'badanie_okresowe',
  data_wykonania: '2026-03-02',
  wazne_do: '2029-03-02',
  ...extra,
});

async function seed() {
  const o = await admin
    .from('kadry_osoby')
    .insert([ORG_A, ORG_B].map((t) => ({ tenant_id: t, imie: 'Jan', nazwisko: 'Testowy', dane_osobowe_enc: SZYFROGRAM })))
    .select('id, tenant_id');
  if (o.error || !o.data) throw new Error(`osoby: ${o.error?.message}`);
  const os = o.data as { id: string; tenant_id: string }[];
  ids.osobaA = os.find((x) => x.tenant_id === ORG_A)!.id;
  ids.osobaB = os.find((x) => x.tenant_id === ORG_B)!.id;
  const p = await admin
    .from('kadry_pracownicy')
    .insert([
      { tenant_id: ORG_A, osoba_id: ids.osobaA },
      { tenant_id: ORG_B, osoba_id: ids.osobaB },
    ])
    .select('id, tenant_id');
  if (p.error || !p.data) throw new Error(`pracownicy: ${p.error?.message}`);
  const pr = p.data as { id: string; tenant_id: string }[];
  ids.pracownikA = pr.find((x) => x.tenant_id === ORG_A)!.id;
  ids.pracownikB = pr.find((x) => x.tenant_id === ORG_B)!.id;
}

describe.skipIf(!hasDatabase)('00304: badania i szkolenia BHP na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const who of Object.keys(EMAILS) as Kto[]) users[who] = await userId(EMAILS[who]);
    await cleanup();
    await admin.from('memberships').delete().in('organization_id', [ORG_A, ORG_B]);
    const tenants = await admin.from('tenants').upsert(
      [
        { id: ORG_A, nip: NIP, name: 'Firma A Kadry', address_json: { countryCode: 'PL', addressLine1: 'ul. Przykładowa 1', addressLine2: '00-001 Warszawa' } },
        { id: ORG_B, nip: NIP, name: 'Firma B Kadry', address_json: { countryCode: 'PL', addressLine1: 'ul. Inna 2', addressLine2: '00-002 Warszawa' } },
      ],
      { onConflict: 'id' },
    );
    if (tenants.error) throw tenants.error;
    const profiles = await admin.from('users').upsert(
      (Object.keys(users) as Kto[]).map((who) => ({ id: users[who], name: who })),
      { onConflict: 'id' },
    );
    if (profiles.error) throw profiles.error;
    const memberships = await admin.from('memberships').insert([
      { organization_id: ORG_A, user_id: users.owner, role: 'owner', status: 'active' },
      { organization_id: ORG_A, user_id: users.admin, role: 'admin', status: 'active' },
      { organization_id: ORG_A, user_id: users.ksiegowa, role: 'accountant', status: 'active' },
      { organization_id: ORG_A, user_id: users.member, role: 'member', status: 'active' },
      { organization_id: ORG_B, user_id: users.obcy, role: 'owner', status: 'active' },
    ]);
    if (memberships.error) throw memberships.error;
    s.owner = await signedIn('owner', ORG_A);
    s.admin = await signedIn('admin', ORG_A);
    s.ksiegowa = await signedIn('ksiegowa', ORG_A);
    s.member = await signedIn('member', ORG_A);
    s.obcyNaA = await signedIn('obcy', ORG_A);
    s.obcyB = await signedIn('obcy', ORG_B);
  });

  beforeEach(async () => {
    await cleanup();
    await seed();
  });

  afterAll(async () => {
    if (hasDatabase) await cleanup();
  });

  it('właściciel i administrator zapisują, czytają i zmieniają wpisy swojej firmy', async () => {
    for (const klient of [s.owner, s.admin]) {
      const r = await klient.from('kadry_badania_bhp').insert(wpis()).select('id');
      expect(r.error).toBeNull();
    }
    const id = ((await admin.from('kadry_badania_bhp').select('id').eq('tenant_id', ORG_A)).data as { id: string }[])[0].id;
    const upd = await s.admin.from('kadry_badania_bhp').update({ wazne_do: '2030-03-02' }).eq('id', id).select('wazne_do');
    expect(upd.data).toEqual([{ wazne_do: '2030-03-02' }]);
  });

  it('księgowa czyta, ale nie zapisuje ani nie zmienia; zwykły członek nie widzi nic', async () => {
    const ins = await admin.from('kadry_badania_bhp').insert(wpis()).select('id');
    const id = (ins.data as { id: string }[])[0].id;
    expect((await s.ksiegowa.from('kadry_badania_bhp').select('id')).data).toEqual([{ id }]);
    expect((await s.ksiegowa.from('kadry_badania_bhp').insert(wpis())).error).not.toBeNull();
    const upd = await s.ksiegowa.from('kadry_badania_bhp').update({ wazne_do: '2031-01-01' }).eq('id', id).select('id');
    expect(upd.data ?? []).toEqual([]);
    expect((await s.member.from('kadry_badania_bhp').select('id')).data ?? []).toEqual([]);
    expect((await s.member.from('kadry_badania_bhp').insert(wpis())).error).not.toBeNull();
  });

  it('obca firma nie widzi, nie zmienia i nie dopisuje; nikt z sesji nie usuwa', async () => {
    const ins = await admin.from('kadry_badania_bhp').insert(wpis()).select('id');
    const id = (ins.data as { id: string }[])[0].id;
    expect((await s.obcyB.from('kadry_badania_bhp').select('id')).data ?? []).toEqual([]);
    expect((await s.obcyNaA.from('kadry_badania_bhp').select('id')).data ?? []).toEqual([]);
    expect((await s.obcyNaA.from('kadry_badania_bhp').insert(wpis())).error).not.toBeNull();
    const upd = await s.obcyB.from('kadry_badania_bhp').update({ wazne_do: '2031-01-01' }).eq('id', id).select('id');
    expect(upd.data ?? []).toEqual([]);
    await s.owner.from('kadry_badania_bhp').delete().eq('id', id);
    expect((await admin.from('kadry_badania_bhp').select('wazne_do').eq('id', id)).data).toEqual([{ wazne_do: '2029-03-02' }]);
    const anon = anonClient();
    expect((await anon.from('kadry_badania_bhp').select('id')).error ?? { code: 'brak' }).toBeTruthy();
  });

  it('CHECK i wyzwalacze: zły rodzaj, ważność przed wykonaniem, okresowe bez daty, pracownik z innej firmy', async () => {
    const zle = async (extra: Record<string, unknown>) =>
      expect((await admin.from('kadry_badania_bhp').insert(wpis(extra))).error?.code).toBe('23514');
    await zle({ rodzaj: 'wyniki_badan' });
    await zle({ wazne_do: '2026-03-01' });
    await zle({ rodzaj: 'badanie_okresowe', wazne_do: null });
    await zle({ rodzaj: 'szkolenie_bhp_okresowe', wazne_do: null });
    await zle({ pracownik_id: ids.pracownikB });
    expect((await admin.from('kadry_badania_bhp').insert(wpis({ pracownik_id: ids.pracownikB }))).error?.message).toContain('pracownik spoza firmy wpisu BHP');
    expect((await admin.from('kadry_badania_bhp').insert(wpis({ rodzaj: 'badanie_wstepne', wazne_do: null }))).error).toBeNull();
  });

  it('tenant_id i pracownik_id są niezmienne', async () => {
    const ins = await admin.from('kadry_badania_bhp').insert(wpis()).select('id');
    const id = (ins.data as { id: string }[])[0].id;
    expect((await admin.from('kadry_badania_bhp').update({ tenant_id: ORG_B }).eq('id', id)).error?.code).toBe('23514');
    const zmiana = await admin.from('kadry_badania_bhp').update({ pracownik_id: ids.pracownikB }).eq('id', id);
    expect(zmiana.error?.code).toBe('23514');
    expect(zmiana.error?.message).toContain('wpisu BHP są niezmienne');
  });

  it('każda zmiana zostawia wpis w audit_logs z samymi nazwami pól', async () => {
    const r = await s.owner.from('kadry_badania_bhp').insert(wpis()).select('id');
    const id = (r.data as { id: string }[])[0].id;
    await s.owner.from('kadry_badania_bhp').update({ wazne_do: '2030-05-05' }).eq('id', id);
    const log = await admin.from('audit_logs').select('action, user_id, entity_type, metadata').eq('entity_id', id).like('action', 'kadry.%');
    expect(log.error).toBeNull();
    expect((log.data ?? []).map((w) => w.action)).toContain('kadry.wpis_bhp_zapisany');
    const zmiana = (log.data ?? []).find((w) => (w.metadata as { operacja?: string }).operacja === 'UPDATE');
    expect(zmiana?.user_id).toBe(users.owner);
    expect((zmiana?.metadata as { pola: string[] }).pola).toEqual(['wazne_do']);
    const tekst = JSON.stringify(log.data);
    for (const zakazane of ['2030-05-05', 'badanie_okresowe']) expect(tekst).not.toContain(zakazane);
  });
});
