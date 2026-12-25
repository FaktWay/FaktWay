import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-044: Pulpit aplikacji na prawdziwych danych (`GET /api/mobile/v1/pulpit`).
 *
 * Prawdziwe: trasa, bramka, `lib/api/mobile/pulpit.ts`, tryb danych
 * (`kontekstDanych`), loadery strony (`getSalesInvoices`,
 * `getCostsWithKsefPurchases`, `pulpitMonthlyFigures`) ze strażnikami i funkcje
 * miesięcy. Atrapy: tylko HTTP (GoTrue i PostgREST z filtrami zapytania), Redis
 * i flaga przerwy technicznej. Zgodność z `GET /analizy` sprawdzana na tej samej
 * atrapie bazy przez prawdziwą trasę analiz.
 */

const SUPABASE_URL = 'https://db.fixture.test';
const SERVICE_KEY = 'service-fixture-key';
const OWNER = 'aaaaaaaa-1111-4111-8111-000000000001';
const ORG_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORG_OBCA = 'dddddddd-0000-4000-8000-000000000009';
const NOW = new Date('2026-11-15T09:00:00Z');

const fake = vi.hoisted(() => {
  const client = {
    pipeline() {
      const pipe = { zremrangebyscore: () => pipe, zadd: () => pipe, zcard: () => pipe, expire: () => pipe, exec: async () => [0, 1, 1, 1] };
      return pipe;
    },
    zrange: async () => [],
    zrem: async () => 0,
  };
  const loadery: string[] = [];
  const zapisz = <A extends unknown[], R>(nazwa: string, f: (...a: A) => R) => (...a: A): R => {
    loadery.push(nazwa);
    return f(...a);
  };
  return { client, loadery, zapisz };
});

