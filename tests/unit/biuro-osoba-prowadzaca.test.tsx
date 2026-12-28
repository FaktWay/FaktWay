// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

import { daneZWiersza } from './helpers/stan-klientow';

/**
 * Z-180: kto prowadzi klienta, od wierszy `biuro_osoby` do kliknięcia na liście. Atrapą jest baza, sesja i nawigacja;
 * strona, tablica i akcja są prawdziwe. Kto kogo może przypisać, sprawdza na bazie `tests/rls-biuro-osoba.test.ts`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
  addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
})) as typeof window.matchMedia;

const m = vi.hoisted(() => ({
  wiersze: [] as unknown[],
  osoby: { data: [] as unknown, error: null as { message: string } | null },
  biuro: true,
  zapis: vi.fn(),
  sesja: vi.fn(),
  push: vi.fn(),
  revalidate: vi.fn(),
}));

const klient = {
  rpc: async (nazwa: string, argumenty: unknown) => {
    if (nazwa === 'moje_biura') return { data: m.biuro ? ['biuro-1'] : [], error: null };
    if (nazwa === 'biuro_stan_miesiaca') return { data: m.wiersze, error: null };
    if (nazwa === 'biuro_klienci_bez_dostepu') return { data: 0, error: null };
    if (nazwa === 'biuro_osoby') return m.osoby;
    return m.zapis(nazwa, argumenty);
  },
  from: () => {
    throw new Error('ten test nie czyta tabel');
  },
};
// Paczka miesiąca (Z-181) pyta o swój stan zaraz po wejściu; sprawdza ją `biuro-paczka-ekran.test.tsx`.
vi.mock('@/app/actions/biuro-paczka', () => ({ stanPaczkiAction: async () => ({ success: true, stan: { trwa: null, blad: null, gotowe: [] } }) }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  usePathname: () => '/biuro/klienci',
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: m.push, prefetch: () => {}, refresh: () => {}, replace: () => {} }),
}));
vi.mock('next/cache', () => ({ revalidatePath: m.revalidate }));
vi.mock('@/lib/biuro/miesiac-klienta-dane', async (orig) => ({
  ...(await orig<object>()),
  czytajDaneKlientow: async (_klient: unknown, wiersze: BiuroStanMiesiacaRow[], miesiac: string) => wiersze.map((w) => daneZWiersza(w, miesiac)),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient, createAdminClient: () => klient }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireVerifiedUser: m.sesja }));

const { default: KlienciPage } = await import('@/app/(dashboard)/biuro/klienci/page');
const { przypiszOsobeAction } = await import('@/app/actions/biuro-osoba');

const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const ANNA = uuid(901);
const PIOTR = uuid(902);
const OLA = uuid(903);

const wiersz = (i: number, z: Partial<BiuroStanMiesiacaRow> = {}): BiuroStanMiesiacaRow => ({
  tenant_id: uuid(i), nazwa: `Firma ${String(i).padStart(2, '0')}`, nip: `99900000${String(i).padStart(2, '0')}`, rodzaj: 'dzialalnosc',
  pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0, najstarszy_miesiac_pytan: null, koszty_do_opisania: 0, dokumenty: 4,
  ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: null, dokumenty_komplet_kto: null, sprawdzone_wyjatki: [],
  zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null, ...z,
});

/** Trzy osoby; Anna jest właścicielką. `firmy`: numery firm, które prowadzą. */
const zespol = (ja: string, firmy: Partial<Record<string, number[]>> = {}) =>
  [[ANNA, 'Anna Nowak', 'wlasciciel'], [PIOTR, 'Piotr Lis', 'pracownik'], [OLA, 'Ola Żak', 'pracownik']].map(([user_id, nazwa, rola]) => ({
    biuro_id: uuid(900), user_id, nazwa, rola, ja: user_id === ja, widok: null, firmy: (firmy[user_id!] ?? []).map(uuid),
  }));

let host: HTMLDivElement;
let root: Root;

