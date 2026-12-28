import type { ReactNode } from 'react';
import { prerenderToNodeStream } from 'react-dom/static';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Z-056: pracownik biura, który nie należy do żadnej firmy, trafia do `/biuro`.
 *
 * `wejdz` idzie jak przeglądarka: proxy, potem ramka panelu i strona, z tym, co
 * proxy podało dalej (ciasteczka i nagłówki żądania), aż do strony albo błędu.
 * Prawdziwe są `updateSession`, ramka ze wszystkimi składnikami, strony
 * i sprawdzenie biura. Atrapą jest klient Supabase, flaga, stan KSeF z Redisa
 * i pomiary (sprawdzamy, co dostają).
 */

const USER = '11111111-1111-4111-8111-111111111111';
const FIRMA = '22222222-2222-4222-8222-222222222222';
const FIRMA_B = '44444444-4444-4444-8444-444444444444';
const USUNIETA = '33333333-3333-4333-8333-333333333333';
const PUSTY_PANEL = 'Biuro nie ma jeszcze klientów';

type Odpowiedz = { data: unknown; error: { code?: string; message: string } | null };

const h = vi.hoisted(() => ({
  flaga: true,
  aal: 'aal1',
  czynniki: [] as object[],
  /** Odpowiedzi bazy; `null` to brak odpowiedzi. */
  czlonkostwa: (() => ({ data: [], error: null })) as () => unknown,
  biura: (() => ({ data: ['biuro-1'], error: null })) as () => unknown,
  zapytania: [] as string[],
  ciasteczka: new Map<string, string>(),
  naglowki: new Headers(),
  /** Ostatnio używana firma z profilu. */
  ostatnia: null as string | null,
  after: vi.fn(),
  tozsamosc: vi.fn(),
}));

const klient = vi.hoisted(() => {
  /** Filtry `eq` działają na kolumnach, które wiersz ma. */
  const odczyt = (tabela: string, filtry: [string, unknown][], jeden = false) => {
    h.zapytania.push(tabela);
    if (tabela === 'memberships') return Promise.resolve(h.czlonkostwa()).then((o) => {
      if (!o) return new Promise(() => {});
      const { data, error } = o as { data: Record<string, unknown>[] | null; error: unknown };
      return { error, data: data?.filter((w) => filtry.every(([k, v]) => !(k in w) || w[k] === v)) ?? null };
    });
    if (tabela === 'biura') return Promise.resolve({ data: [{ nazwa: 'Biuro Testowe' }], error: null });
    if (tabela === 'users') return Promise.resolve({ data: { last_active_tenant_id: h.ostatnia }, error: null });
    return Promise.resolve({ data: jeden ? null : [], error: null });
  };
  return {
    rpc: (nazwa: string) => {
      h.zapytania.push(nazwa);
      // Funkcja z 00257 oddaje liczbę, a nie listę: biuro bez klientów to 0.
      if (nazwa === 'biuro_klienci_bez_dostepu') return Promise.resolve({ data: 0, error: null });
      if (nazwa !== 'moje_biura') return Promise.resolve({ data: [], error: null });
      return Promise.resolve(h.biura()).then((o) => o ?? new Promise(() => {}));
    },
    from: (tabela: string) => {
      const filtry: [string, unknown][] = [];
      const q = {
        select: () => q, in: () => q, eq: (k: string, v: unknown) => { filtry.push([k, v]); return q; }, order: () => q, limit: () => q,
        maybeSingle: () => odczyt(tabela, filtry, true),
        then: (ok: (v: unknown) => unknown, zle: (e: unknown) => unknown) => odczyt(tabela, filtry).then(ok, zle),
      };
      return q;
    },
    auth: {
      getClaims: async () => ({ data: { claims: { sub: '11111111-1111-4111-8111-111111111111', aal: h.aal } }, error: null }),
      getSession: async () => ({ data: { session: { access_token: 't', user: { id: '11111111-1111-4111-8111-111111111111' } } }, error: null }),
      getUser: async () => ({
        data: { user: { id: '11111111-1111-4111-8111-111111111111', email: 'a@example.test', factors: h.czynniki, app_metadata: {}, user_metadata: {} } },
        error: null,
      }),
    },
  };
});

