import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-052: odpowiedź klienta na pytanie od biura z aplikacji.
 *
 * Prawdziwe: trasa, bramka tokenu, `lib/api/mobile/pytania-odpowiedz.ts`, zgoda,
 * wykonawcy i zamknięcie karty. Atrapy: HTTP do GoTrue i PostgREST, dziennik,
 * flagi. Odczyt tokenem telefonu (przez `fetch`, tylko firma z nagłówka, jak RLS)
 * i zapis kluczem serwisowym (`createFakeDb`) widzą te same tabele.
 */

const ORG_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORG_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const SESJA = 'dddddddd-0000-4000-8000-000000000009';
const TERAZ = new Date('2026-12-20T10:00:00Z');

const m = vi.hoisted(() => ({
  client: null as unknown,
  pytania: true as boolean | Error,
  agentWylaczony: false,
  kategoria: null as unknown,
  dziennik: [] as { action: string; metadata: Record<string, unknown> }[],
}));

vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/flo/db-types', async (orig) => ({
  ...(await orig<typeof import('@/lib/flo/db-types')>()),
  floDb: () => m.client,
}));
vi.mock('@/lib/categorization', async (orig) => ({
  ...(await orig<typeof import('@/lib/categorization')>()),
  categorizeExpense: async () => m.kategoria,
}));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: async (wpis: (typeof m.dziennik)[number]) => void m.dziennik.push(wpis) }));
vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (nazwa: string) => {
    if (nazwa === 'killFloAgent') return m.agentWylaczony;
    if (nazwa !== 'pytaniaKlientaEnabled') return false;
    if (m.pytania instanceof Error) throw m.pytania;
    return m.pytania;
  },
}));
vi.mock('@/lib/feature-flags/maintenance', () => ({ isMaintenanceMode: async () => false, MAINTENANCE_PATH: '/przerwa-techniczna' }));
vi.mock('@/lib/rate-limit', async (orig) => ({
  ...(await orig<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ allowed: true, remaining: 1, retryAfter: 0 }),
}));

import { POST } from '@/app/api/mobile/v1/biuro/pytania/[id]/odpowiedz/route';
import { POST as opiszKoszt } from '@/app/api/mobile/v1/wydatki/[id]/zatwierdzenie/route';
import { proposalApprovalVersion } from '@/lib/flo/approval-version';
import type { FloProposalRow } from '@/lib/flo/db-types';
import { factsFromPayload, fingerprintOf, vehicleFacts } from '@/lib/flo/fingerprint';
import { buildMissingDocsProposal } from '@/lib/flo/functions/expense-missing';
import { buildExpenseReviewProposal } from '@/lib/flo/functions/expense-review';
import { buildRuleProposal } from '@/lib/flo/functions/expense-rules';
import { NIE_WIEM } from '@/lib/flo/functions/pytanie-klienta';
import type { CreateProposalInput } from '@/lib/flo/proposals';

import { createFakeDb } from './flo-fake-db';

// ─── Konta i baza ─────────────────────────────────────────────────────

const b64url = (value: string) => Buffer.from(value).toString('base64url');
type Rola = 'owner' | 'admin' | 'member' | 'accountant';
const SUB: Record<Rola, string> = {
  owner: 'aaaaaaaa-1111-4111-8111-000000000001',
  admin: 'aaaaaaaa-1111-4111-8111-000000000002',
  member: 'aaaaaaaa-1111-4111-8111-000000000003',
  accountant: 'aaaaaaaa-1111-4111-8111-000000000004',
};
const token = (rola: Rola) =>
  [{ alg: 'HS256', typ: 'JWT' }, { sub: SUB[rola], aal: 'aal1', session_id: SESJA, exp: 4_000_000_000 }, 'podpis'].map((c) => b64url(JSON.stringify(c))).join('.');

