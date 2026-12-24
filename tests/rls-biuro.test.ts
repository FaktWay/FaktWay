import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { zapiszNazweDemoAction } from '@/app/actions/biuro-demo';
import { czytajBiuroKlienta } from '@/lib/biuro/biuro-klienta';
import type { BiuroFirmyRow, BiuroRow } from '@/lib/biuro/db-types';
import { biuroDemo, firmyPozaBiurem } from '@/lib/biuro/dostep';

import { getRlsTestEnvironment } from './helpers/rls-environment';

// Tylko flaga: w bazie testowej jest wyłączona i wspólna dla wszystkich plików. Jej odczyt sprawdza tests/unit/biuro-klienta.test.ts.
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: async () => true, getGlobalFlag: async () => true }));

// Akcja i ekran „Dane demo” czytają sesję z ciasteczek; tu dostają zalogowanego klienta tej bazy.
const sesja = vi.hoisted(() => ({ klient: null as unknown }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => sesja.klient, createAdminClient: () => { throw new Error('bez klienta administracyjnego'); } }));
vi.mock('@/lib/supabase/auth-context', () => ({
  ActionAuthError: class extends Error {},
  requireVerifiedUser: async () => ({ supabase: sesja.klient }),
}));

/**
 * 00243 na prawdziwej bazie (Z-003): biuro, jego pracownicy i klienci.
 *
 * Biuro A: właściciel, pracownik, dwie firmy klientów. Biuro B: właściciel
 * i jedna firma. Członkostwo w biurze nie otwiera danych firm: te daje tylko
 * `memberships`. Nikt nie pisze do tabel wprost, zmienia tylko
 * `biuro_zmien_dane` wołane przez właściciela tego biura.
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

const BIURO_A = '00243243-0000-4000-8000-00000000000a';
const BIURO_B = '00243243-0000-4000-8000-00000000000b';
const FIRMA_A1 = '00243243-0000-4000-8000-000000000001';
const FIRMA_A2 = '00243243-0000-4000-8000-000000000002';
const FIRMA_B1 = '00243243-0000-4000-8000-000000000003';
const FIRMA_BEZ_BIURA = '00243243-0000-4000-8000-000000000004';
const FIRMY = [FIRMA_A1, FIRMA_A2, FIRMA_B1, FIRMA_BEZ_BIURA];
const PLIK = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f.png';
const LOGO_A = `biura/${BIURO_A}/logo/${PLIK}`;
const PASS = 'RlsBiuroPass2026Aa!';

const OSOBY = ['wlasciciel-a', 'pracownik-a', 'wlasciciel-b', 'klient-a1', 'klient-bez-biura'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const email = (o: Osoba) => `rls-biuro-${o}@ksef-saas.test`;

function klient(org?: string): SupabaseClient {
  return createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: org ? { 'x-active-org': org } : {} },
  });
}

async function zaloguj(osoba: Osoba, org?: string): Promise<SupabaseClient> {
  const c = klient(org);
  const { error } = await c.auth.signInWithPassword({ email: email(osoba), password: PASS });
  if (error) throw error;
  return c;
}

async function userId(adres: string): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === adres);
    if (hit) return hit.id;
    if (data.users.length < 1000) break;
  }
  const { data, error } = await admin.auth.admin.createUser({ email: adres, password: PASS, email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

/** Zapis przygotowujący dane: błąd zatrzymuje test, a nie zostawia pustej tabeli. */
async function zapisz(tabela: string, wiersze: Record<string, unknown>[]) {
  const { error } = await admin.from(tabela).insert(wiersze);
  if (error) throw new Error(`${tabela}: ${error.message}`);
}

async function sprzatnij() {
  await admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]);
  for (const tabela of ['invoices', 'expenses']) await admin.from(tabela).delete().in('tenant_id', FIRMY);
  await admin.from('memberships').delete().in('organization_id', FIRMY);
  await admin.from('tenants').delete().in('id', FIRMY);
}

