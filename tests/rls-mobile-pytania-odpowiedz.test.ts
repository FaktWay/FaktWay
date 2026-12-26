import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-052 na prawdziwej bazie: odpowiedź klienta z aplikacji. Karta, koszt i zgoda
 * czytane tokenem telefonu (RLS), zapis przez `flo_close_proposal` (00247)
 * i `flo_dismiss_unchanged_proposal` (00280).
 * Atrapy: flagi, dziennik, podpisy parametrów i dostęp biura do kwot (jak w teście Z-020).
 */

const m = vi.hoisted(() => ({ client: null as unknown, dziennik: [] as { action: string }[] }));

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: async (wpis: { action: string }) => void m.dziennik.push(wpis) }));
vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (nazwa: string) => ['pytaniaKlientaEnabled', 'biuroEnabled'].includes(nazwa),
}));
vi.mock('@/lib/ksiegowosc/parametry', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/parametry')>()),
  brakujace: () => [],
}));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({
  ...(await orig<typeof import('@/lib/biuro/widok-kwot')>()),
  widziKwotyBiura: async () => true,
}));

import type { MobileCaller } from '@/lib/api/mobile/auth';
import { createMobileDbClient } from '@/lib/api/mobile/db';
import { answerQuestionFromMobile } from '@/lib/api/mobile/pytania-odpowiedz';
import { proposalApprovalVersion } from '@/lib/flo/approval-version';
import type { FloProposalRow } from '@/lib/flo/db-types';
import { closeProposal, MUTE_AFTER_DISMISSALS } from '@/lib/flo/decisions';
import { buildMissingDocsProposal } from '@/lib/flo/functions/expense-missing';
import { buildExpenseReviewProposal } from '@/lib/flo/functions/expense-review';
import { buildRuleProposal } from '@/lib/flo/functions/expense-rules';
import { zapytajKlienta } from '@/lib/flo/functions/pytanie-klienta';
import { createProposal, type CreateProposalInput } from '@/lib/flo/proposals';
import { czytajTenMiesiac } from '@/lib/ksiegowosc/ten-miesiac-dane';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const BEZ_SESJI = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, BEZ_SESJI)
  : (null as unknown as SupabaseClient);
m.client = admin;

const FIRMA = '05200520-0000-4000-8000-00000000000a';
const CUDZA = '05200520-0000-4000-8000-00000000000b';
const FIRMY = [FIRMA, CUDZA];
const BIURO = '05200520-0000-4000-8000-0000000000b1';
const MIESIAC = '2026-11';
const EMAIL = 'rls-mobile-odpowiedz@ksef-saas.test';
const EMAIL_ADMINA = 'rls-mobile-odpowiedz-admin@ksef-saas.test';
const PASS = 'RlsMobileOdpowiedz2026Aa!';
let klient = '';
let telefon: SupabaseClient;

async function ok<T extends { error: { message: string } | null }>(zapytanie: PromiseLike<T>): Promise<T> {
  const wynik = await zapytanie;
  if (wynik.error) throw new Error(wynik.error.message);
  return wynik;
}

async function usunKonto() {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    for (const u of data.users) if (u.email === EMAIL || u.email === EMAIL_ADMINA) await admin.auth.admin.deleteUser(u.id);
    if (data.users.length < 1000) return;
  }
}

async function wyczysc() {
  for (const tabela of ['flo_approvals', 'flo_proposals', 'flo_decisions', 'flo_kind_flags', 'flo_shadow', 'categorization_rules', 'expenses', 'tax_profiles']) {
    await ok(admin.from(tabela).delete().in('tenant_id', FIRMY));
  }
}

const wiersze = async (tabela: string) => (await ok(admin.from(tabela).select('*').eq('tenant_id', FIRMA).order('id'))).data;
const decyzje = async () => (await ok(admin.from('flo_decisions').select('kind, accepted, dismissed').eq('tenant_id', FIRMA).order('kind'))).data;
const ksiegi = async () => ({
  koszty: await wiersze('expenses'),
  reguly: await wiersze('categorization_rules'),
  miesiac: await czytajTenMiesiac(admin, FIRMA, MIESIAC, { odbiorca: { biuro: klient } }),
});
const wiersz = async (id: string) => (await ok(admin.from('flo_proposals').select('*').eq('id', id).single())).data as FloProposalRow;

async function koszt(): Promise<string> {
  const { data } = await ok(
    admin.from('expenses').insert({
      tenant_id: FIRMA, created_by: klient, source: 'ocr_photo', seller_name: 'Stacja Testowa', issue_date: `${MIESIAC}-12`,
      net_amount: 231.38, vat_amount: 53.22, gross_amount: 284.6, kpir_column: 'col_13', category_label: 'paliwo', is_reviewed: false,
    }).select('id').single(),
  );
  return data!.id as string;
}