async function otworz(ile: number, osoby: unknown = [], adres = '?miesiac=2026-11') {
  m.wiersze = Array.from({ length: ile }, (_, i) => wiersz(i + 1, i + 1 > 4 ? { rodzaj: 'spolka' } : {}));
  m.osoby = { data: osoby, error: null };
  window.history.replaceState(null, '', `/biuro/klienci${adres}`);
  await odswiez();
}
async function odswiez() {
  const strona = await KlienciPage({ searchParams: Promise.resolve({ miesiac: '2026-11' }) });
  await act(async () => root.render(strona));
}
const tekst = () => host.textContent ?? '';
const wiersze = () => [...host.querySelectorAll<HTMLElement>('tbody tr')];
const prowadzi = () => wiersze().map((w) => w.querySelector('[data-prowadzi]')?.textContent);
const pola = () => wiersze().map((w) => w.querySelector<HTMLElement>('[role="checkbox"]')!);
const zaznaczone = () => pola().flatMap((p, i) => (p.getAttribute('aria-checked') === 'true' ? [i + 1] : []));
const pasek = () => host.querySelector<HTMLElement>('[aria-label="Zaznaczeni klienci"]');
const wszyscy = () => pasek()!.querySelector<HTMLElement>('[role="checkbox"]')!;
const przyciski = () => [...pasek()!.querySelectorAll('button')].filter((b) => b.getAttribute('role') !== 'checkbox').map((b) => b.textContent);
const zdania = () => [...pasek()!.querySelectorAll('[role="status"] p')].map((p) => p.textContent);
let klikniecia = 0;
async function kliknij(e: Element | null | undefined) {
  klikniecia += 1;
  await act(async () => (e as HTMLElement).click());
}
const przycisk = (nazwa: string) => [...pasek()!.querySelectorAll('button')].find((b) => b.textContent === nazwa);
async function przypisz(osoba: string) {
  await kliknij(przycisk('Przypisz osobę'));
  await kliknij([...document.body.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent === osoba));
}
/** Odpowiedź bazy: domyślnie wszystko zapisane. */
const odpowiedz = (inaczej: Record<number, { wynik: string; osoba: string | null }> = {}) =>
  m.zapis.mockImplementation(async (_n: string, { p_firmy, p_osoba }: { p_firmy: string[]; p_osoba: string | null }) => ({
    data: p_firmy.map((tenant_id) => ({ tenant_id, ...(inaczej[Number(tenant_id.slice(-12))] ?? { wynik: 'zapisano', osoba: p_osoba }) })), error: null,
  }));
const wyslane = () => m.zapis.mock.calls.map(([nazwa, a]) => [nazwa, (a.p_firmy as string[]).map((f) => Number(f.slice(-12))), a.p_osoba, a.p_zastane]);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-23T12:00:00Z'), toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.biuro = true;
  m.sesja.mockReset().mockResolvedValue({ supabase: klient, user: { id: ANNA, email: null } });
  m.push.mockReset();
  m.revalidate.mockReset();
  m.zapis.mockReset();
  odpowiedz();
  klikniecia = 0;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('biuro z jedną osobą', () => {
  it('nie ma nazwisk, pól ani paska; druga osoba je włącza, a wszyscy klienci są wtedy bez osoby', async () => {
    await otworz(3, zespol(ANNA).slice(0, 1));
    expect([pasek(), host.querySelector('[role="checkbox"]'), host.querySelector('[data-prowadzi]')]).toEqual([null, null, null]);
    expect(tekst()).not.toMatch(/prowadz|Zaznacz/i);
    expect(host.querySelectorAll('thead th')).toHaveLength(7);

    await otworz(3, zespol(ANNA).slice(0, 2));
    expect(prowadzi()).toEqual(['Bez osoby prowadzącej', 'Bez osoby prowadzącej', 'Bez osoby prowadzącej']);
    expect(pasek()).not.toBeNull();
  });

  it('nieudany odczyt osób: lista zostaje, a zdanie mówi, czego nie wiadomo', async () => {
    await otworz(3);
    m.osoby = { data: null, error: { message: 'awaria' } };
    await odswiez();
    expect(wiersze()).toHaveLength(3);
    expect(tekst()).toContain('Nie udało się sprawdzić, kto prowadzi klientów.');
    expect(pasek()).toBeNull();
  });
});

