// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** Link dla księgowej i adres kalendarza: utworzenie i odebranie odsyłają firmę z otwartej karty (UX-01). */
const m = vi.hoisted(() => ({ utworzLink: vi.fn(), odbierzLink: vi.fn(), utworzAdres: vi.fn(), usunAdres: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/settings/accountant-actions', () => ({ createAccountantTokenAction: m.utworzLink, revokeAccountantTokenAction: m.odbierzLink }));
vi.mock('@/components/settings/calendar-feed-actions', () => ({ createCalendarFeedAction: m.utworzAdres, deleteCalendarFeedAction: m.usunAdres }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { FirmaKarty } = await import('@/components/dashboard/firma-karty');
const { AccountantAccessList } = await import('@/components/settings/accountant-list');
const { CalendarFeedCard } = await import('@/components/settings/calendar-feed-card');

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  for (const akcja of Object.values(m)) akcja.mockReset().mockResolvedValue({ success: false, error: 'stop' });
  vi.stubGlobal('confirm', () => true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const pokaz = (co: React.ReactNode) => act(async () => root.render(<FirmaKarty id="firma-karty">{co}</FirmaKarty>));
const kliknij = (tekst: string) => act(async () => { [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(tekst))!.click(); });
const wpisz = (pole: string, wartosc: string) => act(async () => {
  const input = document.querySelector<HTMLInputElement>(pole)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, wartosc);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

it('nowy link dla księgowej', async () => {
  await pokaz(<AccountantAccessList accesses={[]} />);
  await kliknij('Nowy dostęp');
  await wpisz('#acc-name', 'Anna Kowalska');
  await wpisz('#acc-email', 'anna@biuro.example');
  await kliknij('Wygeneruj link');
  expect(m.utworzLink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ email: 'anna@biuro.example' }), 'firma-karty');
});

it('odebranie dostępu księgowej', async () => {
  const dostep = { id: 'dostep-1', accountant_name: 'Anna Kowalska', accountant_email: 'anna@biuro.example', access_level: 'read_only', expires_at: '2099-01-01T00:00:00Z', revoked_at: null, created_at: '2026-01-01T00:00:00Z' };
  await pokaz(<AccountantAccessList accesses={[dostep as never]} />);
  await kliknij('Odbierz');
  expect(m.odbierzLink).toHaveBeenCalledExactlyOnceWith('dostep-1', 'firma-karty');
});

it('adres kalendarza: wymiana i usunięcie', async () => {
  await pokaz(<CalendarFeedCard initialActive />);
  await kliknij('Wygeneruj nowy adres');
  await kliknij('Usuń adres');
  expect(m.utworzAdres).toHaveBeenCalledExactlyOnceWith('firma-karty');
  expect(m.usunAdres).toHaveBeenCalledExactlyOnceWith('firma-karty');
});