async function karta(wejscie: CreateProposalInput): Promise<FloProposalRow> {
  const wynik = await createProposal(wejscie);
  if (wynik.status !== 'created') throw new Error(`karta: ${wynik.status}`);
  return wiersz(wynik.id);
}
const regula = (sellerName = 'Hosting Testowy', tenantId = FIRMA) =>
  buildRuleProposal({ tenantId, sellerName, sellerNip: null, categoryLabel: 'Oprogramowanie', kpirColumn: 'col_13', amounts: [100, 120] })!;
const braki = () => buildMissingDocsProposal({ tenantId: FIRMA, month: MIESIAC, missing: [{ sellerName: 'Prąd', month: MIESIAC, typical: { amount: 180.5, currency: 'PLN' } }] })!;
async function przelew(): Promise<FloProposalRow> {
  const [wynik] = await zapytajKlienta(FIRMA, [
    { rodzaj: 'payment.unknown', operacjaId: crypto.randomUUID(), kwotaGr: 230_000, waluta: 'PLN', odbiorca: null, data: `${MIESIAC}-28` },
  ], { powiadom: false });
  if (wynik?.status !== 'created') throw new Error(`przelew: ${wynik?.status}`);
  return wiersz(wynik.id);
}

async function odpowiedz(pytanie: FloProposalRow, id: string): Promise<number> {
  const caller = { db: telefon, headers: {}, user: { id: klient }, org: { tenantId: FIRMA, role: 'owner' } } as unknown as MobileCaller;
  const zadanie = new Request('https://app.example.test/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wersja: proposalApprovalVersion(pytanie), odpowiedz: id }),
  });
  return (await answerQuestionFromMobile(caller, pytanie.id, zadanie)).status;
}

