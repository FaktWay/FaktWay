// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SUPPORT_EMAIL } from '@/lib/site';

/**
 * Plan Finora E2: okna Base UI trafiają do kontenera portali wewnątrz
 * `.ff-dashboard` (isolation: isolate). Bąbelek pomocy portalowany do `body`
 * leżałby ponad oknami, arkuszami i paletą ⌘K — musi iść do tego samego
 * kontenera (a bez providera, np. poza panelem, do `body`).
 */

const nav = vi.hoisted(() => ({ pathname: '/dashboard' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }));
vi.mock('next/link', () => ({ default: ({ children, ...p }: { children: React.ReactNode }) => <a {...p}>{children}</a> }));
vi.mock('@/lib/support/support-actions', () => ({
  escalateConversationAction: async () => ({}),
  submitCsatAction: async () => ({}),
}));
vi.mock('@/lib/analytics/client', () => ({
  ANALYTICS_EVENTS: { supportChatStarted: 'x' },
  track: () => {},
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { SupportWidget } = await import('@/components/support/support-widget');
const { FooterHelpButton } = await import('@/components/dashboard/footer-help-button');
const { PortalContainerProvider } = await import('@/components/ui/portal-container');

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  nav.pathname = '/dashboard';
});

function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

const BUBBLE = 'button[aria-label="Otwórz pomoc"]';

describe('SupportWidget — kontener portalu', () => {
  it('w PortalContainerProvider bąbelek ląduje w [data-slot="portal-root"]', () => {
    mount(
      <PortalContainerProvider>
        <SupportWidget articleTitles={{}} />
      </PortalContainerProvider>,
    );
    const portalRoot = document.querySelector('[data-slot="portal-root"]');
    expect(portalRoot).not.toBeNull();
    expect(portalRoot!.querySelector(BUBBLE)).not.toBeNull();
    expect(document.body.querySelectorAll(BUBBLE)).toHaveLength(1);
  });

  it('bez providera bąbelek ląduje bezpośrednio w body', () => {
    mount(<SupportWidget articleTitles={{}} />);
    const bubble = document.querySelector(BUBBLE);
    expect(bubble).not.toBeNull();
    expect(host!.contains(bubble)).toBe(false);
    expect(document.querySelector('[data-slot="portal-root"]')).toBeNull();
  });
});

describe('SupportWidget w panelu biura (Z-070)', () => {
  const okno = () => document.querySelector<HTMLElement>('[role="dialog"]');
  const DLA_PRZEDSIEBIORCY = ['Jak wystawić pierwszą fakturę?', 'Przykładowe pytania', 'Wideo poradniki', 'Pierwsza faktura do KSeF'];

  /** Strona ze stopką; oddaje jej „Pomoc”. */
  function strona(pathname: string): HTMLButtonElement {
    nav.pathname = pathname;
    mount(<><FooterHelpButton className="" /><SupportWidget articleTitles={{}} /></>);
    return host!.querySelector('button')!;
  }

  it.each(['/biuro', '/biuro/klienci'])('%s: bez okrągłego przycisku, „Pomoc” otwiera okno bez treści dla przedsiębiorcy', (pathname) => {
    const pomoc = strona(pathname);
    expect(document.querySelector(BUBBLE)).toBeNull();
    expect(okno()).toBeNull();
    act(() => pomoc.click());
    for (const napis of DLA_PRZEDSIEBIORCY) expect(okno()!.textContent).not.toContain(napis);
    expect(okno()!.querySelector('a[href="/pomoc"]')).toBeNull();
    // Zostaje oznaczenie automatu, pole pytania i adres do człowieka.
    expect(okno()!.textContent).toContain('Odpowiada automat (AI)');
    expect(okno()!.querySelector('textarea[aria-label="Wiadomość do pomocy"]')).not.toBeNull();
    expect(okno()!.querySelector(`a[href="mailto:${SUPPORT_EMAIL}"]`)).not.toBeNull();
  });

  it('po zamknięciu okna fokus wraca do „Pomoc”, bo okrągłego przycisku nie ma', () => {
    const pomoc = strona('/biuro');
    pomoc.focus();
    act(() => pomoc.click());
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="Zamknij pomoc"]')!.click());
    expect(okno()).toBeNull();
    expect(document.querySelector(BUBBLE)).toBeNull();
    expect(document.activeElement).toBe(pomoc);
  });

  it.each(['/dashboard', '/biurowiec'])('%s: przycisk, pytania, poradniki i centrum pomocy jak dotąd', (pathname) => {
    const pomoc = strona(pathname);
    expect(document.querySelector(BUBBLE)).not.toBeNull();
    act(() => pomoc.click());
    for (const napis of DLA_PRZEDSIEBIORCY) expect(okno()!.textContent).toContain(napis);
    expect(okno()!.querySelector('a[href="/pomoc"]')).not.toBeNull();
  });
});
