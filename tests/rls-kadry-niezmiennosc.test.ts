import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00299 na prawdziwym Postgresie i PostgREST: rachunki do umów zlecenia i o dzieło
 * (plan kadr i płac, krok K4, inwarianty I-6, I-10, I-14).
 *
 * - rachunek zatwierdzony jest niezmienny (UPDATE i DELETE, także service_role),
 *   poprawka to nowy rachunek korygujący z odwołaniem do pierwotnego;
 * - nowy rachunek zaczyna jako szkic; zatwierdzenie nie zmienia wyliczenia;
 * - zatwierdzenie szkicu, który nie widział późniejszego zatwierdzenia tej samej osoby
 *   w tym samym roku, jest odrzucone (sumy narastające byłyby nieaktualne);
 * - RLS: zapis owner i admin, odczyt także księgowa, członek i obca firma nic nie widzą;
 * - audyt: kadry.rachunek_zapisany i kadry.rachunek_zatwierdzony, okres bez kwot.
 *
 * Czerwień przed 00299: tabeli kadry_rachunki nie ma (42P01 / PGRST205).
 * Firmy testowe mają losowe identyfikatory: zatwierdzonych rachunków nie da się usunąć,
 * więc test niczego nie sprząta (audit_logs też jest append-only).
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

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const EMAILS = {
  owner: 'rls-kadry-rach-owner@ksef-saas.test',
  admin: 'rls-kadry-rach-admin@ksef-saas.test',
  ksiegowa: 'rls-kadry-rach-ksiegowa@ksef-saas.test',
  member: 'rls-kadry-rach-member@ksef-saas.test',
  obcy: 'rls-kadry-rach-obcy@ksef-saas.test',
} as const;
type Kto = keyof typeof EMAILS;
const PASS = 'RlsKadry2026Aa!';
const NIP = '1234567890';
const SZYFROGRAM = 'RkFLRTEtdGVzdG93eS1zenlmcm9ncmFtLW5pZS1wcmF3ZGl6d3k=';
const KWOTA_ZNACZNIK = 987654321;

const users: Record<Kto, string> = { owner: '', admin: '', ksiegowa: '', member: '', obcy: '' };
const ids = { osobaA: '', osoba2A: '', umowaA: '', umowa2A: '', osobaB: '', umowaB: '' };
const s = {} as Record<'owner' | 'admin' | 'ksiegowa' | 'member' | 'obcyNaA', SupabaseClient>;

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

const wynik = (netto = 400000) => ({
  rok: 2026,
  dataPrzychodu: '2026-06-10',
  przychodGr: KWOTA_ZNACZNIK,
  nettoGr: netto,
  ostrzezenia: [],
});

const rachunek = (extra: Record<string, unknown> = {}) => ({
  tenant_id: ORG_A,
  osoba_id: ids.osobaA,
  umowa_id: ids.umowaA,
  rok: 2026,
  data_przychodu: '2026-06-10',
  wejscie: { przychodGr: KWOTA_ZNACZNIK },
  wynik: wynik(),
  ...extra,
});

async function nowySzkic(klient: SupabaseClient, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await klient.from('kadry_rachunki').insert(rachunek(extra)).select('id');
  if (r.error || !r.data) throw new Error(`szkic: ${r.error?.message}`);
  return (r.data as { id: string }[])[0].id;
}

