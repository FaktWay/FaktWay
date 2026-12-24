// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: vi.fn() }));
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

  it('w panelu: nazwa biura, własne konto zamiast ustawień i analizy firmy, reszta zostaje', async () => {
    const menu = await menuKonta(BIURO, '/biuro/klienci');
    expect(menu.textContent).toContain('Biuro Testowe');
    expect(menu.textContent).not.toContain('Alfa');
    expect(adresy(menu)).toEqual(['/settings/security', '/settings/account', '/moi-klienci', '/biuro']);
    for (const napis of ['Moje firmy', 'Bezpieczeństwo', 'Konto i dane', 'Moi klienci', 'Wyloguj']) expect(menu.textContent).toContain(napis);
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
    expect(adresy(menu)).toEqual(['/onboarding', '/biuro']);
    expect(menu.textContent).toContain('Biuro Testowe');
    expect(menu.textContent).not.toContain('Moje firmy');
    expect(menu.querySelector('form button[type="submit"]')?.textContent).toBe('Wyloguj');
  });

  it.each([['pracownik biura w firmie klienta', BIURO, '/invoices'], ['osoba bez biura', null, '/biuro']] as const)(
    '%s: menu jak dotąd', async (_opis, biuro, pathname) => {
      const menu = await menuKonta(biuro, pathname);
      expect(menu.textContent).toContain('Alfa');
      expect(adresy(menu).slice(0, 3)).toEqual(['/settings', '/analizy/sprzedaz', '/moi-klienci']);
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
