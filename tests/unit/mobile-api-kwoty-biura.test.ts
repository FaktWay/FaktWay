import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-046: kwoty od biura i „zapłacone” w API aplikacji.
 *
 * Prawdziwe: obie trasy, bramka tokenu, `lib/api/mobile/kwoty-biura.ts`,
 * `lib/biuro/{biuro-klienta,kwoty-zapis}.ts` i zdanie o przelewie. Atrapy: HTTP do
 * GoTrue i PostgREST, flaga biura. Atrapa bazy pokazuje klientowi tylko ostatnią
 * wysłaną wersję jego firmy; prawdziwe RLS i funkcje bazy sprawdza
 * `tests/rls-biuro-kwoty.test.ts`.
 */

const ORG_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORG_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const BIURO = 'cccccccc-0000-4000-8000-000000000003';
const ZUS_V1 = '11111111-0000-4000-8000-000000000001';
const ZDROWOTNA_V1 = '11111111-0000-4000-8000-000000000002';
const ZUS_V2 = '11111111-0000-4000-8000-000000000003';
const CUDZA = '11111111-0000-4000-8000-000000000004';
const PRACOWNIK = 'dddddddd-0000-4000-8000-000000000009';
const NRS = '83101010230000261395100000';

const fake = vi.hoisted(() => ({ flaga: vi.fn(async (_nazwa: string): Promise<boolean> => true) }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: fake.flaga }));
vi.mock('@/lib/feature-flags/maintenance', () => ({ isMaintenanceMode: async () => false, MAINTENANCE_PATH: '/przerwa-techniczna' }));
vi.mock('@/lib/rate-limit', async (orig) => ({
  ...(await orig<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ allowed: true, remaining: 1, retryAfter: 0 }),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { POST as zaplataRoute } from '@/app/api/mobile/v1/biuro/kwoty/[id]/zaplata/route';
import { GET as kwotyRoute } from '@/app/api/mobile/v1/biuro/kwoty/route';
import type { KwotaOdBiura, KwotyBiuraWyslane } from '@/lib/api/mobile/kontrakt-kwoty-biura';
import { widokKwot } from '../../mobile/src/lib/kwoty-biura';

// ─── Konta i tokeny ───────────────────────────────────────────────────

const b64url = (value: string) => Buffer.from(value).toString('base64url');
type Kto = 'owner' | 'admin' | 'member' | 'pracownik';
const KONTA: Record<Kto, { sub: string; rola: string; zBiura: boolean }> = {
  owner: { sub: 'aaaaaaaa-1111-4111-8111-000000000001', rola: 'owner', zBiura: false },
  admin: { sub: 'aaaaaaaa-1111-4111-8111-000000000002', rola: 'admin', zBiura: false },
  member: { sub: 'aaaaaaaa-1111-4111-8111-000000000003', rola: 'member', zBiura: false },
  // Pracownik biura, które prowadzi jego własną firmę.
  pracownik: { sub: PRACOWNIK, rola: 'owner', zBiura: true },
};
const token = (kto: Kto) =>
  [{ alg: 'HS256', typ: 'JWT' }, { sub: KONTA[kto].sub, aal: 'aal1', session_id: PRACOWNIK, exp: 4_000_000_000 }, 'podpis'].map((c) => b64url(JSON.stringify(c))).join('.');

// ─── Atrapa bazy ──────────────────────────────────────────────────────

const skladka = (pola: Record<string, unknown>) => ({
  id: ZUS_V1, biuro_id: BIURO, tenant_id: ORG_A, miesiac: '2026-11-01', wersja: 1, rodzaj: 'zus_spoleczne', kwota_gr: 120_000,
  termin: '2026-12-21', zatwierdzil: PRACOWNIK, zatwierdzono_o: '2026-12-10T09:00:00+00:00',
  wyslano_o: '2026-12-10T10:00:00+00:00' as string | null, zaplacono_o: null as string | null, zaplacil: null as string | null,
  // 00271: odpowiedź dla klienta (pełne porównania niżej) tego pola nie ma.
  zrodlo: 'biuro', ...pola,
});
type Kwota = ReturnType<typeof skladka>;

let kwoty: Kwota[];
let biura: unknown[];
/** `biuro_rodzaj_klienta` (00273). */
let rodzaj: unknown;
let profile: Record<string, unknown>[];
let poprzednie: unknown[];
let pytanieOPoprzednie: unknown;
let flagi: Record<string, boolean>;
/** `ksiegowosc_enabled` firmy. */
let modulFirmy: boolean;
/** Ścieżka → odpowiedź zamiast danych (awaria). */
let awarie: Record<string, () => Response>;
let wywolania: string[];

const awaria = () => Response.json({ code: 'XX000', message: 'awaria' }, { status: 500 });
const odmowa = (code: string, message: string) => () => Response.json({ code, message }, { status: 400 });

/** Jak polityki 00245: klient widzi ostatnią wysłaną wersję aktywnej firmy, pracownik biura wszystkie. */
function widoczne(kto: Kto, org: string | null): Kwota[] {
  return kwoty.filter((k) => k.tenant_id === org && (KONTA[kto].zBiura
    || (k.wyslano_o && !kwoty.some((n) => n.tenant_id === k.tenant_id && n.miesiac === k.miesiac && n.wersja > k.wersja && n.wyslano_o))));
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const bearer = request.headers.get('authorization')?.slice(7);
  const kto = (Object.keys(KONTA) as Kto[]).find((k) => token(k) === bearer);
  if (!kto) return Response.json({}, { status: 401 });
  if (url.pathname === '/auth/v1/user') {
    return Response.json({ id: KONTA[kto].sub, aud: 'authenticated', role: 'authenticated', email: `${kto}@example.test`, factors: [] });
  }
  const sciezka = url.pathname.replace('/rest/v1/', '');
  wywolania.push(sciezka);
  if (awarie[sciezka]) return awarie[sciezka]();
  const jeden = request.headers.get('accept')?.includes('vnd.pgrst.object');
  const eq = (pole: string) => url.searchParams.get(pole)?.replace(/^eq\./, '');
  switch (sciezka) {
    case 'memberships':
      return eq('organization_id') === ORG_A ? Response.json(jeden ? { role: KONTA[kto].rola } : [{ role: KONTA[kto].rola }]) : Response.json([]);
    case 'rpc/biuro_klienta': return Response.json(biura);
    case 'rpc/biuro_rodzaj_klienta': return Response.json(((await request.json()) as { p_tenant: string }).p_tenant === ORG_A ? rodzaj : null);
    case 'rpc/moi_klienci_biura': return Response.json(KONTA[kto].zBiura ? [{ tenant_id: eq('tenant_id') }] : []);
    case 'rpc/moje_poprzednio_zaplacone':
      pytanieOPoprzednie = await request.json();
      return Response.json(poprzednie);
    case 'tenant_feature_flags': return Response.json(jeden ? { ksiegowosc_enabled: modulFirmy } : [{ ksiegowosc_enabled: modulFirmy }]);
    case 'tax_profiles': {
      // Jak PostgREST: kolejność z zapytania, a nie z tablicy.
      const [pole, kierunek] = (url.searchParams.get('order') ?? '').split('.');
      return Response.json(pole ? [...profile].sort((a, b) => String(a[pole]).localeCompare(String(b[pole])) * (kierunek === 'desc' ? -1 : 1)) : profile);
    }
    case 'biuro_kwoty': {
      const wiersze = widoczne(kto, request.headers.get('x-active-org'))
        .filter((k) => k.tenant_id === eq('tenant_id'))
        .filter((k) => ['id', 'miesiac'].every((pole) => !url.searchParams.has(pole) || k[pole as 'id'] === eq(pole)))
        .filter((k) => url.searchParams.get('wyslano_o') !== 'not.is.null' || k.wyslano_o)
        .sort((a, b) => b.miesiac.localeCompare(a.miesiac) || b.wersja - a.wersja || b.rodzaj.localeCompare(a.rodzaj));
      return Response.json(wiersze.slice(0, Number(url.searchParams.get('limit') ?? 1000)));
    }
    case 'rpc/klient_oznacz_zaplacone': {
      const { p_id, p_zaplacone } = (await request.json()) as { p_id: string; p_zaplacone: boolean };
      if (KONTA[kto].zBiura || !['owner', 'admin'].includes(KONTA[kto].rola)) return odmowa('42501', 'insufficient_role')();
      kwoty = kwoty.map((k) => (k.id === p_id && (k.zaplacono_o !== null) !== p_zaplacone ? { ...k, zaplacono_o: p_zaplacone ? new Date().toISOString() : null } : k));
      return new Response(null, { status: 204 });
    }
    default: return Response.json({ message: sciezka }, { status: 404 });
  }
}

const naglowki = (kto: Kto | null) => ({
  'x-active-org': ORG_A, 'content-type': 'application/json', ...(kto ? { authorization: `Bearer ${token(kto)}` } : {}),
});
const pobierz = (kto: Kto | null = 'owner', zapytanie = '') =>
  kwotyRoute(new Request(`https://app.example.test/api/mobile/v1/biuro/kwoty${zapytanie}`, { headers: naglowki(kto) }));
const zaplata = (id: string, body: unknown = { zaplacone: true }, kto: Kto | null = 'owner') =>
  zaplataRoute(
    new Request(`https://app.example.test/api/mobile/v1/biuro/kwoty/${id}/zaplata`, { method: 'POST', headers: naglowki(kto), body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
const wyslane = async (kto: Kto = 'owner', zapytanie = '') => (await (await pobierz(kto, zapytanie)).json()) as KwotyBiuraWyslane;
const kodBledu = async (r: Response) => [r.status, ((await r.json()) as { error: { code: string } }).error.code];
const PODATKI = [
  { stan: 'policzy_biuro', rodzaj: 'podatek_dochodowy', nazwa: 'Podatek dochodowy' },
  { stan: 'policzy_biuro', rodzaj: 'vat', nazwa: 'Podatek VAT' },
];

beforeEach(() => {
  flagi = { biuroEnabled: true, killKsiegowosc: false };
  modulFirmy = true;
  fake.flaga.mockReset().mockImplementation(async (nazwa) => flagi[nazwa] ?? false);
  kwoty = [skladka({}), skladka({ id: ZDROWOTNA_V1, rodzaj: 'zdrowotna', kwota_gr: 43_258 }), skladka({ id: CUDZA, tenant_id: ORG_B })];
  biura = [{ biuro_id: BIURO, nazwa: 'Biuro testowe', logo_storage_key: null }];
  rodzaj = 'dzialalnosc';
  profile = [{ id: 'p1', valid_from: '2026-01-01', forma: 'skala', stawka_domyslna: null, zus_etap: 'pelny', zus_od: null, chorobowe: false, nrs_zus: NRS, najem: false }];
  poprzednie = [];
  awarie = {};
  wywolania = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  // 0:30 1 stycznia w Polsce, w UTC jeszcze 31 grudnia.
  vi.setSystemTime(new Date('2026-12-31T23:30:00Z'));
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

describe('GET /api/mobile/v1/biuro/kwoty', () => {
  it('przed wysłaniem: „czeka” za poprzedni miesiąc i żadnej kwoty, także dla pracownika biura', async () => {
    kwoty = kwoty.map((k) => ({ ...k, wyslano_o: null }));
    for (const kto of ['owner', 'pracownik'] as const) {
      const r = await pobierz(kto);
      expect(r.status).toBe(200);
      // Cała odpowiedź: poza miesiącem nie ma w niej żadnej liczby.
      expect(await r.json()).toEqual({
        biuro: { nazwa: 'Biuro testowe' }, miesiac: '2026-12', mozeOznaczycZaplate: kto === 'owner', stan: 'czeka', pozycje: PODATKI,
      });
    }
  });

  it('spółka z biurem: osobny stan ze zdaniem i żadnej liczby, także gdy w bazie są wysłane kwoty; zapłaty nie oznaczy (Z-109)', async () => {
    rodzaj = 'spolka';
    for (const wBazie of [[], kwoty]) {
      kwoty = wBazie;
      const r = await pobierz();
      expect(r.status).toBe(200);
      const tekst = await r.clone().text();
      expect(await r.json()).toEqual({ biuro: { nazwa: 'Biuro testowe' }, stan: 'spolka', zdanie: 'Kwoty do zapłaty za spółkę biuro podaje poza aplikacją.' });
      expect(tekst).not.toMatch(/\d/);
    }
    expect(await kodBledu(await zaplata(ZUS_V1))).toEqual([404, 'not_found']);
    expect(wywolania).not.toContain('rpc/klient_oznacz_zaplacone');
  });

  it.each([[null], ['fundacja']])('rodzaj firmy %j to 503, a nie „czeka”', async (zly) => {
    rodzaj = zly;
    expect(await kodBledu(await pobierz())).toEqual([503, 'service_unavailable']);
  });

  it('po wysłaniu: dwie kwoty z terminami i przelewem, podatki bez kwoty, bez danych pracownika', async () => {
    const r = await pobierz();
    const tekst = await r.clone().text();
    const przelew = 'Rachunek składkowy ZUS 83 1010 1023 0000 2613 9510 0000.';
    const wspolne = { stan: 'kwota', termin: '2026-12-21', zaplaconoO: null, przelew, poprzednia: null };
    expect(await r.json()).toEqual({
      biuro: { nazwa: 'Biuro testowe' }, miesiac: '2026-11', mozeOznaczycZaplate: true, stan: 'wyslane',
      zatwierdzono: { o: '2026-12-10T09:00:00+00:00', przezObecneBiuro: true },
      pozycje: [
        { ...wspolne, id: ZUS_V1, rodzaj: 'zus_spoleczne', nazwa: 'Składki społeczne', kwotaGr: 120_000 },
        { ...wspolne, id: ZDROWOTNA_V1, rodzaj: 'zdrowotna', nazwa: 'Składka zdrowotna', kwotaGr: 43_258 },
        ...PODATKI,
      ],
    });
    expect(tekst).not.toContain(PRACOWNIK);
    expect(tekst).not.toContain('@');
  });

  it('zmiana danych firmy po wysłaniu nie zmienia kwot ani terminów, a trasa nie czyta dokumentów', async () => {
    const skrot = (o: KwotyBiuraWyslane) => o.pozycje.map((p) => (p.stan === 'kwota' ? [p.kwotaGr, p.termin] : p.rodzaj));
    const przed = skrot(await wyslane());
    profile = [{ ...profile[0], forma: 'ryczalt', zus_etap: 'ulga_na_start', chorobowe: true, nrs_zus: null }];
    const po = await wyslane();
    expect(skrot(po)).toEqual(przed);
    expect((po.pozycje[0] as KwotaOdBiura).przelew).toContain('PUE ZUS');
    // Żadnych faktur, kosztów ani rozliczeń: nie ma z czego policzyć kwoty od nowa.
    expect(new Set(wywolania)).toEqual(new Set([
      'memberships', 'rpc/biuro_klienta', 'rpc/biuro_rodzaj_klienta', 'biuro_kwoty', 'rpc/moi_klienci_biura', 'rpc/moje_poprzednio_zaplacone', 'tenant_feature_flags', 'tax_profiles',
    ]));
  });

  it('rachunek ZUS wpisany w ustawieniach od późniejszego miesiąca też jest w danych do przelewu', async () => {
    profile = [{ ...profile[0], nrs_zus: null }, { ...profile[0], id: 'p2', valid_from: '2026-12-01' }];
    expect(((await wyslane()).pozycje[0] as KwotaOdBiura).przelew).toContain('83 1010');
  });

  it('dwa różne rachunki ZUS w ustawieniach: w danych do przelewu jest nowszy, także przy kwotach za miesiąc starszej wersji (Z-119)', async () => {
    const nowsza = { ...profile[0], id: 'p2', valid_from: '2026-12-01', nrs_zus: '78101010230000261395200000' };
    // Kwoty są za listopad, więc na ich miesiąc przypada starsza wersja. Kolejność wierszy w bazie nie ma znaczenia.
    for (const wBazie of [[profile[0], nowsza], [nowsza, profile[0]]]) {
      profile = wBazie;
      const o = await wyslane();
      expect(o.miesiac).toBe('2026-11');
      for (const p of o.pozycje.slice(0, 2)) expect((p as KwotaOdBiura).przelew).toBe('Rachunek składkowy ZUS 78 1010 1023 0000 2613 9520 0000.');
    }
  });

  it.each(['globalny stop', 'firma poza modułem'])('%s księgowości: kwoty biura zostają, a ustawień podatkowych trasa nie czyta', async (powod) => {
    if (powod === 'globalny stop') flagi.killKsiegowosc = true;
    else modulFirmy = false;
    expect((await wyslane()).pozycje[0]).toMatchObject({ kwotaGr: 120_000, przelew: 'Numer rachunku składkowego jest w PUE ZUS.' });
    expect(wywolania).not.toContain('tax_profiles');
  });

  it('kwota zmieniona po zapłacie ma obok poprzednią z datą zapłaty; druga pozycja jej nie ma', async () => {
    kwoty.push(skladka({ id: ZUS_V2, wersja: 2, kwota_gr: 90_000 }), skladka({ id: 'z2', wersja: 2, rodzaj: 'zdrowotna', kwota_gr: 43_258 }));
    poprzednie = [{ rodzaj: 'zus_spoleczne', kwota_gr: 120_000, zaplacono_o: '2026-12-11T08:00:00+00:00' }];
    const { pozycje } = await wyslane();
    expect(pozycje[0]).toMatchObject({ id: ZUS_V2, kwotaGr: 90_000, zaplaconoO: null, poprzednia: { kwotaGr: 120_000, zaplaconoO: '2026-12-11T08:00:00+00:00' } });
    expect(pozycje[1]).toMatchObject({ rodzaj: 'zdrowotna', poprzednia: null });
    expect(pytanieOPoprzednie).toEqual({ p_miesiac: '2026-11-01', p_wersja: 2 });
  });

  it('ekran aplikacji z prawdziwej odpowiedzi trasy: zmieniona kwota jest niezapłacona i każe pytać biuro, a po oznaczeniu nowej schodzi z sumy (Z-036)', async () => {
    kwoty.push(skladka({ id: ZUS_V2, wersja: 2, kwota_gr: 90_000 }), skladka({ id: 'z2', wersja: 2, rodzaj: 'zdrowotna', kwota_gr: 43_258 }));
    poprzednie = [{ rodzaj: 'zus_spoleczne', kwota_gr: 120_000, zaplacono_o: '2026-12-11T08:00:00+00:00' }];
    const ekran = async () => widokKwot({ stan: 'gotowe', dane: await wyslane(), swiezy: true }, null, undefined, '2026-12-15');
    expect(await ekran()).toMatchObject({ rodzaj: 'kwoty', sumaGr: 133_258, status: 'Zmieniona kwota, zapytaj biuro' });
    expect((await zaplata(ZUS_V2)).status).toBe(200);
    // Teraz trasa podaje obie daty: zapłaty nowej kwoty i poprzedniej.
    const po = await ekran();
    expect(po).toMatchObject({ sumaGr: 43_258, zaplacono: 'Zapłacono 1 z 2', status: 'Do zapłaty, najbliższy termin za 6 dni' });
    expect(po.rodzaj === 'kwoty' && po.skladki[0]?.zmiana?.poprzednia).toContain('zapłacona 11 grudnia 2026');
  });

  it('bez miesiąca w adresie: ostatni z wysłanymi kwotami, a nie ostatni zatwierdzony ani najstarszy', async () => {
    kwoty.push(
      skladka({ id: 'p1', miesiac: '2026-10-01', wersja: 5, kwota_gr: 1 }),
      skladka({ id: 'g1', miesiac: '2026-12-01', kwota_gr: 2, wyslano_o: null }),
    );
    for (const kto of ['owner', 'pracownik'] as const) {
      const o = await wyslane(kto);
      expect([o.miesiac, (o.pozycje[0] as KwotaOdBiura).kwotaGr]).toEqual(['2026-11', 120_000]);
    }
  });

  it('miesiąc z adresu: bez wysłanych kwot „czeka” za ten miesiąc, a zły zapis to 400', async () => {
    expect(await wyslane('owner', '?miesiac=2026-10')).toMatchObject({ miesiac: '2026-10', stan: 'czeka' });
    expect(await wyslane('owner', '?miesiac=2026-11')).toMatchObject({ miesiac: '2026-11', stan: 'wyslane' });
    for (const zly of ['2026-13', '2026-1', 'listopad', '']) expect(await kodBledu(await pobierz('owner', `?miesiac=${zly}`)), zly).toEqual([400, 'invalid_request']);
  });

  it.each([['admin', true], ['member', false], ['pracownik', false]] as const)('%s widzi kwoty, a mozeOznaczycZaplate to %s', async (kto, moze) => {
    const o = await wyslane(kto);
    expect(o.mozeOznaczycZaplate).toBe(moze);
    expect(o.pozycje[0]).toMatchObject({ kwotaGr: 120_000 });
  });

  it('kwoty zatwierdzone przez poprzednie biuro nie są przypisane obecnemu', async () => {
    kwoty = kwoty.map((k) => ({ ...k, biuro_id: null as unknown as string }));
    expect((await wyslane()).zatwierdzono.przezObecneBiuro).toBe(false);
  });

  it('firma, która nigdy nie miała biura, i wyłączona flaga: biuro null i nic więcej', async () => {
    const zBiura = kwoty;
    kwoty = kwoty.filter((k) => k.tenant_id !== ORG_A);
    biura = [];
    rodzaj = 'spolka';
    for (const zapytanie of ['', '?miesiac=2026-11']) expect(await (await pobierz('owner', zapytanie)).text()).toBe('{"biuro":null}');
    // Wyłączony panel biura: kwot nie widać, choć są w bazie, tak jak w firmie z biurem.
    kwoty = zBiura;
    flagi.biuroEnabled = false;
    wywolania = [];
    for (const firmy of [[], [{ biuro_id: BIURO, nazwa: 'Biuro testowe', logo_storage_key: null }]]) {
      biura = firmy;
      expect(await (await pobierz()).text()).toBe('{"biuro":null}');
    }
    expect(wywolania).not.toContain('biuro_kwoty');
  });

  describe('po odejściu biura (Z-119)', () => {
    const ZAPLACONO = '2026-12-15T08:00:00+00:00';
    beforeEach(() => {
      biura = [];
      // Po usunięciu biura 00245 zostawia kwoty z pustym `biuro_id`.
      kwoty = kwoty.map((k) => ({ ...k, biuro_id: null as unknown as string, ...(k.id === ZUS_V1 && { zaplacono_o: ZAPLACONO }) }));
    });

    it('wysłane kwoty zostają do odczytu: kwoty, terminy, dzień zatwierdzenia i zapłaty, bez biura, podatków i prawa do oznaczania', async () => {
      const wspolne = { stan: 'kwota', termin: '2026-12-21', przelew: 'Rachunek składkowy ZUS 83 1010 1023 0000 2613 9510 0000.', poprzednia: null };
      for (const zapytanie of ['', '?miesiac=2026-11']) {
        expect(await (await pobierz('owner', zapytanie)).json()).toEqual({
          biuro: null,
          wyslane: {
            miesiac: '2026-11', zatwierdzonoO: '2026-12-10T09:00:00+00:00',
            pozycje: [
              { ...wspolne, id: ZUS_V1, rodzaj: 'zus_spoleczne', nazwa: 'Składki społeczne', kwotaGr: 120_000, zaplaconoO: ZAPLACONO },
              { ...wspolne, id: ZDROWOTNA_V1, rodzaj: 'zdrowotna', nazwa: 'Składka zdrowotna', kwotaGr: 43_258, zaplaconoO: null },
            ],
          },
        });
      }
    });

    it('kwota zmieniona po zapłacie dalej ma obok poprzednią', async () => {
      kwoty.push(skladka({ id: ZUS_V2, wersja: 2, kwota_gr: 90_000 }));
      poprzednie = [{ rodzaj: 'zus_spoleczne', kwota_gr: 120_000, zaplacono_o: ZAPLACONO }];
      expect((await (await pobierz()).json()).wyslane.pozycje).toEqual([
        expect.objectContaining({ id: ZUS_V2, kwotaGr: 90_000, zaplaconoO: null, poprzednia: { kwotaGr: 120_000, zaplaconoO: ZAPLACONO } }),
      ]);
    });

    it('miesiąc bez wysłanych kwot i kwoty niewysłane: odpowiedź jak w firmie bez biura', async () => {
      expect(await (await pobierz('owner', '?miesiac=2026-10')).text()).toBe('{"biuro":null}');
      kwoty = kwoty.map((k) => ({ ...k, wyslano_o: null }));
      for (const zapytanie of ['', '?miesiac=2026-11']) expect(await (await pobierz('owner', zapytanie)).text()).toBe('{"biuro":null}');
    });

    it('oznaczenia zapłaty nie zmieni ani nie cofnie: 404 bez zapisu', async () => {
      for (const [id, zaplacone] of [[ZDROWOTNA_V1, true], [ZUS_V1, false]] as const) {
        expect(await kodBledu(await zaplata(id, { zaplacone }))).toEqual([404, 'not_found']);
      }
      expect(wywolania).not.toContain('rpc/klient_oznacz_zaplacone');
    });

    it.each(['biuro_kwoty', 'rpc/moje_poprzednio_zaplacone', 'tenant_feature_flags', 'tax_profiles'])('awaria odczytu %s to 503, a nie „kwot nie ma”', async (sciezka) => {
      awarie = { [sciezka]: awaria };
      expect(await kodBledu(await pobierz())).toEqual([503, 'service_unavailable']);
    });
  });

  it('błąd flagi albo biura to 503, a nie firma bez biura', async () => {
    awarie = { 'rpc/biuro_klienta': awaria };
    expect(await kodBledu(await pobierz())).toEqual([503, 'service_unavailable']);
    awarie = {};
    fake.flaga.mockRejectedValue(new Error('flaga'));
    expect(await kodBledu(await pobierz())).toEqual([503, 'service_unavailable']);
  });

  it.each(['rpc/biuro_rodzaj_klienta', 'biuro_kwoty', 'rpc/moi_klienci_biura', 'rpc/moje_poprzednio_zaplacone', 'tenant_feature_flags', 'tax_profiles'])('awaria odczytu %s to 503 bez kwot', async (sciezka) => {
    awarie = { [sciezka]: awaria };
    expect(await kodBledu(await pobierz())).toEqual([503, 'service_unavailable']);
  });

  it('poprzednia kwota w złym kształcie to 503', async () => {
    poprzednie = [{ rodzaj: 'zus_spoleczne', kwota_gr: '1', zaplacono_o: null }];
    expect((await pobierz()).status).toBe(503);
  });
});

describe('POST /api/mobile/v1/biuro/kwoty/{id}/zaplata', () => {
  const zapisy = () => wywolania.filter((w) => w === 'rpc/klient_oznacz_zaplacone').length;

  it('dwa razy „zapłacone”: dwa razy 200 i jedna data; cofnięcie działa', async () => {
    const r = await zaplata(ZUS_V1);
    expect([r.status, await r.json()]).toEqual([200, { zaplacone: true }]);
    const data = ((await wyslane()).pozycje[0] as KwotaOdBiura).zaplaconoO;
    expect(data).not.toBeNull();
    vi.setSystemTime(new Date('2027-01-02T10:00:00Z'));
    expect((await zaplata(ZUS_V1)).status).toBe(200);
    expect(((await wyslane()).pozycje[0] as KwotaOdBiura).zaplaconoO).toBe(data);
    expect((await zaplata(ZUS_V1, { zaplacone: false })).status).toBe(200);
    expect(((await wyslane()).pozycje[0] as KwotaOdBiura).zaplaconoO).toBeNull();
  });

  it('cudza, zastąpiona, niewysłana i zła kwota oraz firma bez biura to 404 bez zapisu', async () => {
    kwoty.push(skladka({ id: ZUS_V2, wersja: 2 }));
    const niewyslana = '11111111-0000-4000-8000-000000000005';
    kwoty.push(skladka({ id: niewyslana, wersja: 3, wyslano_o: null }));
    for (const id of [CUDZA, ZUS_V1, niewyslana, 'x']) expect(await kodBledu(await zaplata(id)), id).toEqual([404, 'not_found']);
    biura = [];
    expect(await kodBledu(await zaplata(ZUS_V2))).toEqual([404, 'not_found']);
    expect(zapisy()).toBe(0);
  });

  it('wersja wysłana między odczytem a zapisem to 409', async () => {
    awarie = { 'rpc/klient_oznacz_zaplacone': odmowa('P0001', 'newer_version_sent') };
    expect(await kodBledu(await zaplata(ZUS_V1))).toEqual([409, 'amounts_changed']);
  });

  it.each(['member', 'pracownik'] as const)('%s dostaje 403, a kwota zostaje niezapłacona', async (kto) => {
    expect(await kodBledu(await zaplata(ZUS_V1, { zaplacone: true }, kto))).toEqual([403, 'forbidden']);
    expect(kwoty[0].zaplacono_o).toBeNull();
  });

  it.each(['rpc/biuro_klienta', 'biuro_kwoty', 'rpc/klient_oznacz_zaplacone'])('awaria %s to 503, a nie 404 ani 403', async (sciezka) => {
    awarie = { [sciezka]: awaria };
    expect(await kodBledu(await zaplata(ZUS_V1))).toEqual([503, 'service_unavailable']);
  });

  it.each([{}, { zaplacone: 'tak' }, { zaplacone: true, kwotaGr: 1 }])('treść %j spoza kontraktu to 400 bez zapisu', async (body) => {
    expect(await kodBledu(await zaplata(ZUS_V1, body))).toEqual([400, 'invalid_request']);
    expect(zapisy()).toBe(0);
  });
});

it('obie trasy bez tokenu dają 401 i nie pytają bazy', async () => {
  expect(await kodBledu(await pobierz(null))).toEqual([401, 'missing_token']);
  expect(await kodBledu(await zaplata(ZUS_V1, { zaplacone: true }, null))).toEqual([401, 'missing_token']);
  expect(wywolania).toEqual([]);
});

it('kontrakt nie ma importów (czyta go Metro), a aplikacja bierze go prosto ze strony', () => {
  const czytaj = (p: string) => readFileSync(resolve(__dirname, '../..', p), 'utf8');
  expect(czytaj('lib/api/mobile/kontrakt-kwoty-biura.ts')).not.toMatch(/^\s*import\b|\bfrom\s+'|\brequire\(/m);
  expect(czytaj('mobile/src/lib/api/kontrakt-kwoty-biura.ts')).toContain("export * from '../../../../lib/api/mobile/kontrakt-kwoty-biura';");
});

it('00250: SECURITY DEFINER z pustym search_path, firma z aktywnego członkostwa, tylko dla zalogowanych', () => {
  const plik = resolve(__dirname, '../../supabase/migrations/00250_biuro_poprzednia_zaplata.sql');
  const kod = existsSync(plik) ? readFileSync(plik, 'utf8').replace(/--.*$/gm, '') : '';
  expect(kod).toMatch(/SECURITY DEFINER\s+SET search_path = ''/);
  expect(kod).toContain('k.tenant_id = (SELECT public.get_current_tenant_id())');
  expect(kod).toContain('REVOKE ALL ON FUNCTION public.moje_poprzednio_zaplacone(DATE, INTEGER) FROM PUBLIC, anon, authenticated, service_role;');
  expect(kod.match(/GRANT [^;]+;/g)).toEqual(['GRANT EXECUTE ON FUNCTION public.moje_poprzednio_zaplacone(DATE, INTEGER) TO authenticated;']);
});