describe.skipIf(!hasDatabase)('00299: rachunki zlecenia i dzieła na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const who of Object.keys(EMAILS) as Kto[]) users[who] = await userId(EMAILS[who]);
    const tenants = await admin.from('tenants').upsert(
      [
        { id: ORG_A, nip: NIP, name: 'Firma A Rachunki', address_json: { countryCode: 'PL', addressLine1: 'ul. Przykładowa 1', addressLine2: '00-001 Warszawa' } },
        { id: ORG_B, nip: NIP, name: 'Firma B Rachunki', address_json: { countryCode: 'PL', addressLine1: 'ul. Inna 2', addressLine2: '00-002 Warszawa' } },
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
    const osoby = await admin
      .from('kadry_osoby')
      .insert([
        { tenant_id: ORG_A, imie: 'Jan', nazwisko: 'Pierwszy', dane_osobowe_enc: SZYFROGRAM },
        { tenant_id: ORG_A, imie: 'Ewa', nazwisko: 'Druga', dane_osobowe_enc: SZYFROGRAM },
        { tenant_id: ORG_B, imie: 'Ola', nazwisko: 'Obca', dane_osobowe_enc: SZYFROGRAM },
      ])
      .select('id, tenant_id, nazwisko');
    if (osoby.error || !osoby.data) throw new Error(`osoby: ${osoby.error?.message}`);
    const o = (n: string) => (osoby.data as { id: string; nazwisko: string }[]).find((x) => x.nazwisko === n)!.id;
    ids.osobaA = o('Pierwszy');
    ids.osoba2A = o('Druga');
    ids.osobaB = o('Obca');
    const umowy = await admin
      .from('kadry_umowy')
      .insert([
        { tenant_id: ORG_A, osoba_id: ids.osobaA, typ: 'zlecenie', data_zawarcia: '2026-03-01', data_od: '2026-03-01' },
        { tenant_id: ORG_A, osoba_id: ids.osoba2A, typ: 'zlecenie', data_zawarcia: '2026-03-01', data_od: '2026-03-01' },
        { tenant_id: ORG_B, osoba_id: ids.osobaB, typ: 'zlecenie', data_zawarcia: '2026-03-01', data_od: '2026-03-01' },
      ])
      .select('id, osoba_id');
    if (umowy.error || !umowy.data) throw new Error(`umowy: ${umowy.error?.message}`);
    const u = (osoba: string) => (umowy.data as { id: string; osoba_id: string }[]).find((x) => x.osoba_id === osoba)!.id;
    ids.umowaA = u(ids.osobaA);
    ids.umowa2A = u(ids.osoba2A);
    ids.umowaB = u(ids.osobaB);
    s.owner = await signedIn('owner', ORG_A);
    s.admin = await signedIn('admin', ORG_A);
    s.ksiegowa = await signedIn('ksiegowa', ORG_A);
    s.member = await signedIn('member', ORG_A);
    s.obcyNaA = await signedIn('obcy', ORG_A);
  });

  afterAll(() => undefined);

  it('właściciel i administrator zapisują szkic, księgowa tylko czyta, członek i obca firma nic nie widzą', async () => {
    const idOwner = await nowySzkic(s.owner, { osoba_id: ids.osoba2A, umowa_id: ids.umowa2A });
    await nowySzkic(s.admin, { osoba_id: ids.osoba2A, umowa_id: ids.umowa2A });
    expect((await s.ksiegowa.from('kadry_rachunki').select('id').eq('id', idOwner)).data).toEqual([{ id: idOwner }]);
    expect((await s.ksiegowa.from('kadry_rachunki').insert(rachunek())).error).not.toBeNull();
    expect((await s.member.from('kadry_rachunki').select('id').eq('tenant_id', ORG_A)).data ?? []).toEqual([]);
    expect((await s.obcyNaA.from('kadry_rachunki').select('id').eq('tenant_id', ORG_A)).data ?? []).toEqual([]);
    expect((await s.member.from('kadry_rachunki').insert(rachunek())).error).not.toBeNull();
    const anon = await anonClient().from('kadry_rachunki').select('id');
    expect(anon.error !== null || (anon.data ?? []).length === 0).toBe(true);
    const upd = await s.ksiegowa.from('kadry_rachunki').update({ rok: 2027 }).eq('id', idOwner).select('id');
    expect(upd.data ?? []).toEqual([]);
  });

  it('nowy rachunek zaczyna jako szkic, umowa i osoba muszą być z jednej firmy', async () => {
    const wprost = await admin.from('kadry_rachunki').insert(rachunek({ status: 'zatwierdzony' }));
    expect(wprost.error?.code).toBe('23514');
    expect(wprost.error?.message).toContain('nowy rachunek zaczyna jako szkic');
    const obca = await admin.from('kadry_rachunki').insert(rachunek({ umowa_id: ids.umowaB }));
    expect(obca.error?.code).toBe('23514');
    expect(obca.error?.message).toContain('umowa spoza firmy albo innej osoby rachunku');
  });

  it('zatwierdzony rachunek jest niezmienny: UPDATE i DELETE odrzucone także dla service_role', async () => {
    const id = await nowySzkic(s.owner);
    const ok = await s.owner.from('kadry_rachunki').update({ status: 'zatwierdzony' }).eq('id', id).select('status, zatwierdzony_at, zatwierdzony_by');
    expect(ok.error).toBeNull();
    expect((ok.data as { status: string; zatwierdzony_at: string | null; zatwierdzony_by: string | null }[])[0]).toMatchObject({
      status: 'zatwierdzony',
      zatwierdzony_by: users.owner,
    });
    expect((ok.data as { zatwierdzony_at: string | null }[])[0].zatwierdzony_at).not.toBeNull();
    for (const zmiana of [{ wynik: wynik(1) }, { status: 'szkic' }, { rok: 2025 }]) {
      const r = await admin.from('kadry_rachunki').update(zmiana).eq('id', id);
      expect(r.error?.code).toBe('23514');
      expect(r.error?.message).toContain('rachunek zatwierdzony jest niezmienny');
    }
    const usun = await admin.from('kadry_rachunki').delete().eq('id', id);
    expect(usun.error?.code).toBe('23514');
    expect(usun.error?.message).toContain('rachunek zatwierdzony nie podlega usunięciu');
    expect((await admin.from('kadry_rachunki').select('wynik').eq('id', id)).data).toEqual([{ wynik: wynik() }]);
  });

  it('zatwierdzenie nie zmienia wyliczenia ani wejścia', async () => {
    const id = await nowySzkic(s.owner, { osoba_id: ids.osoba2A, umowa_id: ids.umowa2A });
    const r = await admin.from('kadry_rachunki').update({ status: 'zatwierdzony', wynik: wynik(1) }).eq('id', id);
    expect(r.error?.code).toBe('23514');
    expect(r.error?.message).toContain('zatwierdzenie nie zmienia wyliczenia');
  });

  it('szkic nie może mieć znaczników zatwierdzenia ani zmienić osoby, umowy i firmy', async () => {
    const id = await nowySzkic(s.owner);
    const a = await admin.from('kadry_rachunki').update({ zatwierdzony_at: new Date().toISOString() }).eq('id', id);
    expect(a.error?.code).toBe('23514');
    const b = await admin.from('kadry_rachunki').update({ osoba_id: ids.osoba2A }).eq('id', id);
    expect(b.error?.code).toBe('23514');
    expect(b.error?.message).toContain('firma, osoba, umowa i odwołanie rachunku są niezmienne');
    const c = await admin.from('kadry_rachunki').update({ wynik: wynik(123) }).eq('id', id).select('wynik');
    expect(c.error).toBeNull();
  });

  it('zatwierdzenie szkicu sprzed późniejszego zatwierdzenia tej osoby w tym roku jest odrzucone', async () => {
    const osoba = ids.osoba2A;
    const umowa = ids.umowa2A;
    const pierwszy = await nowySzkic(s.owner, { osoba_id: osoba, umowa_id: umowa });
    const drugi = await nowySzkic(s.owner, { osoba_id: osoba, umowa_id: umowa });
    expect((await s.owner.from('kadry_rachunki').update({ status: 'zatwierdzony' }).eq('id', pierwszy)).error).toBeNull();
    const odrzucony = await s.owner.from('kadry_rachunki').update({ status: 'zatwierdzony' }).eq('id', drugi);
    expect(odrzucony.error?.code).toBe('23514');
    expect(odrzucony.error?.message).toContain('po ostatnim przeliczeniu zatwierdzono inny rachunek tej osoby');
    // Przeliczenie szkicu (nowy updated_at) odblokowuje zatwierdzenie.
    expect((await s.owner.from('kadry_rachunki').update({ wynik: wynik(399999) }).eq('id', drugi)).error).toBeNull();
    expect((await s.owner.from('kadry_rachunki').update({ status: 'zatwierdzony' }).eq('id', drugi)).error).toBeNull();
  });

  it('korekta: odwołanie tylko do zatwierdzonego rachunku tej samej osoby, jedna korekta na rachunek', async () => {
    const osoba = ids.osobaA;
    const szkic = await nowySzkic(s.owner);
    const naSzkic = await admin.from('kadry_rachunki').insert(rachunek({ koryguje_id: szkic }));
    expect(naSzkic.error?.code).toBe('23514');
    expect(naSzkic.error?.message).toContain('korygować można tylko zatwierdzony rachunek tej osoby');
    expect((await s.owner.from('kadry_rachunki').update({ status: 'zatwierdzony' }).eq('id', szkic)).error).toBeNull();
    const innaOsoba = await admin.from('kadry_rachunki').insert(rachunek({ koryguje_id: szkic, osoba_id: ids.osoba2A, umowa_id: ids.umowa2A }));
    expect(innaOsoba.error?.code).toBe('23514');
    const korekta = await s.owner.from('kadry_rachunki').insert(rachunek({ koryguje_id: szkic, osoba_id: osoba })).select('id, status, koryguje_id');
    expect(korekta.error).toBeNull();
    expect((korekta.data as { status: string; koryguje_id: string }[])[0]).toMatchObject({ status: 'szkic', koryguje_id: szkic });
    const druga = await admin.from('kadry_rachunki').insert(rachunek({ koryguje_id: szkic }));
    expect(druga.error?.code).toBe('23505');
  });

  it('szkic korekty nie może zmienić roku ani daty na inny rok niż poprawiany rachunek', async () => {
    const osoba = ids.osoba2A;
    const umowa = ids.umowa2A;
    const pierwotny = await nowySzkic(s.owner, { osoba_id: osoba, umowa_id: umowa });
    expect((await s.owner.from('kadry_rachunki').update({ status: 'zatwierdzony' }).eq('id', pierwotny)).error).toBeNull();
    const korekta = await s.owner
      .from('kadry_rachunki')
      .insert(rachunek({ koryguje_id: pierwotny, osoba_id: osoba, umowa_id: umowa }))
      .select('id');
    expect(korekta.error).toBeNull();
    const kid = (korekta.data as { id: string }[])[0].id;
    const zly = await s.owner.from('kadry_rachunki').update({ rok: 2027, data_przychodu: '2027-02-10' }).eq('id', kid);
    expect(zly.error?.code).toBe('23514');
    expect(zly.error?.message).toContain('korekta musi zostać w roku poprawianego rachunku');
    const dobry = await s.owner.from('kadry_rachunki').update({ wynik: wynik(123456) }).eq('id', kid);
    expect(dobry.error).toBeNull();
  });

  it('wpisy audytu: zapis i zatwierdzenie, okres bez kwot', async () => {
    const id = await nowySzkic(s.admin, { osoba_id: ids.osoba2A, umowa_id: ids.umowa2A });
    expect((await s.admin.from('kadry_rachunki').update({ status: 'zatwierdzony' }).eq('id', id)).error).toBeNull();
    const log = await admin
      .from('audit_logs')
      .select('action, user_id, entity_type, metadata')
      .eq('entity_id', id)
      .like('action', 'kadry.%');
    expect(log.error).toBeNull();
    const akcje = (log.data ?? []).map((w) => w.action).sort();
    expect(akcje).toEqual(['kadry.rachunek_zapisany', 'kadry.rachunek_zatwierdzony']);
    const zatw = (log.data ?? []).find((w) => w.action === 'kadry.rachunek_zatwierdzony');
    expect(zatw?.user_id).toBe(users.admin);
    expect(zatw?.metadata).toMatchObject({ rok: 2026, okres: '2026-06' });
    expect(JSON.stringify(log.data)).not.toContain(String(KWOTA_ZNACZNIK));
    expect(JSON.stringify(log.data)).not.toContain('Druga');
  });
});