describe('właściciel biura', () => {
  it('przy kliencie stoi nazwisko, „Ty” albo brak osoby, w tabeli i na karcie', async () => {
    await otworz(3, zespol(ANNA, { [ANNA]: [1], [PIOTR]: [2] }));
    const oczekiwane = ['Prowadzi: Ty', 'Prowadzi: Piotr Lis', 'Bez osoby prowadzącej'];
    expect(prowadzi()).toEqual(oczekiwane);
    expect([...host.querySelectorAll('ul[aria-label="Klienci"] > li [data-prowadzi]')].map((e) => e.textContent)).toEqual(oczekiwane);
  });

  it('zaznacza wszystkich widocznych po filtrach i przypisuje ich jednym wywołaniem', async () => {
    await otworz(6, zespol(ANNA), '?miesiac=2026-11&rodzaj=spolka');
    expect(przyciski()).toEqual([]);
    await kliknij(wszyscy());
    expect(pasek()!.textContent).toContain('Zaznaczono 2 klientów');
    await przypisz('Piotr Lis');
    expect(wyslane()).toEqual([['biuro_przypisz_osobe', [5, 6], PIOTR, [null, null]]]);
    expect(zdania()).toEqual(['Przypisano 2 klientów. Prowadzi: Piotr Lis.']);
    expect(zaznaczone()).toEqual([]);
    // Przycisk zniknął z zaznaczeniem, więc klawiatura zostaje przy wyniku.
    expect(document.activeElement?.textContent).toBe('Przypisano 2 klientów. Prowadzi: Piotr Lis.');
    expect(m.revalidate.mock.calls).toEqual([['/biuro'], ['/biuro/klienci'], ['/biuro/klient/[tenantId]', 'page']]);
  });

  it('przy zaznaczonej części pole „wszyscy” ma kreskę, a ptaszek dopiero przy całości', async () => {
    await otworz(2, zespol(ANNA));
    const znak = () => [wszyscy().getAttribute('aria-checked'), wszyscy().querySelector('path')?.getAttribute('d')];
    await kliknij(pola()[0]);
    const [czesc, kreska] = znak();
    await kliknij(pola()[1]);
    const [calosc, ptaszek] = znak();
    expect([czesc, calosc]).toEqual(['mixed', 'true']);
    expect(kreska).toBeTruthy();
    expect(kreska).not.toBe(ptaszek);
    // Zaznaczony wiersz ma ten sam ptaszek.
    expect(pola()[0]!.querySelector('path')?.getAttribute('d')).toBe(ptaszek);
  });

  it('45 działalności dla trzech osób, zaznaczanych po jednej, to 51 kliknięć', async () => {
    await otworz(45, zespol(ANNA));
    const osoby = ['Anna Nowak (Ty)', 'Ola Żak', 'Piotr Lis'];
    for (const [nr, osoba] of osoby.entries()) {
      for (let i = nr * 15; i < nr * 15 + 15; i += 1) await kliknij(pola()[i]);
      await przypisz(osoba);
    }
    expect(klikniecia).toBe(51);
    expect(wyslane().map(([, firmy, osoba]) => [(firmy as number[]).length, osoba])).toEqual([[15, ANNA], [15, OLA], [15, PIOTR]]);
  }, 20_000);

  it('zaznaczeni schowani przez filtr zostają, a pasek mówi, ilu ich jest', async () => {
    await otworz(6, zespol(ANNA));
    await kliknij(pola()[0]);
    await otworz(6, zespol(ANNA), '?miesiac=2026-11&rodzaj=spolka');
    await kliknij(pola()[0]);
    expect(pasek()!.textContent).toContain('Zaznaczono 2 klientów, w tym 1 poza filtrami');
    await przypisz('Bez osoby prowadzącej');
    expect(wyslane()).toEqual([['biuro_przypisz_osobe', [1, 5], null, [null, null]]]);
    expect(zdania()).toEqual(['2 klienci zostali bez osoby prowadzącej.']);
  });

  it('firma, która zniknęła z listy, wypada z zaznaczonych', async () => {
    await otworz(3, zespol(ANNA));
    await kliknij(wszyscy());
    await otworz(2, zespol(ANNA));
    expect(pasek()!.textContent).toContain('Zaznaczono 2 klientów');
    await przypisz('Piotr Lis');
    expect(wyslane()[0]![1]).toEqual([1, 2]);
  });

  it('osoba bez dostępu: firmy, do których go brakuje, są wymienione, a baza dostaje, kogo widać przy każdej', async () => {
    odpowiedz({ 4: { wynik: 'bez_zmian', osoba: OLA }, 2: { wynik: 'bez_dostepu', osoba: null }, 3: { wynik: 'bez_dostepu', osoba: PIOTR } });
    await otworz(4, zespol(ANNA, { [PIOTR]: [3], [OLA]: [4] }));
    await kliknij(wszyscy());
    await przypisz('Ola Żak');
    expect(wyslane()[0]![3]).toEqual([null, null, PIOTR, OLA]);
    expect(zdania()).toEqual([
      'Przypisano 1 klienta. Prowadzi: Ola Żak.',
      'Bez zmian, bo tak już było: 1 klient.',
      'Nie przypisano, bo Ola Żak nie ma dostępu do tych firm: Firma 02, Firma 03. Dostęp daje właściciel firmy zaproszeniem.',
    ]);
  });
});

