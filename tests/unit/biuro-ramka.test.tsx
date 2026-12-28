// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Szkielet aplikacji dla pracownika biura: w panelu i w firmie klienta. */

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
class RO {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= RO;
Element.prototype.scrollIntoView ??= () => {};

const nav = vi.hoisted(() => ({ pathname: '/biuro', search: '', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ prefetch: () => {}, push: nav.push, refresh: () => {}, replace: () => {} }),
}));
vi.mock('@/app/(auth)/login/actions', () => ({ signOut: async () => {} }));
const przelacz = vi.hoisted(() => vi.fn());
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: przelacz }));
const komunikat = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: komunikat } }));
// Baza dla menu konta: praca w biurze, firmy osoby i to, co polityka RLS oddaje z `biuro_klienci`.
const baza = vi.hoisted(() => ({
  biura: ['biuro-1'] as string[],
  firmy: [] as { organizationId: string; name: string; nip: string; role: string; isActive: boolean }[],
  klienci: [] as string[],
  blad: null as { message: string } | null,
  /** Listy identyfikatorów, o które menu zapytało tabelę klientów. */
  pytania: [] as string[][],
}));
const flaga = vi.hoisted(() => ({ biuro: true }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => flaga.biuro }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async () => ({ data: baza.biura, error: null }),
    from: (tabela: string) => ({
      select: () => ({
        in: async (kolumna: string, lista: string[]) => {
          expect([tabela, kolumna]).toEqual(['biuro_klienci', 'tenant_id']);
          baza.pytania.push(lista);
          return baza.blad ? { data: null, error: baza.blad }
            : { data: baza.klienci.filter((k) => lista.includes(k)).map((tenant_id) => ({ tenant_id })), error: null };
        },
      }),
    }),
  }),
}));
vi.mock('@/lib/dashboard-shell-data', () => ({
  getDashboardOrgSwitcherProps: async () => ({
    memberships: baza.firmy,
    activeName: baza.firmy.find((f) => f.isActive)?.name ?? '',
  }),
}));
const szukajWFirmie = vi.hoisted(() => vi.fn((): Promise<unknown> => new Promise(() => {})));
vi.mock('@/app/actions/command-search', () => ({ searchCommandPaletteAction: szukajWFirmie }));
const powiadomieniaFirmy = vi.hoisted(() => vi.fn(async () => ({ success: true, unread: 0, items: [] })));
vi.mock('@/app/actions/app-notifications', () => ({
  loadAppNotificationsAction: powiadomieniaFirmy,
  markAppNotificationsReadAction: vi.fn(async () => ({ success: true, updated: 0 })),
}));

const { AppHeader } = await import('@/components/dashboard/app-header');
const { PasekBiura } = await import('@/app/(dashboard)/biuro/_components/pasek-biura');
const { AppSidebar } = await import('@/components/dashboard/app-sidebar');
const { ProfileMenu } = await import('@/components/dashboard/profile-menu');
const { default: DashboardProfileMenu } = await import('@/app/(dashboard)/_components/dashboard-profile-menu');
const { BottomNav } = await import('@/components/dashboard/bottom-nav');
const { SidebarProvider } = await import('@/components/ui/sidebar');
const { TooltipProvider } = await import('@/components/ui/tooltip');

const BIURO = { nazwa: 'Biuro Testowe', firma: 'Alfa' };
let root: Root | null = null;

/** Rysuje w tym samym drzewie: przejście między adresami bez przeładowania strony. */
async function rysuj(tresc: ReactNode, pathname: string, search = '') {
  nav.pathname = pathname;
  nav.search = search;
  await act(async () => root!.render(<TooltipProvider><SidebarProvider>{tresc}</SidebarProvider></TooltipProvider>));
}
async function pokaz(tresc: ReactNode, pathname: string, search = ''): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await rysuj(tresc, pathname, search);
  return host;
}
const linki = (host: ParentNode) => [...host.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  nav.push.mockReset();
  szukajWFirmie.mockClear();
  powiadomieniaFirmy.mockClear();
});

