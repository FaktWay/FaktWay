import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00298 na prawdziwym Postgresie i PostgREST: osoby i umowy zlecenia i o dzieło
 * (plan kadr i płac, krok K2, inwarianty I-10, I-11, I-14).
 *
 * - właściciel i administrator czytają i zapisują osoby i umowy swojej firmy;
 *   księgowa tylko czyta; zwykły członek nie widzi nic (dane osobowe);
 * - obca firma nie widzi, nie zmienia i nie dopisuje do cudzej firmy; anon nie ma dostępu;
 * - nikt z sesji nie usuwa osób i umów (retencja);
 * - umowa osoby z innej firmy to błąd 23514 (także dla service_role);
 * - tenant_id i osoba_id wiersza są niezmienne;
 * - każda zmiana zostawia wpis w audit_logs, w którym nie ma danych osobowych.
 *
 * Czerwień przed 00298: tabel nie ma (42P01 / PGRST205).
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

const ORG_A = '00298298-0000-4000-8000-00000000000a';
const ORG_B = '00298298-0000-4000-8000-00000000000b';
const EMAILS = {
  owner: 'rls-kadry-owner@ksef-saas.test',
  admin: 'rls-kadry-admin@ksef-saas.test',
  ksiegowa: 'rls-kadry-ksiegowa@ksef-saas.test',
  member: 'rls-kadry-member@ksef-saas.test',
  obcy: 'rls-kadry-obcy@ksef-saas.test',
} as const;
type Kto = keyof typeof EMAILS;
const PASS = 'RlsKadry2026Aa!';
const NIP = '1234567890';
/** Fikcyjne dane testowe, w audycie ich nie może być. */
const NAZWISKO = 'Testowynazwiskowski';
const SZYFROGRAM = 'RkFLRTEtdGVzdG93eS1zenlmcm9ncmFtLW5pZS1wcmF3ZGl6d3k=';

const users: Record<Kto, string> = { owner: '', admin: '', ksiegowa: '', member: '', obcy: '' };
const ids = { osobaA: '', osobaB: '' };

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

async function cleanup() {
  // audit_logs jest append-only (00052): nie sprzątamy go. Asercje audytu zawężamy po entity_id z danego uruchomienia.
  const umowy = await admin.from('kadry_umowy').delete().in('tenant_id', [ORG_A, ORG_B]);
  if (umowy.error) throw new Error(`sprzątanie umów: ${umowy.error.message}`);
  const osoby = await admin.from('kadry_osoby').delete().in('tenant_id', [ORG_A, ORG_B]);
  if (osoby.error) throw new Error(`sprzątanie osób: ${osoby.error.message}`);
}

const osoba = (tenant: string, extra: Record<string, unknown> = {}) => ({
  tenant_id: tenant,
  imie: 'Jan',
  nazwisko: NAZWISKO,
  dane_osobowe_enc: SZYFROGRAM,
  ...extra,
});

const umowa = (extra: Record<string, unknown> = {}) => ({
  tenant_id: ORG_A,
  osoba_id: ids.osobaA,
  typ: 'zlecenie',
  data_zawarcia: '2026-03-01',
  data_od: '2026-03-01',
  ...extra,
});

async function seed() {
  const r = await admin
    .from('kadry_osoby')
    .insert([osoba(ORG_A), osoba(ORG_B)])
    .select('id, tenant_id');
  if (r.error || !r.data) throw new Error(`osoby: ${r.error?.message}`);
  ids.osobaA = (r.data.find((x) => x.tenant_id === ORG_A) as { id: string }).id;
  ids.osobaB = (r.data.find((x) => x.tenant_id === ORG_B) as { id: string }).id;
}