describe('pracownik', () => {
  it('ma „Biorę” dla cudzych i wolnych, „Oddaję” dla swoich i żadnej listy osób', async () => {
    await otworz(3, zespol(PIOTR, { [PIOTR]: [1], [OLA]: [2] }));
    expect(przyciski()).toEqual([]);
    await kliknij(pola()[0]);
    expect(przyciski()).toEqual(['Oddaję']);
    await kliknij(pola()[2]);
    expect(przyciski()).toEqual(['Biorę', 'Oddaję']);
    await kliknij(przycisk('Oddaję'));
    expect(wyslane()).toEqual([['biuro_przypisz_osobe', [1], null, [PIOTR]]]);
  });

  it('klient wzięty chwilę wcześniej zostaje przy tamtej osobie, a ekran mówi przy której', async () => {
    odpowiedz({ 3: { wynik: 'zajete', osoba: OLA } });
    await otworz(3, zespol(PIOTR));
    await kliknij(pola()[0]);
    await kliknij(pola()[2]);
    await kliknij(przycisk('Biorę'));
    expect(wyslane()).toEqual([['biuro_przypisz_osobe', [1, 3], PIOTR, [null, null]]]);
    expect(zdania()).toEqual(['Przypisano 1 klienta. Prowadzi: Ty.', 'Bez zmian, bo prowadzi już ktoś inny: Firma 03 (Ola Żak).']);
  });
});

it('kliknięcie w pole i obok niego nie otwiera klienta, a w resztę wiersza tak', async () => {
  await otworz(1, zespol(ANNA));
  await kliknij(pola()[0]);
  await kliknij(wiersze()[0]!.querySelector('[data-zaznaczenie]'));
  expect(m.push).not.toHaveBeenCalled();
  await kliknij(wiersze()[0]!.querySelector('[data-prowadzi]'));
  expect(m.push).toHaveBeenCalledOnce();
});

describe('akcja', () => {
  const wejscie = { firmy: [{ tenantId: uuid(1), zastana: null }], osoba: PIOTR };

  it.each([
    ['bez firm', { ...wejscie, firmy: [] }],
    ['zły identyfikator firmy', { ...wejscie, firmy: [{ tenantId: 'x', zastana: null }] }],
    ['zła osoba', { ...wejscie, osoba: 'x' }],
  ])('%s: odmowa bez zapisu', async (_opis, zle) => {
    expect(await przypiszOsobeAction(zle)).toEqual({ success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' });
    expect(m.zapis).not.toHaveBeenCalled();
  });

  it('osoba spoza biura nie dochodzi do bazy', async () => {
    m.biuro = false;
    expect(await przypiszOsobeAction(wejscie)).toMatchObject({ success: false });
    expect(m.zapis).not.toHaveBeenCalled();
  });

  it('odmowa bazy i awaria mówią co innego, zaznaczenie zostaje, a strona się nie odświeża', async () => {
    m.zapis.mockResolvedValue({ data: null, error: { code: '42501', message: 'insufficient_role' } });
    await otworz(2, zespol(ANNA));
    await kliknij(wszyscy());
    await przypisz('Piotr Lis');
    expect(zdania()).toEqual([expect.stringContaining('Nie zapisano. Nie masz już dostępu')]);
    expect(zaznaczone()).toEqual([1, 2]);
    m.zapis.mockResolvedValue({ data: null, error: { code: '08006', message: 'awaria' } });
    await przypisz('Piotr Lis');
    expect(zdania()).toEqual(['Nie udało się zapisać. Spróbuj ponownie za chwilę.']);
    expect(m.revalidate).not.toHaveBeenCalled();
  });
});