describe('menu po lewej w panelu biura', () => {
  it('ma nazwę biura, trzy pozycje z miesiącem z adresu i logo do /biuro; bez „Nowa faktura” i firmy', async () => {
    const host = await pokaz(<AppSidebar biuro={BIURO} />, '/biuro/klienci', 'miesiac=2026-10&stan=czeka');
    expect(linki(host.querySelector('nav')!)).toEqual([
      ['Dziś', '/biuro?miesiac=2026-10'],
      ['Klienci', '/biuro/klienci?miesiac=2026-10'],
      ['Statystyki', '/biuro/statystyki?miesiac=2026-10'],
    ]);
    expect(host.textContent).toContain('Biuro Testowe');
    expect(host.textContent).not.toContain('Alfa');
    expect(host.querySelector('[data-testid="nowa-faktura"]')).toBeNull();
    expect(new Set([...host.querySelectorAll('a')].map((a) => new URL(a.href, 'http://x').pathname))).toEqual(
      new Set(['/biuro', '/biuro/klienci', '/biuro/statystyki']),
    );
    expect([...host.querySelectorAll('[aria-current="page"]')].map((a) => a.textContent)).toEqual(['Klienci']);
  });

  it.each(['', 'miesiac=2026-10&miesiac=2026-09'])('bez jednego miesiąca w adresie (%s) link go nie wymyśla', async (search) => {
    const host = await pokaz(<AppSidebar biuro={BIURO} />, '/biuro', search);
    expect(linki(host.querySelector('nav')!).map(([, href]) => href)).toEqual(['/biuro', '/biuro/klienci', '/biuro/statystyki']);
  });

  it('bez nazwy biura (błąd odczytu) menu dalej jest menu biura', async () => {
    const host = await pokaz(<AppSidebar biuro={{ nazwa: null, firma: 'Alfa' }} />, '/biuro');
    expect(host.textContent).toContain('Panel biura');
    expect(host.querySelector('[data-testid="nowa-faktura"]')).toBeNull();
  });
});

