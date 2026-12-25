import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00249 na prawdziwej bazie (Z-033): powiadomienia od biura z `zapytajKlienta`
 * i `powiadomOKwotach`, przez `biuro_klienta` (00246) i `app_notification_publish`
 * (00188, od 00273 bez pracowników biura, które prowadzi firmę). Bez 00249 CHECK odrzuca oba rodzaje. Atrapa: tylko flagi, w bazie
 * testowej wspólne dla wszystkich plików.
 */

const m = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled' || flaga === 'pytaniaKlientaEnabled',
}));

import { APP_NOTIFICATION_KINDS } from '@/lib/app-notifications/types';
import { powiadomRanoOPytaniach } from '@/lib/biuro/pytania-rano';
import { firmyBezPowiadomieniaOKwotach, powiadomOKwotach } from '@/lib/biuro/powiadomienia';
import { zapytajKlienta, type Pytanie } from '@/lib/flo/functions/pytanie-klienta';
import { todayInWarsaw } from '@/lib/format/warsaw-date';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const bezSesji = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, bezSesji)
  : (null as unknown as SupabaseClient);
m.client = admin;

const BIURO = '00249249-0000-4000-8000-00000000000a';
const FIRMA = '00249249-0000-4000-8000-000000000001';
const DRUGA_FIRMA = '00249249-0000-4000-8000-000000000002';
const FIRMA_BEZ_BIURA = '00249249-0000-4000-8000-000000000003';
/** Jedyny aktywny członek to pracownik biura, które prowadzi tę firmę. */
const FIRMA_BEZ_KLIENTA = '00249249-0000-4000-8000-000000000004';
/** Jej pytania powstają po cichu i czekają na poranny wpis (Z-134). */
const FIRMA_RANO = '00249249-0000-4000-8000-000000000005';
const INNE_BIURO = '00249249-0000-4000-8000-00000000000b';
const FIRMY = [FIRMA, DRUGA_FIRMA, FIRMA_BEZ_BIURA, FIRMA_BEZ_KLIENTA, FIRMA_RANO];
const OSOBY = ['klient', 'zawieszony', 'obcy', 'pracownik', 'pracownik-innego'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const email = (o: Osoba) => `rls-biuro-powiadomienia-${o}@ksef-saas.test`;
const PASS = 'RlsBiuroPowiadomienia2026Aa!';
const przelew = (nr: number): Pytanie => ({
  rodzaj: 'payment.unknown', operacjaId: `00249249-1111-4000-8000-00000000000${nr}`, kwotaGr: 230_000, waluta: 'PLN',
  odbiorca: 'Jan Testowy', data: '2026-10-31',
});

async function ok<T extends { error: { message: string } | null }>(zapytanie: PromiseLike<T>): Promise<T> {
  const wynik = await zapytanie;
  if (wynik.error) throw new Error(wynik.error.message);
  return wynik;
}

async function konto(adres: string): Promise<string> {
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

async function dzwonek(osoba: Osoba, org: string) {
  const c = createClient(environment!.url, environment!.anonKey, { ...bezSesji, global: { headers: { 'x-active-org': org } } });
  const { error } = await c.auth.signInWithPassword({ email: email(osoba), password: PASS });
  if (error) throw error;
  return (await ok(c.from('app_notifications').select('tenant_id, kind, object_key, title, link').order('created_at'))).data;
}

async function sprzatnij() {
  await ok(admin.from('biura').delete().in('id', [BIURO, INNE_BIURO]));
  for (const tabela of ['app_notifications', 'flo_proposals', 'flo_kind_flags', 'expenses']) {
    await ok(admin.from(tabela).delete().in('tenant_id', FIRMY));
  }
  await ok(admin.from('memberships').delete().in('organization_id', FIRMY));
}

describe.skipIf(!hasDatabase)('00249: powiadomienia od biura na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await konto(email(o));
    await sprzatnij();
    await ok(admin.from('tenants').upsert(FIRMY.map((f, i) => ({ id: f, nip: '1234567890', name: `Firma 00249 ${i}` })), { onConflict: 'id' }));
    await ok(admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' }));
    await ok(admin.from('memberships').insert([
      { organization_id: FIRMA, user_id: id.klient, role: 'owner', status: 'active' },
      { organization_id: FIRMA, user_id: id.zawieszony, role: 'member', status: 'suspended' },
      { organization_id: FIRMA, user_id: id.pracownik, role: 'accountant', status: 'active' },
      { organization_id: FIRMA, user_id: id['pracownik-innego'], role: 'member', status: 'active' },
      { organization_id: FIRMA_BEZ_KLIENTA, user_id: id.pracownik, role: 'accountant', status: 'active' },
      { organization_id: FIRMA_RANO, user_id: id.klient, role: 'owner', status: 'active' },
      { organization_id: FIRMA_RANO, user_id: id.pracownik, role: 'accountant', status: 'active' },
      { organization_id: DRUGA_FIRMA, user_id: id.obcy, role: 'owner', status: 'active' },
      { organization_id: FIRMA_BEZ_BIURA, user_id: id.obcy, role: 'owner', status: 'active' },
    ]));
    await ok(admin.from('biura').insert([{ id: BIURO, nazwa: 'Wzorcowe' }, { id: INNE_BIURO, nazwa: 'Inne' }]));
    await ok(admin.from('biuro_pracownicy').insert([
      { biuro_id: BIURO, user_id: id.pracownik, rola: 'wlasciciel' },
      { biuro_id: INNE_BIURO, user_id: id['pracownik-innego'], rola: 'pracownik' },
    ]));
    await ok(admin.from('biuro_klienci').insert([FIRMA, DRUGA_FIRMA, FIRMA_BEZ_KLIENTA, FIRMA_RANO].map((f) => ({ biuro_id: BIURO, tenant_id: f, rodzaj: 'dzialalnosc' }))));
    await ok(admin.from('flo_kind_flags').insert(
      [FIRMA, FIRMA_BEZ_BIURA].map((f) => ({ tenant_id: f, kind: 'payment.unknown', enabled: true, reason: 'test' })),
    ));
  }, 60_000);

  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it('pytania i kwoty widzi aktywny członek tej firmy, także z innego biura, ale nie pracownik biura, które ją prowadzi; ponowienie nic nie dodaje', async () => {
    // Zdjęcie kosztu czeka już wcześniej i też jest pytaniem; koszt z KSeF nie jest.
    for (const source of ['manual', 'ksef_inbox']) {
      const { data } = await ok(admin.from('expenses').insert({
        tenant_id: FIRMA, created_by: id.klient, source, seller_name: 'Stacja Testowa', issue_date: '2026-11-12',
        net_amount: 100, vat_amount: 23, gross_amount: 123,
      }).select('id').single());
      await ok(admin.from('flo_proposals').insert({
        tenant_id: FIRMA, kind: 'expense.review', topic_key: `expense.review:${data!.id}`, title: 'x', body: 'x', fingerprint: 'x',
        expires_at: new Date(Date.now() + 86_400_000).toISOString(), payload: { expenseId: data!.id },
      }));
    }
    const dzien = todayInWarsaw();
    expect(await zapytajKlienta(FIRMA, [przelew(1), przelew(2)])).toMatchObject([{ status: 'created' }, { status: 'created' }]);
    expect(await zapytajKlienta(FIRMA, [przelew(1), przelew(2)])).toMatchObject([{ status: 'updated' }, { status: 'updated' }]);
    expect(await powiadomOKwotach(FIRMA, '2026-11', { wersja: 1, poprawka: false })).toEqual({ status: 'zapisane', nowe: 2 });
    expect(await powiadomOKwotach(FIRMA, '2026-11', { wersja: 1, poprawka: false })).toEqual({ status: 'zapisane', nowe: 0 });

    const wpisy = [
      { tenant_id: FIRMA, kind: 'biuro_pytania', object_key: dzien, title: 'Biuro Wzorcowe: 3 krótkie pytania', link: null },
      { tenant_id: FIRMA, kind: 'biuro_kwoty', object_key: '2026-11:1', title: 'Biuro Wzorcowe: kwoty do zapłaty za listopad', link: null },
    ];
    for (const osoba of ['klient', 'pracownik-innego'] as const) expect(await dzwonek(osoba, FIRMA), osoba).toEqual(wpisy);
    expect(await dzwonek('pracownik', FIRMA)).toEqual([]);
    expect(await dzwonek('zawieszony', FIRMA)).toEqual([]);
    // Ta sama firma w nagłówku i własna firma: obcy nie widzi nic, choć prowadzi go to samo biuro.
    for (const firma of [FIRMA, DRUGA_FIRMA]) expect(await dzwonek('obcy', firma), firma).toEqual([]);
  });

  it('faktura odrzucona w KSeF trafia do wszystkich aktywnych członków, także do pracownika biura', async () => {
    const { data } = await ok(admin.rpc('app_notification_publish', { p_tenant_id: FIRMA, p_kind: 'invoice_rejected', p_object_key: 'fv-1', p_title: 'Faktura odrzucona' }));
    expect(data).toBe(3);
    for (const osoba of ['klient', 'pracownik', 'pracownik-innego'] as const) {
      expect((await dzwonek(osoba, FIRMA))!.filter((w) => w.kind === 'invoice_rejected'), osoba).toHaveLength(1);
    }
  });

  it('firma, w której jest tylko pracownik biura: nikt nie dostaje wpisu, a wysłanie nie zgłasza zaległego powiadomienia', async () => {
    expect(await powiadomOKwotach(FIRMA_BEZ_KLIENTA, '2026-10', { wersja: 1, poprawka: false })).toEqual({ status: 'zapisane', nowe: 0 });
    const bez = () => firmyBezPowiadomieniaOKwotach('2026-10', new Map([[FIRMA, 1], [FIRMA_BEZ_KLIENTA, 1]]));
    expect(await bez()).toEqual(new Set([FIRMA]));
    // Klient dołączył po wysłaniu: jego powiadomienie jest zaległe.
    await ok(admin.from('memberships').insert({ organization_id: FIRMA_BEZ_KLIENTA, user_id: id.obcy, role: 'owner', status: 'active' }));
    expect(await bez()).toEqual(new Set([FIRMA, FIRMA_BEZ_KLIENTA]));
  });

  it('funkcje 00273: rodzaj firmy tylko dla jej aktywnego członka, lista odbiorców tylko dla zadań w tle', async () => {
    const jako = async (osoba: Osoba) => {
      const c = createClient(environment!.url, environment!.anonKey, bezSesji);
      const { error } = await c.auth.signInWithPassword({ email: email(osoba), password: PASS });
      if (error) throw error;
      return c;
    };
    const [klient, obcy] = [await jako('klient'), await jako('obcy')];
    const rodzaj = async (c: SupabaseClient, firma: string) => (await ok(c.rpc('biuro_rodzaj_klienta', { p_tenant: firma }))).data;
    expect(await rodzaj(klient, FIRMA)).toBe('dzialalnosc');
    await ok(admin.from('biuro_klienci').update({ rodzaj: 'spolka' }).eq('tenant_id', FIRMA));
    expect(await rodzaj(klient, FIRMA)).toBe('spolka');
    await ok(admin.from('biuro_klienci').update({ rodzaj: 'dzialalnosc' }).eq('tenant_id', FIRMA));
    expect([await rodzaj(obcy, FIRMA), await rodzaj(obcy, FIRMA_BEZ_BIURA)]).toEqual([null, null]);
    const anon = createClient(environment!.url, environment!.anonKey, bezSesji);
    expect((await anon.rpc('biuro_rodzaj_klienta', { p_tenant: FIRMA })).error?.code).toBe('42501');
    for (const c of [klient, anon]) expect((await c.rpc('biuro_firmy_z_odbiorca', { p_tenants: [FIRMA] })).error?.code).toBe('42501');
  });

  it('firma bez biura: karta powstaje, powiadomienia nie ma', async () => {
    expect(await zapytajKlienta(FIRMA_BEZ_BIURA, [przelew(3)])).toMatchObject([{ status: 'created' }]);
    expect(await powiadomOKwotach(FIRMA_BEZ_BIURA, '2026-11', { wersja: 1, poprawka: false })).toEqual({ status: 'bez_biura' });
    expect(await dzwonek('obcy', FIRMA_BEZ_BIURA)).toEqual([]);
  });

  it('poranny wpis (Z-134): dwa przebiegi naraz dają klientowi jeden, pracownik biura nie dostaje żadnego, a bez nowych pytań nie ma powtórki', async () => {
    const pytanie = (tenant_id: string, nr: number) =>
      ok(admin.from('flo_proposals').insert({
        tenant_id, kind: 'expense.missing', topic_key: `expense.missing:2026-1${nr}`, title: 'x', body: 'x', fingerprint: 'x',
        expires_at: new Date(Date.now() + 86_400_000).toISOString(), payload: { month: `2026-1${nr}`, missing: [{ sellerName: 'Prąd' }] },
      }));
    await pytanie(FIRMA_RANO, 0);
    await pytanie(FIRMA_RANO, 1);
    await pytanie(FIRMA_BEZ_BIURA, 0);
    const rano = () => powiadomRanoOPytaniach([FIRMA_RANO, FIRMA_BEZ_BIURA], new Date());

    const naraz = await Promise.all([rano(), rano()]);
    expect(naraz.map((w) => w.nieudane)).toEqual([0, 0]);
    expect(naraz.reduce((suma, w) => suma + w.firmy, 0)).toBe(1);
    expect(await rano()).toEqual({ firmy: 0, nieudane: 0 });
    expect(await dzwonek('klient', FIRMA_RANO)).toEqual([
      { tenant_id: FIRMA_RANO, kind: 'biuro_pytania', object_key: todayInWarsaw(), title: 'Biuro Wzorcowe: 2 krótkie pytania', link: null },
    ]);
    expect(await dzwonek('pracownik', FIRMA_RANO)).toEqual([]);
    expect(await dzwonek('obcy', FIRMA_BEZ_BIURA)).toEqual([]);

    // Wpis z wczoraj: o tych samych pytaniach drugi raz nie piszemy, o nowym już tak.
    const wczoraj = todayInWarsaw(new Date(Date.now() - 86_400_000));
    await ok(admin.from('app_notifications').update({ object_key: wczoraj }).eq('tenant_id', FIRMA_RANO));
    expect(await rano()).toEqual({ firmy: 0, nieudane: 0 });
    await pytanie(FIRMA_RANO, 2);
    expect(await rano()).toEqual({ firmy: 1, nieudane: 0 });
    expect((await dzwonek('klient', FIRMA_RANO))!.map((w) => w.title)).toEqual(['Biuro Wzorcowe: 2 krótkie pytania', 'Biuro Wzorcowe: 3 krótkie pytania']);
  });

  it('CHECK przyjmuje wszystkie rodzaje z kodu, a nieznany odrzuca', async () => {
    const zapisz = (kind: string) =>
      admin.rpc('app_notification_publish', { p_tenant_id: DRUGA_FIRMA, p_kind: kind, p_object_key: `rodzaj-${kind}`, p_title: 'Test rodzaju' });
    expect(APP_NOTIFICATION_KINDS).toHaveLength(10);
    for (const kind of APP_NOTIFICATION_KINDS) {
      const { data, error } = await zapisz(kind);
      expect(error, kind).toBeNull();
      expect(data, kind).toBe(1);
    }
    expect((await zapisz('cos_innego')).error?.message).toContain('app_notifications_kind_check');
  });
});
