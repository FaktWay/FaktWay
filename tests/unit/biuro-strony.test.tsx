// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-019: kto wchodzi do panelu biura i co widzi. Atrapą jest baza (flaga
 * i funkcje RPC), sesja i nawigacja; dostęp, strony i menu są prawdziwe.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  onchange: null,
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const mocks = vi.hoisted(() => ({
  flaga: true,
  biura: { data: ['biuro-1'] as unknown, error: null as { message: string } | null },
  stan: { data: [] as unknown, error: null as { message: string } | null },
  rpc: vi.fn(),
  pathname: '/biuro',
  search: '',
  push: vi.fn(),
}));

// Paczka miesiąca (Z-181) pyta o swój stan zaraz po wejściu; sprawdza ją `biuro-paczka-ekran.test.tsx`.
vi.mock('@/app/actions/biuro-paczka', () => ({ stanPaczkiAction: async () => ({ success: true, stan: { trwa: null, blad: null, gotowe: [] } }) }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(mocks.search),
  useRouter: () => ({ prefetch: () => {}, push: mocks.push, refresh: () => {}, replace: () => {} }),
}));
vi.mock('@/app/(auth)/login/actions', () => ({ signOut: async () => {} }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: vi.fn() }));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async (flaga: string) => flaga === 'biuroEnabled' && mocks.flaga,
}));
const klient = { rpc: mocks.rpc, from: () => ({ select: async () => ({ data: [{ demo: false }], error: null }) }) };
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient, createAdminClient: () => klient }));
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: async () => ({ tenantId: 'firma-a', role: 'accountant', user: { id: 'u-1', email: null }, supabase: klient }),
}));
vi.mock('@/lib/dashboard-shell-data', () => ({
  getDashboardOrgSwitcherProps: async () => ({
    memberships: [{ organizationId: 'firma-a', name: 'Alfa', nip: '1234567890', role: 'owner', isActive: true }],
    activeName: 'Alfa',
  }),
}));

const { default: Dzis } = await import('@/app/(dashboard)/biuro/page');
const { default: Klienci } = await import('@/app/(dashboard)/biuro/klienci/page');
const { default: Nastepny } = await import('@/app/(dashboard)/biuro/klient/nastepny/page');
const { default: Statystyki } = await import('@/app/(dashboard)/biuro/statystyki/page');
const { default: BiuroLayout } = await import('@/app/(dashboard)/biuro/layout');
const { ProfileMenu } = await import('@/components/dashboard/profile-menu');
const { default: DashboardProfileMenu } = await import('@/app/(dashboard)/_components/dashboard-profile-menu');

const adres = (miesiac?: string) => ({ searchParams: Promise.resolve(miesiac ? { miesiac } : {}) });
const STRONY = [
  ['/biuro', () => Dzis(adres())],
  ['/biuro/klienci', () => Klienci(adres())],
  ['/biuro/klient/nastepny', () => Nastepny(adres())],
  ['/biuro/statystyki', () => Statystyki(adres())],
  ['ramka', () => BiuroLayout({ children: null })],
] as const;

