import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import { createMobileDbClient } from '@/lib/api/mobile/db';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-118 na prawdziwej bazie: klient opisuje koszt ze zdjęcia zamiast odpowiadać na kartę,
 * a biuro w `biuro_stan_miesiaca` (00254) przestaje widzieć pytanie o ten koszt.
 * Koszt zapisuje sesja klienta (RLS), kartę klucz serwisowy, stan czyta sesja biura.
 * Atrapy: sesja z ciasteczek (konto klienta z hasła) i wyłącznik FLO, wspólny dla plików RLS.
 */

const m = vi.hoisted(() => ({ admin: null as unknown, klient: null as unknown, userId: '' }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.admin }));
vi.mock('@/lib/supabase/auth-context', async (oryginal) => ({
  ...(await oryginal<object>()),
  requireUserAndActiveOrg: async () => ({ supabase: m.klient, tenantId: FIRMA, user: { id: m.userId }, role: 'owner' }),
}));
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => ({
  ...(await oryginal<object>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async () => false,
}));

import { reviewExpenseAction } from '@/app/actions/expenses';
import { reviewExpenseFromMobile } from '@/lib/api/mobile/wydatki';
import { buildExpenseReviewProposal } from '@/lib/flo/functions/expense-review';
import { createProposal } from '@/lib/flo/proposals';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const auth = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, { auth })
  : (null as unknown as SupabaseClient);
m.admin = admin;

const FIRMA = '11800118-0000-4000-8000-000000000001';
const BIURO = '11800118-0000-4000-8000-000000000901';
const KOSZT = '11800118-0000-4000-8000-000000000101';
const MIESIAC = '2026-11-01';
const PASS = 'RlsKosztOpisany2026Aa!';
const KLIENT_EMAIL = 'rls-koszt-opisany-klient@ksef-saas.test';
const BIURO_EMAIL = 'rls-koszt-opisany-biuro@ksef-saas.test';

async function ok<T extends { error: { message: string } | null }>(zapytanie: PromiseLike<T>): Promise<T> {
  const wynik = await zapytanie;
  if (wynik.error) throw new Error(wynik.error.message);
  return wynik;
}

async function konto(email: string): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data } = await ok(admin.auth.admin.listUsers({ page, perPage: 1000 }));
    const jest = data.users.find((u) => u.email === email);
    if (jest) return jest.id;
    if (data.users.length < 1000) break;
  }
  return (await ok(admin.auth.admin.createUser({ email, password: PASS, email_confirm: true }))).data.user!.id;
}

async function token(email: string): Promise<string> {
  const c = createClient(environment!.url, environment!.anonKey, { auth });
  return (await ok(c.auth.signInWithPassword({ email, password: PASS }))).data.session!.access_token;
}

/** Klient bazy z tokenem konta i aktywną firmą: ten sam, którego używa trasa telefonu. */
const sesja = async (email: string) =>
  createMobileDbClient(await token(email), {
    activeOrg: FIRMA, target: { url: environment!.url, anonKey: environment!.anonKey },
  }) as unknown as SupabaseClient;

const FORMULARZ = {
  seller_name: 'Hurtownia Testowa', seller_nip: null, document_number: 'FV/118', issue_date: '2026-11-10',
  net_amount: 100, vat_amount: 23, gross_amount: 123, kpir_column: 'col_13' as const, category_label: 'Paliwo',
};
type Zmiany = { is_deductible: boolean; notes: string };

const naStronie = async (zmiany: Zmiany) => {
  expect(await reviewExpenseAction(KOSZT, { ...FORMULARZ, ...zmiany })).toEqual({ success: true });
};
const wTelefonie = async (zmiany: Zmiany) => {
  const caller = { db: m.klient, user: { id: m.userId }, org: { tenantId: FIRMA }, headers: {} } as unknown as MobileCaller;
  const odpowiedz = await reviewExpenseFromMobile(caller, KOSZT, new Request('https://app.example.test/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ zmiany: { ...FORMULARZ, ...zmiany } }),
  }));
  expect(odpowiedz.status).toBe(200);
};
const DROGI = [['formularz na stronie', naStronie], ['trasa telefonu', wTelefonie]] as const;

