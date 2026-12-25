import { readFileSync } from 'node:fs';

import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-053: nazwa i logo biura w aplikacji (`GET /api/mobile/v1/biuro`
 * i `GET /api/mobile/v1/biuro/logo`).
 *
 * Prawdziwe: trasy, bramka, `lib/api/mobile/biuro.ts`, `czytajBiuroKlienta`
 * z flagą i `czytajLogoBiura`. Atrapy: HTTP (GoTrue i PostgREST), magazyn
 * plików, Redis i flaga przerwy technicznej. Kto widzi które biuro, sprawdza na
 * prawdziwej bazie `tests/rls-biuro.test.ts`.
 */

const SUPABASE_URL = 'https://db.fixture.test';
const SERVICE_KEY = 'service-fixture-key';
const OWNER = 'aaaaaaaa-1111-4111-8111-000000000001';
const ORG_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORG_OBCA = 'dddddddd-0000-4000-8000-000000000009';
const BIURO = 'bbbbbbbb-0000-4000-8000-00000000000a';
const NAZWA = 'Biuro testowe';
const PLIK_PNG = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f.png';
const PLIK_JPG = '6d7e8f90-9a0b-4c1d-8e2f-3a4b5c6d7e8f.jpg';
const LOGO_PNG = `biura/${BIURO}/logo/${PLIK_PNG}`;
const LOGO_JPG = `biura/${BIURO}/logo/${PLIK_JPG}`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('obraz')]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('obraz')]);

const fake = vi.hoisted(() => {
  const client = {
    pipeline() {
      const pipe = { zremrangebyscore: () => pipe, zadd: () => pipe, zcard: () => pipe, expire: () => pipe, exec: async () => [0, 1, 1, 1] };
      return pipe;
    },
    zrange: async () => [],
    zrem: async () => 0,
  };
  return { client, magazyn: vi.fn(), captureException: vi.fn(), captureMessage: vi.fn() };
});

vi.mock('@/lib/cache/redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/redis')>();
  return { ...actual, isRedisConfigured: () => true, getRedis: () => fake.client };
});
vi.mock('@/lib/feature-flags/maintenance', () => ({ isMaintenanceMode: async () => false, MAINTENANCE_PATH: '/przerwa-techniczna' }));
vi.mock('@sentry/nextjs', () => ({ captureException: fake.captureException, captureMessage: fake.captureMessage }));
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Client: () => ({ send: fake.magazyn }),
  getR2Config: () => ({ bucketName: 'testowy' }),
}));

import { GET as logoRoute } from '@/app/api/mobile/v1/biuro/logo/route';
import { GET as biuroRoute } from '@/app/api/mobile/v1/biuro/route';
import { LOGO_CIEMNE_TLO_HEADER, type BiuroOdpowiedz } from '@/lib/api/mobile/kontrakt-biuro';
import { prepareLogoUpload } from '@/lib/pdf/logo-obraz';

const b64url = (value: string) => Buffer.from(value).toString('base64url');
function accessToken(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  return [
    b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
    b64url(JSON.stringify({ aud: 'authenticated', role: 'authenticated', iat: now, exp: now + 3600, sub, aal: 'aal1', session_id: 'cccccccc-2222-4222-8222-000000000001', amr: [{ method: 'password', timestamp: now - 60 }] })),
    b64url('fixture-signature'),
  ].join('.');
}
const TOKEN = accessToken(OWNER);

interface WierszBiura {
  biuro_id: string;
  nazwa: string;
  logo_storage_key: string | null;
}

/** Stan bazy jednego testu. */
let wiersze: WierszBiura[];
let flaga: boolean | null;
let awariaBazy: boolean;
let awariaFlagi: boolean;
let zapytania: Array<{ sciezka: string; token: string | null; firma: unknown }>;

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin !== SUPABASE_URL) throw new Error(`nieoczekiwane wyjście do ${url.origin}`);
  const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? null;
  if (url.pathname === '/auth/v1/user') {
    if (token !== TOKEN) return Response.json({ msg: 'invalid JWT' }, { status: 401 });
    return Response.json({ id: OWNER, aud: 'authenticated', role: 'authenticated', email: 'o@example.test', factors: [], app_metadata: { provider: 'email', providers: ['email'] } });
  }
  if (token !== TOKEN && token !== SERVICE_KEY) return Response.json({ message: 'JWT invalid' }, { status: 401 });
  const sciezka = url.pathname.replace('/rest/v1/', '');
  // `maybeSingle()` prosi o listę, `single()` o jeden obiekt.
  const jeden = (row: unknown) => {
    const rows = row === null ? [] : [row];
    if (!request.headers.get('accept')?.includes('vnd.pgrst.object')) return Response.json(rows);
    return rows[0] ? Response.json(rows[0]) : Response.json({ code: 'PGRST116', message: 'no rows' }, { status: 406 });
  };
  if (sciezka === 'memberships') return jeden(url.searchParams.get('organization_id') === `eq.${ORG_A}` ? { role: 'owner' } : null);
  if (sciezka === 'global_feature_flags') {
    if (url.searchParams.get('flag') !== 'eq.biuroEnabled') throw new Error(`nieoczekiwana flaga ${url.search}`);
    if (awariaFlagi) return Response.json({ message: 'baza nie odpowiada', code: '57014' }, { status: 500 });
    return jeden(flaga === null ? null : { enabled: flaga });
  }
  if (sciezka === 'rpc/biuro_klienta') {
    const { p_tenant: firma } = (await request.json()) as { p_tenant: unknown };
    zapytania.push({ sciezka, token, firma });
    if (awariaBazy) return Response.json({ message: 'baza nie odpowiada', code: '57014' }, { status: 500 });
    return Response.json(firma === ORG_A ? wiersze : []);
  }
  throw new Error(`nieoczekiwane zapytanie ${sciezka}`);
}

