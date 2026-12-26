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
  biuro: true as boolean | Error,
  biuraWlaczone: true as boolean | Error,
  dziennik: [] as { action: string; metadata: Record<string, unknown> }[],
  przedZapisem: null as (() => void) | null,
  awariaOdczytu: '',
  osoby: null as unknown,
  awariaOsob: undefined as string | undefined,
}));

vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => zOsobami(m.client as FloDbClient, m.osoby as OsobyFirmy, m.awariaOsob) }));
vi.mock('@/lib/flo/db-types', async (orig) => ({
  ...(await orig<typeof import('@/lib/flo/db-types')>()),
  floDb: () => m.client,
}));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: async (wpis: (typeof m.dziennik)[number]) => void m.dziennik.push(wpis) }));
vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (nazwa: string) => {
    if (nazwa === 'killFloAgent') return m.agentWylaczony;
    if (nazwa !== 'pytaniaKlientaEnabled' && nazwa !== 'biuroEnabled') return false;
    const stan = nazwa === 'biuroEnabled' ? m.biuraWlaczone : m.pytania;
    if (stan instanceof Error) throw stan;
    return stan;
  },
}));
vi.mock('@/lib/feature-flags/maintenance', () => ({ isMaintenanceMode: async () => false, MAINTENANCE_PATH: '/przerwa-techniczna' }));
vi.mock('@/lib/rate-limit', async (orig) => ({
  ...(await orig<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ allowed: true, remaining: 1, retryAfter: 0 }),
}));

import { POST } from '@/app/api/mobile/v1/biuro/pytania/[id]/odpowiedz/route';
import { GET } from '@/app/api/mobile/v1/biuro/pytania/route';
import { proposalApprovalVersion } from '@/lib/flo/approval-version';
import { approveFloProposal } from '@/lib/flo/approve-proposal';
import type { FloDbClient, FloProposalRow } from '@/lib/flo/db-types';
import { MUTE_AFTER_DISMISSALS } from '@/lib/flo/decisions';
import { factsFromPayload, fingerprintOf, vehicleFacts } from '@/lib/flo/fingerprint';
import { buildMissingDocsProposal } from '@/lib/flo/functions/expense-missing';
import { buildExpenseReviewProposal } from '@/lib/flo/functions/expense-review';
import { buildRuleProposal } from '@/lib/flo/functions/expense-rules';
import { NIE_WIEM } from '@/lib/flo/functions/pytanie-klienta';
import type { CreateProposalInput } from '@/lib/flo/proposals';
import type { FloApproveInput } from '@/types/flo';

import { createFakeDb } from './flo-fake-db';
import { zOsobami, type OsobyFirmy } from './helpers/osoby-firmy';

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
let osoby: OsobyFirmy;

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
  if (tabela === 'rpc/biuro_klienta') {
    if (m.biuro instanceof Error) return Response.json({ code: 'XX000', message: m.biuro.message }, { status: 500 });
    return Response.json(m.biuro ? [{ biuro_id: uuid(990), nazwa: 'Wzorcowe', logo_storage_key: null }] : []);
  }
  const wiersze = (db.tables as unknown as Record<string, Wiersz[]>)[tabela];
  if (request.method !== 'GET') throw new Error(`zapis tokenem telefonu: ${tabela}`);
  if (!wiersze || tabela === m.awariaOdczytu) return Response.json({ message: tabela }, { status: 404 });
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

/** Z-161: firmę klienta założył pracownik biura, więc to on jest w niej właścicielem, a klient administratorem. */
const wlascicielZBiura = (inne: Record<string, unknown>[] = [{ id: uuid(972), organization_id: ORG_A, user_id: SUB.admin, role: 'admin', status: 'active' }]) => {
  osoby.biuro_pracownicy = [{ id: uuid(980), biuro_id: uuid(990), user_id: SUB.owner }];
  osoby.memberships = [{ id: uuid(971), organization_id: ORG_A, user_id: SUB.owner, role: 'owner', status: 'active' }, ...inne];
};
/** Osoby, które nie odpowiadają za klienta: brak kont, rola członka i dostęp zawieszony albo odebrany. */
const NIKT_ZA_KLIENTA: [string, Record<string, unknown>[]][] = [
  ['nikogo poza biurem', []],
  ['zaproszenie nieprzyjęte, w firmie jest tylko członek', [{ id: uuid(973), organization_id: ORG_A, user_id: SUB.member, role: 'member', status: 'active' }]],
  ['administrator z zawieszonym albo odebranym dostępem', [
    { id: uuid(974), organization_id: ORG_A, user_id: SUB.admin, role: 'admin', status: 'suspended' },
    { id: uuid(975), organization_id: ORG_A, user_id: SUB.accountant, role: 'owner', status: 'revoked' },
  ]],
  ['administrator innej firmy', [{ id: uuid(976), organization_id: ORG_B, user_id: SUB.admin, role: 'admin', status: 'active' }]],
  ['druga osoba z tego samego biura', [{ id: uuid(977), organization_id: ORG_A, user_id: uuid(961), role: 'admin', status: 'active' }]],
];

