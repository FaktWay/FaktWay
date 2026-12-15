// @vitest-environment jsdom
import { act, Component, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * GUS-01 (nocny zespół, 15.12.2026; ta sama przyczyna co KOR-07 w formularzu korekty):
 * lupa przy NIP nabywcy (`BuyerLookup`, formularz zwykłej faktury, zaliczki
 * i rozliczenia) wołała akcję serwera w `startTransition` bez `catch`. Wyjątek
 * w przeglądarce (brak połączenia, awaria serwera, nowa wersja aplikacji po
 * wdrożeniu) React 19 oddaje granicy błędu strony, więc cały formularz faktury
 * z wpisanymi pozycjami znikał.
 *
 * Niezmiennik: wyjątek z akcji wyszukiwania nabywcy kończy się komunikatem dla
 * klienta (z wyjściem: wpisać dane ręcznie) i zgłoszeniem w Sentry, a formularz
 * zostaje na ekranie z działającą lupą.
 */

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  capture: vi.fn(),
}));

// `unstable_isUnrecognizedActionError` prawdziwy: rozpoznaje akcję nieznaną serwerowi po nowym wdrożeniu.
vi.mock('next/navigation', async () => ({
  unstable_isUnrecognizedActionError: (await import('next/dist/client/components/unrecognized-action-error'))
    .unstable_isUnrecognizedActionError,
}));
vi.mock('@/hooks/use-nip-validation', () => ({
  useNipValidation: () => ({ status: 'idle', result: null, error: null, validate: () => {}, reset: () => {} }),
}));
vi.mock('@/components/invoices/actions', () => ({ lookupBuyerAction: mocks.lookup }));
vi.mock('sonner', () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock('@sentry/nextjs', () => ({ captureException: mocks.capture }));

import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error';
import { BuyerLookup } from '@/components/invoices/buyer-lookup';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Fikcyjny NIP testowy (AGENTS.md). */
const NIP = '1234567890';

/** Granica błędu jak `error.tsx` strony: gdy się pokaże, formularz faktury z danymi zniknął. */
class Granica extends Component<{ children: ReactNode }, { blad: Error | null }> {
  state: { blad: Error | null } = { blad: null };
  static getDerivedStateFromError(blad: Error) {
    return { blad };
  }
  render() {
    return this.state.blad ? <p>Granica błędu strony</p> : this.props.children;
  }
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const onSelected = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  // `clearAllMocks` nie czyści kolejki `mock*Once`: przerwany test nie może jej zostawić następnemu.
  mocks.lookup.mockReset();
  // React zapisuje błąd złapany przez granicę w konsoli; tu liczy się tylko, co widzi klient.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

async function render() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <Granica>
        <p>Formularz faktury: pozycje wpisane</p>
        <BuyerLookup nip={NIP} onNipChange={() => {}} onSelected={onSelected} />
      </Granica>,
    );
  });
  return host;
}

const lupa = (el: HTMLElement) =>
  el.querySelector<HTMLButtonElement>('button[aria-label="Wyszukaj w GUS lub historii kontrahentów"]');

async function kliknijLupe(el: HTMLElement) {
  const przycisk = lupa(el);
  expect(przycisk).not.toBeNull();
  await act(async () => przycisk!.click());
  await act(async () => {});
}

describe('GUS-01: wyjątek z wyszukiwania nabywcy nie zabiera formularza faktury', () => {
  it.each([
    {
      przypadek: 'brak połączenia',
      blad: () => new TypeError('Failed to fetch'),
      tekst: 'Nie udało się pobrać danych nabywcy, bo FaktWay nie odpowiedział',
      wyjscie: 'Wpisz je ręcznie albo kliknij lupę jeszcze raz',
    },
    {
      // Po wdrożeniu stara karta nie zna żadnej akcji, więc i faktury z niej się nie zapisze.
      przypadek: 'nowa wersja aplikacji po wdrożeniu',
      blad: () => new UnrecognizedActionError('Server Action "9c1d" was not found on the server.'),
      tekst: 'FaktWay ma nową wersję, a ta karta jest starsza, więc danych nabywcy nie pobraliśmy',
      wyjscie: 'faktury z tej karty nie zapiszesz. Odśwież stronę.',
    },
  ])('$przypadek: komunikat z wyjściem, formularz zostaje, lupa działa dalej', async ({ blad, tekst, wyjscie }) => {
    const data = { nip: NIP, name: 'Klient Testowy', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' };
    mocks.lookup.mockRejectedValueOnce(blad()).mockResolvedValueOnce({ success: true, data, source: 'gus' });
    const el = await render();

    await kliknijLupe(el);

    expect(mocks.lookup).toHaveBeenCalledWith(NIP);
    expect(el.textContent).not.toContain('Granica błędu strony');
    expect(el.textContent).toContain('Formularz faktury: pozycje wpisane');
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    const [komunikat, opcje] = mocks.toastError.mock.calls[0]!;
    expect(String(komunikat)).toContain(tekst);
    expect(String(komunikat)).toContain(wyjscie);
    expect(String(komunikat)).not.toMatch(/Failed to fetch|Server Action/);
    // Dłuższy komunikat trwa jak błędy formularza faktury (10 s), nie domyślne 4 s.
    expect(opcje).toEqual(expect.objectContaining({ duration: 10000 }));
    expect(mocks.capture).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: expect.objectContaining({ obszar: 'nabywca-gus' }) }),
    );
    expect(onSelected).not.toHaveBeenCalled();

    // Lupa działa dalej: drugie kliknięcie uzupełnia dane nabywcy.
    expect(lupa(el)!.disabled).toBe(false);
    await kliknijLupe(el);
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
    expect(onSelected).toHaveBeenCalledWith(data);
  });

  it('odpowiedź bez wyjątku działa jak dotąd: dane nabywcy uzupełnione, bez zgłoszenia', async () => {
    const data = { nip: NIP, name: 'Klient Testowy', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' };
    mocks.lookup.mockResolvedValue({ success: true, data, source: 'gus' });
    const el = await render();

    await kliknijLupe(el);

    expect(onSelected).toHaveBeenCalledWith(data);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Uzupełniono danymi z GUS');
    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it('odmowa z akcji (bez wyjątku) działa jak dotąd: komunikat akcji, bez zgłoszenia', async () => {
    mocks.lookup.mockResolvedValue({ success: false, error: 'Nie znaleziono firmy o tym NIP w GUS.' });
    const el = await render();

    await kliknijLupe(el);

    expect(mocks.toastError).toHaveBeenCalledWith('Nie znaleziono firmy o tym NIP w GUS.');
    expect(mocks.capture).not.toHaveBeenCalled();
  });
});