vi.mock('@/lib/cache/redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/redis')>();
  return { ...actual, isRedisConfigured: () => true, getRedis: () => fake.client };
});
vi.mock('@/lib/feature-flags/maintenance', () => ({ isMaintenanceMode: async () => false, MAINTENANCE_PATH: '/przerwa-techniczna' }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
// Prawdziwe loadery z zapisem wywołania: w trybie „przyklad” czytałyby atrapę w pamięci, której HTTP nie widzi.
vi.mock('@/lib/analytics-finance/sales', async (orig) => {
  const m = await orig<typeof import('@/lib/analytics-finance/sales')>();
  return { ...m, getSalesInvoices: fake.zapisz('sprzedaz', m.getSalesInvoices) };
});
vi.mock('@/lib/dashboard/costs', async (orig) => {
  const m = await orig<typeof import('@/lib/dashboard/costs')>();
  return { ...m, getCostsWithKsefPurchases: fake.zapisz('koszty', m.getCostsWithKsefPurchases) };
});
vi.mock('@/lib/dashboard/sales-history', async (orig) => {
  const m = await orig<typeof import('@/lib/dashboard/sales-history')>();
  return { ...m, pulpitMonthlyFigures: fake.zapisz('liczby', m.pulpitMonthlyFigures) };
});

import { GET as analizyRoute } from '@/app/api/mobile/v1/analizy/route';
import { GET as pulpitRoute } from '@/app/api/mobile/v1/pulpit/route';
import type { PulpitOdpowiedz } from '@/lib/api/mobile/kontrakt-pulpit';

import { warunekOr } from './helpers/warunek-or';

type Wiersz = Record<string, unknown> & { id: string };

/** Baza jednego testu: tabele, które czytają loadery, i awarie wybranych tabel. */
let baza: { invoices: Wiersz[]; expenses: Wiersz[]; ksef_history_sync: Wiersz[]; tenants: Wiersz[] };
let awaria: Set<string>;
let zapytania: Array<{ tabela: string; token: string | null }>;

const b64url = (value: string) => Buffer.from(value).toString('base64url');
function accessToken(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  return [
    b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
    b64url(JSON.stringify({ aud: 'authenticated', role: 'authenticated', iat: now, exp: now + 3600, sub, aal: 'aal1', session_id: 'cccccccc-2222-4222-8222-000000000001', amr: [{ method: 'password', timestamp: now - 60 }] })),
    b64url('fixture-signature'),
  ].join('.');
}

/** Warunek PostgREST z adresu: tylko te operatory, których używają loadery; inny zatrzymuje test. */
function spelnia(row: Wiersz, kolumna: string, warunek: string): boolean {
  const kropka = warunek.indexOf('.');
  const op = warunek.slice(0, kropka);
  const arg = warunek.slice(kropka + 1);
  if (kolumna === 'or') return warunekOr<Wiersz>(warunek.slice(1, -1))(row);
  const v = row[kolumna] ?? null;
  if (op === 'eq') return String(v) === arg;
  if (op === 'is' && arg === 'null') return v === null;
  if (op === 'gte') return v !== null && String(v) >= arg;
  if (op === 'gt') return v !== null && String(v) > arg;
  if (op === 'lt') return v !== null && String(v) < arg;
  if (op === 'in') return arg.slice(1, -1).split(',').map((x) => x.replace(/^"|"$/g, '')).includes(String(v));
  throw new Error(`atrapa PostgREST nie zna warunku ${kolumna}=${warunek}`);
}

function tabela(nazwa: keyof typeof baza, url: URL, request: Request): Response {
  if (awaria.has(nazwa)) return Response.json({ message: `permission denied for table ${nazwa}`, code: '42501' }, { status: 403 });
  let rows = baza[nazwa];
  for (const [k, w] of url.searchParams) if (!['select', 'order', 'limit', 'offset'].includes(k)) rows = rows.filter((r) => spelnia(r, k, w));
  rows = [...rows].sort((a, b) => a.id.localeCompare(b.id));
  const od = Number(url.searchParams.get('offset') ?? 0);
  const strona = rows.slice(od, od + Number(url.searchParams.get('limit') ?? 1000));
  if (request.headers.get('accept')?.includes('vnd.pgrst.object')) {
    return strona[0] ? Response.json(strona[0]) : Response.json({ code: 'PGRST116', message: 'no rows' }, { status: 406 });
  }
  const headers = { 'content-range': `${strona.length ? `${od}-${od + strona.length - 1}` : '*'}/${rows.length}` };
  return request.method === 'HEAD' ? new Response(null, { headers }) : Response.json(strona, { headers });
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin !== SUPABASE_URL) throw new Error(`nieoczekiwane wyjście do ${url.origin}`);
  const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? null;
  const znany = token === accessToken(OWNER);
  if (url.pathname === '/auth/v1/user') {
    if (!znany) return Response.json({ msg: 'invalid JWT' }, { status: 401 });
    return Response.json({ id: OWNER, aud: 'authenticated', role: 'authenticated', email: 'o@example.test', factors: [], app_metadata: { provider: 'email', providers: ['email'] } });
  }
  if (!znany && token !== SERVICE_KEY) return Response.json({ message: 'JWT invalid' }, { status: 401 });
  const nazwa = url.pathname.replace('/rest/v1/', '');
  if (nazwa === 'memberships') {
    const org = url.searchParams.get('organization_id')?.slice(3);
    const rows = !org || org === ORG_A ? [{ user_id: OWNER, organization_id: ORG_A, role: 'owner', status: 'active', tenants: baza.tenants[0] }] : [];
    if (!request.headers.get('accept')?.includes('vnd.pgrst.object')) return Response.json(rows);
    return rows[0] ? Response.json(rows[0]) : Response.json({ code: 'PGRST116', message: 'no rows' }, { status: 406 });
  }
  zapytania.push({ tabela: nazwa, token });
  // Samochody z innego kraju UE (Z-093): żadnych.
  if (nazwa === 'pojazdy_z_ue') return Response.json([]);
  // Odpowiedzi „VAT innego kraju” (Z-142): żadnych.
  if (nazwa === 'zakupy_z_zagranicy') return Response.json([], { headers: { 'content-range': '*/0' } });
  if (nazwa in baza) return tabela(nazwa as keyof typeof baza, url, request);
  return Response.json({ message: `nieznana ścieżka ${url.pathname}` }, { status: 404 });
}

let ip = 0;
function req(path: string, options: { token?: string | null; org?: string | null } = {}): Request {
  const headers: Record<string, string> = { 'x-real-ip': `198.51.100.${(ip += 1) % 250}` };
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? accessToken(OWNER)}`;
  if (options.org !== null) headers['x-active-org'] = options.org ?? ORG_A;
  return new Request(`https://app.example.test/api/mobile/v1/${path}`, { method: 'GET', headers });
}

