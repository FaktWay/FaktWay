import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-007: lista pytań od biura w API aplikacji.
 *
 * Prawdziwe: trasa, bramka tokenu, `lib/api/mobile/pytania.ts`, `czyPytanieDoKlienta`
 * i budowniczy kart. Atrapy: HTTP do GoTrue i PostgREST oraz flaga. Atrapa bazy
 * stosuje filtry z adresu i oddaje tylko wiersze firmy z `x-active-org`, jak RLS;
 * prawdziwe RLS sprawdza `tests/rls-mobile-pytania.test.ts`.
 */

const ORG_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORG_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const OBCA = 'cccccccc-0000-4000-8000-000000000003';
const SESJA = 'dddddddd-0000-4000-8000-000000000009';
const TERAZ = new Date('2026-12-20T10:00:00Z');

const fake = vi.hoisted(() => ({ flaga: vi.fn(async (_nazwa: string): Promise<boolean> => true), biuro: null as unknown, osoby: null as unknown, awariaOsob: undefined as string | undefined }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => zOsobami(null, fake.osoby as OsobyFirmy, fake.awariaOsob) }));
vi.mock('@/lib/supabase/server', async (orig) => ({ ...(await orig<object>()), createClientForOrg: async () => fake.biuro }));
vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: fake.flaga,
}));
vi.mock('@/lib/feature-flags/maintenance', () => ({ isMaintenanceMode: async () => false, MAINTENANCE_PATH: '/przerwa-techniczna' }));
vi.mock('@/lib/rate-limit', async (orig) => ({
  ...(await orig<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ allowed: true, remaining: 1, retryAfter: 0 }),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));

import { createClient } from '@supabase/supabase-js';

import { GET } from '@/app/api/mobile/v1/biuro/pytania/route';
import { ID_ODPOWIEDZI, type PytaniaOdpowiedz } from '@/lib/api/mobile/kontrakt-pytania';
import { czytajOdpowiedziKlienta } from '@/lib/biuro/odpowiedzi';
import { GLOBAL_FLAGS } from '@/lib/feature-flags/global-flags';
import { proposalApprovalVersion } from '@/lib/flo/approval-version';
import type { FloProposalRow } from '@/lib/flo/db-types';
import { buildInboxSummaryProposal } from '@/lib/flo/functions/expense-inbox';
import { buildMissingDocsProposal } from '@/lib/flo/functions/expense-missing';
import { buildExpenseReviewProposal, buildOcrFailedProposal } from '@/lib/flo/functions/expense-review';
import { buildRuleProposal } from '@/lib/flo/functions/expense-rules';
import { NIE_WIEM, RODZAJE_PYTAN_DO_KLIENTA } from '@/lib/flo/functions/pytanie-klienta';
import type { CreateProposalInput } from '@/lib/flo/proposals';

import { zOsobami, type OsobyFirmy } from './helpers/osoby-firmy';

// ─── Konta i tokeny ───────────────────────────────────────────────────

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

// ─── Atrapa bazy ──────────────────────────────────────────────────────

