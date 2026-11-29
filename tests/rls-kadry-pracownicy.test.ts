import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00302 na prawdziwym Postgresie i PostgREST: kartoteka pracownika i umowa o
 * pracę (plan kadr i płac, krok K9, inwarianty I-10, I-11, I-14).
 *
 * - właściciel i administrator zapisują i czytają kartotekę i umowy swojej firmy;
 *   księgowa tylko czyta; zwykły członek nie widzi nic (dane osobowe);
 * - obca firma nie widzi, nie zmienia i nie dopisuje do cudzej firmy; anon nie ma dostępu;
 * - nikt z sesji nie usuwa kartotek i umów (retencja);
 * - jedna kartoteka na osobę; kartoteka osoby z innej firmy i umowa pracownika
 *   z innej firmy to błąd 23514 (także dla service_role);
 * - tenant_id, osoba_id i pracownik_id są niezmienne;
 * - CHECK: rodzaj, wymiar etatu, wynagrodzenie dodatnie, data końca zależna od rodzaju;
 * - każda zmiana zostawia wpis w audit_logs, w którym nie ma danych osobowych.
 *
 * Czerwień przed 00302: tabel nie ma (42P01 / PGRST205).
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

const ORG_A = '00302302-0000-4000-8000-00000000000a';
const ORG_B = '00302302-0000-4000-8000-00000000000b';
const EMAILS = {
  owner: 'rls-kadry9-owner@ksef-saas.test',
  admin: 'rls-kadry9-admin@ksef-saas.test',
  ksiegowa: 'rls-kadry9-ksiegowa@ksef-saas.test',
  member: 'rls-kadry9-member@ksef-saas.test',
  obcy: 'rls-kadry9-obcy@ksef-saas.test',
} as const;
type Kto = keyof typeof EMAILS;
const PASS = 'RlsKadry2026Aa!';
const NIP = '1234567890';
/** Fikcyjne dane testowe, w audycie ich nie może być. */
const NAZWISKO = 'Testowynazwiskowski';
const SZYFROGRAM = 'RkFLRTEtdGVzdG93eS1zenlmcm9ncmFtLW5pZS1wcmF3ZGl6d3k=';

const users: Record<Kto, string> = { owner: '', admin: '', ksiegowa: '', member: '', obcy: '' };
const ids = { osobaA: '', osobaA2: '', osobaB: '', pracownikA: '', pracownikB: '' };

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
  // audit_logs jest append-only (00052): nie sprzątamy go. Asercje audytu zawężamy po entity_id.
  for (const tabela of ['kadry_umowy_o_prace', 'kadry_pracownicy', 'kadry_umowy', 'kadry_osoby']) {
    const r = await admin.from(tabela).delete().in('tenant_id', [ORG_A, ORG_B]);
    if (r.error) throw new Error(`sprzątanie ${tabela}: ${r.error.message}`);
  }
}

const osoba = (tenant: string, extra: Record<string, unknown> = {}) => ({
  tenant_id: tenant,
  imie: 'Jan',
  nazwisko: NAZWISKO,
  dane_osobowe_enc: SZYFROGRAM,
  ...extra,
});

const pracownik = (osobaId: string, tenant = ORG_A, extra: Record<string, unknown> = {}) => ({
  tenant_id: tenant,
  osoba_id: osobaId,
  ...extra,
});

const umowaP = (extra: Record<string, unknown> = {}) => ({
  tenant_id: ORG_A,
  pracownik_id: ids.pracownikA,
  rodzaj: 'nieokreslony',
  stanowisko: 'Specjalista',
  data_zawarcia: '2026-03-01',
  data_rozpoczecia_pracy: '2026-03-02',
  etat_licznik: 1,
  etat_mianownik: 1,
  wynagrodzenie_zasadnicze_gr: 650000,
  ...extra,
});

async function seed() {
  const r = await admin.from('kadry_osoby').insert([osoba(ORG_A), osoba(ORG_B), osoba(ORG_A, { nazwisko: 'Druga' })]).select('id, tenant_id, nazwisko');
  if (r.error || !r.data) throw new Error(`osoby: ${r.error?.message}`);
  const wiersze = r.data as { id: string; tenant_id: string; nazwisko: string }[];
  ids.osobaA = wiersze.find((x) => x.tenant_id === ORG_A && x.nazwisko === NAZWISKO)!.id;
  ids.osobaA2 = wiersze.find((x) => x.nazwisko === 'Druga')!.id;
  ids.osobaB = wiersze.find((x) => x.tenant_id === ORG_B)!.id;
  const p = await admin.from('kadry_pracownicy').insert([pracownik(ids.osobaA), pracownik(ids.osobaB, ORG_B)]).select('id, tenant_id');
  if (p.error || !p.data) throw new Error(`pracownicy: ${p.error?.message}`);
  const prac = p.data as { id: string; tenant_id: string }[];
  ids.pracownikA = prac.find((x) => x.tenant_id === ORG_A)!.id;
  ids.pracownikB = prac.find((x) => x.tenant_id === ORG_B)!.id;
}

