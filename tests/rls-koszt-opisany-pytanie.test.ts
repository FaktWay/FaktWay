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
 *
 * Z-151, na tych samych kontach: pytanie o brakujący dokument znika z dokumentem i z „Dokumenty kompletne”,
 * a zostaje, dopóki dokumentu nie ma. Listę klienta czyta trasa aplikacji tokenem telefonu.
 */

const m = vi.hoisted(() => ({ admin: null as unknown, klient: null as unknown, biuro: null as unknown, userId: '', biuroId: '' }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.admin }));
vi.mock('@/lib/supabase/auth-context', async (oryginal) => ({
  ...(await oryginal<object>()),
  requireUserAndActiveOrg: async () => ({ supabase: m.klient, tenantId: FIRMA, user: { id: m.userId }, role: 'owner' }),
  requireVerifiedUser: async () => ({ supabase: m.biuro, user: { id: m.biuroId } }),
}));
vi.mock('@/lib/audit/log', () => ({ logAudit: async () => undefined }));
vi.mock('@/lib/biuro/dostep', async (oryginal) => ({ ...(await oryginal<object>()), maDostepDoBiura: async () => true }));
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => ({
  ...(await oryginal<object>()),
  // Lista pytań w aplikacji działa tylko przy obu flagach; reszta, w tym wyłącznik agenta, jest zgaszona.
  getGlobalFlag: async (nazwa: string) => FLAGI_PYTAN.includes(nazwa),
  getGlobalFlagForExecution: async (nazwa: string) => FLAGI_PYTAN.includes(nazwa),
}));

import { oznaczDokumentyAction } from '@/app/(dashboard)/biuro/klienci/_components/oznacz-dokumenty';
import { createManualExpenseAction, deleteExpenseAction, reviewExpenseAction } from '@/app/actions/expenses';
import type { PytaniaOdpowiedz } from '@/lib/api/mobile/kontrakt-pytania';
import { officeQuestionsForMobile } from '@/lib/api/mobile/pytania';
import { answerQuestionFromMobile } from '@/lib/api/mobile/pytania-odpowiedz';
import { reviewExpenseFromMobile } from '@/lib/api/mobile/wydatki';
import type { FloDbClient } from '@/lib/flo/db-types';
import { buildMissingDocsProposal } from '@/lib/flo/functions/expense-missing';
import { productionExpenseMissingSources, runMissingDocsSweep } from '@/lib/flo/functions/expense-missing-producer';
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
const FLAGI_PYTAN = ['biuroEnabled', 'pytaniaKlientaEnabled'];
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
async function widokBiura(miesiac = MIESIAC) {
  const { data } = await ok((m.biuro as SupabaseClient).rpc('biuro_stan_miesiaca', { p_miesiac: miesiac, p_ksef_environment: 'test' }));
  const wiersz = (data as BiuroStanMiesiacaRow[]).find((w) => w.tenant_id === FIRMA)!;
  return { pytania: wiersz.pytania_otwarte, doOpisania: wiersz.koszty_do_opisania };
}

async function wyczysc() {
  for (const tabela of ['flo_proposals', 'flo_decisions', 'flo_kind_flags', 'expenses', 'biuro_miesiace']) await ok(admin.from(tabela).delete().eq('tenant_id', FIRMA));
}
async function usunPowiazania() {
  await ok(admin.from('biura').delete().eq('id', BIURO));
  await ok(admin.from('memberships').delete().eq('organization_id', FIRMA));
}

