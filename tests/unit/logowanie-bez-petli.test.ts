import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Bramka zaraz po logowaniu: wybór firmy bez przekierowania na ten sam adres
 * i `/biuro` dla pracownika biura z trwającą sesją. Prawdziwe są `updateSession`
 * i `celPoLogowaniu`; atrapą jest klient Supabase i flaga.
 */

const USER = 'u-1';
const FIRMA_A = '11111111-1111-4111-8111-111111111111';
const FIRMA_B = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({
  zalogowany: true,
  odswiezona: false,
  ostatnia: null as string | null,
  aal: 'aal1',
  czynniki: [] as object[],
  flaga: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
}));

vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: h.flaga }));
vi.mock('@/lib/feature-flags/maintenance', async (oryginal) => ({
  ...(await oryginal<typeof import('@/lib/feature-flags/maintenance')>()),
  isMaintenanceMode: async () => false,
}));
vi.mock('@supabase/ssr', () => ({
  createServerClient: (_url: string, _key: string, opcje: {
    cookies: { setAll: (c: { name: string; value: string; options: object }[], n: Record<string, string>) => void };
  }) => ({
    rpc: h.rpc,
    from: h.from,
    auth: {
      getClaims: async (token?: string) => {
        if (!token && h.odswiezona) {
          opcje.cookies.setAll([{ name: 'sesja', value: 'nowa', options: { path: '/' } }], { 'Cache-Control': 'private, no-store' });
        }
        return { data: h.zalogowany ? { claims: { sub: USER, aal: h.aal } } : null, error: null };
      },
      getSession: async () => ({ data: { session: { access_token: 't', user: { id: USER } } }, error: null }),
      getUser: async () => ({ data: { user: { id: USER, factors: h.czynniki } }, error: null }),
    },
  }),
}));

const { updateSession } = await import('@/lib/supabase/middleware');

function zadanie(sciezka: string, cookie = '', init: { method?: string } = {}) {
  return new NextRequest(`https://app.example.test${sciezka}`, { ...init, headers: cookie ? { cookie } : {} });
}
const cel = (o: Response) => o.headers.get('location')?.replace('https://app.example.test', '') ?? null;
/** Ciasteczka, które po bramce czyta strona (`cookies()`). */
const ciasteczkaStrony = (o: Response) => o.headers.get('x-middleware-request-cookie') ?? '';