let ip = 0;
function req(path: string, options: { token?: string | null; org?: string | null; etag?: string } = {}): Request {
  const headers: Record<string, string> = { 'x-real-ip': `198.51.100.${(ip += 1) % 250}` };
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? TOKEN}`;
  if (options.org !== null) headers['x-active-org'] = options.org ?? ORG_A;
  if (options.etag) headers['if-none-match'] = options.etag;
  return new Request(`https://app.example.test/api/mobile/v1/${path}`, { headers });
}

/** Treść i nagłówki odpowiedzi jednym tekstem: szukamy w nich klucza pliku. */
async function wszystko(response: Response): Promise<string> {
  return `${JSON.stringify([...response.headers])}\n${await response.text()}`;
}

function bezSladuPliku(tekst: string) {
  for (const slad of [BIURO, PLIK_PNG.slice(0, -4), PLIK_JPG.slice(0, -4), 'biura/', 'testowy']) expect(tekst).not.toContain(slad);
}

async function biuro(): Promise<BiuroOdpowiedz['biuro']> {
  const response = await biuroRoute(req('biuro'));
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const tekst = await response.text();
  bezSladuPliku(tekst);
  return (JSON.parse(tekst) as BiuroOdpowiedz).biuro;
}

async function kod(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

const plik = (bajty: Buffer) => ({ ContentLength: bajty.length, Body: { transformToByteArray: async () => new Uint8Array(bajty) } });

beforeEach(() => {
  wiersze = [{ biuro_id: BIURO, nazwa: NAZWA, logo_storage_key: LOGO_PNG }];
  flaga = true;
  awariaBazy = false;
  awariaFlagi = false;
  zapytania = [];
  for (const m of [fake.magazyn, fake.captureException, fake.captureMessage]) m.mockReset();
  fake.magazyn.mockImplementation(async (polecenie: { input: { Key: string } }) => plik(polecenie.input.Key === LOGO_JPG ? JPG : PNG));
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-fixture-key');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', SERVICE_KEY);
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('bramka obu tras', () => {
  it.each([['biuro', biuroRoute], ['biuro/logo', logoRoute]] as const)(
    'GET %s: bez tokenu i ze złym tokenem 401, bez firmy 400, cudza firma 403; bez nazwy, obrazka i odczytu',
    async (sciezka, trasa) => {
      const odmowy = [
        [await trasa(req(sciezka, { token: null })), 401],
        [await trasa(req(sciezka, { token: accessToken('aaaaaaaa-1111-4111-8111-00000000dead') })), 401],
        [await trasa(req(sciezka, { org: null })), 400],
        [await trasa(req(sciezka, { org: ORG_OBCA })), 403],
      ] as const;
      for (const [response, status] of odmowy) {
        expect(response.status).toBe(status);
        expect(response.headers.get('content-type')).toContain('application/json');
        const tekst = await wszystko(response);
        expect(tekst).not.toContain(NAZWA);
        bezSladuPliku(tekst);
      }
      expect(zapytania).toEqual([]);
      expect(fake.magazyn).not.toHaveBeenCalled();
    },
  );

  it('o biuro pyta klient z tokenem telefonu, o firmę z nagłówka, nigdy service_role', async () => {
    await biuroRoute(req('biuro'));
    await logoRoute(req('biuro/logo'));
    const oczekiwane = { sciezka: 'rpc/biuro_klienta', token: TOKEN, firma: ORG_A };
    expect(zapytania).toEqual([oczekiwane, oczekiwane]);
  });
});

describe('GET /api/mobile/v1/biuro', () => {
  it('firma w biurze: nazwa i skrót logo, stały dla tego samego logo, a po zmianie logo inny', async () => {
    const przed = await biuro();
    expect(przed).toEqual({ nazwa: NAZWA, logo: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(await biuro()).toEqual(przed);
    wiersze[0]!.logo_storage_key = LOGO_JPG;
    const po = await biuro();
    expect(po).toEqual({ nazwa: NAZWA, logo: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(po?.logo).not.toBe(przed?.logo);
    expect(fake.magazyn).not.toHaveBeenCalled();
  });

  it('biuro bez logo: nazwa i logo null', async () => {
    wiersze[0]!.logo_storage_key = null;
    expect(await biuro()).toEqual({ nazwa: NAZWA, logo: null });
  });

  it.each([
    ['bazy', () => { awariaBazy = true; }, 'odczytać biura'],
    ['flagi', () => { awariaFlagi = true; }, 'wyłącznika'],
  ])('awaria %s to 503, a nie firma bez biura; powód zostaje w logu', async (_opis, zepsuj, powod) => {
    zepsuj();
    const response = await biuroRoute(req('biuro'));
    expect(response.status).toBe(503);
    expect(await kod(response)).toBe('service_unavailable');
    expect(fake.captureMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.error)).toHaveBeenCalledWith('[api.mobile.biuro] biuro:', expect.stringContaining(powod));
  });
});

describe.each([
  ['firma bez biura', () => { wiersze = []; }],
  ['wyłączona flaga', () => { flaga = false; }],
  ['flaga bez wiersza', () => { flaga = null; }],
])('%s', (_opis, ustaw) => {
  it('biuro: null, a logo 404 bez pytania magazynu', async () => {
    ustaw();
    expect(await biuro()).toBeNull();
    const response = await logoRoute(req('biuro/logo'));
    expect(response.status).toBe(404);
    expect(await kod(response)).toBe('not_found');
    expect(fake.magazyn).not.toHaveBeenCalled();
  });
});

describe('GET /api/mobile/v1/biuro/logo', () => {
  it.each([
    ['PNG', LOGO_PNG, 'image/png', PNG],
    ['JPG', LOGO_JPG, 'image/jpeg', JPG],
  ])('%s: bajty pliku, typ, nosniff i prywatna pamięć podręczna osobna dla konta i firmy', async (_opis, klucz, typ, bajty) => {
    wiersze[0]!.logo_storage_key = klucz;
    const skrot = (await biuro())?.logo;
    const response = await logoRoute(req('biuro/logo'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(typ);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    // no-cache: telefon trzyma obrazek, ale przed użyciem pyta serwer, więc nowe logo i utrata dostępu działają od razu.
    expect(response.headers.get('cache-control')).toBe('private, no-cache');
    expect(response.headers.get('vary')).toBe('Authorization, X-Active-Org');
    expect(response.headers.get('etag')).toBe(`"${skrot}"`);
    expect(Buffer.from(await response.clone().arrayBuffer()).equals(bajty)).toBe(true);
    bezSladuPliku(await wszystko(response));
    expect(fake.magazyn.mock.calls.map(([polecenie]) => polecenie.input)).toEqual([{ Bucket: 'testowy', Key: klucz }]);
  });

  it('to samo logo w telefonie: 304 bez treści i bez magazynu; po zmianie logo znów cały obrazek', async () => {
    const etag = `"${(await biuro())?.logo}"`;
    for (const naglowek of [etag, `W/${etag}`, `"inny", ${etag}`]) {
      const response = await logoRoute(req('biuro/logo', { etag: naglowek }));
      expect(response.status).toBe(304);
      expect(response.headers.get('etag')).toBe(etag);
      expect(response.headers.get('cache-control')).toBe('private, no-cache');
      expect(await response.text()).toBe('');
    }
    expect(fake.magazyn).not.toHaveBeenCalled();

    wiersze[0]!.logo_storage_key = LOGO_JPG;
    const nowe = await logoRoute(req('biuro/logo', { etag }));
    expect(nowe.status).toBe(200);
    expect(nowe.headers.get('content-type')).toBe('image/jpeg');
  });

  it('obrazek w telefonie nie omija bramki: cudza firma i brak tokenu z tym samym ETag to odmowa', async () => {
    const etag = `"${(await biuro())?.logo}"`;
    expect((await logoRoute(req('biuro/logo', { etag, org: ORG_OBCA }))).status).toBe(403);
    expect((await logoRoute(req('biuro/logo', { etag, token: null }))).status).toBe(401);
  });

  it('biuro bez logo: 404 bez pytania magazynu', async () => {
    wiersze[0]!.logo_storage_key = null;
    const response = await logoRoute(req('biuro/logo'));
    expect(response.status).toBe(404);
    expect(await kod(response)).toBe('not_found');
    expect(fake.magazyn).not.toHaveBeenCalled();
  });

  it('pliku nie ma w magazynie: 404 i zgłoszenie do nas bez klucza', async () => {
    fake.magazyn.mockRejectedValue(Object.assign(new Error(`brak ${LOGO_PNG}`), { name: 'NoSuchKey' }));
    const response = await logoRoute(req('biuro/logo'));
    expect(response.status).toBe(404);
    bezSladuPliku(await wszystko(response));
    expect(fake.captureMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fake.captureMessage.mock.calls)).not.toContain(LOGO_PNG);
  });

  it('awaria magazynu: błąd obrazka bez klucza, a nazwa dalej się wczytuje', async () => {
    fake.magazyn.mockRejectedValue(new Error(`magazyn nie odpowiada: testowy/${LOGO_PNG}`));
    const response = await logoRoute(req('biuro/logo'));
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    bezSladuPliku(await wszystko(response));
    expect(fake.captureMessage).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalled();
    bezSladuPliku(JSON.stringify([vi.mocked(console.error).mock.calls.map((c) => c.map(String)), fake.captureMessage.mock.calls]));
    expect(await biuro()).toEqual({ nazwa: NAZWA, logo: expect.any(String) });
  });

  it('plik, który nie jest PNG ani JPG, nie wychodzi jako obrazek', async () => {
    fake.magazyn.mockResolvedValue(plik(Buffer.from('<svg onload="x()"></svg>')));
    const response = await logoRoute(req('biuro/logo'));
    expect(response.status).toBe(500);
    const tekst = await wszystko(response);
    expect(tekst).not.toContain('svg');
    bezSladuPliku(tekst);
  });

  it('awaria bazy to 503, a nie brak logo', async () => {
    awariaBazy = true;
    const response = await logoRoute(req('biuro/logo'));
    expect(response.status).toBe(503);
    expect(fake.magazyn).not.toHaveBeenCalled();
  });
});

describe('białe logo z przezroczystym tłem (Z-047)', () => {
  /** Obrazek 40 × 20: `rysunek` w lewych `szer` kolumnach, reszta `tlo`; przygotowany jak przy wgraniu. */
  const logo = async (rysunek: number[], tlo: number[], szer: number) => {
    const kolor = [...rysunek, 255].slice(0, 4);
    const piksele = Buffer.from(Array.from({ length: 800 }, (_, i) => (i % 40 < szer ? kolor : tlo)).flat());
    const png = await sharp(piksele, { raw: { width: 40, height: 20, channels: 4 } }).png().toBuffer();
    const gotowe = prepareLogoUpload(png);
    if (!gotowe.ok) throw new Error('test: zły obrazek');
    return gotowe.logo.data;
  };
  const PRZEZROCZYSTE = [0, 0, 0, 0];

  it.each([
    ['białe', [255, 255, 255], PRZEZROCZYSTE, 20, '1'],
    ['białe półprzezroczyste', [255, 255, 255, 120], PRZEZROCZYSTE, 20, '1'],
    ['kremowe', [250, 245, 230], PRZEZROCZYSTE, 20, '1'],
    ['jasnożółte', [255, 235, 59], PRZEZROCZYSTE, 20, '1'],
    ['złote', [240, 180, 0], PRZEZROCZYSTE, 20, null],
    ['ciemne', [20, 33, 61], PRZEZROCZYSTE, 20, null],
    ['białe na własnym ciemnym tle', [255, 255, 255], [11, 61, 46, 255], 20, null],
    ['biała etykieta z wąskim przezroczystym brzegiem', [255, 255, 255], PRZEZROCZYSTE, 38, null],
  ])('%s: nagłówek mówi, czy logo ginie na białym', async (_nazwa, rysunek, tlo, szer, oczekiwane) => {
    const bajty = await logo(rysunek, tlo, szer);
    fake.magazyn.mockResolvedValue(plik(bajty));
    const response = await logoRoute(req('biuro/logo'));
    expect(response.status).toBe(200);
    expect(response.headers.get(LOGO_CIEMNE_TLO_HEADER)).toBe(oczekiwane);
  });

  it('plik, którego nie da się rozpakować, wychodzi jak dotąd, bez nagłówka', async () => {
    const response = await logoRoute(req('biuro/logo'));
    expect(response.status).toBe(200);
    expect(response.headers.get(LOGO_CIEMNE_TLO_HEADER)).toBeNull();
  });
});

describe('kontrakt biura', () => {
  it('plik strony nie ma importów (czyta go Metro), a telefon go reeksportuje', () => {
    const zrodlo = readFileSync('lib/api/mobile/kontrakt-biuro.ts', 'utf8');
    expect(zrodlo).not.toMatch(/^\s*import\s/m);
    expect(zrodlo).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
    expect(readFileSync('mobile/src/lib/api/kontrakt-biuro.ts', 'utf8')).toContain("export * from '../../../../lib/api/mobile/kontrakt-biuro';");
  });
});
