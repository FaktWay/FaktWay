// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

/**
 * Z-027: ekran „Dziś” biura od wierszy z bazy do tekstu na stronie. Atrapą jest
 * baza (RPC), sesja i nawigacja; `router.refresh()` renderuje stronę od nowa,
 * tak jak robi to Next, więc test widzi całą drogę od kliknięcia do danych.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  stan: { data: [] as unknown, error: null as { message: string } | null },
  rpc: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  useRouter: () => ({ refresh: mocks.refresh, prefetch: () => {}, push: () => {}, replace: () => {} }),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true }));
const klient = { rpc: mocks.rpc };
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient }));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ supabase: klient }) }));

const { default: Dzis } = await import('@/app/(dashboard)/biuro/page');

let nr = 0;
function wiersz(zmiany: Partial<BiuroStanMiesiacaRow> = {}): BiuroStanMiesiacaRow {
  nr += 1;
  return {
    tenant_id: `t-${nr}`, nazwa: `Firma ${nr}`, nip: '1234567890', rodzaj: 'dzialalnosc', pytania_otwarte: 0,
    najstarsze_pytanie_o: null, koszty_do_opisania: 0, dokumenty: 3, ksef_podlaczony: true, dokumenty_komplet_o: null,
    dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null,
    ...zmiany,
  };
}
const ile = (n: number, zmiany: Partial<BiuroStanMiesiacaRow>) => Array.from({ length: n }, () => wiersz(zmiany));
const CZEKA = { pytania_otwarte: 1, najstarsze_pytanie_o: '2026-12-20T10:00:00Z' };
const DECYZJA = { koszty_do_opisania: 2 };
const SPOLKA = { rodzaj: 'spolka' } as const;
const KOMPLET = { rodzaj: 'spolka', dokumenty_komplet_o: '2026-12-05T10:00:00Z' } as const;
const ZATWIERDZONY = { zatwierdzono_o: '2026-12-10T10:00:00Z' };

let host: HTMLElement;
let root: Root;

async function renderuj(miesiac = '2026-11') {
  const strona = (await Dzis({ searchParams: Promise.resolve({ miesiac }) })) as ReactElement;
  await act(async () => root.render(strona));
}
async function otworz(wiersze: BiuroStanMiesiacaRow[], miesiac?: string) {
  mocks.stan = { data: wiersze, error: null };
  await renderuj(miesiac);
}
const tekst = () => host.textContent ?? '';
const linki = () =>
  [...host.querySelectorAll<HTMLAnchorElement>('a[href^="/biuro/klient/"]')].map((a) => a.getAttribute('href'));
const nazwy = () => [...host.querySelectorAll('a[href^="/biuro/klient/"]')].map((a) => a.textContent);
const zdanieFirmy = (nazwa: string) =>
  [...host.querySelectorAll('li')].find((li) => li.querySelector('a')?.textContent === nazwa)?.textContent?.replace(nazwa, '');
const wywolaniaStanu = () => mocks.rpc.mock.calls.filter(([nazwa]) => nazwa === 'biuro_stan_miesiaca');

function widocznosc(stan: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: stan });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  nr = 0;
  // 00:30 w Warszawie: w UTC jest jeszcze 22 grudnia.
  vi.useFakeTimers({ now: new Date('2026-12-22T23:30:00Z'), toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.stan = { data: [], error: null };
  mocks.rpc.mockReset().mockImplementation(async (nazwa: string) =>
    nazwa === 'moje_biura' ? { data: ['biuro-1'], error: null } : mocks.stan,
  );
  mocks.refresh.mockReset().mockImplementation(() => void renderuj());
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(document, 'visibilityState');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('podsumowanie', () => {
  it('liczy 31, 9 i 5 działalności oraz 12 z 15 spółek', async () => {
    await otworz([
      ...ile(20, {}), ...ile(11, ZATWIERDZONY), ...ile(9, CZEKA), ...ile(5, DECYZJA),
      ...ile(12, KOMPLET), ...ile(3, SPOLKA),
    ]);
    expect(tekst()).toContain('45 działalności: 31 gotowych, 9 czeka na odpowiedź, 5 do Twojej decyzji');
    expect(tekst()).toContain('15 spółek: 12 ma komplet dokumentów');
  });

  it.each([
    [1, '1 działalność: 1 gotowa, 0 czeka na odpowiedź, 0 do Twojej decyzji'],
    [2, '2 działalności: 2 gotowe, 0 czeka na odpowiedź, 0 do Twojej decyzji'],
    [5, '5 działalności: 5 gotowych, 0 czeka na odpowiedź, 0 do Twojej decyzji'],
    [22, '22 działalności: 22 gotowe, 0 czeka na odpowiedź, 0 do Twojej decyzji'],
  ])('odmiana gotowych działalności: %i', async (n, zdanie) => {
    await otworz(ile(n, {}));
    expect(tekst()).toContain(zdanie);
  });

  it.each([
    [1, '1 działalność: 0 gotowych, 1 czeka na odpowiedź'],
    [2, '2 działalności: 0 gotowych, 2 czekają na odpowiedź'],
    [5, '5 działalności: 0 gotowych, 5 czeka na odpowiedź'],
    [22, '22 działalności: 0 gotowych, 22 czekają na odpowiedź'],
  ])('odmiana czekających: %i', async (n, zdanie) => {
    await otworz(ile(n, CZEKA));
    expect(tekst()).toContain(zdanie);
  });

  it.each([
    [1, '1 spółka: 1 ma komplet dokumentów'],
    [2, '2 spółki: 2 mają komplet dokumentów'],
    [5, '5 spółek: 5 ma komplet dokumentów'],
    [22, '22 spółki: 22 mają komplet dokumentów'],
  ])('odmiana spółek: %i', async (n, zdanie) => {
    await otworz(ile(n, KOMPLET));
    expect(tekst()).toContain(zdanie);
  });

  it('zero spółek z kompletem jest napisane, a rodzaj, którego biuro nie ma, znika', async () => {
    await otworz(ile(2, SPOLKA));
    expect(tekst()).toContain('2 spółki: 0 ma komplet dokumentów');
    expect(tekst()).not.toContain('działalności');
    await otworz([wiersz()]);
    expect(tekst()).not.toContain('spół');
  });

  it('gotowa działalność bez KSeF jest w podsumowaniu wydzielona', async () => {
    await otworz([wiersz(), wiersz({ ksef_podlaczony: false })]);
    expect(tekst()).toContain('2 działalności: 2 gotowe (w tym 1 bez KSeF), 0 czeka na odpowiedź');
  });
});

describe('lista pracy', () => {
  it('kolejność: do decyzji, czeka od najstarszego pytania, brak dokumentów, bez KSeF', async () => {
    await otworz([
      wiersz({ nazwa: 'Bez KSeF', ksef_podlaczony: false }),
      wiersz({ nazwa: 'Czeka krótko', ...CZEKA, najstarsze_pytanie_o: '2026-12-21T10:00:00Z' }),
      wiersz({ nazwa: 'Czeka bez daty', pytania_otwarte: 1 }),
      wiersz({ nazwa: 'Bez dokumentów', ...SPOLKA }),
      wiersz({ nazwa: 'Czeka długo', ...CZEKA, najstarsze_pytanie_o: '2026-12-01T10:00:00Z' }),
      wiersz({ nazwa: 'Do decyzji', ...DECYZJA }),
      wiersz({ nazwa: 'Gotowa' }),
      wiersz({ nazwa: 'Zatwierdzona bez KSeF', ...ZATWIERDZONY, ksef_podlaczony: false }),
    ]);
    expect(nazwy()).toEqual(['Do decyzji', 'Czeka długo', 'Czeka krótko', 'Czeka bez daty', 'Bez dokumentów', 'Bez KSeF']);
  });

  it('firma z pytaniem i kosztem do opisania jest raz, a zdanie mówi o obu sprawach', async () => {
    await otworz([wiersz({ nazwa: 'Alfa', ...CZEKA, ...DECYZJA, ksef_podlaczony: false })]);
    expect(nazwy()).toEqual(['Alfa']);
    expect(zdanieFirmy('Alfa')).toBe('1 pytanie do klienta, najstarsze czeka 3 dni; do opisania 2 koszty');
  });

  it.each([
    ['2026-12-22T23:10:00Z', 'zadane dzisiaj'],
    ['2026-12-22T22:30:00Z', 'najstarsze czeka 1 dzień'],
    ['2026-12-18T10:00:00Z', 'najstarsze czeka 5 dni'],
    ['2026-12-01T10:00:00Z', 'najstarsze czeka 22 dni'],
    [null, 'czekają na odpowiedź'],
    ['zła data', 'czekają na odpowiedź'],
  ])('dni liczone w kalendarzu Warszawy: %s', async (od, koniec) => {
    await otworz([wiersz({ nazwa: 'Alfa', pytania_otwarte: 2, najstarsze_pytanie_o: od })]);
    expect(zdanieFirmy('Alfa')).toBe(`2 pytania do klienta, ${koniec}`);
  });

  it.each([
    [{ koszty_do_opisania: 1 }, 'Do opisania 1 koszt'],
    [{ koszty_do_opisania: 5 }, 'Do opisania 5 kosztów'],
    [SPOLKA, 'Dokumenty nie są oznaczone jako kompletne'],
    [{ ksef_podlaczony: false }, 'Klient nie ma podłączonego KSeF'],
  ])('zdanie dla %o', async (zmiany, zdanie) => {
    await otworz([wiersz({ nazwa: 'Alfa', ...zmiany })]);
    expect(zdanieFirmy('Alfa')).toBe(zdanie);
  });

  it('link prowadzi do klienta w wybranym miesiącu', async () => {
    await otworz([wiersz({ tenant_id: 'firma-a', ...DECYZJA })], '2026-10');
    expect(linki()).toEqual(['/biuro/klient/firma-a?miesiac=2026-10']);
  });

  it('gotowe i zatwierdzone to sama liczba z linkiem do zakładki Klienci', async () => {
    await otworz([wiersz(DECYZJA), ...ile(3, {}), ...ile(2, ZATWIERDZONY)]);
    const link = host.querySelector('a[href="/biuro/klienci?miesiac=2026-11"]');
    expect(link?.textContent).toBe('5 klientów z miesiącem gotowym albo zatwierdzonym');
    expect(linki()).toHaveLength(1);
  });
});

describe('pusto i błąd', () => {
  it('klienci bez spraw: komunikat pustej listy pracy', async () => {
    await otworz([wiersz()]);
    expect(tekst()).toContain('Nie ma nic do zrobienia');
    expect(tekst()).not.toContain('Biuro nie ma jeszcze klientów');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('zatwierdzony miesiąc z nową sprawą jest na liście i w podsumowaniu, a ekran nie mówi, że spraw nie ma', async () => {
    await otworz([
      wiersz({ nazwa: 'Alfa', ...ZATWIERDZONY, ...CZEKA }),
      wiersz({ nazwa: 'Beta', ...ZATWIERDZONY, ...DECYZJA }),
      wiersz({ nazwa: 'Gamma', ...ZATWIERDZONY }),
    ]);
    expect(nazwy()).toEqual(['Beta', 'Alfa']);
    expect(zdanieFirmy('Alfa')).toBe('1 pytanie do klienta, najstarsze czeka 3 dni; miesiąc jest już zatwierdzony');
    expect(zdanieFirmy('Beta')).toBe('Do opisania 2 koszty; miesiąc jest już zatwierdzony');
    expect(tekst()).toContain('3 działalności: 1 gotowa, 1 czeka na odpowiedź, 1 do Twojej decyzji');
    expect(tekst()).toContain('1 klient z miesiącem gotowym albo zatwierdzonym');
    expect(tekst()).not.toContain('Nie ma nic do zrobienia');
  });

  it('błąd odczytu: inny komunikat, a „Spróbuj ponownie” czyta bazę od nowa i pokazuje listę', async () => {
    mocks.stan = { data: null, error: { message: 'baza nie odpowiada' } };
    await renderuj();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Nie udało się wczytać klientów');
    expect(tekst()).not.toContain('Nie ma nic do zrobienia');

    mocks.stan = { data: [wiersz({ nazwa: 'Alfa', ...DECYZJA })], error: null };
    const przycisk = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Spróbuj ponownie')!;
    await act(async () => przycisk.click());
    await vi.waitFor(() => expect(nazwy()).toEqual(['Alfa']));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(wywolaniaStanu()).toHaveLength(2);
  });

  it('za dużo firm: ponowienie nic nie da, więc nie ma przycisku', async () => {
    await otworz(ile(1000, {}));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Napisz do nas');
    expect(host.querySelector('button')).toBeNull();
  });
});

describe('odczyt danych', () => {
  it.each([0, 1, 60])('jedno wywołanie funkcji bazy przy %i firmach', async (n) => {
    await otworz(ile(n, CZEKA));
    expect(wywolaniaStanu()).toEqual([['biuro_stan_miesiaca', { p_miesiac: '2026-11-01' }]]);
  });

  it('powrót do karty przeglądarki pokazuje świeże dane, a wyjście z niej nic nie czyta', async () => {
    await otworz([wiersz({ nazwa: 'Alfa', ...DECYZJA })]);
    mocks.stan = { data: [wiersz({ nazwa: 'Beta', ...CZEKA })], error: null };
    await act(async () => widocznosc('hidden'));
    expect(mocks.refresh).not.toHaveBeenCalled();
    await act(async () => widocznosc('visible'));
    await vi.waitFor(() => expect(nazwy()).toEqual(['Beta']));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('bez internetu powrót do karty zostawia ekran, a po wyjściu ze strony nic nie nasłuchuje', async () => {
    const siec = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await otworz([wiersz()]);
    await act(async () => widocznosc('visible'));
    expect(mocks.refresh).not.toHaveBeenCalled();
    siec.mockReturnValue(true);
    await act(async () => root.render(null));
    await act(async () => widocznosc('visible'));
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});

describe('najbliższe terminy', () => {
  const terminy = () => [...host.querySelectorAll('[aria-labelledby="dzis-terminy"] li')].map((li) => li.textContent);

  it('dwa najbliższe dni od dziś, sama data i nazwa', async () => {
    await otworz([wiersz()]);
    // 20.12.2026 (niedziela) przesuwa się na 21.12, już minął; 25.12 to święto, więc 28.12.
    expect(terminy()).toEqual(['28.12.2026VAT i JPK_V7 klientów, którzy rozliczają VAT', '20.01.2027ZUS i podatek dochodowy']);
  });

  it('są podpisane jako terminy działalności, bo kalendarz opisuje tylko je; samym spółkom ich nie pokazuje', async () => {
    await otworz([wiersz(), wiersz(KOMPLET)]);
    expect(host.querySelector('#dzis-terminy')?.textContent).toBe('Najbliższe terminy działalności');
    // Wiersz z bazy nie mówi, kto płaci VAT ani czy rozlicza się kwartalnie, więc ekran tego nie udaje.
    expect(tekst()).toContain('Nie każdy termin dotyczy każdego klienta');
    expect(tekst()).not.toContain('JPK_V7M');
    await otworz([wiersz(KOMPLET)]);
    expect(terminy()).toEqual([]);
    expect(tekst()).not.toContain('Najbliższe terminy');
  });

  it('dzień terminu jeszcze się liczy', async () => {
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
    await otworz([wiersz()]);
    expect(terminy()[0]).toBe('28.12.2026VAT i JPK_V7 klientów, którzy rozliczają VAT');
  });
});