let nr = 0;
const id = () => `eeeeeeee-0000-4000-8000-${String((nr += 1)).padStart(12, '0')}`;
const faktura = (issue_date: string, net: number, o: Record<string, unknown> = {}): Wiersz => ({
  id: id(), tenant_id: ORG_A, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', issue_date, sale_date: issue_date,
  internal_number: `FV/${nr}`, invoice_kind: 'regular', advance_invoice_ids: null, net_total: net, vat_total: net * 0.23, gross_total: net * 1.23,
  currency: 'PLN', buyer_nip: '1234567890', buyer_data: { name: 'Klient' }, is_b2c: false, origin: 'app', invoice_type: 'VAT', fx_rate: null, fx_lines: null, ...o,
});
const zakup = (issue_date: string, net: number): Wiersz =>
  faktura(issue_date, net, { direction: 'incoming', origin: 'ksef_inbox', seller_nip: '1234567890', seller_data: { name: 'Dostawca' }, linked_expenses: [] });
const wydatek = (issue_date: string, net: number, o: Record<string, unknown> = {}): Wiersz => ({
  id: id(), tenant_id: ORG_A, source: 'manual', ksef_invoice_id: null, issue_date, seller_nip: null, seller_name: 'Drukarnia', document_number: `R/${nr}`,
  category_label: 'Materiały', net_amount: net, vat_amount: net * 0.23, gross_amount: net * 1.23, vat_deductible_amount: net * 0.23, document_type: 'invoice',
  is_reviewed: true, is_deductible: true, ocr_extracted_data: null, kpir_column: '13', ...o,
});

async function pulpit(): Promise<PulpitOdpowiedz> {
  const response = await pulpitRoute(req('pulpit'));
  expect(response.status).toBe(200);
  return (await response.json()) as PulpitOdpowiedz;
}

/** Odpowiedź z danymi firmy (nie przykład): zawęża typ i pilnuje trybu. */
async function pulpitFirmy() {
  const body = await pulpit();
  if (body.tryb === 'przyklad') throw new Error('oczekiwany tryb z danymi firmy');
  return body;
}

function ustawCzas(now: Date) {
  vi.setSystemTime(now);
}

beforeEach(() => {
  baza = {
    invoices: [],
    expenses: [],
    ksef_history_sync: [{ id: 'h1', tenant_id: ORG_A, environment: 'test', direction: 'outgoing', created_at: '2026-06-01T00:00:00Z', backfill_completed_at: '2026-06-02T00:00:00Z', client_paused_at: null, last_error_code: null }],
    tenants: [{ id: ORG_A, name: 'Firma', nip: '1234567890', ksef_verified_at: '2026-06-01T00:00:00Z', ksef_verified_environment: 'test', vat_exemption_basis: null }],
  };
  awaria = new Set();
  zapytania = [];
  fake.loadery.length = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  ustawCzas(NOW);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-fixture-key');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', SERVICE_KEY);
  vi.stubEnv('KSEF_ENV', 'test');
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GET /api/mobile/v1/pulpit za bramką', () => {
  it('bez tokenu i ze złym tokenem 401, bez firmy 400, cudza firma 403; bez odczytu danych', async () => {
    baza.invoices = [faktura('2026-11-10', 1000)];
    const odmowy = [
      [await pulpitRoute(req('pulpit', { token: null })), 401],
      [await pulpitRoute(req('pulpit', { token: accessToken('aaaaaaaa-1111-4111-8111-00000000dead') })), 401],
      [await pulpitRoute(req('pulpit', { org: null })), 400],
      [await pulpitRoute(req('pulpit', { org: ORG_OBCA })), 403],
    ] as const;
    for (const [response, status] of odmowy) {
      expect(response.status).toBe(status);
      expect(Object.keys(await response.json())).not.toEqual(expect.arrayContaining(['wynik']));
    }
    expect(zapytania).toEqual([]);
  });

  it('dane firmy czyta klient z tokenem telefonu, nigdy service_role', async () => {
    baza.invoices = [faktura('2026-11-10', 1000)];
    await pulpitFirmy();
    // Klucz serwisowy ma tylko odczyt członkostw i dowodu KSeF (`getTenantKsefProof`, jak na stronie); atrapa nie zapisuje go tutaj.
    expect([...fake.loadery].sort()).toEqual(['koszty', 'liczby', 'sprzedaz']);
    expect(zapytania.map((z) => z.tabela)).toEqual(expect.arrayContaining(['invoices', 'expenses']));
    expect(zapytania.filter((z) => z.token === SERVICE_KEY)).toEqual([]);
  });
});