const uuid = (n: number) => `11111111-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Wiersz = Record<string, unknown>;
let db: ReturnType<typeof createFakeDb>;
let licznik: number;

function filtruj(wiersze: Wiersz[], url: URL): Wiersz[] {
  let wynik = wiersze;
  for (const [pole, wartosc] of url.searchParams) {
    if (['select', 'order', 'limit'].includes(pole)) continue;
    const [, op, arg] = /^(eq|gt|in)\.(.*)$/.exec(wartosc) ?? [];
    if (!op) throw new Error(`atrapa nie zna filtra ${pole}=${wartosc}`);
    const lista = arg!.replace(/^\(|\)$/g, '').split(',').map((v) => v.replace(/^"|"$/g, ''));
    wynik = wynik.filter((w) => {
      const v = String(w[pole]);
      return op === 'eq' ? v === arg : op === 'gt' ? v > arg! : lista.includes(v);
    });
  }
  return structuredClone([...wynik].sort((a, b) => String(a.id).localeCompare(String(b.id))).slice(0, Number(url.searchParams.get('limit') ?? 1000)));
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const bearer = request.headers.get('authorization')?.slice(7);
  const rola = (Object.keys(SUB) as Rola[]).find((r) => token(r) === bearer);
  if (!rola) return Response.json({}, { status: 401 });
  if (url.pathname === '/auth/v1/user') {
    return Response.json({ id: SUB[rola], aud: 'authenticated', role: 'authenticated', email: `${rola}@example.test`, factors: [] });
  }
  const tabela = url.pathname.replace('/rest/v1/', '');
  if (tabela === 'memberships') {
    const nalezy = [ORG_A, ORG_B].some((org) => url.searchParams.get('organization_id') === `eq.${org}`);
    return Response.json(nalezy ? [{ role: rola }] : []);
  }
  const wiersze = (db.tables as unknown as Record<string, Wiersz[]>)[tabela];
  if (request.method === 'PATCH' && tabela === 'expenses') {
    // Opis kosztu w aplikacji: jedyny zapis tokenem telefonu w tym pliku.
    const zmienione = wiersze!.filter((w) => url.searchParams.get('id') === `eq.${String(w.id)}`);
    const zmiana = (await request.json()) as Wiersz;
    for (const w of zmienione) Object.assign(w, zmiana);
    return Response.json(request.headers.get('accept')?.includes('pgrst.object') ? zmienione[0] : zmienione);
  }
  if (request.method !== 'GET') throw new Error(`zapis tokenem telefonu: ${tabela}`);
  if (!wiersze) return Response.json({ message: tabela }, { status: 404 });
  return Response.json(filtruj(wiersze.filter((w) => w.tenant_id === request.headers.get('x-active-org')), url));
}

// ─── Karty ────────────────────────────────────────────────────────────

function dodajKoszt(pola: Wiersz = {}): string {
  const id = uuid(++licznik);
  db.tables.expenses.push({
    id, tenant_id: ORG_A, source: 'ocr_ai', ksef_invoice_id: null, issue_date: '2026-12-03', seller_name: 'Stacja Testowa', seller_nip: null,
    gross_amount: 312.4, currency: null, fx: null, pln_confirmation: null, ocr_extracted_data: null, kpir_column: 'col_13',
    category_label: 'Paliwo', is_reviewed: false, is_deductible: true, ...pola,
  });
  return id;
}

function dodajKarte(karta: Pick<CreateProposalInput, 'kind' | 'payload'> & Partial<CreateProposalInput>, pola: Partial<FloProposalRow> = {}): FloProposalRow {
  const nr = ++licznik;
  const wiersz = {
    id: uuid(nr), tenant_id: ORG_A, kind: karta.kind, status: 'open', topic_key: karta.topicKey ?? `${karta.kind}:${nr}`, title: karta.title ?? 'Pytanie',
    body: karta.body ?? 'Treść', payload: karta.payload, evidence: karta.evidence ?? [], fingerprint: karta.fingerprint ?? fingerprintOf(factsFromPayload(karta.payload ?? {})),
    priority: 50, expires_at: '2027-01-15T00:00:00+00:00', created_at: '2026-12-01T10:00:00Z',
    approved_at: null, approved_by: null, executed_at: null, dismissed_reason: null, ...pola,
  } as unknown as FloProposalRow;
  db.tables.flo_proposals.push(wiersz as unknown as Wiersz);
  return wiersz;
}

const przeglad = (expenseId: string, amountCurrency = 'PLN') =>
  buildExpenseReviewProposal({
    tenantId: ORG_A, expenseId,
    facts: { sellerName: 'Stacja Testowa', sellerNip: null, netAmount: 253.98, vatAmount: 58.42, grossAmount: 312.4, issueDate: '2026-12-03', confidence: 0.5, categoryLabel: 'Paliwo', amountCurrency },
    history: { count: 0, medianGross: 0 },
    applied: { kpirColumn: 'col_13', categoryLabel: 'Paliwo' },
  });
const regula = () =>
  buildRuleProposal({ tenantId: ORG_A, sellerName: 'Hosting Testowy', sellerNip: null, categoryLabel: 'Oprogramowanie', kpirColumn: 'col_13', amounts: [100, 120], now: TERAZ })!;
const braki = () =>
  buildMissingDocsProposal({
    tenantId: ORG_A, month: '2026-12', now: TERAZ,
    missing: [{ sellerName: 'Prąd Testowy', month: '2026-12', typical: { amount: 180.5, currency: 'PLN' } }],
  })!;
const przelew = () => ({
  kind: 'payment.unknown' as const,
  payload: {
    operacjaId: uuid(900), month: '2026-11', kwotaGr: 230_000, waluta: 'PLN', kontrahent: 'Jan Testowy', data: '2026-11-28',
    odpowiedzi: [{ id: 'podwykonawca', label: 'Podwykonawca, mam rachunek' }, { id: 'prywatne', label: 'Prywatne' }, NIE_WIEM],
  },
});
const pojazd = () => {
  const expenseId = dodajKoszt();
  const facts = vehicleFacts(db.tables.expenses.at(-1)!);
  return {
    kind: 'expense.vehicle' as const,
    fingerprint: fingerprintOf(facts),
    payload: {
      expenseId, facts, kwotaGr: 31_240, waluta: 'PLN', kontrahent: 'Stacja Testowa', data: '2026-12-03',
      odpowiedzi: [{ id: 'pojazd_1', label: 'Bus dostawczy' }, { id: 'pojazd_2', label: 'Auto osobowe' }, NIE_WIEM],
    },
  };
};

const wiersz = (id: string) => db.tables.flo_proposals.find((k) => k.id === id)!;
const zatwierdzenia = () => m.dziennik.filter((w) => w.action === 'flo.proposal.executed');
/** Wszystko, co odpowiedź mogłaby zapisać. */
const stan = () => structuredClone([db.tables.flo_proposals, db.tables.flo_approvals, db.tables.flo_decisions, db.tables.expenses, db.tables.categorization_rules, m.dziennik]);

const wyslij = (id: string, cialo: unknown, rola: Rola | null = 'owner', org = ORG_A) =>
  POST(
    new Request(`https://app.example.test/api/mobile/v1/biuro/pytania/${id}/odpowiedz`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-active-org': org, ...(rola ? { authorization: `Bearer ${token(rola)}` } : {}) },
      body: JSON.stringify(cialo),
    }),
    { params: Promise.resolve({ id }) },
  );
