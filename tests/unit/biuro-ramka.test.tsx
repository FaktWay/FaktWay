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
vi.mock('@/app/actions/command-search', () => ({ searchCommandPaletteAction: vi.fn(() => new Promise(() => {})) }));
vi.mock('@/app/actions/app-notifications', () => ({
  loadAppNotificationsAction: vi.fn(async () => ({ success: true, unread: 0, items: [] })),
  markAppNotificationsReadAction: vi.fn(async () => ({ success: true, updated: 0 })),
}));

const { AppHeader } = await import('@/components/dashboard/app-header');
const { AppSidebar } = await import('@/components/dashboard/app-sidebar');
const { BottomNav } = await import('@/components/dashboard/bottom-nav');
const { SidebarProvider } = await import('@/components/ui/sidebar');
const { TooltipProvider } = await import('@/components/ui/tooltip');

const BIURO = { nazwa: 'Biuro Testowe', firma: 'Alfa' };
let root: Root | null = null;

async function pokaz(tresc: ReactNode, pathname: string, search = ''): Promise<HTMLElement> {
  nav.pathname = pathname;
  nav.search = search;
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<TooltipProvider><SidebarProvider>{tresc}</SidebarProvider></TooltipProvider>));
  return host;
}
const linki = (host: ParentNode) => [...host.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  nav.push.mockReset();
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

describe('menu po lewej w firmie klienta', () => {
  it('pracownik biura widzi nad menu nazwę firmy i link „Panel biura”', async () => {
    const host = await pokaz(<AppSidebar biuro={BIURO} />, '/invoices');
    expect(host.textContent).toContain('Alfa');
    const faktura = host.querySelector('[data-testid="nowa-faktura"]')!;
    const panel = [...host.querySelectorAll('a')].find((a) => a.textContent === 'Panel biura')!;
    expect(panel.getAttribute('href')).toBe('/biuro');
    expect(panel.compareDocumentPosition(faktura) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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

describe('⌘K', () => {
  async function szukaj(biuro: typeof BIURO | null, pathname: string, fraza: string): Promise<string[]> {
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

  it('w panelu nie proponuje wystawienia faktury, poza panelem tak', async () => {
    expect(await szukaj(BIURO, '/biuro', 'wystaw')).not.toContain('Wystaw fakturę');
    act(() => root!.unmount());
    document.body.innerHTML = '';
    expect(await szukaj(BIURO, '/dashboard', 'wystaw')).toContain('Wystaw fakturę');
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