describe.skipIf(!hasDatabase)('Z-052: odpowiedź z aplikacji na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    await usunKonto();
    const { data, error } = await admin.auth.admin.createUser({ email: EMAIL, password: PASS, email_confirm: true });
    if (error || !data.user) throw error ?? new Error('createUser');
    klient = data.user.id;
    await ok(admin.from('users').upsert({ id: klient, name: 'klient' }, { onConflict: 'id' }));
    await ok(admin.from('tenants').upsert(FIRMY.map((id, i) => ({ id, nip: '1234567890', name: `Odpowiedzi ${i + 1}` }))));
    await ok(admin.from('memberships').upsert({ organization_id: FIRMA, user_id: klient, role: 'owner', status: 'active' }, { onConflict: 'organization_id,user_id' }));
    await ok(admin.from('biura').upsert({ id: BIURO, nazwa: 'Wzorcowe' }));
    await ok(admin.from('biuro_klienci').upsert({ biuro_id: BIURO, tenant_id: FIRMA, rodzaj: 'dzialalnosc' }, { onConflict: 'tenant_id' }));
    const sesja = await createClient(environment!.url, environment!.anonKey, BEZ_SESJI).auth.signInWithPassword({ email: EMAIL, password: PASS });
    if (sesja.error || !sesja.data.session) throw sesja.error ?? new Error('signIn');
    telefon = createMobileDbClient(sesja.data.session.access_token, { activeOrg: FIRMA, target: { url: environment!.url, anonKey: environment!.anonKey } });
  }, 60_000);

  beforeEach(async () => {
    m.dziennik = [];
    await wyczysc();
    await ok(admin.from('flo_kind_flags').insert(FIRMY.flatMap((tenant_id) =>
      ['expense.review', 'expense.rule', 'expense.missing', 'payment.unknown'].map((kind) => ({ tenant_id, kind, enabled: true, reason: 'test odbioru' })))));
  });
  afterAll(async () => {
    if (!hasDatabase) return;
    await wyczysc();
    await admin.from('biura').delete().eq('id', BIURO);
    await admin.from('memberships').delete().in('organization_id', FIRMY);
    await usunKonto();
  }, 60_000);

  it.each([
    ['zawsze_tak', () => karta(regula()), 'pytaj_za_kazdym_razem', { accepted: 1, dismissed: 0 }],
    ['pytaj_za_kazdym_razem', () => karta(regula()), 'zawsze_tak', { accepted: 0, dismissed: 0 }],
    // Próg ciszy (`MUTE_AFTER_DISMISSALS`), nie dwa zapisy: jedno żądanie daje tyle samo, test niżej.
    ['nie_mam_dokumentow', () => karta(braki()), 'zgadza_sie', { accepted: 0, dismissed: MUTE_AFTER_DISMISSALS }],
    ['prywatne', przelew, 'nie_wiem', { accepted: 1, dismissed: 0 }],
  ] as const)('„%s” cztery razy naraz: jedna decyzja, same 200, księgi bez zmian; inna odpowiedź 409', async (id, utworz, inna, decyzja) => {
    await ok(admin.from('tax_profiles').insert({
      tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'liniowy', stawka_domyslna: null, zus_etap: 'pelny', najem: false,
    }));
    const bezKosztu = (await ksiegi()).miesiac;
    await koszt();
    const pytanie = await utworz();
    const przed = await ksiegi();
    // Miesiąc jest policzony i zależy od kosztu, więc równość niżej coś znaczy.
    expect(przed.miesiac.ok, JSON.stringify(przed.miesiac)).toBe(true);
    expect(przed.miesiac).not.toEqual(bezKosztu);

    expect(await Promise.all([1, 2, 3, 4].map(() => odpowiedz(pytanie, id)))).toEqual([200, 200, 200, 200]);
    const po = await decyzje();
    expect(po!.find((d) => d.kind === pytanie.topic_key)).toEqual({ kind: pytanie.topic_key, ...decyzja });
    expect(m.dziennik.filter((w) => w.action === 'flo.proposal.executed')).toHaveLength(decyzja.accepted);
    expect(await ksiegi()).toEqual(przed);

    expect(await odpowiedz(pytanie, id)).toBe(200);
    expect(await odpowiedz(pytanie, inna)).toBe(409);
    expect(await decyzje()).toEqual(po);
  }, 30_000);

  it('jedno „Nie mam tych dokumentów” wpisuje ten sam licznik co cztery naraz', async () => {
    const pytanie = await karta(braki());
    expect(await odpowiedz(pytanie, 'nie_mam_dokumentow')).toBe(200);
    expect(await decyzje()).toEqual([{ kind: pytanie.topic_key, accepted: 0, dismissed: MUTE_AFTER_DISMISSALS }]);
  });

  it('odrzucenie zamyka tylko kartę o tej treści, którą klient widział (00280)', async () => {
    const pytanie = await karta(braki());
    const odrzuc = (unchanged: FloProposalRow, tenantId = FIRMA) =>
      closeProposal({ proposalId: pytanie.id, tenantId, userId: klient, decision: 'never_subject', unchanged });
    const zmiany: Partial<FloProposalRow>[] = [
      { title: 'Inny tytuł' }, { body: 'Inna treść' }, { payload: { ...pytanie.payload, sellers: ['Prąd', 'Nowy'] } },
      { evidence: [{ label: 'Inny', href: '/x' }] }, { fingerprint: 'inny' }, { expires_at: '2099-01-01T00:00:00+00:00' }, { priority: pytanie.priority + 1 },
    ];
    for (const zmiana of zmiany) {
      await ok(admin.from('flo_proposals').update(zmiana).eq('id', pytanie.id));
      expect(await odrzuc(pytanie), JSON.stringify(zmiana)).toBe(false);
      expect((await wiersz(pytanie.id)).status).toBe('open');
      const pola = Object.keys(zmiana) as (keyof FloProposalRow)[];
      await ok(admin.from('flo_proposals').update(Object.fromEntries(pola.map((p) => [p, pytanie[p]]))).eq('id', pytanie.id));
    }
    expect(await odrzuc(pytanie, CUDZA)).toBe(false);
    expect(await decyzje()).toEqual([]);
    expect(await odrzuc(pytanie)).toBe(true);
    expect(await wiersz(pytanie.id)).toMatchObject({ status: 'dismissed', dismissed_reason: 'never_subject', dismissed_by: klient });
    expect(await odrzuc(pytanie)).toBe(false);
  });

  it('00280 odmawia niepełnej treści, zgody i wywołania tokenem użytkownika', async () => {
    const pytanie = await karta(braki());
    const args = {
      p_expected: pytanie, p_proposal_id: pytanie.id, p_tenant_id: FIRMA, p_decision: 'never_subject', p_user_id: klient,
      p_now: new Date().toISOString(), p_mute_after: MUTE_AFTER_DISMISSALS, p_mute_until: '2099-01-01T00:00:00Z',
    };
    const kod = async (c: SupabaseClient, zmiana: object = {}) => (await c.rpc('flo_dismiss_unchanged_proposal', { ...args, ...zmiana })).error?.code;
    expect(await kod(admin, { p_expected: { title: pytanie.title } })).toBe('22023');
    expect(await kod(admin, { p_decision: 'accepted' })).toBe('22023');
    expect(await kod(telefon)).toBe('42501');
    expect(await kod(createClient(environment!.url, environment!.anonKey, BEZ_SESJI))).toBe('42501');
    expect((await wiersz(pytanie.id)).status).toBe('open');
  });

  it('„Zgadza się” oznacza koszt jako opisany', async () => {
    const expenseId = await koszt();
    const pytanie = await karta(buildExpenseReviewProposal({
      tenantId: FIRMA, expenseId, history: { count: 0, medianGross: 0 }, applied: { kpirColumn: 'col_13', categoryLabel: 'paliwo' },
      facts: { sellerName: 'Stacja Testowa', sellerNip: null, netAmount: 231.38, vatAmount: 53.22, grossAmount: 284.6, issueDate: `${MIESIAC}-12`, confidence: 0.5, categoryLabel: 'paliwo' },
    }));
    expect(await odpowiedz(pytanie, 'zgadza_sie')).toBe(200);
    expect(await wiersze('expenses')).toMatchObject([{ id: expenseId, is_reviewed: true }]);
  });

  it('niezużyta zgoda innej osoby z firmy (00061: zgody widzi cała firma) blokuje domknięcie przerwanej karty', async () => {
    const pytanie = await karta(regula());
    const chwila = new Date(Date.now() - 3_600_000).toISOString();
    const zgoda = (user_id: string, input: object | null, consumed_at: string | null) => ({
      proposal_id: pytanie.id, tenant_id: FIRMA, user_id, consumed_at, expires_at: chwila, snapshot: { input, clickedAt: chwila },
    });
    await ok(admin.from('flo_proposals').update({ status: 'approved', approved_at: chwila }).eq('id', pytanie.id));
    const ktosInny = crypto.randomUUID();
    await ok(admin.from('flo_approvals').insert([zgoda(klient, { value: 'zawsze_tak' }, chwila), zgoda(ktosInny, null, null)]));
    expect(await odpowiedz(pytanie, 'zawsze_tak')).toBe(409);
    expect((await wiersz(pytanie.id)).status).toBe('approved');

    await ok(admin.from('flo_approvals').delete().eq('user_id', ktosInny));
    expect(await odpowiedz(pytanie, 'zawsze_tak')).toBe(200);
    expect((await wiersz(pytanie.id)).status).toBe('done');
  });

  it('firma bez biura (Z-134): odmowa, a karta zostaje bez zmian; po powrocie biura ta sama odpowiedź przechodzi', async () => {
    const pytanie = await karta(regula());
    await ok(admin.from('biuro_klienci').delete().eq('tenant_id', FIRMA));
    try {
      expect(await odpowiedz(pytanie, 'zawsze_tak')).toBe(422);
      expect(await wiersz(pytanie.id)).toEqual(pytanie);
      expect(await decyzje()).toEqual([]);
    } finally {
      await ok(admin.from('biuro_klienci').insert({ biuro_id: BIURO, tenant_id: FIRMA, rodzaj: 'dzialalnosc' }));
    }
    expect(await odpowiedz(pytanie, 'zawsze_tak')).toBe(200);
  });

  it('pytanie cudzej firmy: 404 i zostaje otwarte', async () => {
    const cudze = await karta(regula('Hosting Testowy', CUDZA));
    expect(await odpowiedz(cudze, 'zawsze_tak')).toBe(404);
    expect((await wiersz(cudze.id)).status).toBe('open');
  });

  it('właściciel, który pracuje w biurze firmy, dostaje odmowę, gdy klient ma konto; bez niego odpowiada on (Z-161)', async () => {
    const pytanie = await karta(regula());
    const osoba = await admin.auth.admin.createUser({ email: EMAIL_ADMINA, password: PASS, email_confirm: true });
    if (osoba.error || !osoba.data.user) throw osoba.error ?? new Error('createUser');
    try {
      await ok(admin.from('users').upsert({ id: osoba.data.user.id, name: 'administrator' }, { onConflict: 'id' }));
      await ok(admin.from('memberships').insert({ organization_id: FIRMA, user_id: osoba.data.user.id, role: 'admin', status: 'active' }));
      await ok(admin.from('biuro_pracownicy').insert({ biuro_id: BIURO, user_id: klient, rola: 'pracownik' }));
      expect(await odpowiedz(pytanie, 'zawsze_tak')).toBe(403);
      expect(await wiersz(pytanie.id)).toEqual(pytanie);
      expect(await decyzje()).toEqual([]);

      await ok(admin.from('memberships').delete().eq('organization_id', FIRMA).eq('user_id', osoba.data.user.id));
      expect(await odpowiedz(pytanie, 'zawsze_tak')).toBe(200);
      expect((await wiersz(pytanie.id)).status).toBe('done');
    } finally {
      await admin.from('biuro_pracownicy').delete().eq('user_id', klient);
      await admin.auth.admin.deleteUser(osoba.data.user.id);
    }
  }, 30_000);
});