vi.mock('react', async (original) => {
  const real = await original<typeof import('react')>();
  return {
    ...real,
    // Pamięć jednego żądania dla funkcji o prostych argumentach.
    cache: <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
      const klucz = JSON.stringify(args);
      const pamiec = (pamiecZadania.get(fn) ?? new Map<string, unknown>()) as Map<string, R>;
      pamiecZadania.set(fn, pamiec);
      if (!pamiec.has(klucz)) pamiec.set(klucz, fn(...args));
      return pamiec.get(klucz)!;
    },
  };
});
const pamiecZadania = vi.hoisted(() => new Map<unknown, unknown>());

vi.mock('@supabase/ssr', () => ({ createServerClient: () => klient }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient, createAdminClient: () => klient }));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async (flaga: string) => flaga === 'biuroEnabled' && h.flaga,
}));
vi.mock('@/lib/feature-flags/maintenance', async (original) => ({
  ...(await original<typeof import('@/lib/feature-flags/maintenance')>()),
  isMaintenanceMode: async () => false,
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (h.ciasteczka.has(name) ? { name, value: h.ciasteczka.get(name)! } : undefined),
    getAll: () => [...h.ciasteczka].map(([name, value]) => ({ name, value })),
    has: (name: string) => h.ciasteczka.has(name),
  }),
  headers: async () => h.naglowki,
}));
// Paczka miesiąca (Z-181) pyta o swój stan zaraz po wejściu; sprawdza ją `biuro-paczka-ekran.test.tsx`.
vi.mock('@/app/actions/biuro-paczka', () => ({ stanPaczkiAction: async () => ({ success: true, stan: { trwa: null, blad: null, gotowe: [] } }) }));
vi.mock('next/navigation', () => ({
  usePathname: () => (h.naglowki.get('x-faktway-sciezka') ?? '/').split('?')[0],
  useRouter: () => ({ prefetch: () => {}, push: () => {}, refresh: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
  redirect: (to: string) => { throw new Error(`redirect:${to}`); },
  notFound: () => { throw new Error('NOT_FOUND'); },
}));
vi.mock('next/server', async (original) => ({ ...(await original<typeof import('next/server')>()), after: h.after }));

// Ramka i jej składniki są prawdziwe; menu konta dostaje obok znacznik z danymi, bo zamknięte nic nie pokazuje.
vi.mock('@/components/dashboard/profile-menu', async (original) => {
  const { ProfileMenu } = await original<typeof import('@/components/dashboard/profile-menu')>();
  return {
    ProfileMenu: (props: Parameters<typeof ProfileMenu>[0]) => (
      <><span data-menu={`${props.company ?? 'bez firmy'}/${props.memberships.length}`} /><ProfileMenu {...props} /></>
    ),
  };
});
vi.mock('@/components/analytics/analytics-identify', () => ({
  AnalyticsIdentify: (props: object) => { h.tozsamosc(props); return null; },
}));
// Stan KSeF leży w Redisie, nie w bazie.
vi.mock('@/lib/ksef/health-status', async (original) => ({
  ...(await original<typeof import('@/lib/ksef/health-status')>()),
  getKsefHealthSnapshot: async () => null,
}));

const { updateSession } = await import('@/lib/supabase/middleware');
const { default: DashboardLayout } = await import('@/app/(dashboard)/layout');
const { default: BiuroLayout } = await import('@/app/(dashboard)/biuro/layout');
const { default: Dzis } = await import('@/app/(dashboard)/biuro/page');
const { default: Klienci } = await import('@/app/(dashboard)/biuro/klienci/page');
const { default: Statystyki } = await import('@/app/(dashboard)/biuro/statystyki/page');
const { default: OnboardingPage } = await import('@/app/onboarding/page');
const { getPageContext } = await import('@/lib/supabase/page-context');

/** Strona, która potrzebuje firmy, jak Pulpit. */
async function StronaFirmy() {
  const { tenantId } = await getPageContext();
  return <p>firma {tenantId}</p>;
}
const bezParametrow = { searchParams: Promise.resolve({}) };
const STRONY: Record<string, () => ReactNode> = {
  '/dashboard': () => <StronaFirmy />,
  // Ta strona sama nie pyta o firmę.
  '/invoices/new': () => <p>wybór rodzaju faktury</p>,
  '/biuro': () => <BiuroLayout><Dzis {...bezParametrow} /></BiuroLayout>,
  '/biuro/klienci': () => <BiuroLayout><Klienci {...bezParametrow} /></BiuroLayout>,
  '/biuro/statystyki': () => <BiuroLayout><Statystyki {...bezParametrow} /></BiuroLayout>,
};

/** Renderuje jak jedno żądanie; błąd albo przekierowanie z dowolnej głębokości rzuca. */
async function wyrenderuj(strona: ReactNode): Promise<string> {
  pamiecZadania.clear();
  const bledy: unknown[] = [];
  const wynik = await prerenderToNodeStream(<DashboardLayout>{strona}</DashboardLayout>, { onError: (e) => void bledy.push(e) })
    .then(async ({ prelude }) => {
      let html = '';
      for await (const kawalek of prelude) html += String(kawalek);
      return html;
    }, () => '');
  if (bledy.length > 0) throw bledy[0];
  return wynik;
}

function proxy(sciezka: string, firma?: string, naglowki: Record<string, string> = {}): Promise<Response> {
  return updateSession(new NextRequest(`https://app.example.test${sciezka}`, {
    headers: { accept: 'text/html,*/*', ...naglowki, ...(firma ? { cookie: `ksef.active_org=${firma}` } : {}) },
  }));
}

/** To, co po proxy widzi strona: nagłówki i ciasteczka żądania. */
function przekaz(odpowiedz: Response): void {
  h.naglowki = new Headers();
  for (const nazwa of (odpowiedz.headers.get('x-middleware-override-headers') ?? '').split(',').filter(Boolean)) {
    h.naglowki.set(nazwa, odpowiedz.headers.get(`x-middleware-request-${nazwa}`) ?? '');
  }
  h.ciasteczka = new Map((h.naglowki.get('cookie') ?? '').split('; ').filter(Boolean)
    .map((c) => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)]));
}