const uuid = (n: number) => `11111111-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Wiersz = Record<string, unknown> & { id: string; tenant_id: string };
let baza: Record<'flo_proposals' | 'flo_approvals' | 'expenses' | 'expense_ksef_copies', Wiersz[]>;
let awaria: string | null;
/** Firmy prowadzone przez biuro (`biuro_klienta`, 00246). */
let zBiurem: string[];
let zapytania: string[];
let licznik: number;
let osoby: OsobyFirmy;

function filtruj(wiersze: Wiersz[], url: URL): Wiersz[] {
  let wynik = wiersze;
  for (const [pole, wartosc] of url.searchParams) {
    if (['select', 'order', 'limit'].includes(pole)) continue;
    const [, op, arg] = /^(eq|gte?|in)\.(.*)$/.exec(wartosc) ?? [];
    if (!op) throw new Error(`atrapa nie zna filtra ${pole}=${wartosc}`);
    const lista = arg!.replace(/^\(|\)$/g, '').split(',').map((v) => v.replace(/^"|"$/g, ''));
    wynik = wynik.filter((w) => {
      const v = String(w[pole]);
      return op === 'eq' ? v === arg : op === 'gt' ? v > arg! : op === 'gte' ? v >= arg! : lista.includes(v);
    });
  }
  return [...wynik].sort((a, b) => a.id.localeCompare(b.id)).slice(0, Number(url.searchParams.get('limit') ?? 1000));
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
    // To samo konto należy do dwóch firm, do trzeciej nie.
    const nalezy = [ORG_A, ORG_B].some((org) => url.searchParams.get('organization_id') === `eq.${org}`);
    return Response.json(nalezy ? [{ role: rola }] : []);
  }
  zapytania.push(tabela);
  if (tabela === 'rpc/biuro_klienta' && awaria !== tabela) {
    const { p_tenant } = (await request.json()) as { p_tenant: string };
    return Response.json(zBiurem.includes(p_tenant) ? [{ biuro_id: uuid(990), nazwa: 'Wzorcowe', logo_storage_key: null }] : []);
  }
  if (tabela === 'rpc/moi_klienci_biura') return Response.json([{ tenant_id: ORG_A, biuro_id: uuid(990), rodzaj: 'dzialalnosc' }]);
  if (tabela === 'users' || tabela === 'biuro_pracownicy') return Response.json([]);
  if (awaria === tabela) return Response.json({ code: 'XX000', message: 'awaria' }, { status: 500 });
  const wiersze = baza[tabela as keyof typeof baza];
  if (!wiersze) return Response.json({ message: tabela }, { status: 404 });
  return Response.json(filtruj(wiersze.filter((w) => w.tenant_id === request.headers.get('x-active-org')), url));
}

// ─── Karty i koszty ───────────────────────────────────────────────────

function dodajKoszt(pola: Record<string, unknown> = {}): string {
  const id = uuid(++licznik);
  baza.expenses.push({
    id, tenant_id: ORG_A, source: 'ocr_photo', ksef_invoice_id: null, issue_date: '2026-12-03', seller_name: 'Stacja Testowa',
    gross_amount: 312.4, currency: null, fx: null, pln_confirmation: null, ...pola,
  });
  return id;
}

/** Wiersz karty tak, jak zapisałby go `createProposal`. Każda następna karta jest o godzinę młodsza. */
function dodajKarte(karta: Pick<CreateProposalInput, 'kind'> & Partial<CreateProposalInput>, pola: Partial<FloProposalRow> = {}): FloProposalRow {
  const nr = ++licznik;
  const wiersz = {
    id: uuid(nr), tenant_id: ORG_A, kind: karta.kind, status: 'open', topic_key: karta.topicKey ?? `t:${nr}`, title: karta.title ?? 'Tytuł FLO',
    body: karta.body ?? 'Zaksięgowałem to.', payload: karta.payload ?? {}, evidence: karta.evidence ?? [], fingerprint: karta.fingerprint ?? 'x',
    priority: karta.priority ?? 50, expires_at: '2027-01-15T00:00:00+00:00', created_at: new Date(Date.UTC(2026, 11, 1, nr)).toISOString(), ...pola,
  } as unknown as FloProposalRow;
  baza.flo_proposals.push(wiersz as unknown as Wiersz);
  return wiersz;
}

const przeglad = (expenseId: string, amountCurrency = 'PLN', confidence = 0.5) =>
  buildExpenseReviewProposal({
    tenantId: ORG_A, expenseId,
    facts: { sellerName: 'Stacja Testowa', sellerNip: null, netAmount: 253.98, vatAmount: 58.42, grossAmount: 312.4, issueDate: '2026-12-03', confidence, categoryLabel: 'Paliwo', amountCurrency },
    history: { count: 0, medianGross: 0 },
    applied: { kpirColumn: 'other_expenses', categoryLabel: 'Paliwo' },
  });
const regula = () =>
  buildRuleProposal({ tenantId: ORG_A, sellerName: 'Hosting Testowy', sellerNip: null, categoryLabel: 'Oprogramowanie', kpirColumn: 'other_expenses', amounts: [100, 120] })!;
const braki = (...missing: [string, number | null, string?][]) =>
  buildMissingDocsProposal({
    tenantId: ORG_A, month: '2026-12', now: TERAZ,
    missing: missing.map(([sellerName, amount, currency = 'PLN']) => ({ sellerName, month: '2026-12', typical: amount === null ? null : { amount, currency } })),
  })!;
const przelew = (pola: Record<string, unknown> = {}) => ({
  kind: 'payment.unknown' as const,
  payload: {
    operacjaId: uuid(900), month: '2026-11', kwotaGr: 230_000, waluta: 'PLN', kontrahent: 'Jan Testowy', data: '2026-11-28',
    odpowiedzi: [{ id: 'podwykonawca', label: 'Podwykonawca, mam rachunek' }, { id: 'prywatne', label: 'Prywatne' }, { id: 'inne', label: 'Inne' }, NIE_WIEM], ...pola,
  },
});
const pojazd = (expenseId: string) => ({
  kind: 'expense.vehicle' as const,
  payload: {
    expenseId, kwotaGr: 31_240, waluta: 'PLN', kontrahent: 'Stacja Testowa', data: '2026-12-03',
    odpowiedzi: [{ id: 'pojazd_1', label: 'Bus dostawczy' }, { id: 'pojazd_2', label: 'Auto osobowe' }, NIE_WIEM],
  },
});

const zapytaj = (rola: Rola | null = 'owner', org = ORG_A) =>
  GET(new Request('https://app.example.test/api/mobile/v1/biuro/pytania', {
    headers: { 'x-active-org': org, ...(rola ? { authorization: `Bearer ${token(rola)}` } : {}) },
  }));
const lista = async (rola: Rola = 'owner', org = ORG_A) => {
  const r = await zapytaj(rola, org);
  expect(r.status).toBe(200);
  return (await r.json()) as PytaniaOdpowiedz;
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
const kodBledu = async (r: Response) => [r.status, ((await r.json()) as { error: { code: string } }).error.code];

beforeEach(() => {
  baza = { flo_proposals: [], flo_approvals: [], expenses: [], expense_ksef_copies: [] };
  awaria = null;
  zBiurem = [ORG_A, ORG_B];
  zapytania = [];
  fake.awariaOsob = undefined;
  fake.osoby = osoby = { biuro_klienci: [ORG_A, ORG_B].map((tenant_id, i) => ({ id: uuid(991 + i), tenant_id, biuro_id: uuid(990) })), biuro_pracownicy: [], memberships: [] };
  licznik = 0;
  fake.flaga.mockReset().mockResolvedValue(true);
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

describe('GET /api/mobile/v1/biuro/pytania: treść', () => {
  it('pięć rodzajów od najstarszego, z odpowiedziami i wersją karty', async () => {
    const paliwo = dodajKoszt();
    const zdjecie = dodajKoszt({ gross_amount: '99.90', seller_name: 'Sklep Testowy', issue_date: '2026-12-05' });
    const karty = [dodajKarte(pojazd(paliwo)), dodajKarte(przelew()), dodajKarte(braki(['Prąd Testowy', 180.5])), dodajKarte(regula()), dodajKarte(przeglad(zdjecie))];
    // Kolejność z bazy (po id) nie jest kolejnością zadania pytań.
    karty[4]!.created_at = '2026-11-30T08:00:00+00:00';

    const o = await lista();
    const [p0, p1, p2, p3, p4] = karty.map((k) => ({ id: k.id, wersja: proposalApprovalVersion(k), sprzedawcy: [] }));
    expect(o).toEqual({
      wlaczone: true,
      mozeOdpowiadac: true,
      pytania: [
        {
          ...p4, rodzaj: 'expense.review', pytanie: 'Czy to wydatek Twojej firmy, a sprzedawca, kwota i data się zgadzają?',
          kwotaGr: 9_990, waluta: 'PLN', kontrahent: 'Sklep Testowy', data: '2026-12-05', kosztId: zdjecie,
          odpowiedzi: [{ id: 'zgadza_sie', etykieta: 'Zgadza się' }],
        },
        {
          ...p0, rodzaj: 'expense.vehicle', pytanie: 'Którego auta dotyczy ten wydatek?',
          kwotaGr: 31_240, waluta: 'PLN', kontrahent: 'Stacja Testowa', data: '2026-12-03', kosztId: paliwo,
          odpowiedzi: [{ id: 'pojazd_1', etykieta: 'Bus dostawczy' }, { id: 'pojazd_2', etykieta: 'Auto osobowe' }, { id: 'nie_wiem', etykieta: 'Nie wiem, zapytaj biuro' }],
        },
        {
          ...p1, rodzaj: 'payment.unknown', pytanie: 'Za co był ten przelew?',
          kwotaGr: 230_000, waluta: 'PLN', kontrahent: 'Jan Testowy', data: '2026-11-28', kosztId: null,
          odpowiedzi: [
            { id: 'podwykonawca', etykieta: 'Podwykonawca, mam rachunek' }, { id: 'prywatne', etykieta: 'Prywatne' },
            { id: 'inne', etykieta: 'Inne' }, { id: 'nie_wiem', etykieta: 'Nie wiem, zapytaj biuro' },
          ],
        },
        {
          ...p2, rodzaj: 'expense.missing', pytanie: 'Czy masz dokument za grudzień 2026 od tego sprzedawcy?',
          kwotaGr: null, waluta: null, kontrahent: 'Prąd Testowy', data: null, kosztId: null,
          sprzedawcy: [{ nazwa: 'Prąd Testowy', zwykle: { kwotaGr: 18_050, waluta: 'PLN' } }],
          odpowiedzi: [{ id: 'nie_mam_dokumentow', etykieta: 'Nie mam tego dokumentu' }],
        },
        {
          ...p3, rodzaj: 'expense.rule', pytanie: 'Czy wydatki od tego sprzedawcy zawsze zaliczać do kategorii „Oprogramowanie”?',
          kwotaGr: null, waluta: null, kontrahent: 'Hosting Testowy', data: null, kosztId: null,
          odpowiedzi: [{ id: 'zawsze_tak', etykieta: 'Zawsze tak' }, { id: 'pytaj_za_kazdym_razem', etykieta: 'Pytaj za każdym razem' }],
        },
      ],
    });
  });

  it('tekstów FLO nie ma w odpowiedzi', async () => {
    dodajKarte(przeglad(dodajKoszt()));
    dodajKarte(regula());
    const tekst = JSON.stringify(await lista());
    for (const zTresciKarty of ['Tytuł FLO', 'Zaksięg', 'nie ufam', 'zaksięguję', 'zapytam']) expect(tekst).not.toContain(zTresciKarty);
  });

  it('brakujące dokumenty: wszyscy trzej sprzedawcy ze zwykłymi kwotami i jedna odpowiedź', async () => {
    dodajKarte(braki(['Prąd Testowy', 180.5], ['Hosting Testowy', 20, 'EUR'], ['Różne Waluty', null]));
    const [p] = (await lista()).pytania;
    expect(p).toMatchObject({
      pytanie: 'Czy masz dokumenty za grudzień 2026 od tych sprzedawców?', kontrahent: null,
      odpowiedzi: [{ id: 'nie_mam_dokumentow', etykieta: 'Nie mam tych dokumentów' }],
    });
    expect(p!.sprzedawcy).toEqual([
      { nazwa: 'Prąd Testowy', zwykle: { kwotaGr: 18_050, waluta: 'PLN' } },
      { nazwa: 'Hosting Testowy', zwykle: { kwotaGr: 2_000, waluta: 'EUR' } },
      { nazwa: 'Różne Waluty', zwykle: null },
    ]);
  });

  it('reguła bez nazwy kategorii: kodu kolumny KPiR klient nie widzi', async () => {
    // Producent wpisuje wtedy w miejsce nazwy samą kolumnę (`category_label ?? kpir_column`).
    dodajKarte(buildRuleProposal({ tenantId: ORG_A, sellerName: 'Hosting Testowy', sellerNip: null, categoryLabel: 'other_expenses', kpirColumn: 'other_expenses', amounts: [100, 120] })!);
    expect((await lista()).pytania[0]!.pytanie).toBe('Czy wydatki od tego sprzedawcy zawsze opisywać tak samo?');
  });

  it('brakujące dokumenty z karty sprzed zapisu kwot: same nazwy', async () => {
    dodajKarte({ kind: 'expense.missing', payload: { month: '2026-12', missing: [{ sellerName: 'OVH' }], primaryIntent: 'open' } });
    expect((await lista()).pytania[0]!.sprzedawcy).toEqual([{ nazwa: 'OVH', zwykle: null }]);
  });

  it('koszt bez kursu waluty: bez „Zgadza się”, z kwotą w walucie dokumentu', async () => {
    const koszt = dodajKoszt({ gross_amount: 100, currency: 'EUR' });
    const karta = przeglad(koszt, 'EUR');
    expect(karta.payload).toMatchObject({ primaryIntent: 'open' });
    dodajKarte(karta);
    expect((await lista()).pytania).toEqual([expect.objectContaining({
      pytanie: 'Ile ten wydatek kosztował w złotych?', kosztId: koszt, kwotaGr: 10_000, waluta: 'EUR', odpowiedzi: [],
    })]);
  });

  it.each([null, '', 'brak'])('koszt bez czytelnej kwoty (%j): brak kwoty zamiast 0 zł i bez „Zgadza się”', async (gross_amount) => {
    for (const currency of [null, 'EUR']) dodajKarte(przeglad(dodajKoszt({ gross_amount, currency })));
    const bezKwoty = expect.objectContaining({ pytanie: 'Ile ten wydatek kosztował w złotych?', kwotaGr: null, waluta: null, odpowiedzi: [] });
    expect((await lista()).pytania).toEqual([bezKwoty, bezKwoty]);
  });

  it('koszt, który stracił kurs po utworzeniu karty: bez „Zgadza się”', async () => {
    const karta = przeglad(dodajKoszt({ gross_amount: 100, currency: 'EUR' }));
    expect(karta.payload).not.toHaveProperty('primaryIntent');
    dodajKarte(karta);
    expect((await lista()).pytania[0]).toMatchObject({
      pytanie: 'Ile ten wydatek kosztował w złotych?', kwotaGr: 10_000, waluta: 'EUR', odpowiedzi: [],
    });
  });

  it('koszt przeliczony kursem ma kwotę w złotych', async () => {
    dodajKarte(przeglad(dodajKoszt({ gross_amount: 431.22, currency: 'EUR', fx: { mid: 4.3122 } })));
    expect((await lista()).pytania[0]).toMatchObject({ kwotaGr: 43_122, waluta: 'PLN' });
  });

  it('pytanie o auto przy usuniętym koszcie nie wskazuje kosztu', async () => {
    dodajKarte(pojazd(uuid(800)));
    expect((await lista()).pytania[0]).toMatchObject({ kosztId: null, kwotaGr: 31_240 });
  });

  it('karta z zepsutą listą odpowiedzi nie trafia do klienta i zostawia ślad', async () => {
    dodajKarte(przelew({ odpowiedzi: [{ id: 'inne' }] }));
    dodajKarte(regula());
    expect((await lista()).pytania.map((p) => p.rodzaj)).toEqual(['expense.rule']);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[api.mobile.pytania]'), expect.anything());
  });
});

describe('biuro czyta to samo, co klient dostał z trasy (Z-136)', () => {
  const CHWILA = '2026-12-20T09:00:00+00:00';
  const wBiurze = async () => {
    // Pracownik biura czyta tę samą bazę swoją sesją, a nie tokenem telefonu klienta.
    fake.biuro = createClient('https://db.fixture.test', 'anon', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { 'x-active-org': ORG_A, authorization: `Bearer ${token('accountant')}` } },
    });
    vi.spyOn((fake.biuro as ReturnType<typeof createClient>).auth, 'getUser').mockResolvedValue({ data: { user: { id: SUB.accountant } }, error: null } as never);
    const wynik = await czytajOdpowiedziKlienta(ORG_A, '2026-11', TERAZ);
    if (!wynik.ok) throw new Error(wynik.powod);
    return wynik.dane;
  };
  /** Tak kartę zostawia odpowiedź z telefonu (Z-052): odrzucenie albo zgoda z id odpowiedzi. */
  function odpowiedz(karta: FloProposalRow, value: string) {
    const powod = { nie_mam_dokumentow: 'never_subject', pytaj_za_kazdym_razem: 'silence_subject' }[value];
    if (powod) return void Object.assign(karta, { status: 'dismissed', dismissed_reason: powod, dismissed_by: null, dismissed_at: CHWILA });
    Object.assign(karta, { status: 'done', approved_by: null, executed_at: CHWILA });
    baza.flo_approvals.push({ id: uuid(++licznik), tenant_id: ORG_A, proposal_id: karta.id, user_id: null, consumed_at: CHWILA, input: { value }, odpowiedzi: karta.payload.odpowiedzi });
  }

  const RODZAJE: [string, () => FloProposalRow, string][] = [
    ['expense.review', () => dodajKarte(przeglad(dodajKoszt())), '312,40 zł, Stacja Testowa, 03.12.2026'],
    ['expense.rule', () => dodajKarte(regula()), 'Hosting Testowy'],
    ['expense.missing, jeden sprzedawca', () => dodajKarte(braki(['Prąd Testowy', 180.5])), 'Prąd Testowy (zwykle 180,50 zł)'],
    ['expense.missing, dwóch sprzedawców', () => dodajKarte(braki(['Prąd Testowy', 180.5], ['Różne Waluty', null])), 'Prąd Testowy (zwykle 180,50 zł), Różne Waluty'],
    ['payment.unknown', () => dodajKarte(przelew()), '2 300,00 zł, odbiorca: Jan Testowy, 28.11.2026'],
    ['expense.vehicle', () => dodajKarte(pojazd(dodajKoszt())), '312,40 zł, Stacja Testowa, 03.12.2026'],
  ];
  it.each(RODZAJE)('%s: pytanie, szczegóły i każda odpowiedź', async (_opis, dodaj, szczegoly) => {
    dodaj();
    const [klient] = (await lista()).pytania;
    const { czekaja } = await wBiurze();
    expect(czekaja.map((p) => [p.pytanie, p.szczegoly?.replace(/\u00a0/g, ' ')])).toEqual([[klient!.pytanie, szczegoly]]);
    expect(klient!.odpowiedzi.length).toBeGreaterThan(0);
    for (const wybor of klient!.odpowiedzi) {
      baza.flo_proposals = [];
      baza.flo_approvals = [];
      odpowiedz(dodaj(), wybor.id);
      // Dnia zakupu karta nie zapisuje, więc po zgodzie na koszt go nie ma.
      const poOdpowiedzi = klient!.rodzaj === 'expense.review' ? '312,40 zł, Stacja Testowa' : szczegoly;
      expect((await wBiurze()).odpowiedzi.map((o) => [o.pytanie, o.szczegoly?.replace(/\u00a0/g, ' '), o.odpowiedz])).toEqual([[klient!.pytanie, poOdpowiedzi, wybor.etykieta]]);
    }
  });

  it('odpowiedź „Zgadza się” przy zdjęciu bez uwag, dana przed Z-162, zostaje w „Odpowiedziach klienta”', async () => {
    const karta = dodajKarte(przeglad(dodajKoszt(), 'PLN', 0.95));
    expect(karta.payload.issues).toEqual([]);
    odpowiedz(karta, ID_ODPOWIEDZI.zgadzaSie);
    expect(await wBiurze()).toMatchObject({ czekaja: [], odpowiedzi: [{ id: karta.id, odpowiedz: 'Zgadza się' }] });
  });

  it('zgoda ze strony, która utworzyła regułę, ma słowa z przycisku na stronie', async () => {
    const karta = dodajKarte(regula());
    odpowiedz(karta, 'zawsze_tak');
    baza.flo_approvals[0]!.input = null;
    expect((await wBiurze()).odpowiedzi).toMatchObject([{ odpowiedz: 'Tak, zawsze tak księguj' }]);
  });
});

describe('GET /api/mobile/v1/biuro/pytania: zgoda, której wykonanie się nie udało (Z-124)', () => {
  /** Karta `approved` i zgoda zużyta w tej samej chwili, jak po `executeProposal`. */
  function przerwana(karta: CreateProposalInput, input: Record<string, unknown> | null, pola: Partial<FloProposalRow> = {}): FloProposalRow {
    const chwila = '2026-12-20T09:00:00.000Z';
    const wiersz = dodajKarte(karta, { status: 'approved', approved_at: chwila, ...pola });
    baza.flo_approvals.push({ id: uuid(++licznik), tenant_id: ORG_A, proposal_id: wiersz.id, consumed_at: chwila, snapshot: { input, clickedAt: '2026-12-20T08:59:59.990Z' } });
    return wiersz;
  }
  const ZGADZA_SIE = [{ id: 'zgadza_sie', etykieta: 'Zgadza się' }];
  const przyciski = async () => (await lista()).pytania.map((p) => p.odpowiedzi);

  it.each([null, { value: 'zgadza_sie' }])('koszt potwierdzony zgodą %j wraca z tym samym przyciskiem', async (input) => {
    przerwana(przeglad(dodajKoszt()), input);
    expect(await przyciski()).toEqual([ZGADZA_SIE]);
  });

  it('dawnej poprawki kosztu ze strony telefon nie domyka, a koszt bez kwoty w złotych dalej prosi o kwotę', async () => {
    przerwana(przeglad(dodajKoszt()), { value: 'col_10' });
    const kosztId = dodajKoszt({ gross_amount: 100, currency: 'EUR' });
    przerwana(przeglad(kosztId), null);
    expect((await lista()).pytania).toMatchObject([{ kosztId, pytanie: 'Ile ten wydatek kosztował w złotych?', odpowiedzi: [] }]);
  });

  it('stały opis wraca tylko z odpowiedzią, którą telefon domknie; dawnej zgody ze strony nie domyka', async () => {
    przerwana(regula(), { value: 'zawsze_tak' });
    przerwana(regula(), null);
    expect(await przyciski()).toEqual([[{ id: 'zawsze_tak', etykieta: 'Zawsze tak' }]]);
  });

  it('zgoda bez pary z chwilą na karcie: liczy się poprzednia zużyta albo jeszcze niezużyta, a karta bez żadnej zgody się nie pokazuje', async () => {
    przerwana(regula(), { value: 'zawsze_tak' }, { approved_at: '2026-12-20T09:30:00.000Z' });
    przerwana(przeglad(dodajKoszt()), { value: 'zgadza_sie' });
    baza.flo_approvals.at(-1)!.consumed_at = null;
    dodajKarte(przeglad(dodajKoszt()), { status: 'approved', approved_at: '2026-12-20T09:30:00.000Z' });
    expect(await przyciski()).toEqual([[{ id: 'zawsze_tak', etykieta: 'Zawsze tak' }], ZGADZA_SIE]);
  });

  it('zgoda unieważniona później niż przejęcie karty nie zasłania tej, która kartę zatwierdziła', async () => {
    const karta = przerwana(przeglad(dodajKoszt()), { value: 'zgadza_sie' });
    baza.flo_approvals.push({
      id: uuid(++licznik), tenant_id: ORG_A, proposal_id: karta.id, consumed_at: '2026-12-20T09:10:00.000Z', snapshot: { input: { value: 'col_10' } },
    });
    expect(await przyciski()).toEqual([ZGADZA_SIE]);
  });

  it('koszt już opisany, a nie zamknęła się tylko karta: klient nie dostaje tego pytania drugi raz', async () => {
    przerwana(przeglad(dodajKoszt({ is_reviewed: true })), { value: 'zgadza_sie' });
    expect(await przyciski()).toEqual([]);
  });

  it('po terminie nie ma jej na liście, a awaria odczytu zgód to 503', async () => {
    przerwana(przeglad(dodajKoszt()), null, { expires_at: '2026-12-20T09:59:59+00:00' });
    expect(await przyciski()).toEqual([]);
    przerwana(przeglad(dodajKoszt()), null);
    awaria = 'flo_approvals';
    expect((await zapytaj()).status).toBe(503);
  });
});

describe('GET /api/mobile/v1/biuro/pytania: czego na liście nie ma', () => {
  const pomijane: Record<string, () => void> = {
    'karta innego rodzaju': () => void dodajKarte({ kind: 'payment.chase' }),
    'karta zamknięta odpowiedzią': () => void dodajKarte(regula(), { status: 'done' }),
    'karta odrzucona': () => void dodajKarte(regula(), { status: 'dismissed' }),
    'karta w trakcie zapisu': () => void dodajKarte(regula(), { status: 'executing' }),
    'karta po terminie, jeszcze ze statusem open': () => void dodajKarte(regula(), { expires_at: '2026-12-20T09:59:59+00:00' }),
    'karta nieudanego zdjęcia': () => void dodajKarte(buildOcrFailedProposal(ORG_A, uuid(700), TERAZ)),
    'zbiorcza karta skrzynki KSeF': () =>
      void dodajKarte(buildInboxSummaryProposal({
        tenantId: ORG_A, periodKey: '2026-12-20',
        documents: [{ id: uuid(701), sellerName: 'Dostawca', sellerNip: '1234567890', grossAmount: 900, issueDate: '2026-12-19', decision: 'needs_decision' }],
      })!),
    'czytelne zdjęcie, do którego program nie ma uwag (Z-162)': () => void dodajKarte(przeglad(dodajKoszt(), 'PLN', 0.95)),
    'koszt ze skrzynki KSeF': () => void dodajKarte(przeglad(dodajKoszt({ source: 'ksef_inbox' }))),
    'koszt połączony z fakturą z KSeF': () => void dodajKarte(przeglad(dodajKoszt({ ksef_invoice_id: uuid(702) }))),
    'kopia połączona z kosztem z KSeF': () => {
      const kopia = dodajKoszt();
      baza.expense_ksef_copies.push({ id: uuid(703), tenant_id: ORG_A, copy_expense_id: kopia, ksef_expense_id: uuid(704), status: 'linked' });
      dodajKarte(przeglad(kopia));
    },
    'koszt usunięty': () => void dodajKarte(przeglad(uuid(705))),
  };

  it.each(Object.keys(pomijane))('%s', async (opis) => {
    // Pytanie kontrolne pokazuje, że lista działa, a pominięta jest tylko ta karta.
    const kontrolne = dodajKarte(przelew());
    pomijane[opis]!();
    expect(baza.flo_proposals).toHaveLength(2);
    expect((await lista()).pytania.map((p) => p.id)).toEqual([kontrolne.id]);
  });

  it('kopia z propozycją połączenia, której nikt nie potwierdził, dalej jest pytaniem', async () => {
    const koszt = dodajKoszt();
    baza.expense_ksef_copies.push({ id: uuid(703), tenant_id: ORG_A, copy_expense_id: koszt, ksef_expense_id: uuid(704), status: 'candidate' });
    dodajKarte(przeglad(koszt));
    expect((await lista()).pytania).toHaveLength(1);
  });

  it('pytań drugiej firmy tego samego konta nie ma na liście', async () => {
    const wA = dodajKarte(przelew());
    const wB = dodajKarte(przelew(), { tenant_id: ORG_B });
    expect((await lista('owner', ORG_A)).pytania.map((p) => p.id)).toEqual([wA.id]);
    expect((await lista('owner', ORG_B)).pytania.map((p) => p.id)).toEqual([wB.id]);
  });
});

describe('GET /api/mobile/v1/biuro/pytania: dostęp i flaga', () => {
  it('bez tokenu 401, w firmie bez członkostwa 403, w obu bez odczytu pytań', async () => {
    dodajKarte(przelew());
    expect(await kodBledu(await zapytaj(null))).toEqual([401, 'missing_token']);
    expect(await kodBledu(await zapytaj('owner', OBCA))).toEqual([403, 'no_active_org']);
    expect(zapytania).toEqual([]);
  });

  it.each([['owner', true], ['admin', true], ['member', false], ['accountant', false]] as const)('rola %s widzi pytanie, może odpowiadać: %s', async (rola, moze) => {
    dodajKarte(przelew());
    const o = await lista(rola);
    expect(o.mozeOdpowiadac).toBe(moze);
    expect(o.pytania).toHaveLength(1);
  });

  it('osoba z biura, która jest właścicielem firmy klienta, widzi pytanie bez przycisków, a klient administrator odpowiada (Z-161)', async () => {
    wlascicielZBiura();
    dodajKarte(przelew());
    expect(await lista('owner')).toMatchObject({ wlaczone: true, mozeOdpowiadac: false, pytania: [{ rodzaj: 'payment.unknown' }] });
    expect(await lista('admin')).toMatchObject({ wlaczone: true, mozeOdpowiadac: true, pytania: [{ rodzaj: 'payment.unknown' }] });
  });

  it.each(NIKT_ZA_KLIENTA)('%s: odpowiada osoba z biura (Z-161)', async (_opis, inne) => {
    wlascicielZBiura(inne);
    osoby.biuro_pracownicy.push({ id: uuid(981), biuro_id: uuid(990), user_id: uuid(961) });
    dodajKarte(przelew());
    expect((await lista('owner')).mozeOdpowiadac).toBe(true);
    // Rola bez prawa do odpowiedzi dalej go nie ma.
    expect((await lista('member')).mozeOdpowiadac).toBe(false);
  });

  it.each(['biuro_klienci', 'biuro_pracownicy', 'memberships'])('nieudany odczyt %s to 503, a nie zgoda na odpowiedź (Z-161)', async (tabela) => {
    wlascicielZBiura([]);
    dodajKarte(przelew());
    fake.awariaOsob = tabela;
    expect(await kodBledu(await zapytaj())).toEqual([503, 'service_unavailable']);
  });

  it.each([
    ['wyłączona flaga', () => fake.flaga.mockResolvedValue(false)],
    ['błąd odczytu flagi', () => fake.flaga.mockRejectedValue(new Error('baza nie odpowiada'))],
  ])('%s: pusta lista bez czytania kart', async (_opis, ustaw) => {
    dodajKarte(przelew());
    ustaw();
    expect(await lista()).toEqual({ wlaczone: false, mozeOdpowiadac: false, pytania: [] });
    expect(fake.flaga).toHaveBeenCalledWith('pytaniaKlientaEnabled');
    expect(zapytania).toEqual([]);
  });

  it('firma bez biura: karta o koszcie nie jest pytaniem od biura, więc lista jest pusta i wyłączona', async () => {
    dodajKarte(przeglad(dodajKoszt()));
    dodajKarte(przelew(), { tenant_id: ORG_B });
    zBiurem = [ORG_B];
    expect(await lista()).toEqual({ wlaczone: false, mozeOdpowiadac: false, pytania: [] });
    // Decyduje firma z nagłówka: druga firma tego samego konta ma biuro i swoją listę.
    expect(await lista('owner', ORG_B)).toMatchObject({ wlaczone: true, mozeOdpowiadac: true, pytania: [{ rodzaj: 'payment.unknown' }] });
  });

  it('wyłączona flaga biuroEnabled: jak w firmie bez biura', async () => {
    dodajKarte(przelew());
    fake.flaga.mockImplementation(async (nazwa) => nazwa !== 'biuroEnabled');
    expect(await lista()).toEqual({ wlaczone: false, mozeOdpowiadac: false, pytania: [] });
    expect(zapytania).toEqual([]);
  });

  it.each([
    ['biura firmy', () => { awaria = 'rpc/biuro_klienta'; }],
    ['flagi biur', () => fake.flaga.mockImplementation(async (nazwa) => {
      if (nazwa === 'biuroEnabled') throw new Error('baza nie odpowiada');
      return true;
    })],
  ])('nieudany odczyt %s to 503, a nie „firma bez biura”', async (_opis, zepsuj) => {
    dodajKarte(przelew());
    zepsuj();
    expect(await kodBledu(await zapytaj())).toEqual([503, 'service_unavailable']);
    expect(zapytania).not.toContain('flo_proposals');
  });

  it.each(['flo_proposals', 'expenses', 'expense_ksef_copies'])('awaria odczytu %s to 503, a nie krótsza lista', async (tabela) => {
    dodajKarte(przeglad(dodajKoszt()));
    awaria = tabela;
    expect(await kodBledu(await zapytaj())).toEqual([503, 'service_unavailable']);
  });
});

describe('kontrakt, rodzaje i flaga', () => {
  const plik = (sciezka: string) => readFileSync(sciezka, 'utf8');

  it('lista rodzajów jest równa liście z migracji Z-017 i jej następczyni', () => {
    for (const migracja of ['00244_biuro_miesiace', '00254_biuro_stan_miesiaca_srodowisko']) {
      const listy = [...plik(`supabase/migrations/${migracja}.sql`).matchAll(/kind IN \(([^)]+)\)/g)];
      expect(listy).toHaveLength(1);
      expect([...listy[0]![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual([...RODZAJE_PYTAN_DO_KLIENTA]);
    }
  });

  it('kontrakt nie ma importów, a aplikacja go tylko przekazuje', () => {
    expect(plik('lib/api/mobile/kontrakt-pytania.ts')).not.toMatch(/^\s*import\b|\bfrom ['"]|require\(/m);
    expect(plik('mobile/src/lib/api/kontrakt-pytania.ts')).toContain("export * from '../../../../lib/api/mobile/kontrakt-pytania'");
    expect(ID_ODPOWIEDZI.nieWiem).toBe(NIE_WIEM.id);
  });

  it('flaga jest na liście, a migracja wstawia ją wyłączoną i nie nadpisuje istniejącej', () => {
    expect(GLOBAL_FLAGS).toContain('pytaniaKlientaEnabled');
    const sql = plik('supabase/migrations/00276_flaga_pytan_klienta.sql').replace(/--[^\n]*/g, '');
    expect(sql).toMatch(/VALUES \(\s*'pytaniaKlientaEnabled',\s*false,[^;]*ON CONFLICT \(flag\) DO NOTHING;/);
  });
});