async function linkWMenu(): Promise<boolean | undefined> {
  const element = (await DashboardProfileMenu({ email: 'a@example.test' })) as ReactElement<{ biuroLink?: boolean }>;
  return element.props.biuroLink;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-23T12:00:00Z'), toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.flaga = true;
  mocks.biura = { data: ['biuro-1'], error: null };
  mocks.stan = { data: [], error: null };
  mocks.pathname = '/biuro';
  mocks.search = '';
  mocks.push.mockReset();
  mocks.rpc.mockReset().mockImplementation(async (nazwa: string) => {
    if (nazwa === 'biuro_klienci_bez_dostepu') return { data: 0, error: null };
    if (nazwa === 'biuro_pojazdy_z_ue' || nazwa === 'biuro_osoby') return { data: [], error: null };
    return nazwa === 'moje_biura' ? mocks.biura : mocks.stan;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('dostęp', () => {
  // Właściciel firmy klienta i ktoś bez biura dostają z bazy to samo: pustą listę biur.
  const ODMOWY = [
    ['bez flagi', () => { mocks.flaga = false; }],
    ['bez biura i właściciel firmy klienta', () => { mocks.biura = { data: [], error: null }; }],
  ] as const;

  describe.each(ODMOWY)('%s', (_opis, ustaw) => {
    it.each(STRONY)('%s daje notFound i nie czyta stanu miesiąca', async (_adres, otworz) => {
      ustaw();
      await expect(otworz()).rejects.toThrow('NOT_FOUND');
      expect(mocks.rpc).not.toHaveBeenCalledWith('biuro_stan_miesiaca', expect.anything());
    });

    it('bez linku w menu', async () => {
      ustaw();
      expect(await linkWMenu()).toBe(false);
    });
  });

  it('bez flagi nie pyta bazy o biura', async () => {
    mocks.flaga = false;
    await linkWMenu();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each(STRONY)('pracownik biura otwiera: %s', async (_adres, otworz) => {
    await expect(otworz()).resolves.toBeTruthy();
  });

  it('pracownik biura ma link w menu', async () => {
    expect(await linkWMenu()).toBe(true);
  });

  it('błąd sprawdzenia: strona pokazuje błąd, a nie „nie znaleziono”; menu działa bez linku', async () => {
    mocks.biura = { data: null, error: { message: 'baza nie odpowiada' } };
    await expect(Dzis(adres())).rejects.toThrow('dostępu do panelu biura');
    expect(await linkWMenu()).toBe(false);
  });
});

describe('strony „Dziś” i „Klienci”', () => {
  const Z_DANYMI = [['Dziś', Dzis], ['Klienci', Klienci]] as const;

  it.each(Z_DANYMI)('%s: pusta lista ma komunikat', async (naglowek, Strona) => {
    const html = renderToStaticMarkup(await Strona(adres('2026-10')));
    expect(html).toContain(naglowek);
    expect(html).toContain('październik 2026');
    expect(html).toContain('Biuro nie ma jeszcze klientów');
    expect(mocks.rpc).toHaveBeenCalledWith('biuro_stan_miesiaca', { p_miesiac: '2026-10-01', p_ksef_environment: 'test' });
  });

  it.each(Z_DANYMI)('%s: błąd funkcji bazy to komunikat o błędzie, nie pusta lista', async (_naglowek, Strona) => {
    mocks.stan = { data: null, error: { message: 'baza nie odpowiada' } };
    const html = renderToStaticMarkup(await Strona(adres()));
    expect(html).toContain('role="alert"');
    expect(html).toContain('Nie udało się wczytać klientów. Spróbuj ponownie za chwilę.');
    expect(html).not.toContain('Biuro nie ma jeszcze klientów');
    expect(html).not.toContain('baza nie odpowiada');
  });

  it.each(Z_DANYMI)('%s: z klientami nie ma ani błędu, ani pustego stanu', async (naglowek, Strona) => {
    mocks.stan = {
      data: [
        {
          tenant_id: 'firma-a', nazwa: 'Alfa', nip: '1234567890', rodzaj: 'spolka', pytania_otwarte: 0,
          najstarsze_pytanie_o: null, starsze_pytania: 0, najstarszy_miesiac_pytan: null, koszty_do_opisania: 0,
          dokumenty: 0, ksef_podlaczony: false, ksef_certyfikat_wygasl_o: null,
          dokumenty_komplet_o: null, dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o: null,
          zatwierdzil: null, kwoty_wyslano_o: null,
        },
      ],
      error: null,
    };
    const html = renderToStaticMarkup(await Strona(adres()));
    // Pierwsza odpowiedź serwera (Z-117): firmy już są, a stan dopiero się liczy.
    expect(html).toContain(naglowek === 'Dziś' ? 'Liczymy stan klientów' : 'Liczba klientów: 1');
    expect(html).toContain('Alfa');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Biuro nie ma jeszcze klientów');
  });

  it.each([
    ['osoba, której brakuje tylko dostępu', { data: 3, error: null }, 'Nie masz dostępu do żadnego klienta biura'],
    ['nieznana liczba', { data: null, error: { message: 'awaria' } }, 'Nie widzisz żadnego klienta biura'],
  ])('nikogo na liście, %s: „Dziś” i „Klienci” mówią to samo (Z-124)', async (_opis, bezDostepu, zdanie) => {
    const reszta = mocks.rpc.getMockImplementation()!;
    mocks.rpc.mockImplementation(async (nazwa: string) => (nazwa === 'biuro_klienci_bez_dostepu' ? bezDostepu : reszta(nazwa)));
    for (const [, Strona] of Z_DANYMI) {
      const html = renderToStaticMarkup(await Strona(adres()));
      expect(html).toContain(zdanie);
      expect(html).not.toContain('Biuro nie ma jeszcze klientów');
    }
  });

  it('„Dziś” po błędzie listy nie pyta o klientów bez dostępu', async () => {
    mocks.stan = { data: null, error: { message: 'baza nie odpowiada' } };
    await Dzis(adres());
    expect(mocks.rpc.mock.calls.map(([nazwa]) => nazwa)).not.toContain('biuro_klienci_bez_dostepu');
  });

  it('bez miesiąca w adresie czyta poprzedni miesiąc', async () => {
    await Dzis(adres());
    expect(mocks.rpc).toHaveBeenCalledWith('biuro_stan_miesiaca', { p_miesiac: '2026-11-01', p_ksef_environment: 'test' });
  });
});

describe('ramka: zakładki i miesiąc', () => {
  async function ramka(pathname: string, search = '') {
    mocks.pathname = pathname;
    mocks.search = search;
    const host = document.createElement('div');
    host.innerHTML = renderToStaticMarkup(await BiuroLayout({ children: <p>treść</p> }));
    return host;
  }

  it('zakładki niosą wybrany miesiąc, a otwarta jest oznaczona', async () => {
    const host = await ramka('/biuro/klienci', 'miesiac=2026-10');
    expect([...host.querySelectorAll('nav a')].map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Dziś', '/biuro?miesiac=2026-10'],
      ['Klienci', '/biuro/klienci?miesiac=2026-10'],
      ['Statystyki', '/biuro/statystyki?miesiac=2026-10'],
    ]);
    expect([...host.querySelectorAll('[aria-current="page"]')].map((a) => a.textContent)).toEqual(['Klienci']);
    expect(host.textContent).toContain('Październik 2026');
    expect(host.textContent).toContain('treść');
  });

  it('zakładki są na telefonie (pole dotyku 44 px), a na szerokim ekranie zostaje sam wybór miesiąca', async () => {
    const host = await ramka('/biuro');
    const zakladki = host.querySelector('nav[aria-label="Panel biura"]')!;
    expect(zakladki.classList).toContain('lg:hidden');
    for (const a of zakladki.querySelectorAll('a')) expect(a.classList).toContain('min-h-[44px]');
    expect(zakladki.contains(host.querySelector('[aria-label="Miesiąc rozliczenia"]'))).toBe(false);
  });

  it('pod treścią jest miejsce na dymek pomocy, który stoi tylko na szerokim ekranie', async () => {
    expect((await ramka('/biuro')).firstElementChild!.classList).toContain('lg:pb-16');
  });

  it('wybór miesiąca zmienia ten sam parametr, który czytają strony, i nie daje przyszłych miesięcy', async () => {
    mocks.pathname = '/biuro/klienci';
    mocks.search = 'miesiac=2026-10';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const ramkaBiura = await BiuroLayout({ children: null });
    act(() => root.render(ramkaBiura));
    const lista = host.querySelector<HTMLElement>('[aria-label="Miesiąc rozliczenia"]')!;
    await act(async () => lista.click());
    const opcje = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(opcje[0]?.textContent).toBe('Grudzień 2026');
    await act(async () => opcje.find((o) => o.textContent === 'Wrzesień 2026')!.click());
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith('/biuro/klienci?miesiac=2026-09');
    act(() => root.unmount());

    const cel = new URL(mocks.push.mock.calls[0]![0] as string, 'http://localhost');
    await Klienci({ searchParams: Promise.resolve(Object.fromEntries(cel.searchParams)) });
    expect(mocks.rpc).toHaveBeenCalledWith('biuro_stan_miesiaca', { p_miesiac: '2026-09-01', p_ksef_environment: 'test' });
  });

  it('Statystyki piszą miesiąc z adresu', async () => {
    expect(renderToStaticMarkup(await Statystyki(adres('2026-10')))).toContain('październik 2026');
  });

  it('zła wartość w adresie: ramka pokazuje ten sam miesiąc domyślny co strona', async () => {
    const host = await ramka('/biuro', 'miesiac=2026-13');
    expect(host.querySelector('nav a')?.getAttribute('href')).toBe('/biuro?miesiac=2026-11');
    expect(host.querySelector('[aria-label="Miesiąc rozliczenia"]')?.textContent).toContain('Listopad 2026');
  });

  it('powtórzony parametr: ramka i strona zgodnie biorą domyślny', async () => {
    const host = await ramka('/biuro', 'miesiac=2026-10&miesiac=2026-09');
    expect(host.querySelector('nav a')?.getAttribute('href')).toBe('/biuro?miesiac=2026-11');
  });
});

describe('menu profilu', () => {
  function adresy(biuroLink?: boolean) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => root.render(<ProfileMenu email="a@example.test" company="Alfa" memberships={[]} clientsLink biuroLink={biuroLink} defaultOpen />));
    const wynik = [...document.body.querySelectorAll('a[href]')].map((a) => a.getAttribute('href'));
    act(() => root.unmount());
    return wynik;
  }

  // Z-114: przedtem były obie pozycje, a „Moi klienci” prowadziły pracownika biura do panelu.
  it('„Panel biura” stoi w miejscu „Moich klientów”', () => {
    const lista = adresy(true);
    expect(lista).not.toContain('/moi-klienci');
    expect(lista).toEqual(adresy().map((href) => (href === '/moi-klienci' ? '/biuro' : href)));
  });

  it('bez dostępu nie ma pozycji', () => {
    expect(adresy()).not.toContain('/biuro');
  });
});