describe.skipIf(!hasDatabase)('Z-118: opisany koszt nie jest już pytaniem biura', () => {
  beforeAll(async () => {
    const [klient, biuro] = [await konto(KLIENT_EMAIL), await konto(BIURO_EMAIL)];
    m.userId = klient;
    m.biuroId = biuro;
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
    m.biuro = await sesja(BIURO_EMAIL);
  }, 60_000);

  beforeEach(async () => {
    await wyczysc();
    await ok(admin.from('flo_kind_flags').insert(
      ['expense.review', 'expense.missing'].map((kind) => ({ tenant_id: FIRMA, kind, enabled: true, reason: 'test' })),
    ));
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

  describe('Z-151: pytanie o brakujący dokument', () => {
    const LISTOPAD = '2026-11';
    const GRUDZIEN = '2026-12';
    /** Karta z budowniczego. Termin na sztywno, bo baza porównuje go ze swoim zegarem; prawdziwy sprawdza `flo-brakujacy-dokument-biuro`. */
    async function pytanieOBrak(month: string, ...sprzedawcy: string[]): Promise<string> {
      const karta = buildMissingDocsProposal({ tenantId: FIRMA, month, missing: sprzedawcy.map((sellerName) => ({ sellerName, month, typical: null })) })!;
      const wynik = await createProposal({ ...karta, expiresAt: new Date('2099-01-01T00:00:00Z') });
      if (wynik.status !== 'created') throw new Error(`Karta nie powstała: ${wynik.status}`);
      return wynik.id;
    }
    const telefon = () => ({ db: m.klient, user: { id: m.userId }, org: { tenantId: FIRMA, role: 'owner' }, headers: {} }) as unknown as MobileCaller;
    const lista = async () => ((await (await officeQuestionsForMobile(telefon())).json()) as PytaniaOdpowiedz).pytania;
    const odpowiedz = async (id: string, wersja: string) =>
      (await answerQuestionFromMobile(telefon(), id, new Request('https://app.example.test/', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wersja, odpowiedz: 'nie_mam_dokumentow' }),
      }))).status;
    /** Koszt w bazie, z importu albo skądkolwiek. */
    const dokument = (seller_name: string, issue_date: string, gross_amount = 123) =>
      ok(admin.from('expenses').insert({ ...FORMULARZ, seller_name, issue_date, gross_amount, tenant_id: FIRMA, created_by: m.userId, source: 'manual' }));
    const rano = (dzien: string) =>
      runMissingDocsSweep([FIRMA], new Date(`${dzien}T05:30:00Z`), admin as unknown as FloDbClient, { ...productionExpenseMissingSources(), readGlobalKill: async () => false });
    const oznacz = (komplet: boolean, miesiac = LISTOPAD) => oznaczDokumentyAction({ tenantId: FIRMA, miesiac, komplet });

    it('zostaje, dopóki dokumentu nie ma: inny miesiąc, inny sprzedawca, podobna nazwa, korekta zmniejszająca', async () => {
      const karta = await pytanieOBrak(LISTOPAD, 'Hosting, Test (PL)');
      for (const [sprzedawca, data] of [
        ['Hosting, Test (PL)', '2026-12-01'], ['Hosting, Test (PL)', '2026-10-31'], ['Prąd', '2026-11-25'], ['Hosting, Test', '2026-11-25'],
      ] as const) await dokument(sprzedawca, data);
      await dokument('Hosting, Test (PL)', '2026-11-12', -10);
      expect(await rano('2026-12-03')).toEqual({ asked: 0, closed: 0, failed: 0 });
      expect(await stanKarty(karta)).toEqual({ status: 'open', dismissed_reason: null });
      expect((await widokBiura()).pytania).toBe(1);
      expect((await lista()).map((p) => p.id)).toEqual([karta]);
    });

    it('po dodaniu dokumentu „Miesiąc klienta” na nic nie czeka, a lista w aplikacji jest pusta', async () => {
      const karta = await pytanieOBrak(LISTOPAD, 'Hosting, Test (PL)');
      expect((await widokBiura()).pytania).toBe(1);
      // Ostatni dzień miesiąca i inna wielkość liter.
      await dokument('HOSTING, test (pl)', '2026-11-30');
      expect(await rano('2026-12-03')).toEqual({ asked: 0, closed: 1, failed: 0 });
      expect(await stanKarty(karta)).toEqual({ status: 'expired', dismissed_reason: 'stale' });
      expect((await widokBiura()).pytania).toBe(0);
      expect(await lista()).toEqual([]);
    });

    it('koszt z poprawioną datą przestaje być dokumentem za listopad, więc pytanie wraca do klienta i biura', async () => {
      const karta = await pytanieOBrak(LISTOPAD, 'Hosting');
      await dokument('Hosting', '2026-11-12');
      expect(await rano('2026-12-12')).toMatchObject({ closed: 1, failed: 0 });
      await ok(admin.from('expenses').update({ issue_date: '2026-12-11' }).eq('tenant_id', FIRMA));
      expect(await rano('2026-12-13')).toMatchObject({ closed: 0, failed: 0 });
      expect(await stanKarty(karta)).toEqual({ status: 'open', dismissed_reason: null });
      expect((await widokBiura()).pytania).toBe(1);
      expect(await lista()).toMatchObject([{ id: karta, kontrahent: 'Hosting' }]);
    });

    it('wpis ręczny zamyka pytanie od razu, a usunięcie tego kosztu je przywraca', async () => {
      // Bez żadnego wcześniejszego kosztu od tego sprzedawcy pytanie by nie powstało ani nie wróciło.
      await dokument('Hosting', '2026-10-05');
      const karta = await pytanieOBrak(LISTOPAD, 'Hosting');
      const wynik = await createManualExpenseAction({
        sellerName: 'Hosting', sellerNip: '', documentType: 'other', documentNumber: '', issueDate: '2026-11-25', netAmount: 49, vatAmount: 0,
        grossAmount: 49, kpirColumn: 'col_13', categoryLabel: 'Usługi obce', notes: '', isDeductible: true,
      }, FIRMA);
      if (!wynik.success) throw new Error(wynik.error);
      expect(await stanKarty(karta)).toEqual({ status: 'expired', dismissed_reason: 'stale' });
      expect((await widokBiura()).pytania).toBe(0);
      expect(await lista()).toEqual([]);
      expect(await deleteExpenseAction(wynik.expenseId)).toEqual({ success: true });
      expect((await lista()).map((p) => p.id)).toEqual([karta]);
    });

    it.each(DROGI)('%s: poprawiona nazwa sprzedawcy zamyka pytanie od razu', async (_nazwa, opisz) => {
      const karta = await pytanieOBrak(LISTOPAD, FORMULARZ.seller_name);
      await ok(admin.from('expenses').insert({
        ...FORMULARZ, seller_name: 'Hurtownla', id: KOSZT, tenant_id: FIRMA, created_by: m.userId, source: 'ocr_photo', is_reviewed: false, is_deductible: true,
      }));
      await opisz({ is_deductible: true, notes: 'Towar' });
      expect(await stanKarty(karta)).toEqual({ status: 'expired', dismissed_reason: 'stale' });
    });

    it('karta o dwóch sprzedawcach zostaje przy drugim, a odpowiedź na poprzednią wersję dostaje 409', async () => {
      const karta = await pytanieOBrak(LISTOPAD, 'Hosting', 'Prąd');
      const [przed] = await lista();
      await dokument('Hosting', '2026-11-25');
      expect(await rano('2026-12-03')).toEqual({ asked: 0, closed: 0, failed: 0 });
      expect(await odpowiedz(karta, przed!.wersja)).toBe(409);
      const [po] = await lista();
      expect(po).toMatchObject({ id: karta, kontrahent: 'Prąd' });
      expect(await odpowiedz(karta, po!.wersja)).toBe(200);
    });

    it('„Dokumenty kompletne” za listopad zamyka pytanie o listopad, a grudniowe zostawia; cofnięcie niczego nie otwiera', async () => {
      const listopad = await pytanieOBrak(LISTOPAD, 'Hosting');
      const grudzien = await pytanieOBrak(GRUDZIEN, 'Hosting');
      expect(await oznacz(true)).toEqual({ success: true });
      expect(await oznacz(false)).toEqual({ success: true });
      expect(await stanKarty(listopad)).toEqual({ status: 'expired', dismissed_reason: 'auto_expired' });
      expect(await stanKarty(grudzien)).toEqual({ status: 'open', dismissed_reason: null });
      expect((await lista()).map((p) => p.id)).toEqual([grudzien]);
    });

    it('miesiąc z kompletem nie dostaje pytania od porannego przebiegu, a następny już tak', async () => {
      for (const mm of ['08', '09', '10']) await dokument('Hosting', `2026-${mm}-05`);
      expect(await oznacz(true)).toEqual({ success: true });
      expect(await rano('2026-11-20')).toEqual({ asked: 0, closed: 0, failed: 0 });
      expect(await rano('2026-12-10')).toEqual({ asked: 1, closed: 0, failed: 0 });
      const { data } = await ok(admin.from('flo_proposals').select('topic_key, expires_at').eq('tenant_id', FIRMA));
      // Koniec 20 stycznia w Polsce.
      expect(data!.map((k) => [k.topic_key, Date.parse(k.expires_at)])).toEqual([[`expense.missing:${GRUDZIEN}`, Date.parse('2027-01-20T23:00:00Z')]]);
    });
  });
});
