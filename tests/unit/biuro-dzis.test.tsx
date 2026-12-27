// @vitest-environment jsdom
import { act, startTransition, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DaneStanu } from '@/lib/biuro/miesiac-klienta-dane';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

import { memoryClient } from './helpers/baza-w-pamieci';
import { daneZWiersza, kwotyZatwierdzone } from './helpers/stan-klientow';

/**
 * Z-027: ekran „Dziś” biura od wierszy z bazy do tekstu na stronie. Atrapą jest
 * baza (RPC), sesja i nawigacja; `router.refresh()` renderuje stronę od nowa,
 * tak jak robi to Next, więc test widzi całą drogę od kliknięcia do danych.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  stan: { data: [] as unknown, error: null as { message: string } | null },
  pojazdy: { data: [] as unknown, error: null as { message: string } | null },
  /** Dane firmy (`tenant_id`), których nie da się wyczytać z liczb jej wiersza. */
  dane: {} as Record<string, object>,
  odczytyStanow: vi.fn(),
  otworz: vi.fn(),
  push: vi.fn(),
  rpc: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  useRouter: () => ({ refresh: mocks.refresh, prefetch: () => {}, push: mocks.push, replace: () => {} }),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: mocks.otworz }));
vi.mock('@/lib/biuro/miesiac-klienta-dane', async (orig) => ({
  ...(await orig<object>()),
  // Dane firmy z liczb jej wiersza; od wierszy bazy idzie `biuro-stan-z-jednego-miejsca.test.tsx`.
  czytajDaneKlientow: async (_klient: unknown, wiersze: BiuroStanMiesiacaRow[], miesiac: string) => {
    mocks.odczytyStanow(miesiac);
    return wiersze.map((w) => daneZWiersza(w, miesiac, mocks.dane[w.tenant_id]));
  },
}));
/** Żadnego „Sprawdzone” w starszych miesiącach: każdy odczyt tabeli jest pusty. */
const klient = { rpc: mocks.rpc, from: (tabela: string) => memoryClient({}).from(tabela) };
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient }));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ supabase: klient }) }));

const { stanFirmy } = await import('@/lib/biuro/stan-klienta');
const { STANY } = await import('@/lib/biuro/adresy');
const { default: Dzis } = await import('@/app/(dashboard)/biuro/page');
const { zKwotamiBiura } = await import('@/lib/biuro/kwota-biura');

let nr = 0;
function wiersz(zmiany: Partial<BiuroStanMiesiacaRow> = {}): BiuroStanMiesiacaRow {
  nr += 1;
  return {
    tenant_id: `t-${nr}`, nazwa: `Firma ${nr}`, nip: '1234567890', rodzaj: 'dzialalnosc', pytania_otwarte: 0,
    najstarsze_pytanie_o: null, starsze_pytania: 0, najstarszy_miesiac_pytan: null, koszty_do_opisania: 0, dokumenty: 3,
    ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: null,
    dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null,
    ...zmiany,
  };
}
const ile = (n: number, zmiany: Partial<BiuroStanMiesiacaRow>) => Array.from({ length: n }, () => wiersz(zmiany));
const CZEKA = { pytania_otwarte: 1, najstarsze_pytanie_o: '2026-12-20T10:00:00Z' };
const DECYZJA = { koszty_do_opisania: 2 };
const SPOLKA = { rodzaj: 'spolka' } as const;
const KOMPLET = { rodzaj: 'spolka', dokumenty_komplet_o: '2026-12-05T10:00:00Z' } as const;
const BEZ_KSEF = { ksef_podlaczony: false };
/** Jeszcze 9 listopada w UTC, w Warszawie już 10. */
const WYGASL = { ...BEZ_KSEF, ksef_certyfikat_wygasl_o: '2026-11-09T23:30:00+00:00' };
const NIEWYSLANY = { zatwierdzono_o: '2026-12-10T10:00:00Z' };
const ZATWIERDZONY = { ...NIEWYSLANY, kwoty_wyslano_o: '2026-12-11T10:00:00Z' };
const BEZ_KSEF_POWOD = 'Firma nie jest połączona z KSeF, więc jej faktury nie spływają. Gdy masz już wszystkie dokumenty tego miesiąca, oznacz je jako kompletne.';

let host: HTMLElement;
let root: Root;

