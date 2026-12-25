import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-143: „wydatki w grudniu” i „VAT do odliczenia” nad listą Kosztów w aplikacji.
 *
 * Cała droga: trasa `GET /api/mobile/v1/wydatki/podsumowanie`, bramka, `getExpenseMonthTotals` ze
 * strażnikami, a z odpowiedzi decyzja ekranu (`mobile/src/lib/wydatek/podsumowanie.ts`). Atrapy tylko
 * dla HTTP (GoTrue i PostgREST z filtrami i stronami), Redisa i przerwy technicznej. Przed zmianą
 * telefon dodawał VAT z kosztów, które miał w pamięci: hotel z niemieckim VAT dawał 163,40 zł.
 */

const SUPABASE_URL = 'https://db.fixture.test';
const OWNER = 'aaaaaaaa-1111-4111-8111-000000000001';
const FIRMA = 'aaaaaaaa-0000-4000-8000-000000000001';
const FIRMA_OBCA = 'dddddddd-0000-4000-8000-000000000009';
/** 1 stycznia 2027 r. o 0:30 w Polsce: w UTC jest jeszcze grudzień. */
const PO_POLNOCY = new Date('2026-12-31T23:30:00Z');
const GRUDZIEN = new Date('2026-12-15T09:00:00Z');

const fake = vi.hoisted(() => {
  const pipe: Record<string, unknown> = { exec: async () => [0, 1, 1, 1] };
  for (const op of ['zremrangebyscore', 'zadd', 'zcard', 'expire']) pipe[op] = () => pipe;
  return { redis: { pipeline: () => pipe, zrange: async () => [], zrem: async () => 0 }, sentry: vi.fn() };
});
vi.mock('@/lib/cache/redis', async (orig) => ({ ...(await orig<typeof import('@/lib/cache/redis')>()), isRedisConfigured: () => true, getRedis: () => fake.redis }));
vi.mock('@/lib/feature-flags/maintenance', () => ({ isMaintenanceMode: async () => false, MAINTENANCE_PATH: '/przerwa-techniczna' }));
vi.mock('@sentry/nextjs', () => ({ captureException: fake.sentry, captureMessage: fake.sentry }));

import { GET } from '@/app/api/mobile/v1/wydatki/podsumowanie/route';
import type { WydatkiPodsumowanieOdpowiedz } from '@/lib/api/mobile/kontrakt-wydatki-podsumowanie';
import { getExpenseMonthTotals } from '@/lib/dashboard/expense-stats';
import { createClient } from '@supabase/supabase-js';

import { bladTelefonu } from '../../mobile/src/lib/api/bledy';
import { kwota } from '../../mobile/src/lib/format';
import { BRAK_KWOTY, sumyMiesiaca } from '../../mobile/src/lib/wydatek/podsumowanie';

type Wiersz = Record<string, unknown> & { id: string };
let baza: Record<'expenses' | 'invoices' | 'tenants' | 'pojazdy_z_ue' | 'zakupy_z_zagranicy' | 'odpowiedzi_ksiegowe', Wiersz[]>;
let rola: string;
let awaria: string | null;

const b64url = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const TOKEN = [
  { alg: 'HS256', typ: 'JWT' },
  { aud: 'authenticated', role: 'authenticated', iat: 1, exp: 4_000_000_000, sub: OWNER, aal: 'aal1', session_id: 'cccccccc-2222-4222-8222-000000000001', amr: [{ method: 'password', timestamp: 1 }] },
  'fixture-signature',
].map(b64url).join('.');