describe('GET /api/mobile/v1/pulpit: wynik miesiąca', () => {
  it('przychód, koszty i wynik jak pole wynik z GET /analizy, a ostatni punkt to wynik miesiąca', async () => {
    baza.invoices = [
      faktura('2026-10-08', 500.1),
      faktura('2026-11-03', 1000.33),
      faktura('2026-11-10', 200.2),
      // Poza sumą: inne środowisko, szkic i dokument innej firmy.
      faktura('2026-11-10', 7000, { ksef_environment: 'production' }),
      faktura('2026-11-10', 8000, { ksef_status: 'draft', ksef_environment: null }),
      faktura('2026-11-10', 9000, { tenant_id: ORG_OBCA }),
      zakup('2026-11-05', 99.99),
    ];
    baza.expenses = [
      wydatek('2026-11-04', 400.45),
      // Data po dzisiejszej: /analizy liczy ją w miesiącu, więc wchodzi do ostatniego punktu.
      wydatek('2026-11-28', 10.07),
    ];

    const body = await pulpitFirmy();
    const analizy = await (await analizyRoute(req('analizy?widok=koszty&miesiac=2026-11'))).json();
    expect(analizy.wynik).toEqual({ ok: true, dane: { przychody: 1200.53, koszty: 510.51, wynik: 690.02 } });
    const zAnaliz = Object.fromEntries(Object.entries(analizy.wynik.dane as Record<string, number>).map(([k, v]) => [k, Number((v * 100).toFixed(0))]));

    expect(body).toMatchObject({ tryb: 'prawdziwe', miesiac: '2026-11' });
    expect(body.wynik).toEqual({ ok: true, dane: { przychodGr: zAnaliz.przychody, kosztyGr: zAnaliz.koszty, wynikGr: zAnaliz.wynik } });
    if (!body.narastajaco.ok) throw new Error(body.narastajaco.blad);
    const punkty = body.narastajaco.dane;
    expect(punkty).toHaveLength(15);
    expect(punkty[0]).toEqual({ dzien: '2026-11-01', wynikGr: 0 });
    expect(punkty[2]).toEqual({ dzien: '2026-11-03', wynikGr: 100033 });
    expect(punkty[3]).toEqual({ dzien: '2026-11-04', wynikGr: 59988 });
    expect(punkty[4]).toEqual({ dzien: '2026-11-05', wynikGr: 49989 });
    expect(punkty[13]).toEqual({ dzien: '2026-11-14', wynikGr: 70009 });
    expect(punkty[14]).toEqual({ dzien: '2026-11-15', wynikGr: 69002 });
    expect(body.fakturyWKsef).toEqual({ ok: true, dane: { liczba: 2 } });
  });

  it('miesiąc bez faktur i kosztów: zera i punkt na każdy dzień; pierwszy miesiąc firmy: średnia null', async () => {
    const body = await pulpitFirmy();
    expect(body.wynik).toEqual({ ok: true, dane: { przychodGr: 0, kosztyGr: 0, wynikGr: 0 } });
    expect(body.narastajaco).toEqual({ ok: true, dane: Array.from({ length: 15 }, (_, i) => ({ dzien: `2026-11-${String(i + 1).padStart(2, '0')}`, wynikGr: 0 })) });
    expect(body.fakturyWKsef).toEqual({ ok: true, dane: { liczba: 0 } });
    expect(body.srednia).toEqual({ ok: true, dane: { wynikGr: null } });

    baza.invoices = [faktura('2026-11-02', 1000)];
    expect((await pulpitFirmy()).srednia).toEqual({ ok: true, dane: { wynikGr: null } });
  });

  it('średnia: pełne miesiące od pierwszego dokumentu w oknie, pusty miesiąc w środku to zero, bez bieżącego', async () => {
    baza.invoices = [faktura('2026-08-10', 1000), faktura('2026-10-31', 500), faktura('2026-11-01', 90000)];
    baza.expenses = [wydatek('2026-10-02', 1600)];
    // sierpień 1000, wrzesień 0, październik −1100: −100 zł / 3 = −33,33 zł.
    expect((await pulpitFirmy()).srednia).toEqual({ ok: true, dane: { wynikGr: -3333 } });

    // Sam dokument sprzed okna: żaden miesiąc okna nie ma dokumentu.
    const wOknie = { invoices: baza.invoices, expenses: baza.expenses };
    Object.assign(baza, { invoices: [faktura('2026-04-30', 77777)], expenses: [] });
    expect((await pulpitFirmy()).srednia).toEqual({ ok: true, dane: { wynikGr: null } });
    Object.assign(baza, wOknie);

    // Dokument sprzed okna (kwiecień przy listopadzie) nie wchodzi; pierwszy miesiąc okna to maj.
    baza.invoices.push(faktura('2026-04-30', 77777), faktura('2026-05-01', 100));
    // (100 + 0 + 0 + 1000 + 0 − 1100) / 6 = 0.
    expect((await pulpitFirmy()).srednia).toEqual({ ok: true, dane: { wynikGr: 0 } });
  });

  it('dzień i miesiąc dokumentu to data wystawienia, tak samo jak w GET /analizy, także przy innej dacie sprzedaży', async () => {
    baza.invoices = [
      faktura('2026-11-10', 1000, { sale_date: '2026-11-03' }),
      // Sprzedaż w październiku, wystawienie w listopadzie: cała w listopadzie, październik zostaje bez dokumentu.
      faktura('2026-11-02', 200, { sale_date: '2026-10-31' }),
      { ...zakup('2026-11-06', 50), sale_date: '2026-10-30', ksef_accepted_at: '2026-11-09T10:00:00Z' },
    ];
    const body = await pulpitFirmy();
    const analizy = await (await analizyRoute(req('analizy?widok=koszty&miesiac=2026-11'))).json();
    expect(analizy.wynik.dane).toEqual({ przychody: 1200, koszty: 50, wynik: 1150 });
    expect(body.wynik).toEqual({ ok: true, dane: { przychodGr: 120000, kosztyGr: 5000, wynikGr: 115000 } });
    if (!body.narastajaco.ok) throw new Error(body.narastajaco.blad);
    const punkty = body.narastajaco.dane.map((p) => p.wynikGr);
    expect(punkty).toEqual([0, 20000, 20000, 20000, 20000, 15000, 15000, 15000, 15000, 115000, 115000, 115000, 115000, 115000, 115000]);
    expect(body.srednia).toEqual({ ok: true, dane: { wynikGr: null } });

    // Wystawiona 31.10 ze sprzedażą w listopadzie: październik, więc jeden pełny miesiąc w średniej.
    baza.invoices.push(faktura('2026-10-31', 400, { sale_date: '2026-11-02' }));
    const zPazdziernikiem = await pulpitFirmy();
    expect(zPazdziernikiem.wynik).toEqual(body.wynik);
    expect(zPazdziernikiem.srednia).toEqual({ ok: true, dane: { wynikGr: 40000 } });
  });

  it('średnia z połówką grosza: od zera, także ujemna, jak reszta kwot', async () => {
    baza.expenses = [wydatek('2026-09-10', 0.01)];
    // wrzesień −1 gr, październik 0: −0,5 gr to −1 gr.
    expect((await pulpitFirmy()).srednia).toEqual({ ok: true, dane: { wynikGr: -1 } });
  });

  it('korekta zmniejsza przychód i liczy się jako dokument w KSeF', async () => {
    baza.invoices = [faktura('2026-11-03', 1000), faktura('2026-11-12', -250.5, { invoice_kind: 'correction', invoice_type: 'KOR' })];
    const body = await pulpitFirmy();
    expect(body.wynik).toEqual({ ok: true, dane: { przychodGr: 74950, kosztyGr: 0, wynikGr: 74950 } });
    expect(body.narastajaco.ok && body.narastajaco.dane.slice(10, 12).map((p) => p.wynikGr)).toEqual([100000, 74950]);
    expect(body.fakturyWKsef).toEqual({ ok: true, dane: { liczba: 2 } });
  });

  it('1. dzień miesiąca o 0:30 czasu polskiego: nowy miesiąc z jednym punktem', async () => {
    ustawCzas(new Date('2026-11-30T23:30:00Z'));
    // Dwie faktury w starym miesiącu, jedna w nowym: zły miesiąc zmienia też liczbę faktur.
    baza.invoices = [faktura('2026-11-30', 600), faktura('2026-11-30', 400), faktura('2026-12-01', 300)];
    const body = await pulpitFirmy();
    expect(body.miesiac).toBe('2026-12');
    expect(body.wynik).toEqual({ ok: true, dane: { przychodGr: 30000, kosztyGr: 0, wynikGr: 30000 } });
    expect(body.narastajaco).toEqual({ ok: true, dane: [{ dzien: '2026-12-01', wynikGr: 30000 }] });
    expect(body.srednia).toEqual({ ok: true, dane: { wynikGr: 100000 } });
    expect(body.fakturyWKsef).toEqual({ ok: true, dane: { liczba: 1 } });
  });

  it.each([
    ['1 stycznia 0:30 (nowy rok)', '2026-12-31T23:30:00Z', '2026-12-31', '2027-01'],
    ['1 lipca 0:30 (czas letni)', '2026-06-30T22:30:00Z', '2026-06-30', '2026-07'],
  ])('%s: nowy miesiąc, a poprzedni wchodzi do średniej', async (_n, teraz, wczoraj, miesiac) => {
    ustawCzas(new Date(teraz));
    baza.invoices = [faktura(wczoraj, 600), faktura(wczoraj, 400), faktura(`${miesiac}-01`, 300)];
    const body = await pulpitFirmy();
    expect(body.miesiac).toBe(miesiac);
    expect(body.narastajaco).toEqual({ ok: true, dane: [{ dzien: `${miesiac}-01`, wynikGr: 30000 }] });
    expect(body.srednia).toEqual({ ok: true, dane: { wynikGr: 100000 } });
    expect(body.fakturyWKsef).toEqual({ ok: true, dane: { liczba: 1 } });
  });
});