async function renderuj(miesiac = '2026-11') {
  const strona = (await Dzis({ searchParams: Promise.resolve({ miesiac }) })) as ReactElement;
  // `router.refresh()` w Next to przejście: poprzedni widok zostaje, dopóki nowy nie jest gotowy.
  await act(async () => startTransition(() => root.render(strona)));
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
const podsumowanie = () => [...host.querySelectorAll('[data-podsumowanie] p')].map((p) => p.textContent);
const przyciski = () => [...host.querySelectorAll('button')];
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
  mocks.dane = {};
  mocks.odczytyStanow.mockReset();
  mocks.pojazdy = { data: [], error: null };
  mocks.rpc.mockReset().mockImplementation(async (nazwa: string) =>
    nazwa === 'moje_biura' ? { data: ['biuro-1'], error: null } : nazwa === 'biuro_pojazdy_z_ue' ? mocks.pojazdy : nazwa === 'biuro_osoby' ? { data: [], error: null } : mocks.stan,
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
      ...ile(31, {}), ...ile(9, CZEKA), ...ile(5, DECYZJA),
      ...ile(12, KOMPLET), ...ile(3, SPOLKA),
    ]);
    expect(tekst()).toContain('45 działalności: 31 gotowych, 9 czeka na odpowiedź, 5 do Twojej decyzji');
    expect(tekst()).toContain('15 spółek: 12 ma komplet dokumentów');
  });

  it('zatwierdzone działalności mają osobną liczbę', async () => {
    await otworz([...ile(20, {}), ...ile(11, ZATWIERDZONY), ...ile(9, CZEKA), ...ile(5, DECYZJA)]);
    expect(podsumowanie()).toEqual([
      '45 działalności: 20 gotowych, 11 zatwierdzonych, 9 czeka na odpowiedź, 5 do Twojej decyzji',
    ]);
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

  it.each([
    [ile(1, SPOLKA), '1 spółka: nie ma jeszcze kompletu dokumentów'],
    [ile(2, SPOLKA), '2 spółki: żadna nie ma jeszcze kompletu dokumentów'],
    [[...ile(2, SPOLKA), wiersz({ ...SPOLKA, ...CZEKA })], '3 spółki: żadna nie ma jeszcze kompletu dokumentów; 1 czeka na odpowiedź, 2 z brakiem dokumentów'],
    [[wiersz(KOMPLET), wiersz({ ...KOMPLET, ...DECYZJA }), ...ile(2, { ...SPOLKA, ...CZEKA })], '4 spółki: 2 mają komplet dokumentów; 1 gotowa, 2 czekają na odpowiedź, 1 do Twojej decyzji'],
    // Spółki nikt nie zatwierdza, więc dawny zapis zatwierdzenia nic nie znaczy (Z-117).
    [[wiersz({ ...SPOLKA, ...ZATWIERDZONY })], '1 spółka: nie ma jeszcze kompletu dokumentów'],
  ])('spółki: zero słowami oraz ile czeka na odpowiedź i decyzję (%#)', async (firmy, zdanie) => {
    await otworz(firmy);
    expect(podsumowanie()).toEqual([zdanie]);
  });

  it('rodzaju, którego biuro nie ma, nie ma w zdaniach', async () => {
    await otworz([wiersz()]);
    expect(podsumowanie()).toEqual(['1 działalność: 1 gotowa, 0 czeka na odpowiedź, 0 do Twojej decyzji']);
  });

  it('liczba gotowych otwiera listę gotowych działalności; przy zerze i w miesiącu, który trwa, jest samym tekstem (Z-173)', async () => {
    const link = () => host.querySelector('[data-podsumowanie] a');
    await otworz([...ile(31, {}), wiersz(DECYZJA), ...ile(2, KOMPLET)]);
    expect([link()?.textContent, link()?.getAttribute('href')]).toEqual(['31 gotowych', '/biuro/klienci?miesiac=2026-11&stan=gotowy&rodzaj=dzialalnosc']);
    expect(host.querySelectorAll('[data-podsumowanie] a')).toHaveLength(1);
    await otworz([wiersz(DECYZJA)]);
    expect([link(), podsumowanie()]).toEqual([null, ['1 działalność: 0 gotowych, 0 czeka na odpowiedź, 1 do Twojej decyzji']]);
    await otworz(ile(3, {}), '2026-12');
    expect(link()).toBeNull();
  });

  it('działalność bez KSeF nie jest gotowa, tylko do decyzji', async () => {
    await otworz([wiersz(), wiersz(CZEKA), ...ile(2, DECYZJA), ...ile(41, BEZ_KSEF)]);
    expect(podsumowanie()).toEqual([
      '45 działalności: 1 gotowa, 1 czeka na odpowiedź, 43 do Twojej decyzji',
    ]);
  });

  it.each([
    ['2026-11', false],
    ['2026-12', true],
  ])('każda kombinacja faktów: zdania, lista i filtry „Klientów” mówią to samo, a suma to liczba firm: %s', async (miesiac, trwa) => {
    const tak = (n: number, bit: number) => (n >> bit) % 2 === 1;
    const firmy = Array.from({ length: 64 }, (_, n) =>
      wiersz({
        rodzaj: tak(n, 0) ? 'spolka' : 'dzialalnosc', pytania_otwarte: tak(n, 1) ? 1 : 0, koszty_do_opisania: tak(n, 2) ? 1 : 0,
        ksef_podlaczony: tak(n, 3), ...(tak(n, 4) ? (tak(n, 3) ? ZATWIERDZONY : NIEWYSLANY) : {}), dokumenty_komplet_o: tak(n, 5) ? '2026-12-05T10:00:00Z' : null,
      }),
    );
    await otworz(firmy, miesiac);
    const liczba = (t: string | null | undefined, wzor: RegExp) => Number(wzor.exec(t ?? '')?.[1] ?? 0);
    const teraz = new Date();
    const stanWiersza = (f: BiuroStanMiesiacaRow) => stanFirmy(daneZWiersza(f, miesiac), teraz).stan;
    const filtr = (stan: string, rodzaj?: string) =>
      firmy.filter((f) => stanWiersza(f) === stan && (rodzaj === undefined || f.rodzaj === rodzaj)).length;
    const [dzialalnosci, spolki] = podsumowanie();

    for (const [zdanie, rodzaj] of [[dzialalnosci, 'dzialalnosc'], [spolki, 'spolka']] as const) {
      const zeZdania = {
        gotowy: liczba(zdanie, /(\d+) gotow/), trwa: liczba(zdanie, /(\d+) bez otwartych spraw/), zatwierdzony: liczba(zdanie, /(\d+) zatwierdzon/),
        czeka: liczba(zdanie, /(\d+) czeka/), do_decyzji: liczba(zdanie, /(\d+) do Twojej/),
        do_wyslania: liczba(zdanie, /(\d+) do wysłania/), brak_dokumentow: liczba(zdanie, /(\d+) z brakiem/),
      };
      for (const [stan, n] of Object.entries(zeZdania)) expect([rodzaj, stan, n]).toEqual([rodzaj, stan, filtr(stan, rodzaj)]);
      expect(Object.values(zeZdania).reduce((a, b) => a + b)).toBe(32);
    }
    expect(liczba(spolki, /(\d+) maj?ą? komplet/)).toBe(16);

    const zListy = Object.fromEntries(
      ['do_decyzji', 'czeka', 'brak_dokumentow', 'do_wyslania'].map((g) => [g, liczba(host.querySelector(`#dzis-${g}`)?.textContent, /\((\d+)\)/)]),
    );
    for (const [stan, n] of Object.entries(zListy)) expect([stan, n]).toEqual([stan, filtr(stan)]);
    const pozaLista = liczba([...host.querySelectorAll('a[href^="/biuro/klienci"]')].at(-1)?.textContent, /^(\d+)/);
    expect(pozaLista).toBe(filtr('gotowy') + filtr('trwa') + filtr('zatwierdzony'));
    expect(Object.values(zListy).reduce((a, b) => a + b) + pozaLista).toBe(64);
    // Każdy stan z reguły da się wybrać w filtrze, więc filtry też sumują się do wszystkich.
    const innyMiesiac = trwa ? 'gotowy' : 'trwa';
    // „Do ponownego” i „nieznany” nie wynikają z liczb wiersza; mają swoje testy w `biuro-stan-z-jednego-miejsca`.
    const pozaWierszem: string[] = [innyMiesiac, 'do_ponownego', 'nieznany'];
    expect(new Set(firmy.map(stanWiersza))).toEqual(new Set(STANY.map((s) => s.value).filter((s) => !pozaWierszem.includes(s))));
  });
});

