import { createHash } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-059 na prawdziwej bazie: usunięcie konta (`executeGdprRequest`) a biuro.
 * Kaskady i `ON DELETE SET NULL` z 00243-00245, osadzenie `biura(nazwa)`
 * w eksporcie i odczyt składu biura przez RLS. Atrapa: tylko magazyn plików.
 */

const m = vi.hoisted(() => ({ client: null as unknown, polecenia: [] as string[] }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Config: () => ({ bucketName: 'biura-rls' }),
  getR2Client: () => ({
    send: async (polecenie: { constructor: { name: string } }) => {
      m.polecenia.push(polecenie.constructor.name);
      return {};
    },
  }),
}));

import { skutkiDlaBiur } from '@/lib/gdpr/account-deletion-steps';
import { collectUserData } from '@/lib/gdpr/data-collector';
import { executeGdprRequest } from '@/lib/gdpr/deletion';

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

const BIURO = '00059059-0000-4000-8000-00000000000a';
const FIRMY = ['00059059-0000-4000-8000-000000000001', '00059059-0000-4000-8000-000000000002'];
const PASS = 'RlsBiuroUsuniecie2026Aa!';
/** Firmy klientów należą do kogoś spoza biura. */
let klient = '';
let osoba = '';
let druga = '';

async function ok<T extends { error: { message: string } | null }>(zapytanie: PromiseLike<T>): Promise<T> {
  const wynik = await zapytanie;
  if (wynik.error) throw new Error(wynik.error.message);
  return wynik;
}

const adres = (kto: string) => `rls-biuro-usuniecie-${kto}@ksef-saas.test`;

/** Świeże konto: poprzednie mogło zostać usunięte przez test albo przerwany przebieg. */
async function konto(kto: string): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data } = await ok(admin.auth.admin.listUsers({ page, perPage: 1000 }));
    const stare = data.users.find((u) => u.email?.toLowerCase() === adres(kto));
    if (stare) await ok(admin.auth.admin.deleteUser(stare.id));
    if (stare || data.users.length < 1000) break;
  }
  const { data } = await ok(admin.auth.admin.createUser({ email: adres(kto), password: PASS, email_confirm: true }));
  await ok(admin.from('users').upsert({ id: data.user!.id, name: kto }, { onConflict: 'id' }));
  return data.user!.id;
}

const wiersze = async (tabela: string, kolumny: string) =>
  (await ok(admin.from(tabela).select(kolumny).in('tenant_id', FIRMY).order('tenant_id'))).data as unknown as Record<string, unknown>[];

async function usunKonto(userId: string) {
  const { data } = await ok(
    admin.from('gdpr_deletion_requests').insert({
      user_id: userId, user_email: adres('osoba'), scheduled_for: '2026-12-01T00:00:00Z',
      cancel_token_hash: createHash('sha256').update(userId).digest('hex'),
    }).select('id').single(),
  );
  return executeGdprRequest(String(data!.id));
}

async function sprzatnij() {
  await ok(admin.from('biura').delete().eq('id', BIURO));
  for (const tabela of ['biuro_kwoty', 'biuro_kwoty_wpisane', 'biuro_miesiace']) await ok(admin.from(tabela).delete().in('tenant_id', FIRMY));
  await ok(admin.from('memberships').delete().in('organization_id', FIRMY));
}