async function biuroA(): Promise<Pick<BiuroRow, 'nazwa' | 'logo_storage_key'>> {
  const { data, error } = await admin.from('biura').select('nazwa, logo_storage_key').eq('id', BIURO_A).single();
  if (error) throw error;
  return data;
}

/** Wszystkie wartości kolumny widoczne dla tej sesji; błąd odczytu to błąd testu, nie „nic nie widać”. */
async function widoczne(c: SupabaseClient, tabela: string, kolumna: string): Promise<string[]> {
  const { data, error } = await c.from(tabela).select(kolumna);
  expect(error, `${tabela}.${kolumna}`).toBeNull();
  return ((data ?? []) as unknown as Record<string, string>[]).map((w) => w[kolumna]!).sort();
}

describe.skipIf(!hasDatabase)('00243: biuro, pracownicy i klienci na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await userId(email(o));
    await sprzatnij();
    const { error } = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (error) throw error;
    await zapisz('tenants', [
      { id: FIRMA_A1, nip: '9480000050', name: 'Klient A1' },
      { id: FIRMA_A2, nip: '9480000067', name: 'Klient A2' },
      { id: FIRMA_B1, nip: '9480000073', name: 'Klient B1' },
      { id: FIRMA_BEZ_BIURA, nip: '9480000080', name: 'Firma bez biura' },
    ]);
    await zapisz('memberships', [
      { organization_id: FIRMA_A1, user_id: id['klient-a1'], role: 'owner', status: 'active' },
      { organization_id: FIRMA_BEZ_BIURA, user_id: id['klient-bez-biura'], role: 'owner', status: 'active' },
      // Pracownik biura A ma dostęp do firmy A1 (tak jak dziś księgowa), do A2 nie.
      { organization_id: FIRMA_A1, user_id: id['pracownik-a'], role: 'accountant', status: 'active' },
    ]);
    await zapisz('biura', [
      { id: BIURO_A, nazwa: 'Biuro testowe A', logo_storage_key: LOGO_A },
      { id: BIURO_B, nazwa: 'Biuro testowe B' },
    ]);
    await zapisz('biuro_pracownicy', [
      { biuro_id: BIURO_A, user_id: id['wlasciciel-a'], rola: 'wlasciciel' },
      { biuro_id: BIURO_A, user_id: id['pracownik-a'], rola: 'pracownik' },
      { biuro_id: BIURO_B, user_id: id['wlasciciel-b'], rola: 'wlasciciel' },
    ]);
    await zapisz('biuro_klienci', [
      { biuro_id: BIURO_A, tenant_id: FIRMA_A1, rodzaj: 'dzialalnosc' },
      { biuro_id: BIURO_A, tenant_id: FIRMA_A2, rodzaj: 'spolka' },
      { biuro_id: BIURO_B, tenant_id: FIRMA_B1, rodzaj: 'spolka' },
    ]);
    for (const firma of [FIRMA_A1, FIRMA_A2]) {
      await zapisz('invoices', [
        {
          tenant_id: firma, direction: 'outgoing', internal_number: 'FV/00243/1', invoice_type: 'VAT', invoice_kind: 'regular',
          issue_date: '2026-11-10', payment_due_date: '2026-11-24', seller_nip: '9480000050', buyer_nip: '1234567890',
          net_total: 100, vat_total: 23, gross_total: 123, ksef_status: 'draft',
          fa3_data: { internalNumber: 'FV/00243/1', type: 'VAT' }, seller_data: {}, buyer_data: { nip: '1234567890' },
        },
      ]);
      await zapisz('expenses', [
        {
          tenant_id: firma, created_by: id['klient-a1'], source: 'manual', seller_name: 'Dostawca testowy',
          issue_date: '2026-11-10', net_amount: 100, vat_amount: 23, gross_amount: 123,
        },
      ]);
    }
  }, 60_000);

  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it.each(['wlasciciel-a', 'pracownik-a'] as const)(
    '%s widzi tylko biuro A, jego pracowników i klientów, bez względu na aktywną firmę',
    async (osoba) => {
      for (const org of [undefined, FIRMA_A1, FIRMA_B1]) {
        const c = await zaloguj(osoba, org);
        expect(await widoczne(c, 'biura', 'id')).toEqual([BIURO_A]);
        expect(await widoczne(c, 'biuro_pracownicy', 'user_id')).toEqual([id['wlasciciel-a'], id['pracownik-a']].sort());
        expect(await widoczne(c, 'biuro_klienci', 'tenant_id')).toEqual([FIRMA_A1, FIRMA_A2]);
      }
    },
  );

  it('firmyPozaBiurem (Z-070): bez klientów swojego biura, bez względu na aktywną firmę; klient innego biura zostaje', async () => {
    const firmy = FIRMY.map((organizationId) => ({ organizationId }));
    const poza = async () => (await firmyPozaBiurem(firmy)).map((f) => f.organizationId);
    for (const org of [undefined, FIRMA_A1, FIRMA_BEZ_BIURA]) {
      sesja.klient = await zaloguj('pracownik-a', org);
      expect(await poza()).toEqual([FIRMA_B1, FIRMA_BEZ_BIURA]);
    }
    // Bez sesji baza odmawia odczytu: pusta lista, a nie klienci pokazani jako własne firmy.
    sesja.klient = klient();
    expect(await poza()).toEqual([]);
  });

  it('członek firmy klienta dostaje nazwę i logo swojego biura i nic więcej', async () => {
    const c = await zaloguj('klient-a1', FIRMA_A1);
    const { data, error } = await c.rpc('biuro_mojej_firmy');
    expect(error).toBeNull();
    expect(data).toEqual([{ nazwa: 'Biuro testowe A', logo_storage_key: LOGO_A }] satisfies BiuroFirmyRow[]);
    expect(await widoczne(c, 'biura', 'id')).toEqual([]);
    expect(await widoczne(c, 'biuro_pracownicy', 'user_id')).toEqual([]);
    expect(await widoczne(c, 'biuro_klienci', 'tenant_id')).toEqual([]);
  });

  it('moje_biura: pracownik dostaje listę identyfikatorów, klient pustą, niezalogowany odmowę (dostęp do panelu, Z-019)', async () => {
    const biura = async (c: SupabaseClient) => {
      const { data, error } = await c.rpc('moje_biura', {});
      expect(error).toBeNull();
      return data;
    };
    for (const osoba of ['wlasciciel-a', 'pracownik-a'] as const) expect(await biura(await zaloguj(osoba)), osoba).toEqual([BIURO_A]);
    expect(await biura(await zaloguj('wlasciciel-b'))).toEqual([BIURO_B]);
    expect(await biura(await zaloguj('klient-a1', FIRMA_A1))).toEqual([]);
    expect(await biura(await zaloguj('klient-bez-biura', FIRMA_BEZ_BIURA))).toEqual([]);
    expect((await klient(FIRMA_A1).rpc('moje_biura', {})).error?.code).toBe('42501');
  });

  it('nazwy biura nie dostaje: firma bez biura, nagłówek cudzej firmy, odebrane członkostwo, niezalogowany', async () => {
    const pusto = async (c: SupabaseClient) => {
      const { data, error } = await c.rpc('biuro_mojej_firmy');
      expect(error).toBeNull();
      expect(data).toEqual([]);
    };
    await pusto(await zaloguj('klient-bez-biura', FIRMA_BEZ_BIURA));
    await pusto(await zaloguj('klient-bez-biura', FIRMA_A1));
    await pusto(await zaloguj('klient-a1'));

    const czlonkostwo = (status: string) =>
      admin.from('memberships').update({ status }).eq('organization_id', FIRMA_A1).eq('user_id', id['klient-a1']);
    expect((await czlonkostwo('revoked')).error).toBeNull();
    try {
      await pusto(await zaloguj('klient-a1', FIRMA_A1));
    } finally {
      expect((await czlonkostwo('active')).error).toBeNull();
    }

    const anon = klient(FIRMA_A1);
    expect((await anon.rpc('biuro_mojej_firmy')).error?.code).toBe('42501');
    for (const tabela of ['biura', 'biuro_pracownicy', 'biuro_klienci']) {
      expect((await anon.from(tabela).select('*')).error?.code, tabela).toBe('42501');
    }
  });

  it('czytajBiuroKlienta (00246): członek firmy czyta tylko biuro swojej firmy, bez względu na nagłówek', async () => {
    for (const org of [undefined, FIRMA_A1, FIRMA_B1]) {
      const c = await zaloguj('klient-a1', org);
      expect(await czytajBiuroKlienta(c, FIRMA_A1)).toEqual({ biuroId: BIURO_A, nazwa: 'Biuro testowe A', logoKlucz: LOGO_A });
      // A2 ma to samo biuro, B1 inne: w żadnej z tych firm nie jest członkiem.
      for (const firma of [FIRMA_A2, FIRMA_B1, FIRMA_BEZ_BIURA]) expect(await czytajBiuroKlienta(c, firma), firma).toBeNull();
    }
  });

  it('czytajBiuroKlienta: członek innej firmy, odebrane członkostwo i praca w biurze bez membership nie dają nic', async () => {
    const obcy = await zaloguj('klient-bez-biura', FIRMA_A1);
    for (const firma of FIRMY) expect(await czytajBiuroKlienta(obcy, firma), firma).toBeNull();
    expect(await czytajBiuroKlienta(await zaloguj('wlasciciel-a', FIRMA_A1), FIRMA_A1)).toBeNull();

    const czlonkostwo = (status: string) =>
      admin.from('memberships').update({ status }).eq('organization_id', FIRMA_A1).eq('user_id', id['klient-a1']);
    expect((await czlonkostwo('revoked')).error).toBeNull();
    try {
      expect(await czytajBiuroKlienta(await zaloguj('klient-a1', FIRMA_A1), FIRMA_A1)).toBeNull();
    } finally {
      expect((await czlonkostwo('active')).error).toBeNull();
    }

    const anon = klient(FIRMA_A1);
    expect((await anon.rpc('biuro_klienta', { p_tenant: FIRMA_A1 })).error?.code).toBe('42501');
    await expect(czytajBiuroKlienta(anon, FIRMA_A1)).rejects.toThrow('Nie udało się odczytać biura firmy');
  });

  it('czytajBiuroKlienta: klient administracyjny (zadania w tle) dostaje biuro wskazanej firmy', async () => {
    expect(await czytajBiuroKlienta(admin, FIRMA_A2)).toEqual({ biuroId: BIURO_A, nazwa: 'Biuro testowe A', logoKlucz: LOGO_A });
    expect(await czytajBiuroKlienta(admin, FIRMA_B1)).toEqual({ biuroId: BIURO_B, nazwa: 'Biuro testowe B', logoKlucz: null });
    expect(await czytajBiuroKlienta(admin, FIRMA_BEZ_BIURA)).toBeNull();
  });

  it('członkostwo w biurze bez membership nie daje faktur, kosztów ani wiersza firmy; z membership daje', async () => {
    for (const tabela of ['invoices', 'expenses']) {
      const wlasciciel = await zaloguj('wlasciciel-a', FIRMA_A2);
      expect(await widoczne(wlasciciel, tabela, 'tenant_id')).toEqual([]);
      const pracownikA2 = await zaloguj('pracownik-a', FIRMA_A2);
      expect(await widoczne(pracownikA2, tabela, 'tenant_id')).toEqual([]);
      // Kontrola: ta sama osoba z membership w A1 czyta, więc pusty wynik wyżej to nie błąd danych.
      const pracownikA1 = await zaloguj('pracownik-a', FIRMA_A1);
      expect(await widoczne(pracownikA1, tabela, 'tenant_id')).toEqual([FIRMA_A1]);
    }
    const wlasciciel = await zaloguj('wlasciciel-a', FIRMA_A2);
    expect(await widoczne(wlasciciel, 'tenants', 'id')).toEqual([]);
  });

  it('zapis wprost do tabel biura jest odrzucony, także dla właściciela biura', async () => {
    const c = await zaloguj('wlasciciel-a', FIRMA_A1);
    const proby = [
      c.from('biura').insert({ nazwa: 'Nowe biuro' }),
      c.from('biura').update({ nazwa: 'Zmiana' }).eq('id', BIURO_A),
      c.from('biura').delete().eq('id', BIURO_A),
      c.from('biuro_pracownicy').insert({ biuro_id: BIURO_B, user_id: id['wlasciciel-a'], rola: 'wlasciciel' }),
      c.from('biuro_pracownicy').update({ rola: 'wlasciciel' }).eq('user_id', id['pracownik-a']),
      c.from('biuro_pracownicy').delete().eq('user_id', id['pracownik-a']),
      c.from('biuro_klienci').insert({ biuro_id: BIURO_A, tenant_id: FIRMA_BEZ_BIURA, rodzaj: 'spolka' }),
      c.from('biuro_klienci').update({ rodzaj: 'spolka' }).eq('tenant_id', FIRMA_A1),
      c.from('biuro_klienci').delete().eq('tenant_id', FIRMA_A1),
    ];
    const kody = (await Promise.all(proby)).map((r) => r.error?.code);
    expect(kody).toEqual(proby.map(() => '42501'));
  });

  it('firma ma najwyżej jedno biuro, a rola i rodzaj tylko z listy', async () => {
    const drugie = await admin.from('biuro_klienci').insert({ biuro_id: BIURO_B, tenant_id: FIRMA_A1, rodzaj: 'spolka' });
    expect(drugie.error?.code).toBe('23505');
    const rodzaj = await admin.from('biuro_klienci').insert({ biuro_id: BIURO_A, tenant_id: FIRMA_BEZ_BIURA, rodzaj: 'inne' });
    expect(rodzaj.error?.code).toBe('23514');
    const rola = await admin.from('biuro_pracownicy').insert({ biuro_id: BIURO_A, user_id: id['wlasciciel-b'], rola: 'admin' });
    expect(rola.error?.code).toBe('23514');
  });

  it('biuro_zmien_dane: właściciel zmienia nazwę i logo, a zmiana trafia do dziennika', async () => {
    const c = await zaloguj('wlasciciel-a');
    // Dziennik jest tylko do dopisywania, więc liczy się przyrost, a nie sam wpis (mógł zostać z innego przebiegu).
    const wpisy = async () => {
      const { data, error } = await admin
        .from('audit_logs')
        .select('user_id, tenant_id, metadata')
        .eq('entity_id', BIURO_A)
        .eq('action', 'biuro.updated')
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data;
    };
    const przed = (await wpisy()).length;
    const zmien = (nazwa: string, logo: string | null) =>
      c.rpc('biuro_zmien_dane', { p_biuro: BIURO_A, p_nazwa: nazwa, p_logo_storage_key: logo });
    try {
      expect((await zmien('  Biuro po zmianie ', null)).error).toBeNull();
      expect(await biuroA()).toEqual({ nazwa: 'Biuro po zmianie', logo_storage_key: null });
      // Ponowienie z tymi samymi danymi przechodzi i nie dopisuje drugiego wpisu.
      expect((await zmien('Biuro po zmianie', null)).error).toBeNull();
      const po = await wpisy();
      expect(po).toHaveLength(przed + 1);
      expect(po[0]).toEqual({
        user_id: id['wlasciciel-a'],
        tenant_id: null,
        metadata: { nazwa_zmieniona: true, logo_zmienione: true },
      });

      for (const nazwa of [' ', 'Zła\nnazwa', String.fromCharCode(160, 160), 'x'.repeat(121)]) {
        expect((await zmien(nazwa, null)).error?.code, JSON.stringify(nazwa)).toBe('23514');
      }
      // Logo tylko z katalogu tego biura: klucz decyduje, czyj plik zobaczy klient.
      for (const logo of [`biura/${BIURO_B}/logo/${PLIK}`, `tenants/${FIRMA_A1}/logo/${PLIK}`, `biura/${BIURO_A}/logo/../${PLIK}`]) {
        expect((await zmien('Biuro po zmianie', logo)).error?.code, logo).toBe('23514');
      }
      expect(await biuroA()).toEqual({ nazwa: 'Biuro po zmianie', logo_storage_key: null });
    } finally {
      expect((await zmien('Biuro testowe A', LOGO_A)).error).toBeNull();
    }
  });

  it.each([
    ['pracownik tego biura', 'pracownik-a'],
    ['właściciel innego biura', 'wlasciciel-b'],
    ['członek firmy klienta', 'klient-a1'],
  ] as const)('biuro_zmien_dane odmawia: %s, a dane zostają', async (_opis, osoba) => {
    const przed = await biuroA();
    const c = await zaloguj(osoba, FIRMA_A1);
    const { error } = await c.rpc('biuro_zmien_dane', { p_biuro: BIURO_A, p_nazwa: 'Przejęte', p_logo_storage_key: null });
    expect(error?.code).toBe('42501');
    expect(error?.message).toBe('insufficient_role');
    expect(await biuroA()).toEqual(przed);
  });

  it('„Dane demo” (Z-040): nazwę zmienia tylko właściciel biura demo, a klient ją widzi; logo zostaje', async () => {
    const proba = async (osoba: Osoba, nazwa: string) => {
      sesja.klient = await zaloguj(osoba);
      return { widzi: (await biuroDemo())?.id ?? null, zapis: (await zapiszNazweDemoAction({ nazwa })).success };
    };
    const ustawDemo = async (demo: boolean) => expect((await admin.from('biura').update({ demo }).eq('id', BIURO_A)).error).toBeNull();
    const przed = await biuroA();
    expect(await proba('wlasciciel-a', 'Bez demo')).toEqual({ widzi: null, zapis: false });
    await ustawDemo(true);
    try {
      // Pracownik widzi przez RLS także wiersz właściciela, a mimo to dostaje odmowę.
      for (const osoba of ['pracownik-a', 'wlasciciel-b', 'klient-a1'] as const) {
        expect(await proba(osoba, 'Przejęte'), osoba).toEqual({ widzi: null, zapis: false });
      }
      expect(await biuroA()).toEqual(przed);
      expect(await proba('wlasciciel-a', '<b>Demo</b>')).toEqual({ widzi: BIURO_A, zapis: true });
      const uKlienta = await czytajBiuroKlienta(await zaloguj('klient-a1', FIRMA_A1), FIRMA_A1);
      expect(uKlienta).toEqual({ biuroId: BIURO_A, nazwa: '<b>Demo</b>', logoKlucz: LOGO_A });
    } finally {
      expect((await admin.from('biura').update({ demo: false, ...przed }).eq('id', BIURO_A)).error).toBeNull();
    }
  });

  it('biuro_zmien_dane odmawia niezalogowanemu, a dane zostają', async () => {
    const przed = await biuroA();
    const { error } = await klient().rpc('biuro_zmien_dane', { p_biuro: BIURO_A, p_nazwa: 'Przejęte', p_logo_storage_key: null });
    expect(error?.code).toBe('42501');
    expect(await biuroA()).toEqual(przed);
  });

  it('biuroEnabled jest w bazie i jest wyłączona', async () => {
    const { data, error } = await admin.from('global_feature_flags').select('enabled').eq('flag', 'biuroEnabled').maybeSingle();
    expect(error).toBeNull();
    expect(data).toEqual({ enabled: false });
  });
});