describe('starsze miesiące', () => {
  const starsze = (n: number, miesiac: string) => ({ starsze_pytania: n, najstarszy_miesiac_pytan: `${miesiac}-01` });
  const wiersze = () => [...host.querySelectorAll('a[href^="/biuro?"]')].map((a) => [a.textContent, a.getAttribute('href')]);

  it.each([
    ['najstarszy u pierwszej firmy', starsze(1, '2026-10'), starsze(2, '2026-11')],
    ['najstarszy u dalszej firmy', starsze(2, '2026-11'), starsze(1, '2026-10')],
  ])('dwie firmy dają jeden wiersz z linkiem do najstarszego miesiąca: %s', async (_, pierwsza, dalsza) => {
    await otworz([wiersz(), wiersz(pierwsza), wiersz(), wiersz(dalsza)], '2026-12');
    expect(wiersze()).toEqual([
      ['Starsze miesiące: 3 pytania u 2 klientów, najstarsze z października 2026', '/biuro?miesiac=2026-10'],
    ]);
  });

  it('stoi pod zdaniami podsumowania, przed terminami i listą', async () => {
    await otworz([wiersz({ ...DECYZJA, ...starsze(1, '2026-10') })]);
    const kolejnosc = [...host.querySelectorAll('[data-podsumowanie], a[href^="/biuro?"], h2')].map((e) => e.id || e.tagName);
    expect(kolejnosc).toEqual(['DIV', 'A', 'dzis-terminy', 'dzis-do_decyzji']);
  });

  it('bez starszych pytań wiersza nie ma, także gdy są pytania z wybranego miesiąca', async () => {
    await otworz([wiersz(), wiersz(CZEKA)]);
    expect(wiersze()).toEqual([]);
    expect(tekst()).not.toContain('Starsze miesiące');
  });

  it.each([
    [[1], '1 pytanie u 1 klienta, z października 2026'],
    [[2], '2 pytania u 1 klienta, najstarsze z października 2026'],
    [[5], '5 pytań u 1 klienta, najstarsze z października 2026'],
    [[21, 1], '22 pytania u 2 klientów, najstarsze z października 2026'],
    [[1, 1, 1, 1, 1], '5 pytań u 5 klientów, najstarsze z października 2026'],
  ])('odmiana pytań i klientów: %j', async (liczby, koniec) => {
    await otworz(liczby.map((n) => wiersz(starsze(n, '2026-10'))));
    expect(wiersze()).toEqual([[`Starsze miesiące: ${koniec}`, '/biuro?miesiac=2026-10']]);
  });

  it.each([
    ['2026-01', 'ze stycznia 2026'],
    ['2026-02', 'z lutego 2026'],
    ['2026-08', 'z sierpnia 2026'],
    ['2026-09', 'z września 2026'],
  ])('przyimek przed miesiącem %s', async (miesiac, koniec) => {
    await otworz([wiersz(starsze(1, miesiac))]);
    expect(wiersze()).toEqual([[`Starsze miesiące: 1 pytanie u 1 klienta, ${koniec}`, `/biuro?miesiac=${miesiac}`]]);
  });

  it.each([
    [1, 0, '1 sprawa u 1 klienta, z października 2026'],
    [1, 1, '2 sprawy u 1 klienta, najstarsza z października 2026'],
    [2, 3, '5 spraw u 1 klienta, najstarsza z października 2026'],
    [21, 1, '22 sprawy u 1 klienta, najstarsza z października 2026'],
  ])('sprawy, na które klient już nie odpowie (%i), razem z pytaniami (%i): zdanie mówi o sprawach (Z-168)', async (pozycje, pytania, koniec) => {
    const w = wiersz();
    const sprawa = (klucz: string | null) => ({ miesiac: '2026-10', klucz });
    mocks.dane[w.tenant_id] = { starsze: { sprawy: [...Array.from({ length: pozycje }, (_, i) => sprawa(`pytanie:${i}`)), ...Array.from({ length: pytania }, () => sprawa(null))], niepelne: false, fakturyPoprzedniego: [] } };
    await otworz([w]);
    expect(wiersze()).toEqual([[`Starsze miesiące: ${koniec}`, '/biuro?miesiac=2026-10']]);
  });

  it('przełom roku: w styczniu 2027 najstarsze pytanie jest z grudnia 2026', async () => {
    vi.setSystemTime(new Date('2027-02-10T12:00:00Z'));
    await otworz([wiersz(starsze(2, '2026-12'))], '2027-01');
    expect(tekst()).toContain('Sprawy klientów biura, styczeń 2027.');
    expect(wiersze()).toEqual([
      ['Starsze miesiące: 2 pytania u 1 klienta, najstarsze z grudnia 2026', '/biuro?miesiac=2026-12'],
    ]);
  });

  it('firma z samymi starszymi pytaniami nie jest na liście pracy ani wśród czekających, a odczyt jest jeden', async () => {
    await otworz([wiersz(starsze(3, '2026-10')), wiersz({ nazwa: 'Beta', ...DECYZJA })]);
    expect(wiersze()).toHaveLength(1);
    expect(nazwy()).toEqual(['Beta']);
    expect(podsumowanie()).toEqual(['2 działalności: 1 gotowa, 0 czeka na odpowiedź, 1 do Twojej decyzji']);
    expect(wywolaniaStanu()).toHaveLength(1);
    // Poza `moje_biura` (dostęp do panelu), samochodami z UE (Z-093) i osobami biura (Z-180) nie ma żadnego innego zapytania.
    expect(new Set(mocks.rpc.mock.calls.map(([nazwa]) => nazwa))).toEqual(new Set(['moje_biura', 'biuro_stan_miesiaca', 'biuro_pojazdy_z_ue', 'biuro_osoby']));
  });
});

