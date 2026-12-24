import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00249 na prawdziwej bazie (Z-033): powiadomienia od biura z `zapytajKlienta`
 * i `powiadomOKwotach`, przez `biuro_klienta` (00246) i `app_notification_publish`
 * (00188). Bez 00249 CHECK odrzuca oba rodzaje. Atrapa: tylko flagi, w bazie
 * testowej wspólne dla wszystkich plików.
 */

const m = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled',
}));

import { APP_NOTIFICATION_KINDS } from '@/lib/app-notifications/types';
import { powiadomOKwotach } from '@/lib/biuro/powiadomienia';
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
const FIRMY = [FIRMA, DRUGA_FIRMA, FIRMA_BEZ_BIURA];
const OSOBY = ['klient', 'zawieszony', 'obcy'] as const;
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
  await ok(admin.from('biura').delete().eq('id', BIURO));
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
      { organization_id: DRUGA_FIRMA, user_id: id.obcy, role: 'owner', status: 'active' },
      { organization_id: FIRMA_BEZ_BIURA, user_id: id.obcy, role: 'owner', status: 'active' },
    ]));
    await ok(admin.from('biura').insert({ id: BIURO, nazwa: 'Wzorcowe' }));
    await ok(admin.from('biuro_klienci').insert([FIRMA, DRUGA_FIRMA].map((f) => ({ biuro_id: BIURO, tenant_id: f, rodzaj: 'dzialalnosc' }))));
    await ok(admin.from('flo_kind_flags').insert(
      [FIRMA, FIRMA_BEZ_BIURA].map((f) => ({ tenant_id: f, kind: 'payment.unknown', enabled: true, reason: 'test' })),
    ));
  }, 60_000);

  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it('pytania i kwoty widzi tylko aktywny członek tej firmy; ponowienie nic nie dodaje', async () => {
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
    expect(await powiadomOKwotach(FIRMA, '2026-11', 1)).toEqual({ status: 'zapisane', nowe: 1 });
    expect(await powiadomOKwotach(FIRMA, '2026-11', 1)).toEqual({ status: 'zapisane', nowe: 0 });

    const wpisy = [
      { tenant_id: FIRMA, kind: 'biuro_pytania', object_key: dzien, title: 'Biuro Wzorcowe: 3 krótkie pytania', link: null },
      { tenant_id: FIRMA, kind: 'biuro_kwoty', object_key: '2026-11:1', title: 'Biuro Wzorcowe: kwoty do zapłaty za listopad', link: null },
    ];
    expect(await dzwonek('klient', FIRMA)).toEqual(wpisy);
    expect(await dzwonek('zawieszony', FIRMA)).toEqual([]);
    // Ta sama firma w nagłówku i własna firma: obcy nie widzi nic, choć prowadzi go to samo biuro.
    for (const firma of [FIRMA, DRUGA_FIRMA]) expect(await dzwonek('obcy', firma), firma).toEqual([]);
  });

  it('firma bez biura: karta powstaje, powiadomienia nie ma', async () => {
    expect(await zapytajKlienta(FIRMA_BEZ_BIURA, [przelew(3)])).toMatchObject([{ status: 'created' }]);
    expect(await powiadomOKwotach(FIRMA_BEZ_BIURA, '2026-11', 1)).toEqual({ status: 'bez_biura' });
    expect(await dzwonek('obcy', FIRMA_BEZ_BIURA)).toEqual([]);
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