const odpowiedz = (karta: FloProposalRow, id: string, rola: Rola = 'owner') =>
  wyslij(karta.id, { wersja: proposalApprovalVersion(karta), odpowiedz: id }, rola);
const wynik = async (r: Response) => {
  const cialo = (await r.json()) as { error?: { code: string; message: string } } & Record<string, unknown>;
  return cialo.error ? [r.status, cialo.error.code] : [r.status, cialo];
};
const ZAPISANA = [200, { zapisana: true, juzBylo: false }];
const JUZ_BYLA = [200, { zapisana: true, juzBylo: true }];

beforeEach(() => {
  licznik = 0;
  m.pytania = true;
  m.agentWylaczony = false;
  m.dziennik = [];
  db = createFakeDb({
    flo_kind_flags: ['expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle'].map((kind) => ({
      tenant_id: ORG_A, kind, enabled: true, reason: 'test',
    })),
  });
  m.client = db.client;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(TERAZ);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.fixture.test');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Każdy rodzaj z odpowiedzią i inną odpowiedzią, której serwer po zamknięciu nie przyjmie. */
const RODZAJE: [string, () => FloProposalRow, string, string, string][] = [
  ['expense.review', () => dodajKarte(przeglad(dodajKoszt())), 'zgadza_sie', 'prywatne', 'done'],
  ['expense.rule, zawsze', () => dodajKarte(regula()), 'zawsze_tak', 'pytaj_za_kazdym_razem', 'done'],
  ['expense.rule, za każdym razem', () => dodajKarte(regula()), 'pytaj_za_kazdym_razem', 'zawsze_tak', 'dismissed'],
  ['expense.missing', () => dodajKarte(braki()), 'nie_mam_dokumentow', 'zgadza_sie', 'dismissed'],
  ['payment.unknown', () => dodajKarte(przelew()), 'prywatne', 'nie_wiem', 'done'],
  ['expense.vehicle', () => dodajKarte(pojazd()), 'pojazd_2', 'pojazd_1', 'done'],
];

describe('POST /api/mobile/v1/biuro/pytania/{id}/odpowiedz', () => {
  it.each(RODZAJE)('%s: ta sama odpowiedź drugi raz daje 200 bez zapisu, inna 409', async (_opis, utworz, id, inna, status) => {
    const karta = structuredClone(utworz());
    expect(await wynik(await odpowiedz(karta, id))).toEqual(ZAPISANA);
    expect(wiersz(karta.id).status).toBe(status);
    const po = stan();
    expect(await wynik(await odpowiedz(karta, id, 'admin'))).toEqual(JUZ_BYLA);
    expect(await wynik(await odpowiedz(karta, inna))).toEqual([409, 'question_closed']);
    expect(stan()).toEqual(po);
  });

  it.each(RODZAJE)('%s: ta sama odpowiedź dwa razy naraz zapisuje jedną decyzję i oba razy daje 200', async (_opis, utworz, id, _inna, status) => {
    for (const drugi of ['owner', 'admin'] as const) {
      const karta = structuredClone(utworz());
      m.dziennik = [];
      const statusy = (await Promise.all([odpowiedz(karta, id), odpowiedz(karta, id, drugi)])).map((r) => r.status);
      expect(statusy).toEqual([200, 200]);
      expect(wiersz(karta.id).status).toBe(status);
      expect(zatwierdzenia()).toHaveLength(status === 'done' ? 1 : 0);
      const sprawa = db.tables.flo_decisions.find((d) => d.kind === karta.topic_key);
      expect(sprawa).toMatchObject({ accepted: status === 'done' ? 1 : 0 });
      // Druga para dotyczy nowej karty o tej samej sprawie: licznik od zera.
      db.tables.flo_decisions.length = 0;
    }
  });

  it('bez tokenu 401; pytanie cudzej firmy wygląda jak brak pytania i zostaje otwarte', async () => {
    const karta = dodajKarte(przelew());
    const cudza = dodajKarte(przelew(), { tenant_id: ORG_B });
    const przed = stan();
    const cialo = { wersja: proposalApprovalVersion(karta), odpowiedz: 'prywatne' };
    expect((await wyslij(karta.id, cialo, null)).status).toBe(401);
    expect(await wynik(await odpowiedz(cudza, 'prywatne'))).toEqual([404, 'not_found']);
    expect(await wynik(await wyslij(uuid(999), cialo))).toEqual([404, 'not_found']);
    expect(await wynik(await wyslij('nie-uuid', cialo))).toEqual([404, 'not_found']);
    expect(stan()).toEqual(przed);
  });

  const ODMOWY: [string, () => FloProposalRow, string, Rola, [number, string]][] = [
    ['odpowiedź spoza listy', () => dodajKarte(przelew()), 'cokolwiek', 'owner', [422, 'question_refused']],
    ['odpowiedź innego rodzaju', () => dodajKarte(regula()), 'nie_mam_dokumentow', 'owner', [422, 'question_refused']],
    ['rola member', () => dodajKarte(przelew()), 'prywatne', 'member', [403, 'forbidden']],
    ['rola member przy odrzuceniu', () => dodajKarte(braki()), 'nie_mam_dokumentow', 'member', [403, 'forbidden']],
    ['rola księgowej', () => dodajKarte(regula()), 'pytaj_za_kazdym_razem', 'accountant', [403, 'forbidden']],
    ['karta innego rodzaju', () => dodajKarte({ kind: 'payment.chase', payload: {} }), 'zgadza_sie', 'owner', [404, 'not_found']],
    ['karta bez expenseId', () => dodajKarte({ kind: 'expense.review', payload: { failed: true } }), 'zgadza_sie', 'owner', [404, 'not_found']],
    ['koszt z KSeF', () => dodajKarte(przeglad(dodajKoszt({ source: 'ksef_inbox' }))), 'zgadza_sie', 'owner', [404, 'not_found']],
    ['„Zgadza się” bez kursu waluty', () => dodajKarte(przeglad(dodajKoszt(), 'AED')), 'zgadza_sie', 'owner', [422, 'question_refused']],
    ['pytanie po terminie', () => dodajKarte(przelew(), { expires_at: '2026-12-20T09:59:59Z' }), 'prywatne', 'owner', [409, 'question_closed']],
  ];
  it.each(ODMOWY)('%s: odmowa i nic się nie zapisuje', async (_opis, utworz, id, rola, oczekiwane) => {
    const karta = utworz();
    const przed = stan();
    expect(await wynik(await odpowiedz(karta, id, rola))).toEqual(oczekiwane);
    expect(stan()).toEqual(przed);
  });

  it('połączona kopia, stara wersja, zła treść i wyłączona flaga: odmowa i nic się nie zapisuje', async () => {
    const kopia = dodajKoszt();
    db.tables.expense_ksef_copies.push({ id: uuid(800), tenant_id: ORG_A, copy_expense_id: kopia, ksef_expense_id: uuid(801), status: 'linked' });
    const przegladKopii = dodajKarte(przeglad(kopia));
    const karta = dodajKarte(przelew());
    const przed = stan();
    expect(await wynik(await odpowiedz(przegladKopii, 'zgadza_sie'))).toEqual([404, 'not_found']);
    expect(await wynik(await wyslij(karta.id, { wersja: 'a'.repeat(64), odpowiedz: 'prywatne' }))).toEqual([409, 'question_closed']);
    for (const cialo of [{ odpowiedz: 'prywatne' }, { wersja: 'x', odpowiedz: 'prywatne' }, { wersja: 'a'.repeat(64) }, []]) {
      expect(await wynik(await wyslij(karta.id, cialo))).toEqual([400, 'invalid_request']);
    }
    for (const flaga of [false, new Error('baza')]) {
      m.pytania = flaga;
      expect(await wynik(await odpowiedz(karta, 'prywatne'))).toEqual([422, 'question_refused']);
    }
    expect(stan()).toEqual(przed);
  });

  it('wyłączony agent albo rodzaj: odmowa przed zapisem zgody', async () => {
    const karta = dodajKarte(przelew());
    const przed = stan();
    m.agentWylaczony = true;
    expect(await wynik(await odpowiedz(karta, 'prywatne'))).toEqual([422, 'question_refused']);
    m.agentWylaczony = false;
    for (const f of db.tables.flo_kind_flags) f.enabled = false;
    expect(await wynik(await odpowiedz(karta, 'prywatne'))).toEqual([422, 'question_refused']);
    expect(stan()).toEqual(przed);
  });

  it('dwie różne odpowiedzi dwóch osób naraz: jedna zapisana, druga dostaje 409', async () => {
    const karta = structuredClone(dodajKarte(przelew()));
    const statusy = (await Promise.all([odpowiedz(karta, 'prywatne'), odpowiedz(karta, 'podwykonawca', 'admin')])).map((r) => r.status);
    expect([...statusy].sort()).toEqual([200, 409]);
    expect(zatwierdzenia().map((w) => w.metadata.odpowiedz)).toEqual([statusy[0] === 200 ? 'prywatne' : 'podwykonawca']);
  });

  it.each([
    ['koszt', () => dodajKarte(przeglad(dodajKoszt()), { status: 'approved' }), 'zgadza_sie'],
    ['reguła', () => dodajKarte(regula(), { status: 'approved' }), 'zawsze_tak'],
  ] as const)('przerwane wykonanie (%s): ta sama odpowiedź je domyka, stara wersja i inna odpowiedź to 409', async (_opis, utworz, id) => {
    const karta = structuredClone(utworz());
    const przed = stan();
    expect(await wynik(await wyslij(karta.id, { wersja: 'a'.repeat(64), odpowiedz: id }))).toEqual([409, 'question_closed']);
    expect(await wynik(await odpowiedz(karta, 'pytaj_za_kazdym_razem'))).toEqual([409, 'question_closed']);
    expect(stan()).toEqual(przed);
    expect(await wynik(await odpowiedz(karta, id))).toEqual(ZAPISANA);
    expect(wiersz(karta.id).status).toBe('done');
  });

  it('„Zgadza się” oznacza koszt jako opisany; pozostałe odpowiedzi nie zmieniają kosztów ani reguł', async () => {
    const koszt = dodajKoszt();
    expect(await wynik(await odpowiedz(dodajKarte(przeglad(koszt)), 'zgadza_sie'))).toEqual(ZAPISANA);
    expect(db.tables.expenses).toMatchObject([{ id: koszt, is_reviewed: true }]);

    for (const [, utworz, id] of RODZAJE.slice(1)) {
      const karta = utworz();
      const kosztyPrzed = structuredClone(db.tables.expenses);
      expect(await wynik(await odpowiedz(karta, id))).toEqual(ZAPISANA);
      expect(db.tables.expenses).toEqual(kosztyPrzed);
    }
    expect(db.tables.categorization_rules).toEqual([]);
    expect(zatwierdzenia().map((w) => w.metadata.odpowiedz)).toEqual([undefined, 'zawsze_tak', 'prywatne', 'pojazd_2']);
  });
});

describe('zapis odpowiedzi się nie udał', () => {
  /** Zamknięcie karty kończy się błędem; `wszedl` znaczy, że zginęła tylko odpowiedź bazy. */
  function awariaZamkniecia(wszedl: boolean) {
    const zdrowa = db.client;
    m.client = {
      from: (t: string) => zdrowa.from(t as 'flo_proposals'),
      rpc: async (fn: string, args: object) => {
        if (wszedl) await zdrowa.rpc(fn as never, args as never);
        return { data: null, error: { message: 'zerwane połączenie' } };
      },
    };
  }

  it('pytanie od razu wraca do otwartych, dziennik ma „failed”, a druga próba przechodzi', async () => {
    const karta = structuredClone(dodajKarte(przelew()));
    awariaZamkniecia(false);
    const r = await odpowiedz(karta, 'prywatne');
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: { message: string } }).error.message).toContain('nie zapisała');
    expect(wiersz(karta.id)).toMatchObject({ status: 'open', approved_at: null, approved_by: null });
    expect(m.dziennik.map((w) => w.action)).toEqual(['flo.proposal.failed']);

    m.client = db.client;
    expect(await wynik(await odpowiedz(karta, 'prywatne'))).toEqual(ZAPISANA);
    expect(wiersz(karta.id).status).toBe('done');
    expect(zatwierdzenia()).toHaveLength(1);
  });

  it('zapis wszedł, zginęła tylko odpowiedź bazy: karta zamknięta z tą odpowiedzią, klient dostaje 200', async () => {
    const karta = structuredClone(dodajKarte(przelew()));
    awariaZamkniecia(true);
    expect(await wynik(await odpowiedz(karta, 'prywatne'))).toEqual(ZAPISANA);
    expect(wiersz(karta.id).status).toBe('done');
    expect(m.dziennik.map((w) => [w.action, w.metadata.odpowiedz])).toEqual([['flo.proposal.executed', 'prywatne']]);
  });

  it('expense.review zostaje w „executing” jak dotąd: koszt jest już opisany', async () => {
    const karta = structuredClone(dodajKarte(przeglad(dodajKoszt())));
    awariaZamkniecia(false);
    expect((await odpowiedz(karta, 'zgadza_sie')).status).toBe(503);
    expect(wiersz(karta.id).status).toBe('executing');
    expect(m.dziennik).toMatchObject([{ action: 'flo.proposal.executed', metadata: { stateWriteFailed: true } }]);
  });
});