/** `firma` to ciasteczko przeglądarki: po drodze zapamiętuje to, które ustawi proxy. */
async function wejdz(start: string, firma?: string): Promise<{ droga: string[]; html: string }> {
  const droga = [start];
  while (droga.length < 6) {
    const adres = droga.at(-1)!;
    const odpowiedz = await proxy(adres, firma);
    firma = odpowiedz.headers.getSetCookie().map((c) => c.match(/^ksef\.active_org=([^;]+)/u)?.[1]).find(Boolean) ?? firma;
    const dalej = odpowiedz.headers.get('location');
    if (dalej) {
      const { pathname, search } = new URL(dalej);
      droga.push(pathname + search);
      continue;
    }
    expect(odpowiedz.status).toBe(200);
    expect(adres).not.toContain('/wybor-firmy');
    przekaz(odpowiedz);
    try {
      if (adres === '/onboarding') {
        // Poza ramką panelu; przekierowania są w samej stronie, nie w jej dzieciach.
        pamiecZadania.clear();
        expect(await OnboardingPage(bezParametrow)).toBeTruthy();
        return { droga, html: '' };
      }
      return { droga, html: await wyrenderuj(STRONY[adres.split('?')[0]!]!()) };
    } catch (e) {
      const cel = (e as Error).message.match(/^redirect:(.*)$/u)?.[1];
      if (!cel) throw e;
      droga.push(cel);
    }
  }
  throw new Error(`pętla przekierowań: ${droga.join(' → ')}`);
}