/** Warunek PostgREST; nieznany zatrzymuje test. */
function spelnia(w: Wiersz, kolumna: string, warunek: string): boolean {
  const [, op, arg] = /^(\w+)\.(.*)$/s.exec(warunek) ?? [];
  const v = w[kolumna] ?? null;
  if (op === 'eq') return String(v) === arg;
  if (op === 'gte') return String(v) >= arg!;
  if (op === 'lt') return String(v) < arg!;
  if (op === 'in') return arg!.slice(1, -1).split(',').map((x) => x.replace(/^"|"$/g, '')).includes(String(v));
  throw new Error(`atrapa PostgREST nie zna warunku ${kolumna}=${warunek}`);
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin !== SUPABASE_URL) throw new Error(`nieoczekiwane wyjście do ${url.origin}`);
  if (request.headers.get('authorization') !== `Bearer ${TOKEN}`) return Response.json({ message: 'JWT invalid' }, { status: 401 });
  if (url.pathname === '/auth/v1/user') return Response.json({ id: OWNER, aud: 'authenticated', role: 'authenticated', email: 'o@example.test', factors: [], app_metadata: { provider: 'email', providers: ['email'] } });
  const nazwa = url.pathname.replace('/rest/v1/', '');
  const pojedynczy = request.headers.get('accept')?.includes('vnd.pgrst.object');
  if (nazwa === 'memberships') {
    const moje = url.searchParams.get('organization_id') === `eq.${FIRMA}` ? [{ user_id: OWNER, organization_id: FIRMA, role: rola, status: 'active' }] : [];
    if (!pojedynczy) return Response.json(moje);
    return moje[0] ? Response.json(moje[0]) : Response.json({ code: 'PGRST116', message: 'no rows' }, { status: 406 });
  }
  if (nazwa === awaria) return Response.json({ message: 'canceling statement due to statement timeout', code: '57014' }, { status: 500 });
  if (!(nazwa in baza)) return Response.json({ message: `nieznana ścieżka ${url.pathname}` }, { status: 404 });
  let wiersze = baza[nazwa as keyof typeof baza];
  for (const [k, w] of url.searchParams) if (!['select', 'order', 'limit', 'offset'].includes(k)) wiersze = wiersze.filter((r) => spelnia(r, k, w));
  wiersze = [...wiersze].sort((a, b) => a.id.localeCompare(b.id));
  const od = Number(url.searchParams.get('offset') ?? 0);
  const strona = wiersze.slice(od, od + Math.min(Number(url.searchParams.get('limit') ?? 1000), 1000));
  if (pojedynczy) return strona[0] ? Response.json(strona[0]) : Response.json({ code: 'PGRST116', message: 'no rows' }, { status: 406 });
  const headers = { 'content-range': `${strona.length ? `${od}-${od + strona.length - 1}` : '*'}/${wiersze.length}` };
  return request.method === 'HEAD' ? new Response(null, { headers }) : Response.json(strona, { headers });
}

const zapytaj = (firma: string | null = FIRMA, token: string | null = TOKEN) =>
  GET(
    new Request('https://app.example.test/api/mobile/v1/wydatki/podsumowanie', {
      headers: { 'x-real-ip': '198.51.100.7', ...(token && { authorization: `Bearer ${token}` }), ...(firma && { 'x-active-org': firma }) },
    }),
  );

async function podsumowanie(): Promise<WydatkiPodsumowanieOdpowiedz> {
  const r = await zapytaj();
  expect(r.status).toBe(200);
  return (await r.json()) as WydatkiPodsumowanieOdpowiedz;
}

const KONTO = { dzis: '2026-12-15', maFirme: true, stan: 'gotowe', bezSieci: false } as const;

/** Dwa napisy z karty nad listą Kosztów, jak rysuje je ekran. */
function naEkranie(...[odczyt, konto = KONTO]: Parameters<typeof sumyMiesiaca> | [Parameters<typeof sumyMiesiaca>[0]]) {
  const s = sumyMiesiaca(odczyt, konto);
  if (s.rodzaj === 'ladowanie') return 'ladowanie';
  return s.rodzaj === 'kwoty' ? [kwota(s.wydatkiGr), kwota(s.vatDoOdliczeniaGr)] : [BRAK_KWOTY, BRAK_KWOTY, s.zdanie];
}

let nr = 0;
const koszt = (netto: number, vat: number, o: Record<string, unknown> = {}): Wiersz => ({
  id: `eeeeeeee-0000-4000-8000-${String((nr += 1)).padStart(12, '0')}`, tenant_id: FIRMA, source: 'manual', ksef_invoice_id: null, issue_date: '2026-12-10', seller_nip: null,
  seller_name: 'Dostawca', document_number: `R/${nr}`, category_label: null, net_amount: netto, vat_amount: vat, gross_amount: Math.round((netto + vat) * 100) / 100,
  vat_deductible_amount: vat, document_type: 'invoice', is_reviewed: true, is_deductible: true, ocr_extracted_data: null, kpir_column: '13', ...o,
});
const zl = (napis: string) => napis.replace(/ /g, '\u00a0');