describe('opisanie kosztu w aplikacji', () => {
  const FORMULARZ = {
    seller_name: 'Stacja Testowa', seller_nip: null, issue_date: '2026-12-03', net_amount: 253.98, vat_amount: 58.42, gross_amount: 312.4,
    kpir_column: 'col_13', category_label: 'Paliwo', is_deductible: true,
  };
  const opisz = (id: string, zmiany: Record<string, unknown> = {}) =>
    opiszKoszt(
      new Request(`https://app.example.test/api/mobile/v1/wydatki/${id}/zatwierdzenie`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-active-org': ORG_A, authorization: `Bearer ${token('owner')}` },
        body: JSON.stringify({ zmiany: { ...FORMULARZ, ...zmiany } }),
      }),
      { params: Promise.resolve({ id }) },
    );

  it('zamyka otwarte pytanie o ten koszt i żadne inne, bez decyzji w pamięci agenta', async () => {
    const koszt = dodajKoszt();
    const pytanie = dodajKarte(przeglad(koszt));
    const inne = [dodajKarte(przeglad(dodajKoszt())), dodajKarte(przelew()), dodajKarte(przeglad(koszt), { tenant_id: ORG_B })];

    expect((await opisz(koszt)).status).toBe(200);
    expect(wiersz(pytanie.id)).toMatchObject({ status: 'expired', dismissed_reason: 'stale' });
    expect(inne.map((k) => wiersz(k.id).status)).toEqual(['open', 'open', 'open']);
    expect(db.tables.flo_decisions).toEqual([]);
    expect(await wynik(await odpowiedz(pytanie, 'zgadza_sie'))).toEqual([409, 'question_closed']);
  });

  const ODCZYT = {
    seller_name: 'Stacja Testowa', seller_nip: null, seller_address: null, document_number: 'T/1', document_type: 'invoice', issue_date: '2026-12-03',
    currency: 'AED', net_amount: 253.98, vat_amount: 58.42, gross_amount: 312.4, vat_rate: '23', line_items: null, ocr_confidence: 0.9, notes: null,
  };

  it('kwota podana w złotych zamyka pytanie o nią, także gdy nowa kategoria zostawia koszt do opisania', async () => {
    const koszt = dodajKoszt({ ocr_extracted_data: ODCZYT, is_deductible: false, categorization_method: 'ai_claude', categorization_confidence: 0.6 });
    const pytanie = dodajKarte(przeglad(koszt, 'AED'));
    m.kategoria = { kpir_column: 'col_10', category_label: 'Towary', method: 'ai_claude', confidence: 0.9 };
    expect((await opisz(koszt, { confirmPlnAmounts: true })).status).toBe(200);
    expect(db.tables.expenses[0]).toMatchObject({ is_reviewed: false, kpir_column: 'col_10' });
    expect(wiersz(pytanie.id).status).toBe('expired');
  });

  it('koszt w walucie bez potwierdzonych złotych zostaje do opisania, więc pytanie dalej czeka', async () => {
    const koszt = dodajKoszt({ ocr_extracted_data: { currency: 'AED' }, is_deductible: false });
    const pytanie = dodajKarte(przeglad(koszt, 'AED'));
    expect((await opisz(koszt, { is_deductible: false })).status).toBe(200);
    expect(wiersz(pytanie.id).status).toBe('open');
  });
});
