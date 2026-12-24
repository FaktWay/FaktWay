import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Odbiór kart kosztów FLO na prawdziwej bazie (Z-006): runner OCR, producent
 * czytający `expenses`, akcje z `app/actions/flo.ts`. Atrapy tylko dla wyjść poza
 * bazę, sesji, dziennika i wyłącznika (jego wiersz służy innym plikom RLS).
 * Izolację sprawdza członek firmy B z kluczem anon i własnym tokenem.
 */

const ORG_A = '00600600-0000-4000-8000-00000000000a';
const ORG_B = '00600600-0000-4000-8000-00000000000b';

const m = vi.hoisted(() => ({ client: null as unknown, tenantId: '', userId: '', kill: false }));

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/supabase/auth-context', () => ({
  requireUserAndActiveOrg: async () => ({ tenantId: m.tenantId, user: { id: m.userId }, role: 'owner' }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: async () => undefined }));
vi.mock('@/lib/feature-flags/global-flags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlag: async () => m.kill,
  getGlobalFlagForExecution: async () => m.kill,
}));
vi.mock('@/lib/ocr/engine', () => ({
  extractInvoiceFromImage: async () => ({
    success: true,
    data: {
      seller_name: 'Sklep Biurowe Centrum', seller_nip: null, seller_address: null,
      document_number: 'P/600/2', document_type: 'receipt', issue_date: '2026-11-10',
      net_amount: 81.3, vat_amount: 18.7, gross_amount: 100, vat_rate: '23',
      line_items: null, ocr_confidence: 0.97, notes: null,
    },
    inputTokens: 1200, outputTokens: 300, processingTimeMs: 5, modelUsed: 'atrapa',
  }),
}));
vi.mock('@/lib/storage/expenses', () => ({
  downloadExpensePhoto: async () => ({ buffer: Buffer.from('jpg'), mimeType: 'image/jpeg' }),
}));
vi.mock('@/lib/ai/tenant-ai-budget', () => ({
  checkTenantAiBudget: async () => ({ allowed: true }),
  recordTenantAiUsage: async () => undefined,
}));
vi.mock('@/lib/push/sender', () => ({ sendPushToUser: vi.fn(async () => undefined) }));

import { approveProposal, cancelScheduled, dismissProposal, listProposals } from '@/app/actions/flo';
import type { FloDbClient } from '@/lib/flo/db-types';
import { produceMissingDocs, productionExpenseMissingSources } from '@/lib/flo/functions/expense-missing-producer';
import { buildRuleProposal } from '@/lib/flo/functions/expense-rules';
import { createProposal } from '@/lib/flo/proposals';
import { runProcessOcr } from '@/lib/jobs/runners/process-ocr';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const bezSesji = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, { auth: bezSesji })
  : (null as unknown as SupabaseClient);
m.client = admin;
const db = admin as unknown as FloDbClient;

const PASS = 'RlsFloKartyKosztow2026Aa!';
const EMAIL: Record<string, string> = { [ORG_A]: 'rls-flo-karty-a@ksef-saas.test', [ORG_B]: 'rls-flo-karty-b@ksef-saas.test' };
const KINDS = ['expense.review', 'expense.rule', 'expense.missing'];
const LISTOPAD = new Date('2026-11-20T10:00:00.000Z');
const id: Record<string, string> = {};

const ctx: JobContext = {
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_n, fn) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
};