describe.skipIf(!hasDatabase)('00302: kartoteka pracownika i umowa o pracę na prawdziwym PostgREST', () => {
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

  it('właściciel i administrator zapisują, czytają i zmieniają kartotekę oraz umowy swojej firmy', async () => {
    for (const klient of [s.owner, s.admin]) {
      const p = await klient.from('kadry_pracownicy').insert(pracownik(ids.osobaA2)).select('id');
      expect(p.error).toBeNull();
      await admin.from('kadry_pracownicy').delete().eq('osoba_id', ids.osobaA2);
      const u = await klient.from('kadry_umowy_o_prace').insert(umowaP()).select('id');
      expect(u.error).toBeNull();
    }
    const upd = await s.admin.from('kadry_pracownicy').update({ koszty_uzyskania: 'zwykle', pit2_zlozony: false }).eq('id', ids.pracownikA).select('koszty_uzyskania');
    expect(upd.data).toEqual([{ koszty_uzyskania: 'zwykle' }]);
  });

  it('księgowa czyta, ale nie zapisuje ani nie zmienia', async () => {
    await admin.from('kadry_umowy_o_prace').insert(umowaP());
    expect((await s.ksiegowa.from('kadry_pracownicy').select('id')).data).toEqual([{ id: ids.pracownikA }]);
    expect((await s.ksiegowa.from('kadry_umowy_o_prace').select('id')).data?.length).toBe(1);
    expect((await s.ksiegowa.from('kadry_pracownicy').insert(pracownik(ids.osobaA2))).error).not.toBeNull();
    const upd = await s.ksiegowa.from('kadry_pracownicy').update({ pit2_zlozony: true }).eq('id', ids.pracownikA).select('id');
    expect(upd.data ?? []).toEqual([]);
    expect((await s.ksiegowa.from('kadry_umowy_o_prace').insert(umowaP())).error).not.toBeNull();
  });

  it('zwykły członek nie widzi i nie zapisuje', async () => {
    await admin.from('kadry_umowy_o_prace').insert(umowaP());
    expect((await s.member.from('kadry_pracownicy').select('id')).data ?? []).toEqual([]);
    expect((await s.member.from('kadry_umowy_o_prace').select('id')).data ?? []).toEqual([]);
    expect((await s.member.from('kadry_pracownicy').insert(pracownik(ids.osobaA2))).error).not.toBeNull();
  });

  it('obca firma nie widzi, nie zmienia i nie dopisuje do cudzej firmy', async () => {
    await admin.from('kadry_umowy_o_prace').insert(umowaP());
    expect((await s.obcyB.from('kadry_pracownicy').select('id')).data).toEqual([{ id: ids.pracownikB }]);
    expect((await s.obcyB.from('kadry_umowy_o_prace').select('id')).data ?? []).toEqual([]);
    expect((await s.obcyNaA.from('kadry_pracownicy').select('id')).data ?? []).toEqual([]);
    const upd = await s.obcyB.from('kadry_pracownicy').update({ pit2_zlozony: true }).eq('id', ids.pracownikA).select('id');
    expect(upd.data ?? []).toEqual([]);
    expect((await s.obcyNaA.from('kadry_umowy_o_prace').insert(umowaP())).error).not.toBeNull();
    expect((await admin.from('kadry_pracownicy').select('pit2_zlozony').eq('id', ids.pracownikA)).data).toEqual([{ pit2_zlozony: null }]);
  });

  it('anon nie ma dostępu', async () => {
    for (const tabela of ['kadry_pracownicy', 'kadry_umowy_o_prace']) {
      const r = await anonClient().from(tabela).select('id');
      expect(r.error !== null || (r.data ?? []).length === 0).toBe(true);
    }
  });

  it('nikt z sesji nie usuwa kartotek ani umów (retencja)', async () => {
    const { data } = await admin.from('kadry_umowy_o_prace').insert(umowaP()).select('id');
    const idUmowy = (data as { id: string }[])[0].id;
    for (const klient of [s.owner, s.admin]) {
      await klient.from('kadry_pracownicy').delete().eq('id', ids.pracownikA);
      await klient.from('kadry_umowy_o_prace').delete().eq('id', idUmowy);
    }
    expect((await admin.from('kadry_pracownicy').select('id').eq('id', ids.pracownikA)).data?.length).toBe(1);
    expect((await admin.from('kadry_umowy_o_prace').select('id').eq('id', idUmowy)).data?.length).toBe(1);
  });

  it('jedna kartoteka na osobę, osoba i pracownik z innej firmy: błąd także dla service_role', async () => {
    expect((await admin.from('kadry_pracownicy').insert(pracownik(ids.osobaA))).error?.code).toBe('23505');
    const obca = await admin.from('kadry_pracownicy').insert(pracownik(ids.osobaB, ORG_A));
    expect(obca.error?.code).toBe('23514');
    expect(obca.error?.message).toContain('osoba spoza firmy');
    const um = await admin.from('kadry_umowy_o_prace').insert(umowaP({ pracownik_id: ids.pracownikB }));
    expect(um.error?.code).toBe('23514');
    expect(um.error?.message).toContain('pracownik spoza firmy');
  });

  it('tenant_id, osoba_id i pracownik_id są niezmienne', async () => {
    const t = await admin.from('kadry_pracownicy').update({ osoba_id: ids.osobaA2 }).eq('id', ids.pracownikA);
    expect(t.error?.code).toBe('23514');
    expect(t.error?.message).toContain('firma, osoba i identyfikator pracownika są niezmienne');
    const { data } = await admin.from('kadry_umowy_o_prace').insert(umowaP()).select('id');
    const idUmowy = (data as { id: string }[])[0].id;
    const o = await admin.from('kadry_umowy_o_prace').update({ pracownik_id: ids.pracownikB }).eq('id', idUmowy);
    expect(o.error?.code).toBe('23514');
    expect(o.error?.message).toContain('firma, pracownik i identyfikator umowy są niezmienne');
  });

  it('rodzaj, etat, wynagrodzenie i data końca są sprawdzane (CHECK)', async () => {
    const zle = async (extra: Record<string, unknown>) =>
      expect((await admin.from('kadry_umowy_o_prace').insert(umowaP(extra))).error?.code).toBe('23514');
    await zle({ rodzaj: 'zlecenie' });
    await zle({ etat_licznik: 0 });
    await zle({ etat_licznik: 2, etat_mianownik: 1 });
    await zle({ etat_mianownik: 0 });
    await zle({ wynagrodzenie_zasadnicze_gr: 0 });
    await zle({ stanowisko: '  ' });
    await zle({ data_do: '2027-03-01' });
    await zle({ rodzaj: 'okreslony' });
    await zle({ rodzaj: 'probna', data_do: '2026-03-01' });
    expect((await admin.from('kadry_umowy_o_prace').insert(umowaP({ rodzaj: 'okreslony', data_do: '2027-03-01' }))).error).toBeNull();
    expect((await admin.from('kadry_pracownicy').insert(pracownik(ids.osobaA2, ORG_A, { koszty_uzyskania: 'inne' }))).error?.code).toBe('23514');
  });

  it('każda zmiana zostawia wpis w audit_logs bez danych osobowych', async () => {
    const p = await s.owner.from('kadry_pracownicy').insert(pracownik(ids.osobaA2)).select('id');
    const idPrac = (p.data as { id: string }[])[0].id;
    await s.owner.from('kadry_pracownicy').update({ koszty_uzyskania: 'podwyzszone', pit2_zlozony: true }).eq('id', idPrac);
    const um = await s.owner.from('kadry_umowy_o_prace').insert(umowaP({ pracownik_id: idPrac, stanowisko: 'Tajne stanowisko' })).select('id');
    const idUmowy = (um.data as { id: string }[])[0].id;
    const log = await admin
      .from('audit_logs')
      .select('action, user_id, entity_type, entity_id, metadata')
      .in('entity_id', [idPrac, idUmowy])
      .like('action', 'kadry.%');
    expect(log.error).toBeNull();
    const akcje = (log.data ?? []).map((w) => w.action);
    expect(akcje).toContain('kadry.pracownik_zapisany');
    expect(akcje).toContain('kadry.umowa_o_prace_zapisana');
    const zmiana = (log.data ?? []).find((w) => w.entity_id === idPrac && (w.metadata as { operacja?: string }).operacja === 'UPDATE');
    expect(zmiana?.user_id).toBe(users.owner);
    expect((zmiana?.metadata as { pola: string[] }).pola.sort()).toEqual(['koszty_uzyskania', 'pit2_zlozony']);
    const tekst = JSON.stringify(log.data);
    for (const zakazane of ['Tajne stanowisko', 'podwyzszone', '650000', NAZWISKO]) expect(tekst).not.toContain(zakazane);
  });
});