const wiersz = (id: string) => db.tables.flo_proposals.find((k) => k.id === id)!;
const licznikiSprawy = (karta: FloProposalRow) => {
  const { accepted, dismissed } = db.tables.flo_decisions.find((d) => d.kind === karta.topic_key)!;
  return { accepted, dismissed };
};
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
  m.biuro = true;
  m.biuraWlaczone = true;
  m.dziennik = [];
  m.przedZapisem = null;
  m.awariaOdczytu = '';
  m.awariaOsob = undefined;
  m.osoby = osoby = { biuro_klienci: [ORG_A, ORG_B].map((tenant_id, i) => ({ id: uuid(991 + i), tenant_id, biuro_id: uuid(990) })), biuro_pracownicy: [], memberships: [] };
  db = createFakeDb({
    flo_kind_flags: ['expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle'].map((kind) => ({
      tenant_id: ORG_A, kind, enabled: true, reason: 'test',
    })),
  }, () => m.przedZapisem?.());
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
    // Wzorzec: jedno żądanie. Dwa naraz mają zostawić dokładnie te same liczniki.
    const sama = structuredClone(utworz());
    expect((await odpowiedz(sama, id)).status).toBe(200);
    const wzorzec = licznikiSprawy(sama);
    // „Nie mam tych dokumentów” ucisza sprawę od razu, więc jedna odpowiedź wpisuje od razu próg ciszy.
    expect(wzorzec).toEqual({ accepted: status === 'done' ? 1 : 0, dismissed: id === 'nie_mam_dokumentow' ? MUTE_AFTER_DISMISSALS : 0 });
    for (const drugi of ['owner', 'admin'] as const) {
      db.tables.flo_decisions.length = 0;
      const karta = structuredClone(utworz());
      m.dziennik = [];
      const statusy = (await Promise.all([odpowiedz(karta, id), odpowiedz(karta, id, drugi)])).map((r) => r.status);
      expect(statusy).toEqual([200, 200]);
      expect(wiersz(karta.id).status).toBe(status);
      expect(zatwierdzenia()).toHaveLength(status === 'done' ? 1 : 0);
      expect(licznikiSprawy(karta)).toEqual(wzorzec);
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

  it.each(RODZAJE)('%s: firma bez biura i wyłączone biura dają odmowę, nieudany odczyt biura 503; karta zostaje bez zmian', async (_opis, utworz, id) => {
    const karta = utworz();
    const przed = stan();
    const awaria = new Error('baza nie odpowiada');
    for (const [biuro, biuraWlaczone, oczekiwane] of [
      [false, true, [422, 'question_refused']],
      [true, false, [422, 'question_refused']],
      [awaria, true, [503, 'service_unavailable']],
      [true, awaria, [503, 'service_unavailable']],
    ] as const) {
      Object.assign(m, { biuro, biuraWlaczone });
      expect(await wynik(await odpowiedz(karta, id))).toEqual(oczekiwane);
      expect(stan()).toEqual(przed);
    }
    // Kontrola: ta sama odpowiedź w firmie z biurem przechodzi.
    Object.assign(m, { biuro: true, biuraWlaczone: true });
    expect(await wynik(await odpowiedz(karta, id))).toEqual(ZAPISANA);
  });

  it.each(RODZAJE)('%s: osoba z biura, która jest właścicielem firmy klienta, dostaje odmowę, a klient administrator odpowiada (Z-161)', async (_opis, utworz, id) => {
    wlascicielZBiura();
    const karta = structuredClone(utworz());
    const przed = stan();
    const r = await odpowiedz(karta, id, 'owner');
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: { code: string; message: string } }).error).toMatchObject({
      code: 'forbidden', message: 'Na pytania od biura odpowiada klient, więc osoba z biura nie może odpowiedzieć za niego.',
    });
    expect(stan()).toEqual(przed);
    expect(await wynik(await odpowiedz(karta, id, 'admin'))).toEqual(ZAPISANA);
  });

  it.each(NIKT_ZA_KLIENTA)('%s: odpowiada osoba z biura, bo inaczej pytanie wstrzymałoby miesiąc (Z-161)', async (_opis, inne) => {
    wlascicielZBiura(inne);
    osoby.biuro_pracownicy.push({ id: uuid(981), biuro_id: uuid(990), user_id: uuid(961) });
    expect(await wynik(await odpowiedz(structuredClone(dodajKarte(przelew())), 'prywatne', 'owner'))).toEqual(ZAPISANA);
  });

  it('pracownik innego biura jest w tej firmie zwykłym właścicielem i odpowiada (Z-161)', async () => {
    wlascicielZBiura();
    osoby.biuro_pracownicy[0]!.biuro_id = uuid(995);
    expect(await wynik(await odpowiedz(structuredClone(dodajKarte(przelew())), 'prywatne', 'owner'))).toEqual(ZAPISANA);
  });

  it.each(['biuro_klienci', 'biuro_pracownicy', 'memberships'])('nieudany odczyt %s to 503 i nic się nie zapisuje (Z-161)', async (tabela) => {
    wlascicielZBiura([]);
    const karta = structuredClone(dodajKarte(przelew()));
    const przed = stan();
    m.awariaOsob = tabela;
    expect(await wynik(await odpowiedz(karta, 'prywatne', 'owner'))).toEqual([503, 'service_unavailable']);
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

  /** Wykonanie przerwane po zużyciu zgody: karta `approved`, zgoda z tą samą chwilą. */
  function przerwana(karta: Parameters<typeof dodajKarte>[0], input: FloApproveInput | null): FloProposalRow {
    const chwila = '2026-12-20T09:00:00.000Z';
    const wynik = dodajKarte(karta, { status: 'approved', approved_at: chwila, approved_by: SUB.owner });
    db.tables.flo_approvals.push({
      id: uuid(++licznik), tenant_id: ORG_A, proposal_id: wynik.id, user_id: SUB.owner, snapshot: { input, clickedAt: '2026-12-20T08:59:59.990Z' }, consumed_at: chwila, expires_at: '2026-12-20T09:30:00.000Z',
    });
    return wynik;
  }

  it('reguła zatwierdzona na stronie i przerwana: „zawsze_tak” z telefonu jej nie domyka i nie gubi reguły', async () => {
    const karta = structuredClone(przerwana(regula(), null));
    const przed = stan();
    expect(await wynik(await odpowiedz(karta, 'zawsze_tak'))).toEqual([409, 'question_closed']);
    expect(stan()).toEqual(przed);
    // Ta sama zgoda ponowiona na stronie dalej tworzy regułę.
    expect(await approveFloProposal({ tenantId: ORG_A, userId: SUB.owner, role: 'owner' }, karta.id, proposalApprovalVersion(karta))).toEqual({ ok: true });
    expect(db.tables.categorization_rules).toHaveLength(1);
  });

  it('wykonawca pada po zużyciu zgody: pytanie wraca na listę, ta sama odpowiedź opisuje koszt, a potem lista jest pusta', async () => {
    const lista = async () => {
      const r = await GET(new Request('https://app.example.test/api/mobile/v1/biuro/pytania', { headers: { 'x-active-org': ORG_A, authorization: `Bearer ${token('owner')}` } }));
      return ((await r.json()) as { pytania: { id: string; wersja: string; odpowiedzi: { id: string }[] }[] }).pytania;
    };
    const kosztId = dodajKoszt();
    const karta = structuredClone(dodajKarte(przeglad(kosztId)));
    let padl = false;
    m.przedZapisem = () => {
      if (padl || wiersz(karta.id).status !== 'executing' || !db.tables.flo_approvals.some((z) => z.consumed_at !== null)) return;
      padl = true;
      throw new Error('baza nie odpowiada');
    };
    expect((await odpowiedz(karta, 'zgadza_sie')).status).toBe(503);
    expect(padl).toBe(true);
    expect(wiersz(karta.id).status).toBe('approved');

    const [pytanie, ...reszta] = await lista();
    expect(reszta).toEqual([]);
    expect(pytanie).toMatchObject({ id: karta.id, wersja: proposalApprovalVersion(karta), odpowiedzi: [{ id: 'zgadza_sie' }] });
    expect(await wynik(await odpowiedz(karta, 'zgadza_sie'))).toEqual(ZAPISANA);
    expect(db.tables.expenses.find((k) => k.id === kosztId)).toMatchObject({ is_reviewed: true });
    expect(await lista()).toEqual([]);
  });

  it('ponowienie przerwane przed zużyciem zgody (Z-124): liczy się poprzednia zgoda, więc telefon dalej domyka pytanie', async () => {
    const karta = przerwana(regula(), { value: 'zawsze_tak' });
    // Przejęcie wpisało nową chwilę, a zgoda się nie zużyła: żadna nie ma czasu z karty.
    Object.assign(wiersz(karta.id), { approved_at: '2026-12-20T09:30:00.000Z' });
    expect(await wynik(await odpowiedz(structuredClone(karta), 'zawsze_tak'))).toEqual(ZAPISANA);
    expect(wiersz(karta.id).status).toBe('done');
  });

  /** Zegar bazy spieszy się tu o 15 ms względem zegara aplikacji: `created_at` jest późniejsze niż `approved_at`. Proces padł między przejęciem karty a zużyciem zgody: zgoda powstaje wcześniej, więc jest, tylko niezużyta. */
  function przerwanaPrzedZuzyciem(karta: Parameters<typeof dodajKarte>[0], input: FloApproveInput | null): FloProposalRow {
    const wynik = przerwana(karta, input);
    Object.assign(db.tables.flo_approvals.at(-1)!, { consumed_at: null, created_at: '2026-12-20T09:00:00.015Z' });
    return wynik;
  }

  it('proces padł, zanim zużył zgodę z telefonu (Z-124): ta sama odpowiedź naprawdę opisuje koszt', async () => {
    const kosztId = dodajKoszt();
    const karta = structuredClone(przerwanaPrzedZuzyciem(przeglad(kosztId), { value: 'zgadza_sie' }));
    expect(db.tables.expenses.find((k) => k.id === kosztId)).toMatchObject({ is_reviewed: false });
    expect(await wynik(await odpowiedz(karta, 'zgadza_sie'))).toEqual(ZAPISANA);
    expect(wiersz(karta.id).status).toBe('done');
    expect(db.tables.expenses.find((k) => k.id === kosztId)).toMatchObject({ is_reviewed: true });
    // Zgoda z przerwanej próby nie zostaje: nikt jej już nie zużyje drugi raz.
    expect(db.tables.flo_approvals.filter((z) => z.consumed_at === null)).toEqual([]);
  });

  it('niezużyta zgoda ze strony na regułę blokuje domknięcie, także obok zużytej z telefonu', async () => {
    const sama = structuredClone(przerwanaPrzedZuzyciem(regula(), null));
    const obok = structuredClone(przerwanaPrzedZuzyciem(regula(), null));
    db.tables.flo_approvals.push({
      id: uuid(++licznik), tenant_id: ORG_A, proposal_id: obok.id, user_id: SUB.owner, snapshot: { input: { value: 'zawsze_tak' } }, consumed_at: '2026-12-20T08:00:00.000Z', expires_at: '2026-12-20T08:30:00.000Z',
    });
    const przed = stan();
    for (const karta of [sama, obok]) expect(await wynik(await odpowiedz(karta, 'zawsze_tak'))).toEqual([409, 'question_closed']);
    expect(stan()).toEqual(przed);
  });

  it.each([
    ['z poprawioną treścią', { editedBody: 'Inna kategoria' }],
    ['z inną wartością', { value: 'col_10' }],
  ])('koszt potwierdzany na stronie %s i przerwany: telefon go nie domyka', async (_opis, input) => {
    const karta = structuredClone(przerwana(przeglad(dodajKoszt()), input));
    const przed = stan();
    expect(await wynik(await odpowiedz(karta, 'zgadza_sie'))).toEqual([409, 'question_closed']);
    expect(stan()).toEqual(przed);
  });

  it('agent wyłączony w trakcie zapisu: 422 bez zachęty do ponawiania, karta otwarta', async () => {
    const karta = structuredClone(dodajKarte(przelew()));
    m.przedZapisem = () => void (m.agentWylaczony = true);
    expect(await wynik(await odpowiedz(karta, 'prywatne'))).toEqual([422, 'question_refused']);
    expect(wiersz(karta.id).status).toBe('open');
  });

  it('strona zatwierdza regułę po odczycie karty przez telefon, a wykonanie pada: telefon jej nie przejmuje', async () => {
    const karta = structuredClone(dodajKarte(regula()));
    m.przedZapisem = () => void (wiersz(karta.id).status === 'open' && Object.assign(wiersz(karta.id), { status: 'approved', approved_at: '2026-12-20T09:59:59.000Z' }));
    expect(await wynik(await odpowiedz(karta, 'zawsze_tak'))).toEqual([409, 'question_closed']);
    expect(wiersz(karta.id).status).toBe('approved');
    expect(zatwierdzenia()).toEqual([]);
  });

  it('awaria odczytu kosztu: 503 do ponowienia i nic się nie zapisuje', async () => {
    const karta = dodajKarte(przeglad(dodajKoszt()));
    const przed = stan();
    m.awariaOdczytu = 'expenses';
    expect(await wynik(await odpowiedz(karta, 'zgadza_sie'))).toEqual([503, 'service_unavailable']);
    expect(stan()).toEqual(przed);
  });

  it('karta zamknięta po zmianie treści: ta sama odpowiedź do starej wersji to 409, nie potwierdzenie', async () => {
    const stara = structuredClone(dodajKarte(przelew()));
    Object.assign(wiersz(stara.id), { title: 'Inna kwota' });
    const nowa = structuredClone(wiersz(stara.id)) as unknown as FloProposalRow;
    expect(await wynik(await odpowiedz(nowa, 'prywatne'))).toEqual(ZAPISANA);
    expect(await wynik(await odpowiedz(stara, 'prywatne'))).toEqual([409, 'question_closed']);
    expect(await wynik(await odpowiedz(nowa, 'prywatne'))).toEqual(JUZ_BYLA);
  });

  it('karta zmieniona w trakcie zapisu: 409 z odświeżeniem listy, a nie 503 do ponawiania', async () => {
    const karta = structuredClone(dodajKarte(przelew()));
    m.przedZapisem = () => void Object.assign(wiersz(karta.id), { title: 'Inna kwota' });
    expect(await wynik(await odpowiedz(karta, 'prywatne'))).toEqual([409, 'question_closed']);
    expect(wiersz(karta.id).status).toBe('open');
    expect(zatwierdzenia()).toEqual([]);
  });

  it.each([
    ['expense.missing', () => dodajKarte(braki()), 'nie_mam_dokumentow'],
    ['expense.rule', () => dodajKarte(regula()), 'pytaj_za_kazdym_razem'],
  ] as const)('%s zmieniona tuż przed zapisem odrzucenia: 409, karta otwarta i żadna sprawa nie milknie', async (_opis, utworz, id) => {
    const karta = structuredClone(utworz());
    const zdrowa = db.client;
    m.client = {
      from: (t: string) => zdrowa.from(t as 'flo_proposals'),
      rpc: (fn: string, args: object) => {
        // `flo.tick` dopisał kolejnego sprzedawcę po odczycie, a przed zamknięciem.
        Object.assign(wiersz(karta.id), { payload: { ...karta.payload, sellers: ['Prąd Testowy', 'Nowy sprzedawca'] } });
        return zdrowa.rpc(fn as never, args as never);
      },
    };
    expect(await wynik(await odpowiedz(karta, id))).toEqual([409, 'question_closed']);
    expect(wiersz(karta.id).status).toBe('open');
    expect(db.tables.flo_decisions).toEqual([]);
  });

  it('karta z `primaryIntent` „open” nie przyjmuje „Zgadza się”: 422 i nic się nie zapisuje', async () => {
    const pytanie = przeglad(dodajKoszt());
    const karta = dodajKarte({ ...pytanie, payload: { ...pytanie.payload, primaryIntent: 'open' } });
    const przed = stan();
    expect(await wynik(await odpowiedz(karta, 'zgadza_sie'))).toEqual([422, 'question_refused']);
    expect(stan()).toEqual(przed);
  });

  it.each([
    ['koszt, zgoda ze strony bez zmian', () => przerwana(przeglad(dodajKoszt()), null), 'zgadza_sie'],
    ['koszt, zgoda z telefonu', () => przerwana(przeglad(dodajKoszt()), { value: 'zgadza_sie' }), 'zgadza_sie'],
    ['reguła', () => przerwana(regula(), { value: 'zawsze_tak' }), 'zawsze_tak'],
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
