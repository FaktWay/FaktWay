import type { ReactNode } from 'react';
import { prerenderToNodeStream } from 'react-dom/static';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Z-056: pracownik biura, który nie należy do żadnej firmy, trafia do `/biuro`.
 *
 * `wejdz` idzie jak przeglądarka: proxy, potem ramka panelu i strona, z tym, co
 * proxy podało dalej (ciasteczka i nagłówki żądania), aż do strony albo błędu.
 * Prawdziwe są `updateSession`, ramka, menu konta, strony i sprawdzenie biura.
 * Atrapą jest klient Supabase, flaga i komponenty bez związku z firmą.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const FIRMA = '22222222-2222-4222-8222-222222222222';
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
    return Promise.resolve({ data: jeden ? null : [], error: null });
  };
  return {
    rpc: (nazwa: string) => {
      h.zapytania.push(nazwa);
      if (nazwa !== 'moje_biura') return Promise.resolve({ data: [], error: null });
      return Promise.resolve(h.biura()).then((o) => o ?? new Promise(() => {}));
    },
    from: (tabela: string) => {
      const filtry: [string, unknown][] = [];
      const q = {
        select: () => q, eq: (k: string, v: unknown) => { filtry.push([k, v]); return q; }, order: () => q, limit: () => q,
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
vi.mock('next/navigation', () => ({
  usePathname: () => '/biuro',
  useRouter: () => ({ prefetch: () => {}, push: () => {}, refresh: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
  redirect: (to: string) => { throw new Error(`redirect:${to}`); },
  notFound: () => { throw new Error('NOT_FOUND'); },
}));
vi.mock('next/server', async (original) => ({ ...(await original<typeof import('next/server')>()), after: h.after }));

vi.mock('@/components/dashboard/app-header', () => ({ AppHeader: ({ profile }: { profile: ReactNode }) => <header>{profile}</header> }));
vi.mock('@/components/dashboard/profile-menu', () => ({
  ProfileMenu: ({ company, memberships }: { company: string | null; memberships: unknown[] }) => (
    <span data-menu={`${company ?? 'bez firmy'}/${memberships.length}`} />
  ),
}));
vi.mock('@/components/analytics/analytics-identify', () => ({
  AnalyticsIdentify: (props: object) => { h.tozsamosc(props); return null; },
}));
vi.mock('@/components/support/support-widget', () => ({ SupportWidget: () => null }));
vi.mock('@/components/dashboard/dashboard-route-flags', () => ({ DashboardRouteFlags: () => null }));
vi.mock('@/components/dashboard/app-sidebar', () => ({ AppSidebar: () => null }));
vi.mock('@/components/dashboard/bottom-nav', () => ({ BottomNav: () => null }));
vi.mock('@/components/dashboard/footer', () => ({ Footer: () => null }));
vi.mock('@/components/dashboard/prefetch-dashboard-routes', () => ({ PrefetchDashboardRoutes: () => null }));
vi.mock('@/components/dashboard/shell-scroll-memory', () => ({ ShellScrollMemory: () => null }));
vi.mock('@/components/dashboard/welcome-modal', () => ({ WelcomeModal: () => null }));
vi.mock('@/components/dashboard/odczyt-zdjecia-baner', () => ({ OdczytZdjeciaBaner: () => null }));
vi.mock('@/components/auth/idle-watcher', () => ({ IdleWatcher: () => null }));
vi.mock('@/components/auth/passkey-enroll-offer-gate', () => ({ PasskeyEnrollOfferGate: () => null }));
vi.mock('@/components/pwa/install-prompt-lazy', () => ({ InstallPrompt: () => null }));
vi.mock('@/app/(dashboard)/_components/ksef-health-banner', () => ({ KsefHealthBanner: () => null }));
vi.mock('@/components/ui/portal-container', async (original) => ({
  ...(await original<typeof import('@/components/ui/portal-container')>()),
  PortalContainerProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/ui/sidebar', async (original) => ({
  ...(await original<typeof import('@/components/ui/sidebar')>()),
  SidebarInset: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SidebarProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: () => null }));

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
    headers: { ...naglowki, ...(firma ? { cookie: `ksef.active_org=${firma}` } : {}) },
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

async function wejdz(start: string, firma?: string): Promise<{ droga: string[]; html: string }> {
  const droga = [start];
  while (droga.length < 6) {
    const adres = droga.at(-1)!;
    const odpowiedz = await proxy(adres, firma);
    const dalej = odpowiedz.headers.get('location');
    if (dalej) {
      droga.push(new URL(dalej).pathname);
      continue;
    }
    expect(odpowiedz.status).toBe(200);
    przekaz(odpowiedz);
    try {
      if (adres === '/onboarding') {
        // Poza ramką panelu; przekierowania są w samej stronie, nie w jej dzieciach.
        pamiecZadania.clear();
        expect(await OnboardingPage(bezParametrow)).toBeTruthy();
        return { droga, html: '' };
      }
      return { droga, html: await wyrenderuj(STRONY[adres]!()) };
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
    expect(droga).toEqual([start, '/biuro']);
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

it('adres podany przez przeglądarkę w nagłówku nie zatrzymuje nikogo poza panelem', async () => {
  przekaz(await proxy('/invoices/new', USUNIETA, { 'x-faktway-sciezka': '/biuro' }));
  await expect(wyrenderuj(STRONY['/invoices/new']!())).rejects.toThrow('redirect:/biuro');
});

it('przejście w przeglądarce na stronę firmy (sama strona, bez ramki) prowadzi do /biuro', async () => {
  h.ciasteczka = new Map([['ksef.active_org', USUNIETA]]);
  pamiecZadania.clear();
  await expect(getPageContext()).rejects.toThrow('redirect:/biuro');
  h.ciasteczka = new Map();
  pamiecZadania.clear();
  await expect(getPageContext()).rejects.toThrow('redirect:/biuro');
});

it('ktoś z firmą i cudzym ciasteczkiem trafia na /onboarding jak dotąd, także pracownik biura', async () => {
  h.czlonkostwa = () => ({ data: [czlonkostwo], error: null });
  expect((await wejdz('/dashboard', USUNIETA)).droga).toEqual(['/dashboard', '/onboarding']);
});

describe('proxy i ramka tak samo rozumieją „nie ma żadnej firmy”', () => {
  it.each(CIASTECZKA)('zaproszenie albo odebrany dostęp to nie firma, %s: /biuro bez pętli', async (_opis, firma) => {
    h.czlonkostwa = () => ({ data: [{ ...czlonkostwo, status: 'invited' }, { ...czlonkostwo, status: 'revoked' }], error: null });
    expect((await wejdz('/dashboard', firma)).droga).toEqual(['/dashboard', '/biuro']);
    expect((await wejdz('/biuro', firma)).droga).toEqual(['/biuro']);
  });

  it.each(CIASTECZKA)('aktywne członkostwo bez danych firmy, %s: /onboarding jak dotąd, bez pętli', async (_opis, firma) => {
    h.czlonkostwa = () => ({ data: [{ ...czlonkostwo, tenants: null }], error: null });
    expect((await wejdz('/dashboard', firma)).droga).toEqual(['/dashboard', '/onboarding']);
    expect((await wejdz('/biuro', firma)).droga).toEqual(['/biuro', '/onboarding']);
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
  beforeEach(() => { h.czlonkostwa = () => ({ data: [czlonkostwo], error: null }); });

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
    ['pracownik biura', true, ['biuro-1'], ['biura', 'memberships', 'moje_biura']],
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