describe('samochód z innego kraju UE (Z-093, R-0095-v7)', () => {
  const POJAZD = { tenant_id: 't-auto', nazwa: 'Klient z autem', expense_id: 'koszt-auto', dokument: 'RE-2027-18', data: '2027-01-18' };
  const sekcja = () => host.querySelector('section[aria-labelledby="dzis-pojazdy"]');

  it('jest na „Dziś” z wybranym grudniem, choć faktura jest ze stycznia, i znika po załatwieniu', async () => {
    vi.setSystemTime(new Date('2027-01-20T09:00:00Z'));
    mocks.pojazdy = { data: [POJAZD], error: null };
    await otworz([wiersz(ZATWIERDZONY)], '2026-12');
    expect(tekst()).toContain('grudzień 2026');
    expect(sekcja()?.textContent).toContain('Klient z autem');
    expect(sekcja()?.textContent).toContain('Samochód z innego kraju UE, dokument RE-2027-18 z 18.01.2027. Część terminów to tylko 14 dni.');
    expect(sekcja()?.querySelector('a')?.getAttribute('href')).toBe('/biuro/klient/t-auto?miesiac=2027-01');
    expect(tekst()).not.toContain('Nie ma nic do zrobienia');

    mocks.pojazdy = { data: [], error: null };
    await renderuj('2026-12');
    expect(sekcja()).toBeNull();
    expect(tekst()).toContain('Nie ma nic do zrobienia');
  });

  it('w miesiącu, który trwa, zostaje informacja o nim, bez „Nie ma nic do zrobienia”', async () => {
    mocks.pojazdy = { data: [{ ...POJAZD, data: '2026-12-18' }], error: null };
    await otworz([wiersz()], '2026-12');
    expect(tekst()).toContain('Poza tym na razie niczego nie brakuje');
    expect(tekst()).toContain('Miesiąc jeszcze trwa');
    expect(tekst()).not.toContain('Nie ma nic do zrobienia');
  });

  it('„Otwórz koszt” przełącza firmę dopiero po kliknięciu i otwiera ten koszt', async () => {
    mocks.otworz.mockReset().mockResolvedValue({ success: true });
    mocks.pojazdy = { data: [POJAZD], error: null };
    await otworz([wiersz()]);
    expect(mocks.otworz).not.toHaveBeenCalled();
    await act(async () => sekcja()!.querySelector('button')!.click());
    expect(mocks.otworz).toHaveBeenCalledWith('t-auto');
    expect(mocks.push).toHaveBeenCalledWith('/expenses/koszt-auto');
  });

  it.each([
    ['błąd bazy', { data: null, error: { message: 'x' } }],
    ['zły wiersz', { data: [{ nazwa: 'A' }], error: null }],
  ])('%s nie wygląda jak brak spraw', async (_nazwa, odpowiedz) => {
    mocks.pojazdy = odpowiedz;
    await otworz([wiersz(ZATWIERDZONY)]);
    expect(tekst()).toContain('Nie udało się sprawdzić, czy któryś klient kupił samochód z innego kraju UE.');
    expect(tekst()).not.toContain('Nie ma nic do zrobienia');
  });
});