beforeEach(() => {
  baza = { expenses: [], invoices: [], tenants: [{ id: FIRMA, vat_exemption_type: null }], pojazdy_z_ue: [], zakupy_z_zagranicy: [], odpowiedzi_ksiegowe: [] };
  rola = 'owner';
  awaria = null;
  fake.sentry.mockClear();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-fixture-key');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-fixture-key');
  vi.stubGlobal('fetch', fakeFetch);
  vi.useFakeTimers({ now: GRUDZIEN, toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('kwoty miesiąca', () => {
  it('hotel z niemieckim VAT: wydatek cały, „VAT do odliczenia” 0,00 zł, te same liczby co kafle strony', async () => {
    const hotel = koszt(860, 163.4);
    baza.expenses = [hotel];
    baza.zakupy_z_zagranicy = [{ id: 'z1', tenant_id: FIRMA, expense_id: hotel.id, odpowiedz: 'obcy_vat' }];
    const dane = await podsumowanie();
    expect(naEkranie({ stan: 'gotowe', dane })).toEqual([zl('1023,40 zł'), zl('0,00 zł')]);
    const klient = createClient(SUPABASE_URL, 'anon-fixture-key', { accessToken: async () => TOKEN });
    const strona = await getExpenseMonthTotals(klient as never, FIRMA, '2026-12');
    expect(dane).toEqual({ miesiac: '2026-12', sumy: { ok: true, dane: { wydatkiGr: Math.round(strona.gross * 100), vatDoOdliczeniaGr: Math.round(strona.vatDeductible * 100) } } });
  });

  it('250 kosztów miesiąca: suma obejmuje wszystkie, a sąsiednie miesiące nie wchodzą', async () => {
    baza.expenses = Array.from({ length: 250 }, () => koszt(100, 23));
    baza.expenses.push(koszt(5000, 1150, { issue_date: '2026-11-30' }), koszt(5000, 1150, { issue_date: '2027-01-01' }));
    expect(naEkranie({ stan: 'gotowe', dane: await podsumowanie() })).toEqual([zl('30 750,00 zł'), zl('5750,00 zł')]);
  });

  it('samochód z UE, paragony i połowa VAT liczą się według zasad strony', async () => {
    const auto = koszt(50_000, 9500);
    baza.expenses = [
      auto,
      // Paragon z NIP do 450 zł daje odliczenie do końca 2026 r., powyżej 450 zł nie daje.
      koszt(100, 23, { document_type: 'simplified_invoice' }),
      koszt(400, 92, { document_type: 'simplified_invoice' }),
      koszt(200, 46, { vat_deductible_amount: 23 }),
      koszt(1000, 230, { is_deductible: false }),
    ];
    baza.pojazdy_z_ue = [{ id: 'p1', tenant_id: FIRMA, expense_id: auto.id, stan: 'czeka' }];
    expect(naEkranie({ stan: 'gotowe', dane: await podsumowanie() })).toEqual([zl('60 361,00 zł'), zl('46,00 zł')]);
  });

  it('miesiąc bez kosztów to 0,00 zł, a bieżący miesiąc liczy się w czasie polskim', async () => {
    vi.setSystemTime(PO_POLNOCY);
    baza.expenses = [koszt(100, 23)];
    const dane = await podsumowanie();
    expect(dane.miesiac).toBe('2027-01');
    expect(naEkranie({ stan: 'gotowe', dane })).toEqual([zl('0,00 zł'), zl('0,00 zł')]);
  });
});

describe('„Brak kwoty”', () => {
  it('koszt w walucie bez potwierdzonych złotych i ten sam dokument dwa razy: zdanie z numerem, żadnej liczby', async () => {
    baza.expenses = [koszt(100, 0, { source: 'ocr_photo', document_number: 'EUR/7', is_reviewed: false, ocr_extracted_data: { currency: 'EUR' } })];
    const waluta = await podsumowanie();
    expect(waluta.sumy).toMatchObject({ ok: false, blad: expect.stringContaining('EUR/7') });
    expect(naEkranie({ stan: 'gotowe', dane: waluta })).toEqual([BRAK_KWOTY, BRAK_KWOTY, expect.stringContaining('EUR/7')]);
    const ten = { seller_nip: '1234567890', document_number: 'FV/12' };
    baza.expenses = [koszt(100, 23, { ...ten, source: 'ocr_photo' }), koszt(100, 23, ten)];
    expect((await podsumowanie()).sumy).toMatchObject({ ok: false, blad: expect.stringContaining('FV/12') });
  });

  it('nieudany odczyt bazy to polskie zdanie bez tekstu bazy', async () => {
    awaria = 'expenses';
    const dane = await podsumowanie();
    expect(naEkranie({ stan: 'gotowe', dane })).toEqual([BRAK_KWOTY, BRAK_KWOTY, 'Nie można odczytać kosztów.']);
  });

  it('brak sieci i błąd serwera: bez kwot także wtedy, gdy poprzednie są w pamięci', async () => {
    baza.expenses = [koszt(100, 23)];
    const dane = await podsumowanie();
    const blad = bladTelefonu('polaczenie').komunikat;
    for (const odczyt of [{ stan: 'blad', blad } as const, { stan: 'gotowe', dane, blad } as const]) expect(naEkranie(odczyt)).toEqual([BRAK_KWOTY, BRAK_KWOTY, blad]);
    expect(naEkranie({ stan: 'gotowe', dane }, { ...KONTO, bezSieci: true })).toEqual([BRAK_KWOTY, BRAK_KWOTY, blad]);
  });

  it('przed odpowiedzią ładowanie, bez firmy zdanie zamiast wiecznego ładowania', () => {
    expect(naEkranie({ stan: 'ladowanie' })).toBe('ladowanie');
    expect(naEkranie({ stan: 'ladowanie' }, { ...KONTO, maFirme: false, stan: 'ladowanie' })).toBe('ladowanie');
    expect(naEkranie({ stan: 'ladowanie' }, { ...KONTO, maFirme: false })).toEqual([BRAK_KWOTY, BRAK_KWOTY, 'Wydatki policzymy, gdy konto będzie miało firmę.']);
    expect(naEkranie({ stan: 'ladowanie' }, { ...KONTO, maFirme: false, stan: 'blad', blad: 'Coś poszło nie tak.' })).toEqual([BRAK_KWOTY, BRAK_KWOTY, 'Coś poszło nie tak.']);
  });
});

describe('dostęp', () => {
  it('bez tokenu 401, bez firmy 400, cudza firma 403', async () => {
    expect((await zapytaj(FIRMA, null)).status).toBe(401);
    expect((await zapytaj(null)).status).toBe(400);
    const obca = await zapytaj(FIRMA_OBCA);
    expect([obca.status, (await obca.json()).error.code]).toEqual([403, 'no_active_org']);
  });

  it('każda rola w firmie czyta sumy, jak kafle strony, a koszty innej firmy nie wchodzą', async () => {
    baza.expenses = [koszt(100, 23), koszt(900, 207, { tenant_id: FIRMA_OBCA })];
    for (rola of ['owner', 'admin', 'member', 'accountant']) expect((await podsumowanie()).sumy).toEqual({ ok: true, dane: { wydatkiGr: 12_300, vatDoOdliczeniaGr: 2300 } });
  });
});

describe('ekran i kontrakt', () => {
  const plik = (sciezka: string) => readFileSync(join(__dirname, '../..', sciezka), 'utf8');
  const EKRAN = plik('mobile/src/app/(zakladki)/koszty/index.tsx');

  it('prawdziwe konto bierze obie liczby z serwera; w telefonie liczą się tylko dane przykładowe', () => {
    expect(EKRAN).toContain('const sumy = zSerwera?.sumy ?? sumyPrzykladu(koszty, dzis);');
    expect(EKRAN.match(/vatKosztu\(/g)).toHaveLength(1);
    expect(EKRAN.indexOf('vatKosztu(')).toBeGreaterThan(EKRAN.indexOf('function sumyPrzykladu'));
    expect(EKRAN).toContain("wartosc: sumy.rodzaj === 'kwoty' ? kwota(sumy.vatDoOdliczeniaGr) : BRAK_KWOTY, laduje, podpis: 'VAT do odliczenia'");
  });

  it('sumy pytają po powrocie i po odświeżeniu listy, a magazyn ma klucz firmy', () => {
    const stan = plik('mobile/src/stan/sumy-wydatkow.tsx');
    expect(stan).toContain('useOdczyt<WydatkiPodsumowanieOdpowiedz>(SCIEZKA_PODSUMOWANIA)');
    expect(stan).toContain('useSwiezyPoPowrocie(() => void odswiez(), dane.bezSieci);');
    expect(EKRAN).toContain('Promise.all([dane.odswiez(), zSerwera?.odswiez()])');
    expect(EKRAN).toContain('<SprawdzKsefNaKoncie style={styles.ksef} odswiez={odswiez} />');
  });

  it('kontrakt nie ma importów, bo czyta go aplikacja', () => {
    expect(plik('lib/api/mobile/kontrakt-wydatki-podsumowanie.ts')).not.toMatch(/^\s*import\s|\brequire\s*\(|\bimport\s*\(/m);
  });
});
