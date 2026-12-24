import { readdirSync, readFileSync } from 'node:fs';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { czytajWersjeProfilu } from '@/lib/ksiegowosc/profil';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-099 na prawdziwej bazie: odpowiedzi przy składkach i etap „Mały ZUS plus”
 * w `tax_profiles`. Stare wiersze zostają bez odpowiedzi, a prawa do tabeli
 * są takie jak w 00166. Reszta profilu: tests/rls-ksiegowosc-profil.test.ts.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim() &&
    process.env.RLS_TEST_DATABASE_URL?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, { auth: { persistSession: false } })
  : (null as unknown as SupabaseClient);

const ORG = '00990099-0000-4000-8000-000000000001';
const INNA = '00990099-0000-4000-8000-000000000002';
const PASS = 'RlsSkladkiPytania2026Aa!';
const EMAIL = { wlasciciel: 'rls-z099-owner@ksef-saas.test', czlonek: 'rls-z099-member@ksef-saas.test', obcy: 'rls-z099-other@ksef-saas.test' };
const PROFIL = { tenant_id: ORG, forma: 'skala', stawka_domyslna: null, zus_etap: 'pelny' };
const MIGRACJE = 'supabase/migrations';
const PLIK = readdirSync(MIGRACJE).find((p) => p.endsWith('_skladki_pytania.sql'))!;

const konta: string[] = [];
async function konto(email: string): Promise<string> {
  const { data, error } = await admin.auth.admin.createUser({ email, password: PASS, email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  konta.push(data.user.id);
  return data.user.id;
}
async function sesja(email: string, firma: string): Promise<SupabaseClient> {
  const klient = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false }, global: { headers: { 'x-active-org': firma } } });
  const { error } = await klient.auth.signInWithPassword({ email, password: PASS });
  if (error) throw error;
  return klient;
}

type Wynik = { rows: Record<string, unknown>[] };
/** Polecenia rozdzielone średnikami idą jednym połączeniem; wynik ostatniego zapytania z wierszami. */
async function sql(tekst: string): Promise<Record<string, unknown>[]> {
  const pula = new PgBoss({ connectionString: getRlsTestDatabaseUrl() }).getDb() as unknown as {
    open(): Promise<void>; close(): Promise<void>; executeSql(t: string): Promise<Wynik | Wynik[]>;
  };
  await pula.open();
  try {
    const wynik = await pula.executeSql(tekst);
    return [wynik].flat().filter((w) => w.rows.length > 0).at(-1)?.rows ?? [];
  } finally {
    await pula.close();
  }
}

async function sprzataj() {
  for (const org of [ORG, INNA]) {
    await admin.from('tax_profiles').delete().eq('tenant_id', org);
    await admin.from('memberships').delete().eq('organization_id', org);
    await admin.from('tenants').delete().eq('id', org);
  }
}