describe.skipIf(!hasDatabase)('00298: osoby i umowy zlecenia na prawdziwym PostgREST', () => {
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

  it('właściciel i administrator zapisują, czytają i zmieniają osoby oraz umowy swojej firmy', async () => {
    for (const klient of [s.owner, s.admin]) {
      const ins = await klient.from('kadry_osoby').insert(osoba(ORG_A, { nazwisko: 'Nowy' })).select('id');
      expect(ins.error).toBeNull();
      const u = await klient.from('kadry_umowy').insert(umowa()).select('id');
      expect(u.error).toBeNull();
    }
    const read = await s.owner.from('kadry_osoby').select('id').eq('tenant_id', ORG_A);
    expect(read.data?.length).toBeGreaterThanOrEqual(3);
    const upd = await s.admin.from('kadry_osoby').update({ imie: 'Janusz' }).eq('id', ids.osobaA).select('imie');
    expect(upd.data).toEqual([{ imie: 'Janusz' }]);
  });

  it('księgowa czyta, ale nie zapisuje ani nie zmienia', async () => {
    const read = await s.ksiegowa.from('kadry_osoby').select('id');
    expect(read.data).toEqual([{ id: ids.osobaA }]);
    const ins = await s.ksiegowa.from('kadry_osoby').insert(osoba(ORG_A));
    expect(ins.error).not.toBeNull();
    const upd = await s.ksiegowa.from('kadry_osoby').update({ imie: 'X' }).eq('id', ids.osobaA).select('id');
    expect(upd.data ?? []).toEqual([]);
    const u = await s.ksiegowa.from('kadry_umowy').insert(umowa());
    expect(u.error).not.toBeNull();
  });

  it('zwykły członek nie widzi i nie zapisuje danych osobowych', async () => {
    await admin.from('kadry_umowy').insert(umowa());
    expect((await s.member.from('kadry_osoby').select('id')).data ?? []).toEqual([]);
    expect((await s.member.from('kadry_umowy').select('id')).data ?? []).toEqual([]);
    expect((await s.member.from('kadry_osoby').insert(osoba(ORG_A))).error).not.toBeNull();
  });

  it('obca firma nie widzi, nie zmienia i nie dopisuje do cudzej firmy', async () => {
    await admin.from('kadry_umowy').insert(umowa());
    expect((await s.obcyB.from('kadry_osoby').select('id')).data).toEqual([{ id: ids.osobaB }]);
    expect((await s.obcyB.from('kadry_umowy').select('id')).data ?? []).toEqual([]);
    expect((await s.obcyNaA.from('kadry_osoby').select('id')).data ?? []).toEqual([]);
    const upd = await s.obcyB.from('kadry_osoby').update({ imie: 'Haker' }).eq('id', ids.osobaA).select('id');
    expect(upd.data ?? []).toEqual([]);
    expect((await s.obcyNaA.from('kadry_osoby').insert(osoba(ORG_A))).error).not.toBeNull();
    const still = await admin.from('kadry_osoby').select('imie').eq('id', ids.osobaA);
    expect(still.data).toEqual([{ imie: 'Jan' }]);
  });

  it('anon nie ma dostępu', async () => {
    for (const tabela of ['kadry_osoby', 'kadry_umowy']) {
      const r = await anonClient().from(tabela).select('id');
      expect(r.error !== null || (r.data ?? []).length === 0).toBe(true);
    }
  });

  it('nikt z sesji nie usuwa osób ani umów (retencja)', async () => {
    const { data } = await admin.from('kadry_umowy').insert(umowa()).select('id');
    const idUmowy = (data as { id: string }[])[0].id;
    for (const klient of [s.owner, s.admin]) {
      await klient.from('kadry_osoby').delete().eq('id', ids.osobaA);
      await klient.from('kadry_umowy').delete().eq('id', idUmowy);
    }
    expect((await admin.from('kadry_osoby').select('id').eq('id', ids.osobaA)).data?.length).toBe(1);
    expect((await admin.from('kadry_umowy').select('id').eq('id', idUmowy)).data?.length).toBe(1);
  });

  it('umowa osoby z innej firmy: odmowa z komunikatem, także dla service_role', async () => {
    const r = await admin.from('kadry_umowy').insert(umowa({ osoba_id: ids.osobaB }));
    expect(r.error?.code).toBe('23514');
    expect(r.error?.message).toContain('osoba spoza firmy');
  });

  it('tenant_id osoby i osoba_id umowy są niezmienne', async () => {
    const t = await admin.from('kadry_osoby').update({ tenant_id: ORG_B }).eq('id', ids.osobaA);
    expect(t.error?.code).toBe('23514');
    expect(t.error?.message).toContain('firma i identyfikator osoby są niezmienne');
    const { data } = await admin.from('kadry_umowy').insert(umowa()).select('id');
    const idUmowy = (data as { id: string }[])[0].id;
    const o = await admin.from('kadry_umowy').update({ osoba_id: ids.osobaB }).eq('id', idUmowy);
    expect(o.error?.code).toBe('23514');
    expect(o.error?.message).toContain('firma, osoba i identyfikator umowy są niezmienne');
  });

  it('typ umowy, kwoty i daty są sprawdzane (CHECK)', async () => {
    expect((await admin.from('kadry_umowy').insert(umowa({ typ: 'etat' }))).error?.code).toBe('23514');
    expect((await admin.from('kadry_umowy').insert(umowa({ kwota_ustalona_gr: -1 }))).error?.code).toBe('23514');
    expect((await admin.from('kadry_umowy').insert(umowa({ data_do: '2026-02-01' }))).error?.code).toBe('23514');
    expect((await admin.from('kadry_umowy').insert(umowa({ prawa_autorskie: true }))).error?.code).toBe('23514');
    expect((await admin.from('kadry_umowy').insert(umowa({ typ: 'dzielo', prawa_autorskie: true }))).error).toBeNull();
  });

  it('każda zmiana zostawia wpis w audit_logs bez danych osobowych', async () => {
    const ins = await s.owner.from('kadry_osoby').insert(osoba(ORG_A, { nazwisko: 'Audytowy' })).select('id');
    const idOsoby = (ins.data as { id: string }[])[0].id;
    await s.owner.from('kadry_osoby').update({ imie: 'Zmienione', dane_osobowe_enc: `${SZYFROGRAM}x` }).eq('id', idOsoby);
    const um = await s.owner.from('kadry_umowy').insert(umowa({ osoba_id: idOsoby })).select('id');
    const idUmowy = (um.data as { id: string }[])[0].id;
    const log = await admin
      .from('audit_logs')
      .select('action, user_id, entity_type, entity_id, metadata')
      .in('entity_id', [idOsoby, idUmowy])
      .like('action', 'kadry.%');
    expect(log.error).toBeNull();
    const akcje = (log.data ?? []).map((w) => w.action);
    expect(akcje).toContain('kadry.osoba_zapisana');
    expect(akcje).toContain('kadry.umowa_zapisana');
    const zmiana = (log.data ?? []).find((w) => w.entity_id === idOsoby && (w.metadata as { operacja?: string }).operacja === 'UPDATE');
    expect(zmiana?.user_id).toBe(users.owner);
    expect((zmiana?.metadata as { pola: string[] }).pola.sort()).toEqual(['dane_osobowe', 'imie']);
    const tekst = JSON.stringify(log.data);
    for (const zakazane of ['Audytowy', 'Zmienione', NAZWISKO, SZYFROGRAM, 'Jan']) expect(tekst).not.toContain(zakazane);
  });
});