const CIASTECZKA = [['bez ciasteczka firmy', undefined], ['z nieaktualnym ciasteczkiem', USUNIETA], ['z zepsutym ciasteczkiem', 'zepsute']] as const;
const czlonkostwo = { organization_id: FIRMA, role: 'owner', status: 'active', joined_at: '2026-10-01', tenants: { name: 'Alfa', nip: '1234567890', ksef_verified_at: null, ksef_verified_environment: null } };
const blad = (): Odpowiedz => ({ data: null, error: { code: '57014', message: 'baza nie odpowiada' } });

beforeEach(() => {
  h.flaga = true;
  h.aal = 'aal1';
  h.ostatnia = null;
  h.czynniki = [];
  h.czlonkostwa = () => ({ data: [], error: null });
  h.biura = () => ({ data: ['biuro-1'], error: null });
  h.zapytania = [];
  h.after.mockReset();
  h.tozsamosc.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(CIASTECZKA)('pracownik biura bez żadnej firmy, %s', (_opis, firma) => {
  it.each(['/dashboard', '/invoices/new'])('%s prowadzi do /biuro z pustą listą klientów', async (start) => {
    const { droga, html } = await wejdz(start, firma);
    expect(droga.filter((a) => !a.startsWith('/wybor-firmy'))).toEqual([start, '/biuro']);
    expect(html).toContain(PUSTY_PANEL);
    expect(html).toContain('data-menu="bez firmy/0"');
  });

  it.each(['/biuro', '/biuro/klienci', '/biuro/statystyki', '/onboarding'])('%s zostaje na miejscu', async (start) => {
    expect((await wejdz(start, firma)).droga).toEqual([start]);
  });

  it('nieistniejąca firma z ciasteczka nie trafia do pomiarów ani do harmonogramu skrzynki', async () => {
    await wejdz('/biuro', firma);
    expect(h.after).not.toHaveBeenCalled();
    expect(h.tozsamosc).not.toHaveBeenCalled();
  });

  it('przy wyłączonej fladze trafia na /onboarding, bez pytania o biuro', async () => {
    h.flaga = false;
    expect((await wejdz('/dashboard', firma)).droga).toEqual(['/dashboard', '/onboarding']);
    expect((await wejdz('/biuro', firma)).droga).toEqual(['/biuro', '/onboarding']);
    expect(h.zapytania).not.toContain('moje_biura');
  });

  it('osoba bez biura i bez firmy trafia na /onboarding', async () => {
    h.biura = () => ({ data: [], error: null });
    expect((await wejdz('/dashboard', firma)).droga).toEqual(['/dashboard', '/onboarding']);
    expect((await wejdz('/biuro', firma)).droga).toEqual(['/biuro', '/onboarding']);
  });
});

it('bez adresu od proxy ramka odsyła do /biuro, zamiast pokazać stronę bez firmy', async () => {
  przekaz(await proxy('/invoices/new', USUNIETA));
  h.naglowki.delete('x-faktway-sciezka');
  await expect(wyrenderuj(STRONY['/invoices/new']!())).rejects.toThrow('redirect:/wybor-firmy?dalej=%2Fbiuro');
});

it('adres podany przez przeglądarkę w nagłówku nie zatrzymuje nikogo poza panelem', async () => {
  przekaz(await proxy('/invoices/new', USUNIETA, { 'x-faktway-sciezka': '/biuro' }));
  await expect(wyrenderuj(STRONY['/invoices/new']!())).rejects.toThrow('redirect:/wybor-firmy?dalej=%2Fbiuro');
});

it('przejście w przeglądarce na stronę firmy (sama strona, bez ramki) prowadzi do /biuro', async () => {
  h.ciasteczka = new Map([['ksef.active_org', USUNIETA]]);
  pamiecZadania.clear();
  await expect(getPageContext()).rejects.toThrow('redirect:/wybor-firmy?dalej=%2Fbiuro');
  h.ciasteczka = new Map();
  pamiecZadania.clear();
  await expect(getPageContext()).rejects.toThrow('redirect:/wybor-firmy?dalej=%2Fbiuro');
});

describe('odebrany dostęp do ostatniej firmy, a są inne', () => {
  const INNE = [czlonkostwo, { ...czlonkostwo, organization_id: FIRMA_B, tenants: { ...czlonkostwo.tenants, name: 'Beta' } }];
  const przez = (adres: string) => [adres, `/wybor-firmy?dalej=${encodeURIComponent(adres)}`, adres];
  beforeEach(() => {
    h.czlonkostwa = () => ({ data: INNE, error: null });
    h.ostatnia = FIRMA_B;
  });

  describe.each([['pracownik biura', ['biuro-1']], ['osoba bez biura', []]])('%s', (_opis, biura) => {
    it.each(['/dashboard', '/invoices/new'])('%s: ta sama strona w ostatnio używanej firmie, nie zakładanie nowej', async (start) => {
      h.biura = () => ({ data: biura, error: null });
      const { droga, html } = await wejdz(start, USUNIETA);
      expect(droga).toEqual(przez(start));
      expect(html).toContain('data-menu="Beta/2"');
      expect(h.tozsamosc).toHaveBeenLastCalledWith({ userId: USER, tenantId: FIRMA_B });
    });
  });

  it.each(['/biuro', '/biuro/klienci'])('pracownik biura z %s wraca do panelu', async (start) => {
    expect((await wejdz(start, USUNIETA)).droga).toEqual(przez(start));
  });

  it('zostaje ta sama firma, którą dałby brak ciasteczka', async () => {
    const { html } = await wejdz('/dashboard');
    expect(html).toContain('data-menu="Beta/2"');
  });

  it('przejście w przeglądarce (sama strona, bez ramki) też prowadzi do wyboru firmy', async () => {
    przekaz(await proxy('/dashboard', USUNIETA));
    pamiecZadania.clear();
    await expect(getPageContext()).rejects.toThrow('redirect:/wybor-firmy?dalej=%2Fdashboard');
  });

  it.each([
    ['obca domena', 'https://obca.example.test/x'], ['podwójny ukośnik', '//obca.example.test'],
    ['ten sam adres', '/wybor-firmy'], ['brak adresu', ''],
  ])('dalej, %s: pulpit w aplikacji', async (_opis, dalej) => {
    const cel = new URL((await proxy(`/wybor-firmy?dalej=${encodeURIComponent(dalej)}`, USUNIETA)).headers.get('location')!);
    expect(cel.origin + cel.pathname).toBe('https://app.example.test/dashboard');
  });

  it('wraca z parametrami adresu', async () => {
    expect((await wejdz('/biuro?miesiac=2026-10', USUNIETA)).droga).toEqual(przez('/biuro?miesiac=2026-10'));
  });

  it('firma z ciasteczka, która dalej jest na liście, zostaje', async () => {
    const odpowiedz = await proxy('/wybor-firmy?dalej=%2Fdashboard', FIRMA);
    expect(odpowiedz.headers.getSetCookie().join()).toContain(`ksef.active_org=${FIRMA}`);
  });

  it('pobranie strony przez Nexta (bez text/html) dostaje zwykły tekst, więc przeglądarka wczyta stronę od nowa', async () => {
    const odpowiedz = await proxy('/wybor-firmy?dalej=%2Fdashboard', USUNIETA, { accept: '*/*' });
    expect([odpowiedz.status, odpowiedz.headers.get('location')]).toEqual([200, null]);
    expect(odpowiedz.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(odpowiedz.headers.get('cache-control')).toBe('private, no-store');
    expect(odpowiedz.headers.getSetCookie()).toEqual([]);
    expect(h.zapytania).toEqual([]);
  });

  it('przed kodem 2FA nie wybiera firmy', async () => {
    h.czynniki = [{ id: 'f-1', factor_type: 'totp', status: 'verified' }];
    const odpowiedz = await proxy('/wybor-firmy?dalej=%2Fdashboard', USUNIETA);
    expect(new URL(odpowiedz.headers.get('location')!).pathname).toBe('/login/two-factor');
    expect(odpowiedz.headers.getSetCookie()).toEqual([]);
    expect(h.zapytania).toEqual([]);
  });

  it('wybór firmy: zakaz cache, a błąd odczytu to 503', async () => {
    const wybor = await proxy('/wybor-firmy?dalej=%2Fdashboard', USUNIETA);
    expect(wybor.headers.get('cache-control')).toBe('private, no-store');
    h.czlonkostwa = blad;
    const zle = await proxy('/wybor-firmy?dalej=%2Fdashboard', USUNIETA);
    expect([zle.status, zle.headers.get('location')]).toEqual([503, null]);
  });
});

describe('proxy i ramka tak samo rozumieją „nie ma żadnej firmy”', () => {
  it.each(CIASTECZKA)('zaproszenie albo odebrany dostęp to nie firma, %s: /biuro bez pętli', async (_opis, firma) => {
    h.czlonkostwa = () => ({ data: [{ ...czlonkostwo, status: 'invited' }, { ...czlonkostwo, status: 'revoked' }], error: null });
    expect((await wejdz('/dashboard', firma)).droga.at(-1)).toBe('/biuro');
    expect((await wejdz('/biuro', firma)).droga).toEqual(['/biuro']);
  });

  it.each(CIASTECZKA)('aktywne członkostwo bez danych firmy, %s: /onboarding jak dotąd, bez pętli', async (_opis, firma) => {
    h.czlonkostwa = () => ({ data: [{ ...czlonkostwo, tenants: null }], error: null });
    expect((await wejdz('/dashboard', firma)).droga.at(-1)).toBe('/onboarding');
    expect((await wejdz('/biuro', firma)).droga.at(-1)).toBe('/onboarding');
  });
});

describe('wejście do /biuro bez firmy przechodzi przez całą bramkę', () => {
  it.each(CIASTECZKA)('konto z 2FA przed kodem, %s: ekran kodu, bez pytania o firmę i biuro', async (_opis, firma) => {
    h.czynniki = [{ id: 'f-1', factor_type: 'totp', status: 'verified' }];
    const przed = await proxy('/biuro', firma);
    expect(new URL(przed.headers.get('location')!).pathname).toBe('/login/two-factor');
    expect(przed.headers.get('x-middleware-next')).toBeNull();
    expect(h.zapytania).toEqual([]);
    h.aal = 'aal2';
    expect((await wejdz('/biuro', firma)).droga).toEqual(['/biuro']);
  });

  it('odpowiedź bez firmy ma zakaz cache i nie zapisuje ciasteczka firmy', async () => {
    const odpowiedz = await proxy('/biuro');
    expect(odpowiedz.headers.get('x-middleware-next')).toBe('1');
    expect(odpowiedz.headers.get('cache-control')).toBe('private, no-store');
    expect(odpowiedz.headers.getSetCookie()).toEqual([]);
  });
});

describe('użytkownik z firmą płaci tyle samo zapytań', () => {
  beforeEach(() => {
    h.czlonkostwa = () => ({ data: [czlonkostwo], error: null });
    // Poza produkcją ramka pyta jeszcze o biuro demo (Z-040).
    vi.stubEnv('NEXT_PUBLIC_APP_ENV', 'production');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('proxy: wybór firmy bez ciasteczka, a z ciasteczkiem nic', async () => {
    await proxy('/dashboard');
    expect(h.zapytania).toEqual(['memberships', 'users']);
    h.zapytania = [];
    await proxy('/dashboard', FIRMA);
    expect(h.zapytania).toEqual([]);
  });

  it.each([
    ['bez flagi', false, [], ['memberships']],
    ['bez biura', true, [], ['memberships', 'moje_biura']],
    // `biuro_klienci`: firmy do „Moje firmy” w panelu (Z-070), jedno zapytanie tylko dla pracownika biura.
    ['pracownik biura', true, ['biuro-1'], ['biura', 'biuro_klienci', 'memberships', 'moje_biura']],
  ])('ramka i strona: %s', async (_opis, flaga, biura, oczekiwane) => {
    h.flaga = flaga;
    h.biura = () => ({ data: biura, error: null });
    const { droga, html } = await wejdz('/dashboard', FIRMA);
    expect(droga).toEqual(['/dashboard']);
    expect(html).toContain('data-menu="Alfa/1"');
    expect([...h.zapytania].sort()).toEqual(oczekiwane);
    expect(h.tozsamosc).toHaveBeenCalledWith({ userId: USER, tenantId: FIRMA });
    expect(h.after).toHaveBeenCalledOnce();
  });
});

describe('błąd odczytu to błąd, nie przekierowanie', () => {
  const ODCZYTY = [
    ['członkostw', () => { h.czlonkostwa = blad; }, () => { h.czlonkostwa = () => null; }],
    ['biur', () => { h.biura = blad; }, () => { h.biura = () => null; }],
  ] as const;

  it.each(ODCZYTY)('proxy, błąd odczytu %s: 503', async (_opis, zepsuj) => {
    zepsuj();
    for (const adres of ['/dashboard', '/biuro']) {
      const odpowiedz = await proxy(adres);
      expect([odpowiedz.status, odpowiedz.headers.get('location')]).toEqual([503, null]);
    }
  });

  it.each(ODCZYTY)('proxy, brak odpowiedzi w odczycie %s: 503 po terminie bramki', async (_opis, _zepsuj, zawies) => {
    vi.useFakeTimers();
    zawies();
    const wejscie = proxy('/dashboard');
    await vi.advanceTimersByTimeAsync(5_000);
    const odpowiedz = await wejscie;
    expect([odpowiedz.status, odpowiedz.headers.get('location')]).toEqual([503, null]);
  });

  // W panelu termin ma klient Supabase (`createSupabaseFetch`): po nim odczyt kończy się polem `error`.
  // Odpowiedź po terminie daje prawdziwy klient, któremu serwer nigdy nie odpowiada.
  let poTerminie: Odpowiedz;
  const PRZERWANY = () => poTerminie;
  beforeAll(async () => {
    vi.useFakeTimers();
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://atrapa.supabase.test');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'klucz-atrapa');
    vi.stubGlobal('fetch', (_adres: unknown, init?: RequestInit) => new Promise((_ok, zle) => {
      init?.signal?.addEventListener('abort', () => zle(init.signal!.reason), { once: true });
    }));
    try {
      const { createAdminClient } = await vi.importActual<typeof import('@/lib/supabase/server')>('@/lib/supabase/server');
      const odczyt = createAdminClient().from('memberships').select('role').then((o) => o as Odpowiedz);
      await vi.advanceTimersByTimeAsync(60_000);
      poTerminie = await odczyt;
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
    expect(poTerminie).toMatchObject({ data: null, error: { message: expect.any(String) } });
  });
  it.each([
    ['błąd członkostw', () => { h.czlonkostwa = blad; }],
    ['przekroczony czas członkostw', () => { h.czlonkostwa = PRZERWANY; }],
    ['błąd biur', () => { h.biura = blad; }],
    ['przekroczony czas biur', () => { h.biura = PRZERWANY; }],
  ])('panel, %s: strona błędu', async (_opis, zepsuj) => {
    zepsuj();
    for (const adres of ['/dashboard', '/biuro']) {
      przekaz(await proxy(adres, USUNIETA));
      const wynik = await wyrenderuj(STRONY[adres]!()).then(() => null, (e: Error) => e);
      expect(wynik).not.toBeNull();
      expect(wynik!.message).not.toMatch(/^(?:redirect:|NOT_FOUND)/u);
    }
  });
});