describe('zmiana miesiąca na pasku zostawia filtry listy klientów (Z-177)', () => {
  const pasek = <PasekBiura biezacy="2026-12" teraz="2026-12-23T12:00:00Z" />;
  /** Adres po wybraniu października w prawdziwym polu miesiąca. */
  async function wybierzPazdziernik(pathname: string, search: string): Promise<string> {
    nav.push.mockClear();
    const host = await pokaz(pasek, pathname, search);
    const pole = host.querySelector<HTMLElement>('[aria-label="Miesiąc rozliczenia"]')!;
    await act(async () => {
      pole.focus();
      pole.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    const opcja = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === 'Październik 2026')!;
    await act(async () => opcja.click());
    expect(nav.push).toHaveBeenCalledOnce();
    return nav.push.mock.calls[0]![0] as string;
  }

  it.each(['/biuro/klienci', '/biuro/klient/00000000-0000-4000-8000-000000000001'])('%s: ten sam stan, rodzaj, nazwa i widok', async (sciezka) => {
    const filtry = 'stan=do_decyzji&rodzaj=dzialalnosc&szukaj=Firma+%26+C&widok=moi';
    expect(await wybierzPazdziernik(sciezka, `miesiac=2026-11&${filtry}`)).toBe(`${sciezka}?miesiac=2026-10&${filtry}`);
  });

  it.each([
    ['bez filtrów', 'miesiac=2026-11'],
    ['nieznane, powtórzone i obce wartości', 'miesiac=2026-11&stan=wszystko&rodzaj=spolka&rodzaj=spolka&next=//zly.example&po=1'],
  ])('%s: sam miesiąc', async (_opis, search) => {
    expect(await wybierzPazdziernik('/biuro/klienci', search)).toBe('/biuro/klienci?miesiac=2026-10');
  });
});

describe('„Dane demo” w menu i w zakładkach (Z-040)', () => {
  const ekrany = (host: HTMLElement) => linki(host.querySelector('nav[aria-label="Panel biura"]')!).map(([nazwa]) => nazwa);
  const menu = (daneDemo?: boolean) => <AppSidebar biuro={{ ...BIURO, daneDemo }} />;
  const zakladki = (daneDemo?: boolean) => <PasekBiura biezacy="2026-12" teraz="2026-12-23T12:00:00Z" daneDemo={daneDemo} />;

  it.each([['menu po lewej', menu], ['zakładki na telefonie', zakladki]] as const)('%s: tylko gdy strona jest dostępna', async (_opis, rysunek) => {
    expect(ekrany(await pokaz(rysunek(true), '/biuro'))).toEqual(['Dziś', 'Klienci', 'Statystyki', 'Dane demo']);
    for (const daneDemo of [false, undefined]) {
      act(() => root!.unmount());
      expect(ekrany(await pokaz(rysunek(daneDemo), '/biuro'))).toEqual(['Dziś', 'Klienci', 'Statystyki']);
    }
  });

  it('nazwa ze znacznikiem HTML jest w menu zwykłym tekstem', async () => {
    const host = await pokaz(<AppSidebar biuro={{ ...BIURO, nazwa: '<b>Biuro</b>' }} />, '/biuro');
    expect(host.querySelector('nav p')!.textContent).toBe('<b>Biuro</b>');
    expect(host.querySelector('nav b')).toBeNull();
  });
});

describe('menu po lewej w firmie klienta', () => {
  it('pracownik biura widzi nad menu nazwę firmy i link „Panel biura”', async () => {
    const host = await pokaz(<AppSidebar biuro={BIURO} />, '/invoices');
    expect(host.textContent).toContain('Alfa');
    const faktura = host.querySelector('[data-testid="nowa-faktura"]')!;
    const panel = [...host.querySelectorAll('a')].find((a) => a.textContent === 'Panel biura')!;
    expect(panel.getAttribute('href')).toBe('/biuro');
    expect(panel.compareDocumentPosition(faktura) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('bez żadnej firmy: link do panelu bez pustego nagłówka „Firma”', async () => {
    const naglowek = (host: HTMLElement) => [...host.querySelectorAll('p')].some((p) => p.textContent === 'Firma');
    expect(naglowek(await pokaz(<AppSidebar biuro={BIURO} />, '/invoices'))).toBe(true);
    act(() => root!.unmount());
    const host = await pokaz(<AppSidebar biuro={{ nazwa: 'Biuro Testowe', firma: null }} />, '/invoices');
    expect(naglowek(host)).toBe(false);
    expect(linki(host)).toContainEqual(['Panel biura', '/biuro']);
  });

  it('adres podobny do /biuro to nie panel', async () => {
    const host = await pokaz(<AppSidebar biuro={BIURO} />, '/biurowiec');
    expect(host.querySelector('[data-testid="nowa-faktura"]')).not.toBeNull();
  });
});

describe('telefon i pasek górny', () => {
  it('dolny pasek firmy znika tylko w panelu biura', async () => {
    expect((await pokaz(<BottomNav biuro={BIURO} />, '/biuro/klienci')).querySelector('.ff-bottom-nav')).toBeNull();
    act(() => root!.unmount());
    expect((await pokaz(<BottomNav biuro={BIURO} />, '/invoices')).querySelector('.ff-bottom-nav')).not.toBeNull();
  });

  it('logo w pasku górnym prowadzi w panelu do /biuro, poza nim na pulpit', async () => {
    const logo = (host: HTMLElement) => host.querySelector('a[aria-label^="FaktWay"]')?.getAttribute('href');
    expect(logo(await pokaz(<AppHeader profile={null} biuro={BIURO} />, '/biuro'))).toBe('/biuro');
    act(() => root!.unmount());
    expect(logo(await pokaz(<AppHeader profile={null} biuro={BIURO} />, '/dashboard'))).toBe('/dashboard');
  });
});

describe('pasek górny nie prowadzi z panelu do aktywnej firmy', () => {
  const pasek = (biuro: typeof BIURO | null, pathname: string) => pokaz(<AppHeader profile={null} biuro={biuro} />, pathname);

  it.each(['/biuro', '/biuro/klienci'])('%s: bez zębatki i bez dzwonka, powiadomień firmy nie czyta', async (pathname) => {
    const host = await pasek(BIURO, pathname);
    expect(host.querySelector('a[href^="/settings"]')).toBeNull();
    expect(host.querySelector('[aria-label^="Powiadomienia"]')).toBeNull();
    expect(powiadomieniaFirmy).not.toHaveBeenCalled();
  });

  it.each([['pracownik biura w firmie klienta', BIURO, '/invoices'], ['osoba bez biura', null, '/biuro']] as const)(
    '%s: zębatka i dzwonek zostają', async (_opis, biuro, pathname) => {
      const host = await pasek(biuro, pathname);
      expect(host.querySelector('a[aria-label="Ustawienia"]')?.getAttribute('href')).toBe('/settings');
      expect(host.querySelector('[aria-label^="Powiadomienia"]')).not.toBeNull();
      expect(powiadomieniaFirmy).toHaveBeenCalled();
    });
});

describe('menu konta', () => {
  const FIRMY = [{ organizationId: 'firma-a', name: 'Alfa', nip: '1234567890', role: 'accountant' as const, isActive: true }];
  async function menuKonta(biuro: typeof BIURO | { nazwa: null; firma: string } | null, pathname: string) {
    await pokaz(
      <ProfileMenu email="a@example.test" company="Alfa" memberships={FIRMY} clientsLink biuroLink={biuro !== null} biuro={biuro} defaultOpen />,
      pathname,
    );
    return document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]')!;
  }
  const adresy = (menu: HTMLElement) => [...menu.querySelectorAll('a')].map((a) => a.getAttribute('href'));

  it.each(['/biuro', '/biuro/klienci'])('%s: nazwa biura i własne konto, bez „Moi klienci”, „Panel biura” i firm klientów', async (pathname) => {
    const menu = await menuKonta(BIURO, pathname);
    expect(menu.textContent).toContain('Biuro Testowe');
    expect(menu.textContent).not.toContain('Alfa');
    expect(adresy(menu)).toEqual(['/settings/security', '/settings/account']);
    for (const napis of ['Bezpieczeństwo', 'Konto i dane', 'Wyloguj']) expect(menu.textContent).toContain(napis);
    for (const napis of ['Moi klienci', 'Panel biura', 'Moje firmy']) expect(menu.textContent).not.toContain(napis);
  });

  it('w panelu bez nazwy biura: „Panel biura”, nie nazwa firmy', async () => {
    const menu = await menuKonta({ nazwa: null, firma: 'Alfa' }, '/biuro');
    expect(menu.querySelector('[title="Panel biura"]')).not.toBeNull();
    expect(menu.textContent).not.toContain('Alfa');
  });

  it('bez żadnej firmy (Z-056): bez linków, które wymagają firmy, z wylogowaniem i drogą do założenia firmy', async () => {
    await pokaz(
      <ProfileMenu email="a@example.test" company={null} memberships={[]} biuroLink biuro={{ nazwa: 'Biuro Testowe', firma: null }} defaultOpen />,
      '/biuro',
    );
    const menu = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]')!;
    expect(adresy(menu)).toEqual(['/onboarding']);
    expect(menu.textContent).toContain('Biuro Testowe');
    expect(menu.textContent).not.toContain('Moje firmy');
    expect(menu.querySelector('form button[type="submit"]')?.textContent).toBe('Wyloguj');
  });

  it.each([['pracownik biura w firmie klienta', BIURO, '/invoices'], ['osoba bez biura', null, '/biuro']] as const)(
    '%s: menu jak dotąd', async (_opis, biuro, pathname) => {
      const menu = await menuKonta(biuro, pathname);
      expect(menu.textContent).toContain('Alfa');
      // Z-114: „Moi klienci” prowadziliby pracownika biura tam, gdzie „Panel biura”.
      expect(adresy(menu)).toEqual(['/settings', '/analizy/sprzedaz', biuro ? '/biuro' : '/moi-klienci']);
      expect(menu.textContent).toContain('Moje firmy');
    });
});

describe('„Moje firmy” w menu konta (Z-070)', () => {
  const firma = (organizationId: string, name: string, role = 'owner', isActive = false) => ({ organizationId, name, nip: '1234567890', role, isActive });
  const WLASNA = firma('wlasna', 'Moja Firma');
  const KLIENT_A = firma('klient-a', 'Klient Alfa', 'accountant', true);
  const KLIENT_B = firma('klient-b', 'Klient Beta', 'accountant');

  /** Od danych z bazy do otwartego menu, jak w ramce aplikacji. */
  async function otworz(pathname: string, biuro: typeof BIURO | null = BIURO): Promise<HTMLElement> {
    await pokaz(await DashboardProfileMenu({ email: 'a@example.test', biuro }), pathname);
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Menu konta"]')!.click());
    return document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]')!;
  }
  /** Nazwy firm z podmenu; `null`, gdy pozycji „Moje firmy” nie ma. */
  async function mojeFirmy(menu: HTMLElement): Promise<HTMLElement[] | null> {
    const wejscie = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((p) => p.textContent === 'Moje firmy');
    if (!wejscie) return null;
    await act(async () => wejscie.click());
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter((p) => p.textContent!.includes('NIP:'));
  }
  const nazwy = (pozycje: HTMLElement[] | null) => pozycje?.map((p) => p.querySelector('[title]')!.textContent) ?? null;

  beforeEach(() => {
    flaga.biuro = true;
    baza.biura = ['biuro-1'];
    baza.firmy = [KLIENT_A, WLASNA, KLIENT_B];
    baza.klienci = ['klient-a', 'klient-b'];
    baza.blad = null;
    baza.pytania = [];
    przelacz.mockReset().mockResolvedValue({ success: true });
    komunikat.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['/biuro', '/biuro/klienci'])('%s: tylko firma spoza listy klientów biura', async (pathname) => {
    expect(nazwy(await mojeFirmy(await otworz(pathname)))).toEqual(['Moja Firma']);
  });

  it.each([
    ['sami klienci biura', () => { baza.firmy = [KLIENT_A, KLIENT_B]; }],
    ['błąd odczytu klientów biura', () => { baza.blad = { message: 'baza nie odpowiada' }; }],
  ])('w panelu nie ma tej pozycji: %s', async (_opis, ustaw) => {
    ustaw();
    const menu = await otworz('/biuro');
    expect(await mojeFirmy(menu)).toBeNull();
    for (const napis of ['Bezpieczeństwo', 'Konto i dane', 'Wyloguj']) expect(menu.textContent).toContain(napis);
  });

  it('ten sam pracownik w firmie klienta ma wszystkie firmy i „Panel biura” bez „Moich klientów” (Z-114)', async () => {
    const menu = await otworz('/invoices');
    for (const napis of ['Ustawienia', 'Analiza sprzedaży', 'Panel biura']) expect(menu.textContent).toContain(napis);
    expect(menu.textContent).not.toContain('Moi klienci');
    expect(nazwy(await mojeFirmy(menu))).toEqual(['Klient Alfa', 'Moja Firma', 'Klient Beta']);
  });

  it.each([
    ['księgowy bez biura', () => { baza.biura = []; }],
    ['wyłączona flaga biura', () => { flaga.biuro = false; }],
  ])('%s: „Moi klienci” jak dotąd', async (_opis, ustaw) => {
    ustaw();
    const menu = await otworz('/invoices', null);
    expect(menu.querySelector('a[href="/moi-klienci"]')?.textContent).toBe('Moi klienci');
    expect(menu.textContent).not.toContain('Panel biura');
  });

  it('osoba bez biura ma wszystkie firmy, a o klientów biura nikt nie pyta', async () => {
    baza.biura = [];
    const menu = await otworz('/dashboard', null);
    expect(menu.textContent).not.toContain('Panel biura');
    expect(nazwy(await mojeFirmy(menu))).toEqual(['Klient Alfa', 'Moja Firma', 'Klient Beta']);
    expect(baza.pytania).toEqual([]);
  });

  it('przy 250 klientach pyta partiami po 100, bo długa lista nie mieści się w adresie zapytania', async () => {
    const wielu = Array.from({ length: 250 }, (_, i) => firma(`k-${i}`, `Klient ${i}`, 'accountant', i === 0));
    baza.firmy = [...wielu, WLASNA];
    baza.klienci = wielu.map((f) => f.organizationId);
    expect(nazwy(await mojeFirmy(await otworz('/biuro')))).toEqual(['Moja Firma']);
    expect(baza.pytania.map((p) => p.length)).toEqual([100, 100, 51]);
  });

  it.each([['nieaktywna', false], ['już aktywna', true]])('wybór własnej firmy (%s) otwiera jej pulpit', async (_opis, isActive) => {
    baza.firmy = [{ ...KLIENT_A, isActive: !isActive }, { ...WLASNA, isActive }];
    const [pozycja] = (await mojeFirmy(await otworz('/biuro')))!;
    await act(async () => pozycja!.click());
    expect(przelacz).toHaveBeenCalledExactlyOnceWith('wlasna');
    expect(nav.push).toHaveBeenCalledExactlyOnceWith('/dashboard');
    expect(komunikat).not.toHaveBeenCalled();
  });

  it.each([
    ['odmowa serwera', () => przelacz.mockResolvedValue({ success: false, error: 'Brak dostępu do tej organizacji' }), 'Brak dostępu do tej organizacji'],
    ['utrata połączenia', () => przelacz.mockRejectedValue(new Error('sieć')), 'Nie udało się otworzyć firmy. Sprawdź połączenie i spróbuj ponownie.'],
  ])('%s zostawia panel z komunikatem', async (_opis, ustaw, tresc) => {
    ustaw();
    const [pozycja] = (await mojeFirmy(await otworz('/biuro')))!;
    await act(async () => pozycja!.click());
    expect(nav.push).not.toHaveBeenCalled();
    expect(komunikat).toHaveBeenCalledExactlyOnceWith(tresc);
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Menu konta"]')!.disabled).toBe(false);
  });

  it.each([['aktywnej', 'Klient Alfa', []], ['innej', 'Moja Firma', [['wlasna']]]] as const)(
    'poza panelem wybór %s firmy jak dotąd, bez przejścia na pulpit', async (_opis, nazwa, przelaczenia) => {
      const pozycje = (await mojeFirmy(await otworz('/invoices')))!;
      await act(async () => pozycje.find((p) => p.textContent!.includes(nazwa))!.click());
      expect(przelacz.mock.calls).toEqual(przelaczenia);
      expect(nav.push).not.toHaveBeenCalled();
    });
});

describe('⌘K', () => {
  async function szukaj(biuro: (typeof BIURO & { daneDemo?: boolean }) | null, pathname: string, fraza: string): Promise<string[]> {
    await pokaz(<AppHeader profile={null} biuro={biuro} />, pathname);
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })); });
    const pole = document.querySelector<HTMLInputElement>('[cmdk-input]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole, fraza);
      pole.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return [...document.querySelectorAll('[cmdk-item]')].map((el) => el.textContent ?? '');
  }

  it('„biuro” znajduje pracownikowi biura trzy ekrany panelu i otwiera wybrany', async () => {
    const wyniki = await szukaj(BIURO, '/dashboard', 'biuro');
    expect(wyniki).toEqual(expect.arrayContaining(['Panel biura: Dziś', 'Panel biura: Klienci', 'Panel biura: Statystyki']));
    const klienci = [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].find((el) => el.textContent === 'Panel biura: Klienci')!;
    await act(async () => klienci.click());
    expect(nav.push).toHaveBeenCalledExactlyOnceWith('/biuro/klienci');
  });

  it('w panelu ma same ekrany panelu i nie szuka w aktywnej firmie', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await szukaj(BIURO, '/biuro/klienci', '')).toEqual(['Panel biura: Dziś', 'Panel biura: Klienci', 'Panel biura: Statystyki']);
      expect(document.querySelector('[cmdk-input]')!.getAttribute('placeholder')).toBe('Szukaj ekranu panelu…');
      expect(document.querySelector('[data-slot="dialog-description"]')!.textContent).toBe('Przejdź do ekranu panelu biura.');
      act(() => root!.unmount());
      document.body.innerHTML = '';
      expect(await szukaj(BIURO, '/biuro', 'faktura')).toEqual([]);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(szukajWFirmie).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain('Brak wyników.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('przejście z firmy do panelu przy otwartym szukaniu nie zostawia wyników firmy', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      szukajWFirmie.mockResolvedValueOnce({
        success: true, invoices: [{ id: 'f-1', number: 'FV/1', buyer: 'Nabywca', grossLabel: '1,00' }], contractors: [],
      });
      await szukaj(BIURO, '/invoices', 'nabywca');
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(document.body.textContent).toContain('FV/1');
      await rysuj(<AppHeader profile={null} biuro={BIURO} />, '/biuro');
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(document.body.textContent).not.toContain('FV/1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('w firmie klienta dalej proponuje wystawienie faktury i szuka w tej firmie', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await szukaj(BIURO, '/dashboard', 'wystaw')).toContain('Wystaw fakturę');
      expect(document.querySelector('[cmdk-input]')!.getAttribute('placeholder')).toBe('Szukaj faktury, kontrahenta albo ekranu…');
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(szukajWFirmie).toHaveBeenCalledWith('wystaw');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[true, ['Panel biura: Dane demo']], [false, []]])('„Dane demo” przy daneDemo = %s, w panelu i w firmie', async (daneDemo, oczekiwane) => {
    for (const pathname of ['/biuro', '/dashboard']) {
      const wyniki = await szukaj({ ...BIURO, daneDemo }, pathname, 'dane demo');
      expect(wyniki.filter((t) => t.includes('Dane demo')), pathname).toEqual(oczekiwane);
      act(() => root!.unmount());
      document.body.innerHTML = '';
    }
  });

  it('osoba bez biura nie widzi pozycji panelu', async () => {
    expect((await szukaj(null, '/dashboard', 'biuro')).filter((t) => t.includes('Panel biura'))).toEqual([]);
  });
});

describe('osoba bez biura i wyłączona flaga (biuro = null)', () => {
  it.each(['/dashboard', '/biuro'])('%s: menu, dolny pasek i logo jak dotąd', async (pathname) => {
    const host = await pokaz(<><AppSidebar biuro={null} /><AppHeader profile={null} biuro={null} /><BottomNav biuro={null} /></>, pathname);
    expect(host.querySelector('[data-testid="nowa-faktura"]')).not.toBeNull();
    expect(host.querySelector('.ff-bottom-nav')).not.toBeNull();
    expect(host.querySelector('a[aria-label="FaktWay, pulpit"]')?.getAttribute('href')).toBe('/dashboard');
    expect(host.textContent).not.toContain('Panel biura');
    expect(host.querySelector('a[href^="/biuro"]')).toBeNull();
  });
});