beforeEach(() => {
  h.zalogowany = true;
  h.odswiezona = false;
  h.ostatnia = null;
  h.aal = 'aal1';
  h.czynniki = [];
  h.flaga.mockReset().mockImplementation(async (flaga: string) => flaga === 'biuroEnabled');
  h.rpc.mockReset().mockResolvedValue({ data: [], error: null });
  h.from.mockReset().mockImplementation((tabela: string) => {
    const q = {
      select: () => q, eq: () => q, order: () => q,
      limit: async () => ({ data: tabela === 'memberships' ? [{ organization_id: FIRMA_A }, { organization_id: FIRMA_B }] : [], error: null }),
      maybeSingle: async () => ({ data: { last_active_tenant_id: h.ostatnia }, error: null }),
    };
    return q;
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('wejście bez ciasteczka firmy', () => {
  it.each(['GET', 'POST'])('%s: strona dostaje wybraną firmę w tym samym żądaniu, bez przekierowania', async (method) => {
    const odpowiedz = await updateSession(zadanie('/dashboard?x=1', 'theme=dark', { method }));
    expect(cel(odpowiedz)).toBeNull();
    expect(odpowiedz.headers.get('x-middleware-next')).toBe('1');
    expect(ciasteczkaStrony(odpowiedz)).toContain(`ksef.active_org=${FIRMA_A}`);
    expect(ciasteczkaStrony(odpowiedz)).toContain('theme=dark');
    const zapis = odpowiedz.headers.getSetCookie().find((c) => c.startsWith('ksef.active_org='))!;
    expect(zapis).toContain(FIRMA_A);
    expect(zapis).toMatch(/HttpOnly/i);
    expect(zapis).toMatch(/SameSite=lax/i);
    expect(zapis).toContain('Max-Age=2592000');
    expect(odpowiedz.headers.get('cache-control')).toBe('private, no-store');
  });

  it('pobranie strony, które nie zapamiętuje ciasteczek, kończy się po jednym żądaniu', async () => {
    let adres: string | null = '/biuro';
    let zadan = 0;
    while (adres && zadan < 20) {
      zadan += 1;
      adres = cel(await updateSession(zadanie(adres)));
    }
    expect(zadan).toBe(1);
    expect(h.from.mock.calls.map(([tabela]) => tabela)).toEqual(['memberships', 'users']);
  });

  it('wygrywa ostatnio używana firma, a wartość, która nie jest UUID, jest zastąpiona', async () => {
    h.ostatnia = FIRMA_B;
    const odpowiedz = await updateSession(zadanie('/invoices', 'ksef.active_org=zepsute'));
    expect(ciasteczkaStrony(odpowiedz)).toContain(`ksef.active_org=${FIRMA_B}`);
    expect(ciasteczkaStrony(odpowiedz)).not.toContain('zepsute');
  });

  it('odświeżona sesja i zakaz cache jadą razem z wyborem firmy', async () => {
    h.odswiezona = true;
    const odpowiedz = await updateSession(zadanie('/dashboard'));
    expect(ciasteczkaStrony(odpowiedz)).toContain('sesja=nowa');
    expect(odpowiedz.headers.getSetCookie().some((c) => c.startsWith('sesja=nowa'))).toBe(true);
    expect(odpowiedz.headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('konto z włączonym 2FA: ciasteczko firmy nie omija kodu', () => {
  beforeEach(() => {
    h.czynniki = [{ id: 'f-1', factor_type: 'totp', status: 'verified' }];
  });

  it.each([['brak ciasteczka', ''], ['zepsute ciasteczko', 'ksef.active_org=zepsute']])('przed kodem, %s: ekran kodu, bez wyboru firmy', async (_opis, cookie) => {
    for (const method of ['GET', 'POST']) {
      const odpowiedz = await updateSession(zadanie('/dashboard', cookie, { method }));
      expect(odpowiedz.status).toBe(307);
      expect(cel(odpowiedz)).toBe('/login/two-factor?redirect=%2Fdashboard');
      expect(odpowiedz.headers.get('x-middleware-next')).toBeNull();
      expect(odpowiedz.headers.getSetCookie()).toEqual([]);
    }
    expect(h.from).not.toHaveBeenCalled();
  });

  it('po kodzie strona dostaje firmę od razu', async () => {
    h.aal = 'aal2';
    const odpowiedz = await updateSession(zadanie('/dashboard'));
    expect(odpowiedz.headers.get('x-middleware-next')).toBe('1');
    expect(ciasteczkaStrony(odpowiedz)).toContain(`ksef.active_org=${FIRMA_A}`);
  });
});

describe('trwająca sesja na stronie głównej i na logowaniu', () => {
  const WEJSCIA = ['/', '/login', '/register', '/login?redirect=%2Fdashboard', '/login?redirect=%2Flogin'];
  const wejdz = async (sciezka: string) => cel(await updateSession(zadanie(sciezka)));

  it.each(WEJSCIA)('%s: pracownik biura trafia do /biuro', async (sciezka) => {
    h.rpc.mockResolvedValue({ data: ['biuro-1'], error: null });
    expect(await wejdz(sciezka)).toBe('/biuro');
  });

  it.each(WEJSCIA)('%s: właściciel firmy trafia na pulpit', async (sciezka) => {
    expect(await wejdz(sciezka)).toBe('/dashboard');
  });

  it.each(WEJSCIA)('%s: błąd sprawdzenia biura to pulpit', async (sciezka) => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'awaria' } });
    expect(await wejdz(sciezka)).toBe('/dashboard');
    h.flaga.mockRejectedValue(new Error('awaria flagi'));
    expect(await wejdz(sciezka)).toBe('/dashboard');
  });

  it('brak odpowiedzi o biurze to pulpit po 2 sekundach', async () => {
    vi.useFakeTimers();
    h.rpc.mockReturnValue(new Promise(() => {}));
    const wejscie = wejdz('/login');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await wejscie).toBe('/dashboard');
  });

  it('wyłączona flaga: bez pytania o biuro', async () => {
    h.flaga.mockResolvedValue(false);
    expect(await wejdz('/')).toBe('/dashboard');
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('strona wskazana w adresie wygrywa, bez pytania o biuro', async () => {
    h.rpc.mockResolvedValue({ data: ['biuro-1'], error: null });
    expect(await wejdz('/login?redirect=%2Finvoices%3Fstrona%3D2')).toBe('/invoices?strona=2');
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('ścieżka z podwójnym ukośnikiem nie wyprowadza poza aplikację', async () => {
    const odpowiedz = await updateSession(zadanie('/login?redirect=%2Fa%2F..%2F%2Fobcy.example.test%2Fx'));
    expect(new URL(odpowiedz.headers.get('location')!).origin).toBe('https://app.example.test');
  });

  it('gość dostaje stronę bez pytania o biuro', async () => {
    h.zalogowany = false;
    expect(await wejdz('/')).toBeNull();
    expect(await wejdz('/login')).toBeNull();
    expect(h.flaga).not.toHaveBeenCalled();
  });
});

// Z-154: adres z powiadomienia niesie firmę i cel w parametrach, a z maila o terminie miesiąc.
describe('cel z powiadomienia zostaje po zalogowaniu i po kodzie', () => {
  const ADRESY = [
    `/otworz-firme?firma=${FIRMA_A}&cel=${encodeURIComponent('/reports/ten-miesiac?month=11&year=2026')}`,
    '/reports/ten-miesiac?month=11&year=2026',
  ];
  it.each(ADRESY)('%s: gość idzie na logowanie, a po nim dokładnie tam', async (adres) => {
    h.zalogowany = false;
    const logowanie = cel(await updateSession(zadanie(adres)))!;
    expect(logowanie).toBe(`/login?${new URLSearchParams({ redirect: adres })}`);
    h.zalogowany = true;
    expect(cel(await updateSession(zadanie(logowanie)))).toBe(adres);
  });

  it.each(ADRESY)('%s: bez drugiego kroku idzie na ekran kodu z tym samym celem', async (adres) => {
    h.czynniki = [{ id: 'f-1', factor_type: 'totp', status: 'verified' }];
    expect(cel(await updateSession(zadanie(adres)))).toBe(`/login/two-factor?${new URLSearchParams({ redirect: adres })}`);
  });
});