describe.skipIf(!hasDatabase)('Z-099: odpowiedzi przy składkach na prawdziwej bazie', () => {
  beforeAll(async () => {
    await sprzataj();
    const { data } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
    for (const u of data.users) if (Object.values(EMAIL).includes(u.email ?? '')) await admin.auth.admin.deleteUser(u.id);
    const [wlasciciel, czlonek, obcy] = [await konto(EMAIL.wlasciciel), await konto(EMAIL.czlonek), await konto(EMAIL.obcy)];
    const zapisy = [
      await admin.from('tenants').insert([{ id: ORG, nip: '9480000990', name: 'Firma Z-099' }, { id: INNA, nip: '9480000991', name: 'Inna firma Z-099' }]),
      await admin.from('users').upsert(konta.map((id) => ({ id, name: 'Z-099' })), { onConflict: 'id' }),
      await admin.from('memberships').insert([
        { organization_id: ORG, user_id: wlasciciel, role: 'owner', status: 'active' },
        { organization_id: ORG, user_id: czlonek, role: 'member', status: 'active' },
        { organization_id: INNA, user_id: obcy, role: 'owner', status: 'active' },
      ]),
    ];
    for (const { error } of zapisy) if (error) throw error;
  });

  afterAll(async () => {
    await sprzataj();
    for (const id of konta) await admin.auth.admin.deleteUser(id);
  });

  it('wiersz sprzed migracji zostaje bez odpowiedzi i bez innych zmian, a drugie wykonanie niczego nie zmienia', async () => {
    const migracja = readFileSync(`${MIGRACJE}/${PLIK}`, 'utf8');
    // Stan sprzed migracji odtworzony w transakcji, którą na końcu cofamy.
    const wiersze = await sql(`
      BEGIN;
      ALTER TABLE public.tax_profiles DROP COLUMN zus_inne_osoby, DROP COLUMN zus_wylaczenie_ulg, DROP CONSTRAINT tax_profiles_zus_etap_check;
      ALTER TABLE public.tax_profiles ADD CONSTRAINT tax_profiles_zus_etap_check CHECK (zus_etap IN ('ulga_na_start', 'preferencyjny', 'pelny', 'etat_obok')) NOT VALID;
      INSERT INTO public.tax_profiles (tenant_id, valid_from, forma, zus_etap, zus_od, chorobowe) VALUES ('${ORG}', '2026-01-01', 'skala', 'preferencyjny', '2026-01-01', TRUE);
      CREATE TEMP TABLE przed ON COMMIT DROP AS SELECT to_jsonb(p) AS w FROM public.tax_profiles p WHERE tenant_id = '${ORG}';
      ${migracja}
      ${migracja}
      SELECT to_jsonb(p) - 'zus_inne_osoby' - 'zus_wylaczenie_ulg' = przed.w AS bez_zmian, p.zus_inne_osoby, p.zus_wylaczenie_ulg
        FROM public.tax_profiles p, przed WHERE p.tenant_id = '${ORG}';
      ROLLBACK;`);
    expect(wiersze).toEqual([{ bez_zmian: true, zus_inne_osoby: null, zus_wylaczenie_ulg: null }]);
  });

  it('właściciel zapisuje „Mały ZUS plus” z odpowiedziami i czyta je kodem aplikacji', async () => {
    const wlasciciel = await sesja(EMAIL.wlasciciel, ORG);
    const zapisy = [
      await wlasciciel.from('tax_profiles').insert({ ...PROFIL, valid_from: '2026-01-01', zus_etap: 'maly_zus_plus', zus_inne_osoby: 'nie' }),
      await wlasciciel.from('tax_profiles').insert({ ...PROFIL, valid_from: '2026-05-01', zus_etap: 'preferencyjny', zus_od: '2026-05-01', zus_inne_osoby: 'tak', zus_wylaczenie_ulg: 'nie_wiem' }),
      await wlasciciel.from('tax_profiles').insert({ ...PROFIL, valid_from: '2026-09-01' }),
    ];
    for (const { error } of zapisy) expect(error).toBeNull();
    expect((await czytajWersjeProfilu(wlasciciel, ORG)).map((w) => [w.zusEtap, w.inneOsoby, w.wylaczenieUlg])).toEqual([
      ['maly_zus_plus', 'nie', null],
      ['preferencyjny', 'tak', 'nie_wiem'],
      ['pelny', null, null],
    ]);
  });

  it('CHECK odrzuca inny etap i inną odpowiedź', async () => {
    const wlasciciel = await sesja(EMAIL.wlasciciel, ORG);
    for (const [z, warunek] of [
      [{ zus_etap: 'maly_zus' }, 'tax_profiles_zus_etap_check'],
      [{ zus_inne_osoby: 'moze' }, 'tax_profiles_zus_inne_osoby_check'],
      [{ zus_wylaczenie_ulg: '' }, 'tax_profiles_zus_wylaczenie_ulg_check'],
    ] as const) {
      const { error } = await wlasciciel.from('tax_profiles').insert({ ...PROFIL, valid_from: '2026-10-01', ...z });
      expect([error?.code, error?.message]).toEqual(['23514', expect.stringContaining(warunek)]);
    }
  });

  it('członek firmy nie zmienia odpowiedzi, a inna firma ich nie widzi', async () => {
    const czlonek = await sesja(EMAIL.czlonek, ORG);
    const zmiana = await czlonek.from('tax_profiles').update({ zus_inne_osoby: 'nie' }).eq('tenant_id', ORG).select('id');
    expect(zmiana.data ?? []).toEqual([]);
    const obcy = await sesja(EMAIL.obcy, INNA);
    expect((await obcy.from('tax_profiles').select('zus_inne_osoby').eq('tenant_id', ORG)).data).toEqual([]);
    const { data } = await admin.from('tax_profiles').select('zus_inne_osoby').eq('tenant_id', ORG).order('valid_from');
    expect(data?.map((w) => w.zus_inne_osoby)).toEqual(['nie', 'tak', null]);
  });

  it('prawa do tabeli jak w 00166: bez praw dla anon i bez DELETE dla zalogowanych', async () => {
    const wiersze = await sql(`
      SELECT r.rola, string_agg(p.prawo, ', ' ORDER BY p.prawo) AS prawa
        FROM (VALUES ('anon'), ('authenticated'), ('service_role')) r(rola)
        CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(prawo)
       WHERE has_table_privilege(r.rola, 'public.tax_profiles', p.prawo) GROUP BY r.rola ORDER BY r.rola`);
    expect(wiersze).toEqual([
      { rola: 'authenticated', prawa: 'INSERT, SELECT, UPDATE' },
      { rola: 'service_role', prawa: 'DELETE, INSERT, SELECT, UPDATE' },
    ]);
    const polityki = await sql(`SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tax_profiles' ORDER BY 1`);
    expect(polityki.map((p) => p.policyname)).toEqual(['tax_profiles_insert_owner_admin', 'tax_profiles_select_own_tenant', 'tax_profiles_update_owner_admin']);
  });
});