/** Koszt ze zdjęcia i jego karta, taka jak po odczycie. */
async function kosztZKarta(pola: Record<string, unknown> = {}): Promise<string> {
  await ok(admin.from('expenses').insert({
    ...FORMULARZ, id: KOSZT, tenant_id: FIRMA, created_by: m.userId, source: 'ocr_photo', is_reviewed: false, is_deductible: true, ...pola,
  }));
  const karta = await createProposal(buildExpenseReviewProposal({
    tenantId: FIRMA, expenseId: KOSZT,
    facts: {
      sellerName: 'Hurtownia Testowa', sellerNip: null, netAmount: 100, vatAmount: 23, grossAmount: 123,
      issueDate: '2026-11-10', confidence: 0.5, categoryLabel: 'Paliwo',
    },
    history: { count: 0, medianGross: 0 },
    applied: { kpirColumn: 'col_13', categoryLabel: 'Paliwo' },
  }));
  if (karta.status !== 'created') throw new Error(`Karta nie powstała: ${karta.status}`);
  return karta.id;
}

const stanKarty = async (id: string) =>
  (await ok(admin.from('flo_proposals').select('status, dismissed_reason').eq('id', id).single())).data;

/** Liczniki, które widzi biuro. */
async function widokBiura() {
  const { data } = await ok((await sesja(BIURO_EMAIL)).rpc('biuro_stan_miesiaca', { p_miesiac: MIESIAC, p_ksef_environment: 'test' }));
  const wiersz = (data as BiuroStanMiesiacaRow[]).find((w) => w.tenant_id === FIRMA)!;
  return { pytania: wiersz.pytania_otwarte, doOpisania: wiersz.koszty_do_opisania };
}

async function wyczysc() {
  for (const tabela of ['flo_proposals', 'flo_kind_flags', 'expenses']) await ok(admin.from(tabela).delete().eq('tenant_id', FIRMA));
}
async function usunPowiazania() {
  await ok(admin.from('biura').delete().eq('id', BIURO));
  await ok(admin.from('memberships').delete().eq('organization_id', FIRMA));
}

describe.skipIf(!hasDatabase)('Z-118: opisany koszt nie jest już pytaniem biura', () => {
  beforeAll(async () => {
    const [klient, biuro] = [await konto(KLIENT_EMAIL), await konto(BIURO_EMAIL)];
    m.userId = klient;
    await ok(admin.from('tenants').upsert({ id: FIRMA, nip: '1234567890', name: 'Klient Z-118' }));
    await wyczysc();
    await usunPowiazania();
    await ok(admin.from('users').upsert([{ id: klient, name: 'Klient' }, { id: biuro, name: 'Biuro' }]));
    await ok(admin.from('memberships').insert([
      { organization_id: FIRMA, user_id: klient, role: 'owner', status: 'active' },
      { organization_id: FIRMA, user_id: biuro, role: 'accountant', status: 'active' },
    ]));
    await ok(admin.from('biura').insert({ id: BIURO, nazwa: 'Biuro testowe Z-118' }));
    await ok(admin.from('biuro_pracownicy').insert({ biuro_id: BIURO, user_id: biuro, rola: 'pracownik' }));
    await ok(admin.from('biuro_klienci').insert({ biuro_id: BIURO, tenant_id: FIRMA, rodzaj: 'dzialalnosc' }));
    m.klient = await sesja(KLIENT_EMAIL);
  }, 60_000);

  beforeEach(async () => {
    await wyczysc();
    await ok(admin.from('flo_kind_flags').insert({ tenant_id: FIRMA, kind: 'expense.review', enabled: true, reason: 'test' }));
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    await wyczysc();
    await usunPowiazania();
  });

  it.each(DROGI)('%s: jedno pytanie przed opisaniem, zero pytań i zero kosztów do opisania po nim', async (_nazwa, opisz) => {
    const karta = await kosztZKarta();
    expect(await widokBiura()).toEqual({ pytania: 1, doOpisania: 0 });
    await opisz({ is_deductible: true, notes: 'Paliwo do auta' });
    expect(await stanKarty(karta)).toEqual({ status: 'expired', dismissed_reason: 'stale' });
    expect(await widokBiura()).toEqual({ pytania: 0, doOpisania: 0 });
  });

  it('karta, która czeka na ponowną zgodę (approved), też gaśnie', async () => {
    const karta = await kosztZKarta();
    await ok(admin.from('flo_proposals').update({ status: 'approved' }).eq('id', karta));
    await naStronie({ is_deductible: true, notes: 'Paliwo do auta' });
    expect(await stanKarty(karta)).toEqual({ status: 'expired', dismissed_reason: 'stale' });
  });

  it('koszt w walucie bez kursu dalej jest do opisania, więc biuro dalej widzi pytanie', async () => {
    const karta = await kosztZKarta({ is_deductible: false, ocr_extracted_data: { currency: 'EUR' } });
    await naStronie({ is_deductible: false, notes: 'Hotel' });
    expect(await stanKarty(karta)).toEqual({ status: 'open', dismissed_reason: null });
    expect(await widokBiura()).toEqual({ pytania: 1, doOpisania: 0 });
  });
});