describe.skipIf(!hasDatabase)('usunięcie konta a biuro rachunkowe na prawdziwej bazie', () => {
  beforeAll(async () => {
    await sprzatnij();
    klient = await konto('klient');
    await ok(admin.from('tenants').upsert(FIRMY.map((f, i) => ({ id: f, nip: '1234567890', name: `Firma Z-059 ${i}` })), { onConflict: 'id' }));
  });

  beforeEach(async () => {
    await sprzatnij();
    m.polecenia.length = 0;
    osoba = await konto('osoba');
    druga = await konto('druga');
    await ok(admin.from('memberships').insert(FIRMY.map((f) => ({ organization_id: f, user_id: klient, role: 'owner', status: 'active' }))));
    await ok(admin.from('biura').insert({ id: BIURO, nazwa: 'Biuro Wzorcowe' }));
    await ok(admin.from('biuro_pracownicy').insert({ biuro_id: BIURO, user_id: osoba, rola: 'wlasciciel' }));
    await ok(admin.from('biuro_klienci').insert(FIRMY.map((f) => ({ biuro_id: BIURO, tenant_id: f, rodzaj: 'dzialalnosc' }))));
    await ok(admin.from('biuro_miesiace').insert(FIRMY.map((f) => ({
      biuro_id: BIURO, tenant_id: f, miesiac: '2026-11-01', zatwierdzono_o: '2026-12-10T10:00:00Z', zatwierdzil: osoba,
    }))));
    await ok(admin.from('biuro_kwoty').insert(FIRMY.map((f) => ({
      biuro_id: BIURO, tenant_id: f, miesiac: '2026-11-01', wersja: 1, rodzaj: 'zdrowotna', kwota_gr: 43_258,
      termin: '2026-12-21', zatwierdzil: osoba, zatwierdzono_o: '2026-12-10T10:00:00Z',
    }))));
    await ok(admin.from('biuro_kwoty_wpisane').insert(FIRMY.map((f) => ({ biuro_id: BIURO, tenant_id: f, miesiac: '2026-11-01', rodzaj: 'zdrowotna', kwota_gr: 43_258, wpisal: osoba }))));
  });

  afterAll(async () => {
    await sprzatnij();
    for (const kto of [klient, osoba, druga]) if (kto) await admin.auth.admin.deleteUser(kto);
  });

  it('jedyna osoba: biuro i powiązania znikają, firmy, miesiące i kwoty zostają z pustym biuro_id', async () => {
    const kwoty = await wiersze('biuro_kwoty', '*');
    const miesiace = await wiersze('biuro_miesiace', '*');
    const wpisane = await wiersze('biuro_kwoty_wpisane', '*');
    expect(wpisane).toHaveLength(2);
    expect(kwoty).toHaveLength(2);
    expect(miesiace).toHaveLength(2);

    expect(await usunKonto(osoba)).toEqual({ ok: true });

    expect((await admin.auth.admin.getUserById(osoba)).data.user).toBeNull();
    expect((await ok(admin.from('biura').select('id').eq('id', BIURO))).data).toEqual([]);
    expect(await wiersze('biuro_klienci', 'id')).toEqual([]);
    expect((await ok(admin.from('tenants').select('id').in('id', FIRMY).order('id'))).data).toEqual(FIRMY.map((id) => ({ id })));
    // Poza biurem i osobą, która zatwierdziła, nic się w nich nie zmienia.
    expect(await wiersze('biuro_kwoty', '*')).toEqual(kwoty.map((k) => ({ ...k, biuro_id: null, zatwierdzil: null })));
    expect(await wiersze('biuro_kwoty_wpisane', '*')).toEqual(wpisane.map((k) => ({ ...k, biuro_id: null, wpisal: null })));
    expect(await wiersze('biuro_miesiace', '*')).toEqual(miesiace.map((w) => ({ ...w, biuro_id: null, zatwierdzil: null })));
    expect(m.polecenia).toEqual(['ListObjectsV2Command']);
    const wpisy = await ok(admin.from('audit_logs').select('tenant_id, user_id').eq('action', 'biuro.deleted').eq('entity_id', BIURO));
    expect(wpisy.data!.length).toBeGreaterThan(0);
    expect(wpisy.data!.every((w) => w.tenant_id === null && w.user_id === null)).toBe(true);
  });

  it('zostaje pracownik: biuro z klientami i miesiącami działa dalej, tylko bez tej osoby', async () => {
    await ok(admin.from('biuro_pracownicy').insert({ biuro_id: BIURO, user_id: druga, rola: 'pracownik' }));

    expect(await usunKonto(osoba)).toEqual({ ok: true });

    expect((await ok(admin.from('biuro_pracownicy').select('user_id, rola').eq('biuro_id', BIURO))).data)
      .toEqual([{ user_id: druga, rola: 'pracownik' }]);
    for (const tabela of ['biuro_klienci', 'biuro_miesiace', 'biuro_kwoty']) {
      expect(await wiersze(tabela, 'biuro_id')).toEqual([{ biuro_id: BIURO }, { biuro_id: BIURO }]);
    }
    expect(m.polecenia).toEqual([]);
  });

  it('zapowiedź na ekranie konta czyta skład przez RLS tak samo jak wykonanie', async () => {
    const sesja = createClient(environment!.url, environment!.anonKey, bezSesji);
    await ok(sesja.auth.signInWithPassword({ email: adres('osoba'), password: PASS }));
    expect(await skutkiDlaBiur(sesja, osoba)).toEqual([{ biuroId: BIURO, skutek: 'zniknie' }]);
    expect((await ok(sesja.from('biura').select('nazwa').in('id', [BIURO]))).data).toEqual([{ nazwa: 'Biuro Wzorcowe' }]);

    await ok(admin.from('biuro_pracownicy').insert({ biuro_id: BIURO, user_id: druga, rola: 'pracownik' }));
    expect(await skutkiDlaBiur(sesja, osoba)).toEqual([{ biuroId: BIURO, skutek: 'bez_wlasciciela' }]);
  });

  it('eksport danych konta czyta nazwę biura, rolę i datę; osoba spoza biura ma pustą sekcję', async () => {
    const dane = await collectUserData(osoba);
    expect(dane.office_memberships).toEqual([
      { office_name: 'Biuro Wzorcowe', role: 'wlasciciel', created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) },
    ]);
    expect(dane.coverage.office_memberships).toEqual({ returned: 1, total: 1, truncated: false });
    expect((await collectUserData(druga)).office_memberships).toEqual([]);
  });
});
