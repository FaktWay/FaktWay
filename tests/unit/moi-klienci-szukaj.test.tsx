// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatPlMoney } from '@/lib/format/pl';

/**
 * Z-008: ekran „Moi klienci” od wierszy funkcji bazy (00185) do karty, bez
 * atrapy `czytajMoichKlientow`, i wyszukiwanie po nazwie i NIP dla 60 firm.
 * Atrapy tylko dla odpowiedzi bazy, routera i akcji przełączania firmy.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Wiersz = Record<string, unknown>;
const mocks = vi.hoisted(() => ({ wiersze: [] as Record<string, unknown>[], stop: vi.fn(async () => false) }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('sonner', () => ({ toast: { error: () => {} } }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: vi.fn() }));
vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: mocks.stop,
}));
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: async () => ({
    tenantId: 'firma-0',
    supabase: { rpc: async () => ({ data: mocks.wiersze, error: null }) },
  }),
}));

const { default: MoiKlienciPage } = await import('@/app/(dashboard)/moi-klienci/page');

function wiersz(z: Wiersz = {}): Wiersz {
  return {
    organization_id: 'firma-0',
    name: 'Alfa sp. z o.o.',
    nip: '1234567890',
    role: 'accountant',
    expenses_to_review: 0,
    overdue_count: 0,
    overdue_grosze: 0,
    overdue_foreign_count: 0,
    unknown_environment_count: 0,
    has_ksef_credentials: false,
    ksef_verified_at: null,
    ksef_verified_environment: null,
    ksef_certificate_expiry: null,
    vat_exemption_basis: null,
    ksiegowosc_enabled: false,
    ...z,
  };
}

let host: HTMLDivElement;
let root: Root;

async function otworz(wiersze: Wiersz[]) {
  mocks.wiersze = wiersze;
  const strona = await MoiKlienciPage();
  act(() => root.render(strona));
}

const pole = () => host.querySelector<HTMLInputElement>('input[type="search"]');
const karty = () => [...host.querySelectorAll('ul[aria-label="Firmy"] > li')];
const nazwy = () => karty().map((k) => k.querySelector('[data-slot="card-title"]')?.textContent);

function wpisz(tekst: string) {
  const input = pole()!;
  act(() => {
    // React śledzi wartość pola, więc zmiana idzie przez setter prototypu, jak wpis z klawiatury.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, tekst);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** Wartość pozycji karty po etykiecie. */
function pozycja(karta: Element, etykieta: string): string | null {
  const dt = [...karta.querySelectorAll('dt')].find((e) => e.textContent === etykieta);
  return dt?.nextElementSibling?.textContent ?? null;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-10T09:00:00Z') });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe('karta firmy: liczby z wierszy bazy', () => {
  it('każda karta ma liczby swojej firmy, termin tylko przy włączonym module', async () => {
    await otworz([
      wiersz({
        name: 'Beta S.A.', organization_id: 'firma-b', expenses_to_review: 7, overdue_count: 2,
        overdue_grosze: 273050, overdue_foreign_count: 1, has_ksef_credentials: true,
        ksef_verified_at: '2026-10-01T00:00:00Z', ksef_verified_environment: 'test', ksiegowosc_enabled: true,
      }),
      wiersz({ expenses_to_review: 1 }),
    ]);
    expect(nazwy()).toEqual(['Alfa sp. z o.o.', 'Beta S.A.']);
    const [alfa, beta] = karty();

    expect(pozycja(alfa!, 'Koszty do opisania')).toBe('1');
    expect(pozycja(alfa!, 'Po terminie')).toBe('Brak');
    expect(pozycja(alfa!, 'KSeF')).toBe('Brak certyfikatu');
    expect(pozycja(alfa!, 'Najbliższy termin')).toBeNull();

    expect(pozycja(beta!, 'Koszty do opisania')).toBe('7');
    expect(pozycja(beta!, 'Po terminie')).toBe(`2 faktury, ${formatPlMoney(2730.5)} zł`);
    expect(beta!.textContent).toContain('Poza sumą: 1 faktura w walucie obcej');
    expect(pozycja(beta!, 'KSeF')).toBe('Połączono');
    expect(pozycja(beta!, 'Najbliższy termin')).toBe('20.11.2026, ZUS i podatek dochodowy');
  });
});

describe('wyszukiwanie na liście', () => {
  /** 60 firm: „Firma 00” … „Firma 57” i dwie z nazwą do szukania. */
  const szescdziesiat = () => [
    ...Array.from({ length: 58 }, (_, i) =>
      wiersz({
        organization_id: `firma-${i}`,
        name: `Firma ${String(i).padStart(2, '0')}`,
        nip: `94800${String(i).padStart(5, '0')}`,
      }),
    ),
    wiersz({ organization_id: 'z', name: 'Żółta Łódź  sp. z o.o.', nip: '5260250274' }),
    wiersz({ organization_id: 'k', name: 'Kwiaciarnia Róża', nip: '7010001112' }),
  ];

  it('bez wpisu widać wszystkie 60 firm', async () => {
    await otworz(szescdziesiat());
    expect(karty()).toHaveLength(60);
    expect(pole()?.getAttribute('aria-label')).toBe('Szukaj po nazwie lub NIP');
  });

  it.each([
    ['fragment nazwy', 'kwiac', 'Kwiaciarnia Róża'],
    ['wielkie litery i spacje na brzegach', '  RÓŻA ', 'Kwiaciarnia Róża'],
    ['bez polskich znaków', 'zolta lodz sp', 'Żółta Łódź  sp. z o.o.'],
    ['NIP bez kresek', '5260250274', 'Żółta Łódź  sp. z o.o.'],
    ['NIP z kreskami', '526-025-02-74', 'Żółta Łódź  sp. z o.o.'],
    ['NIP ze spacjami i PL', 'PL 526 025 02 74', 'Żółta Łódź  sp. z o.o.'],
    ['NIP skopiowany z karty razem z etykietą', 'NIP 5260250274', 'Żółta Łódź  sp. z o.o.'],
    ['NIP z etykietą i dwukropkiem', 'NIP: 526-025-02-74', 'Żółta Łódź  sp. z o.o.'],
    ['fragment NIP z kreską na końcu', '526-025-', 'Żółta Łódź  sp. z o.o.'],
  ])('%s zawęża listę', async (_opis, tekst, nazwa) => {
    await otworz(szescdziesiat());
    wpisz(tekst);
    expect(nazwy()).toEqual([nazwa]);
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Pokazano 1 z 60 firm');
  });

  it('sama kreska nie pasuje do każdego NIP', async () => {
    await otworz(szescdziesiat());
    wpisz('-');
    expect(karty()).toHaveLength(0);
  });

  it('pusty wynik: komunikat, a „Wyczyść” przywraca całą listę', async () => {
    await otworz(szescdziesiat());
    wpisz('nie ma takiej');
    expect(karty()).toHaveLength(0);
    expect(host.textContent).toContain('Nie znaleziono firmy „nie ma takiej”');
    const wyczysc = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Wyczyść wyszukiwanie');
    act(() => wyczysc!.click());
    expect(karty()).toHaveLength(60);
    expect(pole()!.value).toBe('');
    expect(document.activeElement).toBe(pole());
  });

  it('przy jednej firmie nie ma czego szukać, więc pola nie ma', async () => {
    await otworz([wiersz()]);
    expect(karty()).toHaveLength(1);
    expect(pole()).toBeNull();
  });
});