describe('GET /api/mobile/v1/pulpit: strażniki i tryb danych', () => {
  it('błąd odczytu kosztów zabiera wynik z polskim zdaniem, liczba faktur zostaje', async () => {
    baza.invoices = [faktura('2026-11-03', 1000)];
    awaria.add('expenses');
    const body = await pulpitFirmy();
    const odmowa = { ok: false, blad: 'Nie można odczytać kosztów' };
    expect(body.wynik).toEqual(odmowa);
    expect(body.narastajaco).toEqual(odmowa);
    expect(body.srednia).toEqual(odmowa);
    expect(body.fakturyWKsef).toEqual({ ok: true, dane: { liczba: 1 } });
  });

  it('błąd odczytu faktur: każda część z polskim zdaniem, bez zer i bez treści z bazy', async () => {
    awaria.add('invoices');
    const body = await pulpitFirmy();
    for (const czesc of [body.wynik, body.narastajaco, body.srednia, body.fakturyWKsef]) {
      expect(czesc).toEqual({ ok: false, blad: 'Nie można sprawdzić środowiska faktur KSeF' });
    }
  });

  it('błąd techniczny (zła konfiguracja środowiska): ogólne polskie zdanie, bez treści wyjątku', async () => {
    vi.stubEnv('KSEF_ENV', '');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = await pulpitFirmy();
    for (const czesc of [body.wynik, body.narastajaco, body.srednia, body.fakturyWKsef]) {
      expect(czesc).toEqual({ ok: false, blad: 'Nie udało się policzyć. Spróbuj ponownie za chwilę.' });
    }
    expect(log).toHaveBeenCalled();
  });

  it.each([
    ['bez potwierdzonego KSeF', { ksef_verified_at: null, ksef_verified_environment: null }],
    ['potwierdzone w innym środowisku', { ksef_verified_at: '2026-06-01T00:00:00Z', ksef_verified_environment: 'production' }],
  ])('konto %s: tryb „przyklad”, żadnej liczby i żadnego odczytu', async (_n, dowod) => {
    Object.assign(baza.tenants[0]!, dowod);
    baza.invoices = [faktura('2026-11-03', 1000)];
    const body = await pulpit();
    expect(body).toEqual({ tryb: 'przyklad', miesiac: null, kosztyKsefOd: null, wynik: null, narastajaco: null, srednia: null, fakturyWKsef: null });
    expect(JSON.stringify(body)).not.toMatch(/\d/);
    expect(zapytania).toEqual([]);
    expect(fake.loadery).toEqual([]);
  });

  it('historia z KSeF w trakcie pobierania: prawdziwe dane i data, od której koszty są pełne', async () => {
    baza.ksef_history_sync[0]!.backfill_completed_at = null;
    baza.invoices = [faktura('2026-11-03', 1000)];
    const body = await pulpitFirmy();
    expect(body).toMatchObject({ tryb: 'synchronizacja', kosztyKsefOd: '2026-06-01T00:00:00Z', wynik: { ok: true, dane: { przychodGr: 100000 } } });
  });
});

describe('kontrakt pulpitu', () => {
  it('plik strony nie ma importów (czyta go Metro), a telefon go reeksportuje', () => {
    const zrodlo = readFileSync('lib/api/mobile/kontrakt-pulpit.ts', 'utf8');
    expect(zrodlo).not.toMatch(/^\s*import\s/m);
    expect(zrodlo).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
    expect(readFileSync('mobile/src/lib/api/kontrakt-pulpit.ts', 'utf8')).toContain("export * from '../../../../lib/api/mobile/kontrakt-pulpit';");
  });
});