describe('lista pracy', () => {
  it('kolejność: do decyzji, czeka od najstarszego pytania, brak dokumentów, do wysłania', async () => {
    await otworz([
      wiersz({ nazwa: 'Do wysłania', ...NIEWYSLANY }),
      wiersz({ nazwa: 'Czeka krótko', ...CZEKA, najstarsze_pytanie_o: '2026-12-21T10:00:00Z' }),
      wiersz({ nazwa: 'Czeka bez daty', pytania_otwarte: 1 }),
      wiersz({ nazwa: 'Bez dokumentów', ...SPOLKA }),
      wiersz({ nazwa: 'Czeka długo', ...CZEKA, najstarsze_pytanie_o: '2026-12-01T10:00:00Z' }),
      wiersz({ nazwa: 'Do decyzji', ...DECYZJA }),
      wiersz({ nazwa: 'Gotowa' }),
      wiersz({ nazwa: 'Zatwierdzona bez KSeF', ...ZATWIERDZONY, ksef_podlaczony: false }),
      wiersz({ nazwa: 'Zatwierdzona', ...ZATWIERDZONY }),
    ]);
    expect(nazwy()).toEqual(['Do decyzji', 'Zatwierdzona bez KSeF', 'Czeka długo', 'Czeka krótko', 'Czeka bez daty', 'Bez dokumentów', 'Do wysłania']);
    expect(host.querySelector('a[href*="stan=do_wyslania"]')?.textContent).toBe('Wyślij z listy klientów');
  });

  it('firma z pytaniem i kosztem do opisania jest raz, a zdanie mówi, że spraw jest więcej', async () => {
    await otworz([wiersz({ nazwa: 'Alfa', ...CZEKA, ...DECYZJA, ksef_podlaczony: false })]);
    expect(nazwy()).toEqual(['Alfa']);
    expect(zdanieFirmy('Alfa')).toBe('1 pytanie do klienta, czeka 3 dni. I jeszcze 2 powody.');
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
    expect(zdanieFirmy('Alfa')).toBe(`2 pytania do klienta, ${koniec}.`);
  });

  it.each([
    [{ koszty_do_opisania: 1 }, '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.'],
    [{ koszty_do_opisania: 5 }, '5 pozycji z listy „Do obejrzenia” czeka na sprawdzenie.'],
    [SPOLKA, 'Brakuje: kompletu dokumentów.'],
    [{ ...SPOLKA, ...BEZ_KSEF }, 'Brakuje: kompletu dokumentów, połączenia z KSeF.'],
    [BEZ_KSEF, BEZ_KSEF_POWOD],
    [{ ...BEZ_KSEF, ...DECYZJA }, '2 pozycje z listy „Do obejrzenia” czekają na sprawdzenie. I jeszcze 1 powód.'],
    [WYGASL, 'Od 10.11.2026 faktury z KSeF nie spływają, bo tego dnia wygasł certyfikat klienta. Gdy masz już wszystkie dokumenty tego miesiąca, oznacz je jako kompletne.'],
    [{ ...SPOLKA, ...WYGASL }, 'Brakuje: kompletu dokumentów, ważnego certyfikatu KSeF (wygasł 10 listopada 2026).'],
    [NIEWYSLANY, 'Miesiąc jest zatwierdzony, kwoty czekają na wysłanie.'],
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

describe('długa grupa', () => {
  const rozwin = () => przyciski().find((b) => b.hasAttribute('aria-expanded'));

  it('pokazuje 5 firm, a przycisk rozwija resztę w miejscu, przenosi do niej fokus i zwija', async () => {
    await otworz([...ile(41, NIEWYSLANY), wiersz({ nazwa: 'Do decyzji', ...DECYZJA })]);
    expect(nazwy()).toHaveLength(6);
    expect(host.querySelector('#dzis-do_wyslania')?.textContent).toContain('(41)');
    expect(rozwin()?.textContent).toContain('Pokaż wszystkie (41)');
    expect(rozwin()?.getAttribute('aria-expanded')).toBe('false');
    const lista = document.getElementById(rozwin()!.getAttribute('aria-controls')!)!;
    expect(lista.children).toHaveLength(5);

    await act(async () => rozwin()!.click());
    expect(lista.children).toHaveLength(41);
    expect(document.activeElement).toBe(lista.children[5]!.querySelector('a'));
    expect(rozwin()?.getAttribute('aria-expanded')).toBe('true');

    await act(async () => rozwin()!.click());
    expect(lista.children).toHaveLength(5);
    expect(rozwin()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('odświeżenie danych nie zwija grupy ani nie zabiera fokusu, a inny miesiąc ją zwija', async () => {
    await otworz(ile(6, DECYZJA));
    await act(async () => rozwin()!.click());
    rozwin()!.focus();
    await otworz(ile(7, DECYZJA));
    expect(nazwy()).toHaveLength(7);
    expect(document.activeElement).toBe(rozwin());
    await otworz(ile(7, DECYZJA), '2026-10');
    expect(nazwy()).toHaveLength(5);
  });

  it('przy 5 firmach przycisku nie ma', async () => {
    await otworz(ile(5, DECYZJA));
    expect(nazwy()).toHaveLength(5);
    expect(przyciski()).toHaveLength(0);
  });
});

describe('pusto i błąd', () => {
  it('klienci bez spraw: komunikat pustej listy pracy', async () => {
    await otworz([wiersz(ZATWIERDZONY)]);
    expect(tekst()).toContain('Nie ma nic do zrobienia');
    expect(tekst()).not.toContain('Biuro nie ma jeszcze klientów');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('pytanie ze starszego miesiąca: „nie ma nic do zrobienia” dotyczy tylko wybranego (Z-114)', async () => {
    const starsze = { starsze_pytania: 1, najstarszy_miesiac_pytan: '2026-10-01' };
    await otworz([wiersz(ZATWIERDZONY), wiersz({ ...ZATWIERDZONY, ...starsze })]);
    expect(tekst()).toContain('Starsze miesiące: 1 pytanie');
    expect(tekst()).toContain('Za listopad 2026 nie ma nic do zrobienia');
    expect(tekst()).not.toContain('Nie ma nic do zrobienia');

    await otworz(ile(2, ZATWIERDZONY));
    expect(tekst()).toContain('Nie ma nic do zrobienia');
    expect(tekst()).not.toContain('Za listopad 2026');
  });

  it('zatwierdzony miesiąc z nową sprawą jest na liście i w podsumowaniu, a ekran nie mówi, że spraw nie ma', async () => {
    await otworz([
      wiersz({ nazwa: 'Alfa', ...ZATWIERDZONY, ...CZEKA }),
      wiersz({ nazwa: 'Beta', ...ZATWIERDZONY, ...DECYZJA }),
      wiersz({ nazwa: 'Gamma', ...ZATWIERDZONY }),
    ]);
    expect(nazwy()).toEqual(['Beta', 'Alfa']);
    expect(zdanieFirmy('Alfa')).toBe('1 pytanie do klienta, czeka 3 dni; miesiąc jest już zatwierdzony.');
    expect(zdanieFirmy('Beta')).toBe('Miesiąc jest już zatwierdzony. 2 pozycje z listy „Do obejrzenia” czekają na sprawdzenie.');
    expect(tekst()).toContain('3 działalności: 0 gotowych, 1 zatwierdzona, 1 czeka na odpowiedź, 1 do Twojej decyzji');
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

describe('klienci do zatwierdzenia (Z-080)', () => {
  const linkDoTablicy = () => host.querySelector('a[href*="stan=gotowy"]')?.getAttribute('href');

  it('dwie gotowe działalności i jedna zatwierdzona: dwie czekają na zatwierdzenie, z linkiem do tablicy', async () => {
    await otworz([...ile(2, {}), wiersz(ZATWIERDZONY)]);
    expect(tekst()).toContain('2 działalności czekają na zatwierdzenie');
    expect(tekst()).not.toContain('Nie ma nic do zrobienia');
    expect(linkDoTablicy()).toBe('/biuro/klienci?miesiac=2026-11&stan=gotowy&rodzaj=dzialalnosc');
    expect(wywolaniaStanu()).toHaveLength(1);
  });

  it.each([
    [1, '1 działalność czeka na zatwierdzenie'],
    [5, '5 działalności czeka na zatwierdzenie'],
    [22, '22 działalności czekają na zatwierdzenie'],
  ])('odmiana: %i', async (n, zdanie) => {
    await otworz(ile(n, {}));
    expect(tekst()).toContain(zdanie);
  });

  it('gotowe spółki nie czekają, bo ich miesiąca nikt nie zatwierdza', async () => {
    await otworz([...ile(2, ZATWIERDZONY), ...ile(3, KOMPLET)]);
    expect(tekst()).toContain('Nie ma nic do zrobienia');
    expect(tekst()).not.toContain('na zatwierdzenie');
    await otworz([wiersz(), ...ile(3, KOMPLET)]);
    expect(tekst()).toContain('1 działalność czeka na zatwierdzenie');
  });

  it('gdy są inne sprawy, zostaje sama lista pracy', async () => {
    await otworz([wiersz(), wiersz(DECYZJA)]);
    expect(tekst()).not.toContain('na zatwierdzenie');
  });
});

describe('miesiąc, który trwa (Z-080)', () => {
  const NIE_KONIEC = /gotow|na zatwierdzenie|Nie ma nic do zrobienia/;

  it('za grudzień lista pracy mówi, że na razie niczego nie brakuje, a za listopad jest jak dotąd', async () => {
    await otworz([...ile(2, {}), wiersz(KOMPLET)], '2026-12');
    expect(podsumowanie()).toEqual([
      '2 działalności: 2 bez otwartych spraw, 0 czeka na odpowiedź, 0 do Twojej decyzji',
      '1 spółka: 1 ma komplet dokumentów',
    ]);
    expect(tekst()).toContain('Na razie niczego nie brakuje');
    expect(tekst()).toContain('Miesiąc jeszcze trwa');
    expect(host.querySelector('a[href="/biuro/klienci?miesiac=2026-12"]')?.textContent).toBe('3 klienci bez otwartych spraw');
    expect(tekst()).not.toMatch(NIE_KONIEC);

    await otworz([...ile(2, {}), wiersz(KOMPLET)], '2026-11');
    expect(podsumowanie()[0]).toBe('2 działalności: 2 gotowe, 0 czeka na odpowiedź, 0 do Twojej decyzji');
    expect(host.querySelector('a[href="/biuro/klienci?miesiac=2026-11"]')?.textContent).toBe(
      '3 klienci z miesiącem gotowym albo zatwierdzonym',
    );
    expect(tekst()).not.toContain('jeszcze trwa');
  });

  it('zatwierdzony przed końcem miesiąca ma w podsumowaniu i w linku swoją nazwę', async () => {
    await otworz([wiersz(), wiersz(ZATWIERDZONY), wiersz(DECYZJA)], '2026-12');
    expect(podsumowanie()).toEqual([
      '3 działalności: 1 bez otwartych spraw, 1 zatwierdzona, 0 czeka na odpowiedź, 1 do Twojej decyzji',
    ]);
    expect(host.querySelector('a[href="/biuro/klienci?miesiac=2026-12"]')?.textContent).toBe(
      '2 klienci bez otwartych spraw albo z miesiącem zatwierdzonym',
    );
    expect(tekst()).not.toMatch(NIE_KONIEC);
  });

  it('o północy w Warszawie grudzień przestaje trwać', async () => {
    vi.setSystemTime(new Date('2026-12-31T22:59:00Z'));
    await otworz([wiersz()], '2026-12');
    expect(tekst()).toContain('Miesiąc jeszcze trwa');
    vi.setSystemTime(new Date('2026-12-31T23:00:00Z'));
    await otworz([wiersz()], '2026-12');
    expect(tekst()).toContain('1 działalność czeka na zatwierdzenie');
  });
});

describe('odczyt danych', () => {
  it.each([0, 1, 60])('jedno wywołanie funkcji bazy przy %i firmach', async (n) => {
    await otworz(ile(n, CZEKA));
    expect(wywolaniaStanu()).toEqual([['biuro_stan_miesiaca', { p_miesiac: '2026-11-01', p_ksef_environment: 'test' }]]);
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

describe('terminy miesiąca z ekranu', () => {
  const VAT = 'VAT i JPK_V7 klientów, którzy rozliczają VAT';
  const DOCHODOWY = 'ZUS i podatek dochodowy';
  const MINAL = 'Termin minął.';
  const TABLICA = '/biuro/klienci?miesiac=2026-11&rodzaj=dzialalnosc';
  const terminy = () => [...host.querySelectorAll('[aria-labelledby="dzis-terminy"] li')].map((li) => li.textContent);
  const poTerminie = () => host.querySelector('[data-po-terminie]');
  const dnia = (dzien: string) => vi.setSystemTime(new Date(`${dzien}T11:00:00Z`));
  /** Termin, który dostaje składka na stronie klienta. */
  const terminUKlienta = (miesiac: string) => {
    const [s] = zKwotamiBiura(miesiac, [{ rodzaj: 'zdrowotna', stan: 'brak', powod: '' }], [{ rodzaj: 'zdrowotna', kwotaGr: 1, kto: '', kiedy: '' }]);
    return s?.doZatwierdzenia.stan === 'kwota' ? s.doZatwierdzenia.termin.split('-').reverse().join('.') : null;
  };

  it('25.12.2026 przy listopadzie: miniony termin składek zostaje, a terminu za grudzień nie ma', async () => {
    dnia('2026-12-25');
    await otworz([wiersz(ZATWIERDZONY)]);
    // 20.12.2026 to niedziela, a 25.12 święto przed weekendem.
    expect(terminy()).toEqual([`21.12.2026${DOCHODOWY}${MINAL}`, `28.12.2026${VAT}`]);
    expect(tekst()).not.toContain('20.01.2027');
    expect(terminUKlienta('2026-11')).toBe('21.12.2026');
    expect(host.querySelector('#dzis-terminy')?.textContent).toBe('Terminy działalności za listopad 2026');
  });

  it.each([
    ['miesiąc, który trwa', '2026-12', [`20.01.2027${DOCHODOWY}`, `25.01.2027${VAT}`]],
    ['miesiąc sprzed dwóch', '2026-10', [`20.11.2026${DOCHODOWY}${MINAL}`, `25.11.2026${VAT}${MINAL}`]],
  ])('%s ma swoje terminy', async (_, miesiac, oczekiwane) => {
    dnia('2026-12-25');
    mocks.dane = { 't-1': { zatwierdzone: { ok: true, dane: kwotyZatwierdzone({ wyslano_o: '2026-12-11T10:00:00Z' }) } } };
    await otworz([wiersz(ZATWIERDZONY)], miesiac);
    expect(terminy()).toEqual(oczekiwane);
    expect(terminy()[0]).toContain(terminUKlienta(miesiac));
  });

  it('w dniu terminu nie ma słowa „minął”, a po północy w Warszawie jest', async () => {
    vi.setSystemTime(new Date('2026-12-21T22:59:00Z'));
    await otworz([wiersz()]);
    expect(terminy()[0]).toBe(`21.12.2026${DOCHODOWY}1 z 1 bez wysłanych kwot`);
    expect(tekst()).not.toContain('minął');
    expect(poTerminie()).toBeNull();
    vi.setSystemTime(new Date('2026-12-21T23:00:00Z'));
    await otworz([wiersz()]);
    expect(terminy()[0]).toBe(`21.12.2026${DOCHODOWY}${MINAL}`);
    expect(poTerminie()).not.toBeNull();
    // Dzień terminu VAT tak samo jeszcze się liczy.
    dnia('2026-12-28');
    await otworz([wiersz()]);
    expect(terminy()[1]).toBe(`28.12.2026${VAT}`);
    dnia('2026-12-29');
    await otworz([wiersz()]);
    expect(terminy()[1]).toBe(`28.12.2026${VAT}${MINAL}`);
  });

  describe('ile działalności nie ma wysłanych kwot', () => {
    const firmy12z45 = () => [...ile(33, ZATWIERDZONY), ...ile(4, NIEWYSLANY), ...ile(4, {}), ...ile(4, DECYZJA), ...ile(15, SPOLKA)];

    it('przed terminem zdanie stoi przy terminie składek', async () => {
      dnia('2026-12-18');
      await otworz(firmy12z45());
      expect(terminy()).toEqual([`21.12.2026${DOCHODOWY}12 z 45 bez wysłanych kwot`, `28.12.2026${VAT}`]);
      expect(poTerminie()).toBeNull();
    });

    it('po terminie zdanie jest pierwsze i prowadzi na tablicę tego samego miesiąca', async () => {
      dnia('2026-12-22');
      mocks.pojazdy = { data: [{ expense_id: 'k-1', tenant_id: 't-1', nazwa: 'Alfa', dokument: 'R-1', data: '2026-12-10' }], error: null };
      await otworz(firmy12z45());
      expect(poTerminie()?.textContent).toBe('Termin składek za listopad 2026 minął 21.12.2026. Działalności: 12 z 45 bez wysłanych kwot.');
      expect(host.querySelector('a')).toBe(poTerminie()?.querySelector('a'));
      expect(poTerminie()?.querySelector('a')?.getAttribute('href')).toBe(TABLICA);
      expect(tekst().match(/bez wysłanych kwot/g)).toHaveLength(1);
    });

    it.each(['2026-12-18', '2026-12-22'])('gdy wszyscy mają kwoty, zdania nie ma: %s', async (dzien) => {
      dnia(dzien);
      await otworz([...ile(45, ZATWIERDZONY), ...ile(2, SPOLKA)]);
      expect(terminy()).toHaveLength(2);
      expect(tekst()).not.toContain('wysłanych kwot');
      expect(poTerminie()).toBeNull();
    });

    it('kwoty zmienione po wysłaniu liczą się jako niewysłane, tak jak na tablicy', async () => {
      dnia('2026-12-18');
      const zmieniona = wiersz(ZATWIERDZONY);
      const zmiany: Partial<DaneStanu> = { zatwierdzone: { ok: true, dane: kwotyZatwierdzone({ wyslano_o: ZATWIERDZONY.kwoty_wyslano_o, zdrowotna: 40_000 }) } };
      mocks.dane = { [zmieniona.tenant_id]: zmiany };
      await otworz([zmieniona, wiersz(ZATWIERDZONY)]);
      expect(terminy()[0]).toContain('1 z 2 bez wysłanych kwot');
      // Tablica rysuje kropkę „Kwoty” z tego samego etapu.
      expect(stanFirmy(daneZWiersza(zmieniona, '2026-11', zmiany), new Date()).etapy?.kwoty).toBe('otwarte');
    });

    it.each([
      ['obok niewysłanych', () => [wiersz(), ...ile(2, ZATWIERDZONY)], '1 z 5 bez wysłanych kwot, 2 nie udało się sprawdzić'],
      ['gdy reszta ma kwoty', () => ile(3, ZATWIERDZONY), '2 z 5 nie udało się sprawdzić'],
    ])('firmy z nieznanym stanem są nazwane osobno, %s', async (_, reszta, zdanie) => {
      // Druga ma też otwarte pytanie, więc jest „Czeka na klienta”, ale o jej kwotach dalej nic nie wiadomo.
      const nieznane = [wiersz(ZATWIERDZONY), wiersz({ ...ZATWIERDZONY, ...CZEKA })];
      mocks.dane = Object.fromEntries(nieznane.map((w) => [w.tenant_id, { koszty: { ok: false, awaria: true, komunikat: 'awaria' } }]));
      const firmy = [...nieznane, ...reszta()];
      dnia('2026-12-18');
      await otworz(firmy);
      expect(terminy()[0]).toBe(`21.12.2026${DOCHODOWY}${zdanie}`);
      dnia('2026-12-22');
      await otworz(firmy);
      expect(poTerminie()?.textContent).toBe(`Termin składek za listopad 2026 minął 21.12.2026. Działalności: ${zdanie}.`);
    });

    it('nie dokłada odczytów: te same cztery funkcje bazy i jedno liczenie stanów, także po terminie', async () => {
      for (const dzien of ['2026-12-18', '2026-12-22']) {
        mocks.rpc.mockClear();
        mocks.odczytyStanow.mockClear();
        dnia(dzien);
        await otworz(firmy12z45());
        expect(mocks.rpc.mock.calls.map(([nazwa]) => nazwa).sort()).toEqual(['biuro_osoby', 'biuro_pojazdy_z_ue', 'biuro_stan_miesiaca', 'moje_biura']);
        expect(mocks.odczytyStanow.mock.calls).toEqual([['2026-11']]);
      }
    });
  });

  it('dotyczą tylko działalności: samym spółkom nie pokazuje ani terminów, ani zdania o kwotach', async () => {
    await otworz([wiersz(), wiersz(KOMPLET)]);
    // Wiersz z bazy nie mówi, kto płaci VAT ani czy rozlicza się kwartalnie, więc ekran tego nie udaje.
    expect(tekst()).toContain('Nie każdy termin dotyczy każdego klienta');
    expect(tekst()).not.toContain('JPK_V7M');
    await otworz([wiersz(KOMPLET), wiersz(SPOLKA)]);
    expect(terminy()).toEqual([]);
    expect(poTerminie()).toBeNull();
    expect(tekst()).not.toMatch(/Terminy działalności|wysłanych kwot/);
  });

  it('miesiąc, którego terminów kalendarz nie zna, nie ma ani terminów, ani zdania', async () => {
    await otworz([wiersz()], '2025-10');
    expect(terminy()).toEqual([]);
    expect(poTerminie()).toBeNull();
  });

  it('są przed listą pracy', async () => {
    await otworz(ile(3, DECYZJA));
    const kolejnosc = [...host.querySelectorAll('h2')].map((h) => h.id);
    expect(kolejnosc).toEqual(['dzis-terminy', 'dzis-do_decyzji']);
  });
});