async function ok<T extends { error: { message: string } | null }>(zapytanie: PromiseLike<T>): Promise<T> {
  const wynik = await zapytanie;
  if (wynik.error) throw new Error(wynik.error.message);
  return wynik;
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

async function sesja(org: string): Promise<SupabaseClient> {
  const client = createClient(environment!.url, environment!.anonKey, {
    auth: bezSesji,
    global: { headers: { 'x-active-org': org } },
  });
  const { error } = await client.auth.signInWithPassword({ email: EMAIL[org]!, password: PASS });
  if (error) throw error;
  return client;
}

async function koszt(pola: Record<string, unknown>) {
  await ok(
    admin.from('expenses').insert({
      tenant_id: ORG_A, created_by: id[ORG_A], source: 'manual', seller_name: 'Dostawca testowy',
      issue_date: '2026-10-10', net_amount: 81.3, vat_amount: 18.7, gross_amount: 100, is_reviewed: true, ...pola,
    }),
  );
}

/** Zdjęcie paragonu przez prawdziwy runner; zwraca id zapisanego kosztu. */
async function paragon(): Promise<string> {
  const { data } = await ok(
    admin
      .from('ocr_jobs')
      .insert({
        tenant_id: ORG_A, created_by: id[ORG_A], status: 'pending',
        source_file_path: `${ORG_A}/expenses/paragon.jpg`, source_file_mime: 'image/jpeg',
      })
      .select('id')
      .single(),
  );
  const wynik = await runProcessOcr({ ocrJobId: data!.id, tenantId: ORG_A }, ctx);
  if (!wynik || !('expenseId' in wynik) || !wynik.expenseId) throw new Error(`OCR: ${JSON.stringify(wynik)}`);
  return wynik.expenseId;
}

const brakujace = (kiedy = LISTOPAD) => produceMissingDocs(ORG_A, kiedy, db, productionExpenseMissingSources());
const hosting = () =>
  Promise.all(['08', '09', '10'].map((mm) => koszt({ seller_name: 'Hosting Testowy', issue_date: `2026-${mm}-05` })));

const zgoda = (karta: { id: string; approvalVersion?: string }) => approveProposal(karta.id, karta.approvalVersion!);

async function otwarta(kind: string) {
  const karty = (await listProposals()).filter((k) => k.kind === kind);
  expect(karty).toHaveLength(1);
  return karty[0]!;
}

async function karta(kartaId: string) {
  const { data } = await ok(
    admin.from('flo_proposals').select('status, dismissed_reason, approved_by').eq('id', kartaId).single(),
  );
  return data;
}

const ustaw = (k: { id: string }, pola: { status: string }) =>
  ok(admin.from('flo_proposals').update(pola).eq('id', k.id));

async function decyzje() {
  const { data } = await ok(
    admin.from('flo_decisions').select('kind, accepted, dismissed, muted_until').eq('tenant_id', ORG_A).order('kind'),
  );
  return data;
}

async function cleanup() {
  for (const tabela of [
    'flo_approvals', 'flo_proposals', 'flo_decisions', 'flo_kind_flags', 'flo_shadow',
    'categorization_rules', 'ocr_jobs', 'expenses',
  ]) {
    await ok(admin.from(tabela).delete().in('tenant_id', [ORG_A, ORG_B]));
  }
}

describe.skipIf(!hasDatabase)('karty kosztów FLO na bazie (Z-006)', () => {
  beforeAll(async () => {
    for (const org of [ORG_A, ORG_B]) id[org] = await userId(EMAIL[org]!);
    await cleanup();
    await ok(admin.from('memberships').delete().in('organization_id', [ORG_A, ORG_B]));
    // Firma zostaje po przebiegu (wpisy dziennika, 00052), więc upsert.
    await ok(
      admin.from('tenants').upsert(
        [ORG_A, ORG_B].map((org, i) => ({ id: org, nip: '1234567890', name: `Firma Karty FLO ${i + 1}` })),
        { onConflict: 'id' },
      ),
    );
    await ok(admin.from('users').upsert([ORG_A, ORG_B].map((org) => ({ id: id[org], name: 'owner' })), { onConflict: 'id' }));
    await ok(
      admin.from('memberships').insert(
        [ORG_A, ORG_B].map((org) => ({ organization_id: org, user_id: id[org], role: 'owner', status: 'active' })),
      ),
    );
    m.tenantId = ORG_A;
    m.userId = id[ORG_A]!;
  });

  beforeEach(async () => {
    // Ten sam dzień dla producenta, terminu karty i decyzji; tylko `Date`, bez timerów.
    vi.useFakeTimers({ now: LISTOPAD, toFake: ['Date'] });
    m.kill = false;
    await cleanup();
    await ok(
      admin.from('flo_kind_flags').insert(
        KINDS.map((kind) => ({ tenant_id: ORG_A, kind, enabled: true, reason: 'test odbioru' })),
      ),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    await cleanup();
    await admin.from('memberships').delete().in('organization_id', [ORG_A, ORG_B]);
  });

  it('paragon, „Zgadza się”, pytanie o regułę, „Tak, zawsze tak księguj”: obie karty zamknięte, druga decyzja odrzucona', async () => {
    const pierwszy = await paragon();
    await ok(admin.from('expenses').update({ is_reviewed: true }).eq('id', pierwszy));
    await ok(admin.from('flo_proposals').delete().eq('tenant_id', ORG_A));

    // Prawdziwa ścieżka JSON waluty: euro bez kursu nie wchodzi do widełek w złotych.
    await koszt({ seller_name: 'Sklep Biurowe Centrum', gross_amount: 1000, ocr_extracted_data: { currency: 'EUR' } });
    const expenseId = await paragon();
    const przeglad = await otwarta('expense.review');
    expect(await zgoda(przeglad)).toEqual({ ok: true });
    const { data: zapisany } = await ok(admin.from('expenses').select('is_reviewed').eq('id', expenseId).single());
    expect(zapisany).toEqual({ is_reviewed: true });
    expect(await karta(przeglad.id)).toMatchObject({ status: 'done', approved_by: id[ORG_A] });

    const regula = await otwarta('expense.rule');
    expect(await zgoda(regula)).toEqual({ ok: true });
    expect(await karta(regula.id)).toMatchObject({ status: 'done' });
    const { data: reguly } = await ok(
      admin.from('categorization_rules').select('match_type, match_value, min_amount, max_amount').eq('tenant_id', ORG_A),
    );
    expect(reguly).toEqual([
      { match_type: 'name_exact', match_value: 'Sklep Biurowe Centrum', min_amount: 40, max_amount: 250 },
    ]);

    expect(await listProposals()).toEqual([]);
    const przed = await decyzje();
    expect(przed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'expense.review', accepted: 1, dismissed: 0 }),
        expect.objectContaining({ kind: 'expense.rule', accepted: 1, dismissed: 0 }),
      ]),
    );

    for (const zamknieta of [przeglad, regula]) {
      await dismissProposal(zamknieta.id, 'never');
      expect(await karta(zamknieta.id)).toMatchObject({ status: 'done', dismissed_reason: null });
    }
    expect(await decyzje()).toEqual(przed);
  });

  it('reguła: ponowienie po przerwanym wykonaniu nie dubluje wiersza, inna reguła unieważnia kartę', async () => {
    const sprzedawca = 'Firma "ABC", Sp. z o.o. (test)';
    const karta1 = buildRuleProposal({
      tenantId: ORG_A, sellerName: sprzedawca, sellerNip: null, categoryLabel: 'biurowe', kpirColumn: 'col_13',
      amounts: [100.01, 100.01], now: LISTOPAD,
    })!;
    expect(await createProposal(karta1)).toMatchObject({ status: 'created' });
    const regula = await otwarta('expense.rule');
    expect(await zgoda(regula)).toEqual({ ok: true });
    expect(regula.body).toContain('od 40,00 zł do 250,03 zł');
    const reguly = async () =>
      (await ok(admin.from('categorization_rules').select('id, match_value, kpir_column, min_amount, max_amount').eq('tenant_id', ORG_A))).data;
    const zapisane = await reguly();
    expect(zapisane).toMatchObject([{ match_value: sprzedawca, kpir_column: 'col_13', min_amount: 40, max_amount: 250.03 }]);

    // Reguła w bazie, karta niezamknięta: tak wygląda proces przerwany w środku.
    await ustaw(regula, { status: 'approved' });
    // Odrzucenie po zgodzie byłoby drugą decyzją przy zapisanej regule.
    await dismissProposal(regula.id, 'never');
    expect(await karta(regula.id)).toMatchObject({ status: 'approved', dismissed_reason: null });
    expect(await zgoda(regula)).toEqual({ ok: true });
    expect(await karta(regula.id)).toMatchObject({ status: 'done' });
    expect(await reguly()).toEqual(zapisane);

    await ustaw(regula, { status: 'open' });
    await ok(admin.from('categorization_rules').update({ kpir_column: 'col_10' }).eq('tenant_id', ORG_A));
    expect(await zgoda(regula)).toMatchObject({ ok: false, reason: 'stale' });
    expect(await reguly()).toMatchObject([{ kpir_column: 'col_10' }]);
  });

  it('przegląd przerwany po zapisie kosztu: „Wstrzymaj” go nie otwiera, ponowna zgoda kończy kartę', async () => {
    const expenseId = await paragon();
    const przeglad = await otwarta('expense.review');
    await ok(admin.from('expenses').update({ is_reviewed: true }).eq('id', expenseId));
    await ustaw(przeglad, { status: 'approved' });

    await cancelScheduled(przeglad.id);
    expect(await karta(przeglad.id)).toMatchObject({ status: 'approved' });
    expect(await zgoda(przeglad)).toEqual({ ok: true });
    expect(await karta(przeglad.id)).toMatchObject({ status: 'done' });
    expect(await decyzje()).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'expense.review', accepted: 1, dismissed: 0 })]),
    );
  });

  it('brakujący dokument: odrzucenie zamyka kartę i zapisuje jedną decyzję, także przy dwóch kliknięciach naraz', async () => {
    await hosting();
    expect(await brakujace()).toMatchObject({ outcome: 'created' });
    const brak = await otwarta('expense.missing');

    await Promise.all([dismissProposal(brak.id, 'not_now'), dismissProposal(brak.id, 'not_now')]);
    await dismissProposal(brak.id, 'never');

    expect(await karta(brak.id)).toMatchObject({ status: 'dismissed', dismissed_reason: 'not_now' });
    expect(await listProposals()).toEqual([]);
    expect(await decyzje()).toEqual([
      { kind: 'expense.missing:2026-11', accepted: 0, dismissed: 1, muted_until: null },
    ]);
  });

  it('brakujący dokument (Z-068): jedno pytanie na miesiąc, a „Nie mam tych dokumentów” działa też w następnym', async () => {
    await hosting();
    for (const mm of ['08', '09', '10']) await koszt({ seller_name: 'Program Testowy', issue_date: `2026-${mm}-07` });
    for (const mm of ['09', '10', '11']) await koszt({ seller_name: 'Najem Testowy', issue_date: `2026-${mm}-03` });
    const sprzedawcy = async () => {
      const { id: kartaId } = await otwarta('expense.missing');
      const { data } = await ok(admin.from('flo_proposals').select('payload').eq('id', kartaId).single());
      return (data!.payload as { missing: { sellerName: string }[] }).missing.map((w) => w.sellerName).sort();
    };

    expect(await brakujace()).toMatchObject({ outcome: 'created' });
    expect(await sprzedawcy()).toEqual(['Hosting Testowy', 'Program Testowy']);
    await dismissProposal((await otwarta('expense.missing')).id, 'never_subject');
    expect(await brakujace(new Date('2026-11-21T10:00:00.000Z'))).toEqual({ outcome: 'nothing', closed: 0 });

    // Hosting jednak przyszedł, w miesiącu pytania i z inaczej zapisaną nazwą.
    await koszt({ seller_name: 'HOSTING testowy', issue_date: '2026-11-25' });
    const grudzien = new Date('2026-12-10T10:00:00.000Z');
    vi.setSystemTime(grudzien);
    expect(await brakujace(grudzien)).toMatchObject({ outcome: 'created' });
    expect((await sprzedawcy()).map((s) => s.toLowerCase())).toEqual(['hosting testowy', 'najem testowy']);

    await dismissProposal((await otwarta('expense.missing')).id, 'not_now');
    expect(await brakujace(new Date('2026-12-11T10:00:00.000Z'))).toEqual({ outcome: 'nothing', closed: 0 });
    expect(await listProposals()).toEqual([]);
  });

  it('brakujący dokument (Z-105): euro bez kursu zostaje w euro, a 1300 nowszych kosztów nie zasłania cyklu', async () => {
    for (const mm of ['08', '09', '10']) {
      await koszt({
        seller_name: 'Hosting Testowy', issue_date: `2026-${mm}-05`, ocr_extracted_data: { currency: 'EUR' }, is_deductible: false,
      });
    }
    await ok(
      admin.from('expenses').insert(
        Array.from({ length: 1300 }, (_, i) => ({
          tenant_id: ORG_A, created_by: id[ORG_A], source: 'manual', seller_name: `Zakup ${i}`,
          issue_date: '2026-11-03', net_amount: 81.3, vat_amount: 18.7, gross_amount: 100, is_reviewed: true,
        })),
      ),
    );
    expect(await brakujace()).toMatchObject({ outcome: 'created' });
    expect((await otwarta('expense.missing')).body).toContain('koszt: Hosting Testowy (zwykle 100,00 EUR). W tym');
  });

  it('reguła z NIP (Z-105): liczy się koszt tej firmy w dowolnym zapisie numeru, po skasowaniu NIP reguła nie powstaje', async () => {
    const NIP = '5260250995';
    const nowa = async (sellerName: string) => {
      await createProposal(
        buildRuleProposal({
          tenantId: ORG_A, sellerName, sellerNip: NIP, categoryLabel: 'biurowe', kpirColumn: 'col_13', amounts: [100, 100], now: LISTOPAD,
        })!,
      );
      return otwarta('expense.rule');
    };
    const reguly = async () =>
      (await ok(admin.from('categorization_rules').select('match_type, match_value').eq('tenant_id', ORG_A))).data;

    await koszt({ tenant_id: ORG_B, created_by: id[ORG_B], seller_nip: NIP });
    await koszt({ seller_nip: null });
    await koszt({ seller_nip: `${NIP}1` });
    expect(await zgoda(await nowa('Dostawca testowy'))).toMatchObject({
      ok: false, reason: 'stale', message: expect.stringContaining('Dane się zmieniły'),
    });
    expect(await reguly()).toEqual([]);

    await koszt({ seller_nip: 'PL 526-025-09-95' });
    expect(await zgoda(await nowa('Dostawca testowy'))).toEqual({ ok: true });
    expect(await reguly()).toEqual([{ match_type: 'nip', match_value: NIP }]);
  });

  it('zgoda po odrzuceniu karty kosztu niczego nie wykonuje', async () => {
    const expenseId = await paragon();
    const przeglad = await otwarta('expense.review');
    await dismissProposal(przeglad.id, 'not_now');
    expect(await zgoda(przeglad)).toMatchObject({ ok: false, reason: 'expired' });
    expect(await karta(przeglad.id)).toMatchObject({ status: 'dismissed' });
    const { data } = await ok(admin.from('expenses').select('is_reviewed').eq('id', expenseId).single());
    expect(data).toEqual({ is_reviewed: false });
  });

  it('wyłączenie w flo_kind_flags albo killFloAgent: karta nie powstaje, koszt zapisuje się normalnie', async () => {
    await hosting();
    m.kill = true;
    expect(await brakujace()).toMatchObject({ outcome: 'disabled' });
    m.kill = false;
    await ok(admin.from('flo_kind_flags').update({ enabled: false }).eq('tenant_id', ORG_A));
    expect(await brakujace()).toMatchObject({ outcome: 'disabled' });
    expect(await paragon()).toEqual(expect.any(String));
    expect(await listProposals()).toEqual([]);
  });

  it('karta, zgoda i decyzja firmy A są niewidoczne i niezmienialne dla członka firmy B', async () => {
    await paragon();
    const przeglad = await otwarta('expense.review');
    await zgoda(przeglad);
    await hosting();
    await brakujace();
    const brak = await otwarta('expense.missing');
    const drugiKoszt = await paragon();
    const doZgody = await otwarta('expense.review');

    const klientA = await sesja(ORG_A);
    const klientB = await sesja(ORG_B);
    // B podaje też cudzą firmę w nagłówku: członkostwo, nie nagłówek, decyduje.
    const klientBwA = createClient(environment!.url, environment!.anonKey, {
      auth: bezSesji,
      global: { headers: { 'x-active-org': ORG_A } },
    });
    const logowanie = await klientBwA.auth.signInWithPassword({ email: EMAIL[ORG_B]!, password: PASS });
    expect(logowanie.error).toBeNull();

    for (const tabela of ['flo_proposals', 'flo_approvals', 'flo_decisions']) {
      const swoje = await ok(klientA.from(tabela).select('tenant_id'));
      expect(swoje.data!.length, `${tabela}: firma A widzi swoje`).toBeGreaterThan(0);
      expect(new Set(swoje.data!.map((r) => r.tenant_id))).toEqual(new Set([ORG_A]));
      for (const obcy of [klientB, klientBwA]) {
        const cudze = await ok(obcy.from(tabela).select('tenant_id').eq('tenant_id', ORG_A));
        expect(cudze.data, `${tabela}: firma B nie widzi cudzych`).toEqual([]);
      }
    }

    const zmiana = await klientB.from('flo_proposals').update({ status: 'dismissed' }).eq('id', brak.id);
    expect(zmiana.error?.code).toBe('42501');
    // Zapis w imieniu firmy A: odmowa w każdej z trzech tabel.
    for (const obcy of [klientB, klientBwA]) {
      for (const [tabela, wiersz] of [
        ['flo_proposals', { kind: 'expense.rule', topic_key: 'obca', title: 'T', body: 'B', fingerprint: 'f', expires_at: '2026-12-31T00:00:00Z' }],
        ['flo_approvals', { proposal_id: brak.id, user_id: id[ORG_B], expires_at: '2026-12-31T00:00:00Z' }],
        ['flo_decisions', { kind: 'expense.rule', dismissed: 1 }],
      ] as const) {
        const wstawienie = await obcy.from(tabela).insert({ tenant_id: ORG_A, ...wiersz });
        expect(wstawienie.error?.code, tabela).toBe('42501');
      }
    }

    // Akcja serwera omija RLS kluczem serwisowym, więc firmę sprawdza sama.
    m.tenantId = ORG_B;
    m.userId = id[ORG_B]!;
    try {
      expect(await listProposals()).toEqual([]);
      await dismissProposal(brak.id, 'never');
      expect(await zgoda(doZgody)).toMatchObject({ ok: false, reason: 'expired' });
    } finally {
      m.tenantId = ORG_A;
      m.userId = id[ORG_A]!;
    }
    expect(await karta(brak.id)).toMatchObject({ status: 'open' });
    expect(await karta(doZgody.id)).toMatchObject({ status: 'open' });
    const zetony = await ok(admin.from('flo_approvals').select('id').eq('proposal_id', doZgody.id));
    expect(zetony.data).toEqual([]);
    const niezmieniony = await ok(admin.from('expenses').select('is_reviewed').eq('id', drugiKoszt).single());
    expect(niezmieniony.data).toEqual({ is_reviewed: false });
    const obce = await ok(admin.from('flo_decisions').select('kind').eq('tenant_id', ORG_B));
    expect(obce.data).toEqual([]);
  });
});
