// @vitest-environment jsdom
import { act, startTransition, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stanFirmy } from '@/lib/biuro/stan-klienta';
import type { StanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { ActionAuthError } from '@/lib/supabase/auth-context';

import { memoryClient, type Row } from './helpers/baza-w-pamieci';
import { daneZWiersza } from './helpers/stan-klientow';

/**
 * Z-028: tablica miesiąca od wierszy `biuro_stan_miesiaca` do ekranu.
 * Atrapą jest baza, sesja i nawigacja; strona, akcja, filtry i adres są prawdziwe.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
  addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
})) as typeof window.matchMedia;

const mocks = vi.hoisted(() => ({
  flaga: true,
  /** Stany nie dochodzą: widać, co ekran wie bez nich. */
  wstrzymaj: false,
  wiersze: [] as unknown[] | null,
  /** Wiersze `biuro_kwoty`; `null`: odczyt się nie udaje. */
  kwoty: [] as Record<string, unknown>[] | null,
  odczyty: [] as string[],
  pominieci: { data: 0 as unknown, error: null as { message: string } | null },
  zapis: vi.fn(),
  sesja: vi.fn(),
  toast: vi.fn(),
  sukces: vi.fn(),
  push: vi.fn(),
  revalidate: vi.fn(),
}));

/** Jak Next: `history.replaceState` odświeża `useSearchParams` bez wołania serwera. */
const sluchacze = new Set<() => void>();
const oryginalne = window.history.replaceState.bind(window.history);
window.history.replaceState = (...a: Parameters<History['replaceState']>) => {
  oryginalne(...a);
  sluchacze.forEach((s) => s());
};
/** Next podmienia parametry w `startTransition`, więc trwające przejście by je wstrzymało. */
function useParametryAdresu() {
  const [parametry, setParametry] = useState(() => new URLSearchParams(window.location.search));
  useEffect(() => {
    const odswiezParametry = () => startTransition(() => setParametry(new URLSearchParams(window.location.search)));
    sluchacze.add(odswiezParametry);
    return () => void sluchacze.delete(odswiezParametry);
  }, []);
  return parametry;
}

// Paczka miesiąca (Z-181) pyta o swój stan zaraz po wejściu; sprawdza ją `biuro-paczka-ekran.test.tsx`.
vi.mock('@/app/actions/biuro-paczka', () => ({ stanPaczkiAction: async () => ({ success: true, stan: { trwa: null, blad: null, gotowe: [] } }) }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  usePathname: () => '/biuro/klienci',
  useSearchParams: () => useParametryAdresu(),
  useRouter: () => ({ push: mocks.push, prefetch: () => {}, refresh: () => {}, replace: () => {} }),
}));
vi.mock('@/lib/biuro/miesiac-klienta-dane', async (orig) => ({
  ...(await orig<object>()),
  // Dane firmy z liczb jej wiersza; od wierszy bazy idzie `biuro-stan-z-jednego-miejsca.test.tsx`.
  czytajDaneKlientow: async (_klient: unknown, wiersze: BiuroStanMiesiacaRow[], miesiac: string) => (mocks.wstrzymaj ? new Promise(() => {}) : wiersze.map((w) => daneZWiersza(w, miesiac))),
}));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }));
vi.mock('sonner', () => ({ toast: { error: mocks.toast, success: mocks.sukces } }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => mocks.flaga }));
const klient = {
  rpc: async (nazwa: string, argumenty: unknown) => {
    if (nazwa === 'moje_biura') return { data: ['biuro-1'], error: null };
    if (nazwa === 'biuro_stan_miesiaca') return { data: mocks.wiersze, error: mocks.wiersze ? null : { message: 'baza nie odpowiada' } };
    if (nazwa === 'biuro_klienci_bez_dostepu') return mocks.pominieci;
    if (nazwa === 'biuro_osoby') return { data: [], error: null };
    return mocks.zapis(nazwa, argumenty);
  },
  from: (tabela: string) => {
    mocks.odczyty.push(tabela);
    if (mocks.kwoty === null) throw new Error('baza nie odpowiada');
    return memoryClient({ biuro_kwoty: mocks.kwoty }, { maxRows: 1000 }).from(tabela);
  },
};
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient, createAdminClient: () => klient }));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ supabase: klient }) }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({
  ...(await orig<typeof import('@/lib/supabase/auth-context')>()),
  requireVerifiedUser: mocks.sesja,
}));

const { default: KlienciPage } = await import('@/app/(dashboard)/biuro/klienci/page');
const { oznaczDokumentyAction } = await import('@/app/(dashboard)/biuro/klienci/_components/oznacz-dokumenty');

const CZAS = '2026-12-05T10:00:00+00:00';
/** Jeszcze 9 listopada w UTC, w Warszawie już 10. */
const WYGASL = { ksef_podlaczony: false, ksef_certyfikat_wygasl_o: '2026-11-09T23:30:00+00:00' };
const BEZ_KSEF = 'Firma nie jest połączona z KSeF, więc jej faktury nie spływają. Gdy masz już wszystkie dokumenty tego miesiąca, oznacz je jako kompletne.';
const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

function wiersz(i: number, z: Partial<BiuroStanMiesiacaRow> = {}): BiuroStanMiesiacaRow {
  return {
    tenant_id: uuid(i),
    nazwa: `Firma ${String(i).padStart(2, '0')}`,
    nip: `99900000${String(i).padStart(2, '0')}`,
    rodzaj: 'dzialalnosc',
    pytania_otwarte: 0,
    najstarsze_pytanie_o: null,
    starsze_pytania: 0,
    najstarszy_miesiac_pytan: null,
    koszty_do_opisania: 0,
    dokumenty: 4,
    ksef_podlaczony: true,
    ksef_certyfikat_wygasl_o: null,
    dokumenty_komplet_o: null,
    dokumenty_komplet_kto: null,
    sprawdzone_wyjatki: [],
    zatwierdzono_o: null,
    zatwierdzil: null,
    kwoty_wyslano_o: null,
    ...z,
  };
}

/** 60 firm: 45 działalności i 15 spółek, w każdym stanie. */
const szescdziesiat = () =>
  Array.from({ length: 60 }, (_, i) => {
    const spolka = i >= 45;
    const wariant: Partial<BiuroStanMiesiacaRow>[] = [
      {},
      { pytania_otwarte: 2, najstarsze_pytanie_o: CZAS },
      { koszty_do_opisania: 5 },
      { zatwierdzono_o: CZAS },
      { zatwierdzono_o: CZAS, kwoty_wyslano_o: CZAS },
      { ksef_podlaczony: false },
    ];
    return wiersz(i, {
      ...(spolka ? { rodzaj: 'spolka', dokumenty_komplet_o: i % 2 === 0 ? CZAS : null } : {}),
      ...wariant[i === 0 ? 5 : i % 5],
    });
  });

let host: HTMLDivElement;
let root: Root;

async function otworz(wiersze: BiuroStanMiesiacaRow[] | null, search = '?miesiac=2026-11') {
  mocks.wiersze = wiersze;
  oryginalne(null, '', `/biuro/klienci${search}`);
  await odswiez();
}
async function odswiez() {
  const strona = await KlienciPage({ searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(window.location.search))) });
  await act(async () => root.render(strona));
}

/** Nowy odczyt, w którym serwer zna już zapisany komplet Firmy 01. */
async function odswiezZeStanem() {
  mocks.wiersze = (mocks.wiersze as BiuroStanMiesiacaRow[]).map((w) => (w.nazwa === 'Firma 01' ? { ...w, dokumenty_komplet_o: CZAS } : w));
  await odswiez();
}

const wierszeTabeli = () => [...host.querySelectorAll<HTMLElement>('tbody tr')];
const karty = () => [...host.querySelectorAll<HTMLElement>('ul[aria-label="Klienci"] > li')];
const nazwy = () => wierszeTabeli().map((w) => w.querySelector('a')?.textContent);
const kropki = (e: Element) => [...e.querySelectorAll('[data-etap]')].map((k) => k.textContent);
const braki = (e: Element) => e.querySelector('[data-braki]')?.textContent;
const status = () => host.querySelector('[role="status"]')?.textContent;
const przycisk = (e: Element) => e.querySelector('button');
const pole = () => host.querySelector<HTMLInputElement>('input[type="search"]')!;

function wpisz(tekst: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole(), tekst);
    pole().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function wybierz(lista: string, opcja: string) {
  await act(async () => host.querySelector<HTMLElement>(`[aria-label="${lista}"]`)!.click());
  const opcje = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
  await act(async () => opcje.find((o) => o.textContent === opcja)!.click());
}
async function kliknij(e: Element | null) {
  await act(async () => (e as HTMLElement).click());
}

/** Tuż po zapisie przycisk pomija kliknięcia, bo to mógł być dwuklik. */
const poChwili = () => vi.setSystemTime(Date.now() + 1000);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-23T12:00:00Z'), toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.flaga = true;
  mocks.wstrzymaj = false;
  mocks.kwoty = [];
  mocks.odczyty = [];
  mocks.pominieci = { data: 0, error: null };
  mocks.zapis.mockReset().mockResolvedValue({ data: null, error: null });
  mocks.sesja.mockReset().mockResolvedValue({ supabase: klient, user: { id: 'u-1', email: null } });
  mocks.toast.mockReset();
  mocks.sukces.mockReset();
  mocks.push.mockReset();
  mocks.revalidate.mockReset();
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

const NAZWY = { dokumenty: 'Dokumenty', pytania: 'Pytania', przeglad: 'Przegląd', zatwierdzenie: 'Zatwierdzenie', kwoty: 'Kwoty' } as const;
const STANY = { zrobione: 'zrobione', otwarte: 'do zrobienia' } as const;
/** Ten sam stan, który strona klienta wyprowadza z danych firmy (`stanFirmy`), 23 grudnia. */
const policz = (w: BiuroStanMiesiacaRow) => stanFirmy(daneZWiersza(w), new Date('2026-12-23T12:00:00Z'));
const opisKropek = (w: BiuroStanMiesiacaRow) => {
  const e = policz(w).etapy!;
  return (Object.keys(NAZWY) as (keyof typeof NAZWY)[]).flatMap((k) => {
    const stan = e[k];
    return stan ? [`${NAZWY[k]}: ${STANY[stan]}`] : [];
  });
};

describe('tablica 60 firm', () => {
  it('tabela i karty mają każdą firmę, a kropki zgadzają się z etapy() i mają nazwę etapu i stan w tekście', async () => {
    const firmy = szescdziesiat();
    // gotowy, czeka, do decyzji, do wysłania, zatwierdzony, brak dokumentów
    expect(new Set(firmy.map((f) => policz(f).stan)).size).toBe(6);
    await otworz(firmy);
    for (const lista of [wierszeTabeli(), karty()]) {
      expect(lista).toHaveLength(60);
      lista.forEach((element, i) => {
        const firma = firmy[i]!;
        expect(element.textContent).toContain(firma.nazwa);
        expect(element.textContent).toContain(firma.nip);
        expect(element.textContent).toContain(firma.rodzaj === 'spolka' ? 'Spółka' : 'Działalność');
        expect(kropki(element)).toEqual(opisKropek(firma));
        expect(element.querySelector('a')?.getAttribute('href')).toBe(`/biuro/klient/${firma.tenant_id}?miesiac=2026-11`);
      });
    }
    expect(status()).toBe('Liczba klientów: 60');
  });

  it('spółka nie ma kropek „Zatwierdzenie” i „Kwoty”: w tabeli „nie dotyczy”, na karcie ich nie ma; działalność ma pięć', async () => {
    await otworz([wiersz(1, { rodzaj: 'spolka', dokumenty_komplet_o: CZAS }), wiersz(2)]);
    const etapyW = (element: Element) => [...element.querySelectorAll('[data-etap]')].map((e) => e.getAttribute('data-etap'));
    const TRZY = ['dokumenty', 'pytania', 'przeglad'];
    const PIEC = [...TRZY, 'zatwierdzenie', 'kwoty'];
    expect(wierszeTabeli().map(etapyW)).toEqual([TRZY, PIEC]);
    expect(karty().map(etapyW)).toEqual([TRZY, PIEC]);
    const komorki = (i: number) => [...wierszeTabeli()[i]!.querySelectorAll('td')].filter((td) => td.textContent === 'nie dotyczy').length;
    expect([komorki(0), komorki(1)]).toEqual([2, 0]);
    expect(karty()[0]!.textContent).not.toMatch(/Zatwierdzenie|Kwoty|zatwierdz/);
    expect(karty()[0]!.querySelectorAll('ul[aria-label="Etapy"] li')).toHaveLength(3);
  });

  it('kropka zrobiona i otwarta różnią się kształtem, nie samym kolorem', async () => {
    await otworz([wiersz(1, { pytania_otwarte: 1 })]);
    const ksztalt = (etap: string) => wierszeTabeli()[0]!.querySelector(`[data-etap="${etap}"] svg path`)?.getAttribute('d');
    expect(ksztalt('przeglad')).toBeTruthy();
    expect(ksztalt('przeglad')).not.toBe(ksztalt('pytania'));
  });

  it.each<[StanKlienta, Partial<BiuroStanMiesiacaRow>, string]>([
    ['gotowy', {}, 'Niczego nie brakuje, miesiąc czeka na zatwierdzenie.'],
    ['gotowy', { dokumenty: 0 }, '0 dokumentów w tym miesiącu. Miesiąc czeka na zatwierdzenie.'],
    ['gotowy', { dokumenty: 0, dokumenty_komplet_o: CZAS }, 'Niczego nie brakuje, miesiąc czeka na zatwierdzenie.'],
    ['czeka', { pytania_otwarte: 1 }, 'Brakuje: odpowiedzi na 1 pytanie.'],
    ['czeka', { pytania_otwarte: 2, koszty_do_opisania: 5 }, 'Brakuje: odpowiedzi na 2 pytania. I jeszcze 1 powód.'],
    ['do_decyzji', { koszty_do_opisania: 1 }, '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.'],
    ['do_decyzji', { rodzaj: 'spolka', koszty_do_opisania: 3 }, '3 pozycje z listy „Do obejrzenia” czekają na sprawdzenie.'],
    ['brak_dokumentow', { rodzaj: 'spolka' }, 'Brakuje: kompletu dokumentów.'],
    ['do_decyzji', { ksef_podlaczony: false }, BEZ_KSEF],
    ['brak_dokumentow', { rodzaj: 'spolka', ksef_podlaczony: false }, 'Brakuje: kompletu dokumentów, połączenia z KSeF.'],
    ['do_decyzji', WYGASL, 'Od 10.11.2026 faktury z KSeF nie spływają, bo tego dnia wygasł certyfikat klienta. Gdy masz już wszystkie dokumenty tego miesiąca, oznacz je jako kompletne.'],
    [
      'brak_dokumentow',
      { ...WYGASL, rodzaj: 'spolka' },
      'Brakuje: kompletu dokumentów, ważnego certyfikatu KSeF (wygasł 10 listopada 2026).',
    ],
    ['gotowy', { ...WYGASL, dokumenty_komplet_o: CZAS }, 'Niczego nie brakuje, miesiąc czeka na zatwierdzenie.'],
    ['gotowy', { ksef_podlaczony: false, dokumenty_komplet_o: CZAS }, 'Niczego nie brakuje, miesiąc czeka na zatwierdzenie.'],
    ['gotowy', { rodzaj: 'spolka', ksef_podlaczony: false, dokumenty_komplet_o: CZAS }, 'Niczego nie brakuje.'],
    ['gotowy', { rodzaj: 'spolka', dokumenty_komplet_o: CZAS }, 'Niczego nie brakuje.'],
    ['do_wyslania', { zatwierdzono_o: CZAS }, 'Miesiąc jest zatwierdzony, kwoty czekają na wysłanie.'],
    ['zatwierdzony', { zatwierdzono_o: CZAS, kwoty_wyslano_o: CZAS }, 'Miesiąc jest zatwierdzony, kwoty są wysłane.'],
    ['czeka', { zatwierdzono_o: CZAS, pytania_otwarte: 5 }, 'Miesiąc jest zatwierdzony, ale brakuje: odpowiedzi na 5 pytań.'],
  ])('czego brakuje, stan %s: %o', async (stan, z, zdanie) => {
    const firma = wiersz(1, z);
    expect(policz(firma).stan).toBe(stan);
    await otworz([firma]);
    expect(braki(wierszeTabeli()[0]!)).toBe(zdanie);
    expect(braki(karty()[0]!)).toBe(zdanie);
  });

  it('kliknięcie w wiersz otwiera klienta, a w przycisk nie', async () => {
    await otworz([wiersz(1, { rodzaj: 'spolka' })]);
    await kliknij(przycisk(wierszeTabeli()[0]!));
    expect(mocks.push).not.toHaveBeenCalled();
    await kliknij(wierszeTabeli()[0]!.querySelector('[data-braki]'));
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith(`/biuro/klient/${uuid(1)}?miesiac=2026-11`);
  });
});

describe('miesiąc, który trwa (Z-080)', () => {
  const GRUDZIEN = '?miesiac=2026-12';

  it.each<[Partial<BiuroStanMiesiacaRow>, string]>([
    [{}, 'Na razie niczego nie brakuje, miesiąc jeszcze trwa.'],
    [{ rodzaj: 'spolka', dokumenty_komplet_o: CZAS }, 'Na razie niczego nie brakuje, miesiąc jeszcze trwa.'],
    [{ zatwierdzono_o: CZAS, kwoty_wyslano_o: CZAS }, 'Miesiąc jest zatwierdzony, kwoty są wysłane.'],
    [{ pytania_otwarte: 1 }, 'Brakuje: odpowiedzi na 1 pytanie.'],
    [{ rodzaj: 'spolka' }, 'Brakuje: kompletu dokumentów.'],
  ])('czego brakuje za grudzień: %o', async (z, zdanie) => {
    await otworz([wiersz(1, z)], GRUDZIEN);
    expect(braki(wierszeTabeli()[0]!)).toBe(zdanie);
    expect(braki(karty()[0]!)).toBe(zdanie);
    expect(host.textContent).not.toContain('czeka na zatwierdzenie');
  });

  it('filtr „Miesiąc trwa” pokazuje tylko klientów z tym stanem, a „Gotowy” nikogo', async () => {
    await otworz([wiersz(1), wiersz(2, { zatwierdzono_o: CZAS }), wiersz(3, { koszty_do_opisania: 1 }), wiersz(4, { rodzaj: 'spolka' })], GRUDZIEN);
    await wybierz('Stan', 'Miesiąc trwa');
    expect(nazwy()).toEqual(['Firma 01']);
    expect(new URLSearchParams(window.location.search).get('stan')).toBe('trwa');
    await wybierz('Stan', 'Gotowy');
    expect(nazwy()).toEqual([]);
  });

  it('o tym, czy miesiąc trwa, decyduje serwer: zegar przeglądarki niczego nie zmienia', async () => {
    await otworz([wiersz(1)], GRUDZIEN);
    vi.setSystemTime(new Date('2027-01-05T12:00:00Z'));
    wpisz('Firma');
    expect(braki(wierszeTabeli()[0]!)).toBe('Na razie niczego nie brakuje, miesiąc jeszcze trwa.');
  });

  it('link z „Dziś” do czekających na zatwierdzenie pokazuje tylko gotowe działalności', async () => {
    await otworz(
      [wiersz(1), wiersz(2, { zatwierdzono_o: CZAS }), wiersz(3, { rodzaj: 'spolka', dokumenty_komplet_o: CZAS })],
      '?miesiac=2026-11&stan=gotowy&rodzaj=dzialalnosc',
    );
    expect(nazwy()).toEqual(['Firma 01']);
  });
});

describe('klienci, do których pracownik nie ma dostępu (Z-080)', () => {
  const DOSTEP = 'Dostęp daje właściciel firmy zaproszeniem.';

  it.each([
    [1, 'Na liście brakuje 1 klienta biura, do którego nie masz dostępu.'],
    [2, 'Na liście brakuje 2 klientów biura, do których nie masz dostępu.'],
    [5, 'Na liście brakuje 5 klientów biura, do których nie masz dostępu.'],
  ])('pominiętych: %i', async (n, zdanie) => {
    mocks.pominieci = { data: n, error: null };
    await otworz([wiersz(1)]);
    expect(host.textContent).toContain('Klienci, do których masz dostęp, listopad 2026.');
    expect(host.textContent).toContain(`${zdanie} ${DOSTEP}`);
    expect(host.textContent).not.toContain('Wszyscy klienci biura');
    expect(nazwy()).toEqual(['Firma 01']);
  });

  it('bez pominiętych jest jak dotąd', async () => {
    await otworz([wiersz(1)]);
    expect(host.textContent).toContain('Wszyscy klienci biura, listopad 2026.');
    expect(host.textContent).not.toMatch(/nie masz dostępu|niepełna/);
  });

  it('błąd odczytu liczby: lista zostaje i mówi, że może być niepełna', async () => {
    mocks.pominieci = { data: null, error: { message: 'baza nie odpowiada' } };
    await otworz([wiersz(1)]);
    expect(nazwy()).toEqual(['Firma 01']);
    expect(host.textContent).toContain('lista może być niepełna');
    expect(host.textContent).not.toMatch(/Wszyscy klienci biura|baza nie odpowiada/);
  });

  it('pracownik bez dostępu do żadnego klienta widzi, że biuro ma klientów', async () => {
    mocks.pominieci = { data: 3, error: null };
    await otworz([]);
    expect(host.textContent).toContain(`Na liście brakuje 3 klientów biura, do których nie masz dostępu. ${DOSTEP}`);
    expect(host.textContent).toContain('Nie masz dostępu do żadnego klienta biura');
    expect(host.textContent).not.toContain('Biuro nie ma jeszcze klientów');
  });

  it('pusta lista i nieznana liczba: strona nie twierdzi, że biuro nie ma klientów', async () => {
    mocks.pominieci = { data: null, error: { message: 'baza nie odpowiada' } };
    await otworz([]);
    expect(host.textContent).toContain('lista może być niepełna');
    expect(host.textContent).not.toContain('Biuro nie ma jeszcze klientów');
  });

  it('błąd odczytu listy: strona nie pisze, kogo na niej brakuje', async () => {
    mocks.pominieci = { data: 2, error: null };
    await otworz(null);
    expect(host.textContent).toContain('Nie udało się wczytać klientów');
    expect(host.textContent).toContain('Klienci biura, listopad 2026.');
    expect(host.textContent).not.toMatch(/Na liście brakuje|Wszyscy klienci biura/);
  });

  it('biuro bez klientów: komunikat jak dotąd', async () => {
    await otworz([]);
    expect(host.textContent).toContain('Biuro nie ma jeszcze klientów');
    expect(host.textContent).toContain('Wszyscy klienci biura, listopad 2026.');
  });
});

describe('kwoty, które ma klient (Z-126)', () => {
  const WYSLANO = { zatwierdzono_o: CZAS, kwoty_wyslano_o: CZAS };
  const ZAPLACONO = { zaplacono_o: CZAS };
  /** Dwie składki firmy `i` w jednej wersji, wysłane 5 grudnia 2026; zegar testu stoi na 23 grudnia. */
  const dwie = (i: number, zus: Row = {}, zdrowotna: Row = {}, wersja = 1): Row[] =>
    [zus, zdrowotna].map((o, k) => ({
      id: uuid(1000 + i * 10 + wersja * 2 + k), tenant_id: uuid(i), miesiac: '2026-11-01', wersja, rodzaj: k === 0 ? 'zus_spoleczne' : 'zdrowotna', kwota_gr: 42_086,
      termin: '2026-12-31', wyslano_o: CZAS, zaplacono_o: null, ...o,
    }));
  const zdania = () => [wierszeTabeli()[0]!, karty()[0]!].map((e) => e.querySelector('[data-u-klienta]')?.textContent ?? null);
  const otworzZ = async (kwoty: Row[] | null, z: Partial<BiuroStanMiesiacaRow> = WYSLANO) => {
    mocks.kwoty = kwoty;
    await otworz([wiersz(1, z)]);
  };
  const PO_TERMINIE = { termin: '2026-12-21' };

  it.each<[string, Row[], string]>([
    ['obie zapłacone', dwie(1, ZAPLACONO, ZAPLACONO), 'Kwoty wysłane 5 grudnia 2026, zapłacone.'],
    ['jedna z dwóch', dwie(1, ZAPLACONO), 'Kwoty wysłane 5 grudnia 2026, zapłacone częściowo.'],
    ['żadna', dwie(1), 'Kwoty wysłane 5 grudnia 2026, bez oznaczonej zapłaty.'],
    ['żadna, po terminie', dwie(1, PO_TERMINIE, PO_TERMINIE), 'Kwoty wysłane 5 grudnia 2026, bez oznaczonej zapłaty, termin minął 21.12.2026.'],
    ['jedna z dwóch, po terminie', dwie(1, { ...PO_TERMINIE, ...ZAPLACONO }, PO_TERMINIE), 'Kwoty wysłane 5 grudnia 2026, zapłacone częściowo, termin minął 21.12.2026.'],
    ['obie zapłacone, po terminie', dwie(1, { ...PO_TERMINIE, ...ZAPLACONO }, { ...PO_TERMINIE, ...ZAPLACONO }), 'Kwoty wysłane 5 grudnia 2026, zapłacone.'],
    ['0 zł i zapłacona', dwie(1, { kwota_gr: 0 }, ZAPLACONO), 'Kwoty wysłane 5 grudnia 2026, zapłacone.'],
    ['0 zł i niezapłacona', dwie(1, { kwota_gr: 0 }), 'Kwoty wysłane 5 grudnia 2026, bez oznaczonej zapłaty.'],
    ['obie 0 zł, po terminie', dwie(1, { ...PO_TERMINIE, kwota_gr: 0 }, { ...PO_TERMINIE, kwota_gr: 0 }), 'Kwoty wysłane 5 grudnia 2026, nic do zapłaty.'],
  ])('%s', async (_opis, kwoty, zdanie) => {
    await otworzZ(kwoty);
    expect(zdania()).toEqual([zdanie, zdanie]);
  });

  it('liczy się ostatnia wysłana wersja, a nowsza bez wysłania nie udaje, że klient ją ma', async () => {
    await otworzZ([...dwie(1, ZAPLACONO, ZAPLACONO), ...dwie(1, {}, ZAPLACONO, 2)]);
    expect(zdania()[0]).toBe('Kwoty wysłane 5 grudnia 2026, zapłacone częściowo.');
    const czeka = { wyslano_o: null };
    await otworzZ([...dwie(1, ZAPLACONO, ZAPLACONO), ...dwie(1, czeka, czeka, 2)], { zatwierdzono_o: CZAS });
    expect(zdania()[0]).toBe('Klient ma poprzednie kwoty, wysłane 5 grudnia 2026, zapłacone.');
  });

  it('przed wysłaniem zdania nie ma, a kwoty innego miesiąca się nie liczą', async () => {
    await otworzZ(dwie(1, { miesiac: '2026-10-01' }, { miesiac: '2026-10-01' }), { zatwierdzono_o: CZAS });
    expect(zdania()).toEqual([null, null]);
  });

  it('nieudany odczyt: lista zostaje i mówi, że nie wiadomo, co mają klienci', async () => {
    await otworzZ(null);
    expect(zdania()).toEqual([null, null]);
    expect(nazwy()).toEqual(['Firma 01']);
    expect(host.textContent).toContain('Nie udało się sprawdzić, jakie kwoty mają klienci i czy je zapłacili.');
  });

  it('spółka: ani zdania o kwotach, ani komunikatu o nieudanym odczycie', async () => {
    const spolka: Partial<BiuroStanMiesiacaRow> = { rodzaj: 'spolka', dokumenty_komplet_o: CZAS };
    await otworzZ(dwie(1), spolka);
    expect(zdania()).toEqual([null, null]);
    await otworzZ(null, spolka);
    expect(host.textContent).not.toContain('Nie udało się sprawdzić, jakie kwoty');
  });

  it('45 działalności to jeden odczyt', async () => {
    mocks.kwoty = Array.from({ length: 45 }, (_, i) => dwie(i, ZAPLACONO)).flat();
    await otworz(Array.from({ length: 45 }, (_, i) => wiersz(i, WYSLANO)));
    expect(wierszeTabeli().filter((w) => w.querySelector('[data-u-klienta]')?.textContent?.includes('zapłacone częściowo'))).toHaveLength(45);
    // Trzy pozostałe odczyty są wspólne z „Dziś” (Z-174): też po jednym na całą listę.
    expect([...mocks.odczyty].sort()).toEqual(['biuro_klienci', 'biuro_kwoty', 'biuro_kwoty_wpisane', 'biuro_miesiace']);
  });

  it('ponad stronę wierszy: żadna firma nie ginie', async () => {
    mocks.kwoty = Array.from({ length: 300 }, (_, i) => dwie(i)).flat();
    await otworz(Array.from({ length: 300 }, (_, i) => wiersz(i, WYSLANO)));
    expect(wierszeTabeli().filter((w) => w.querySelector('[data-u-klienta]'))).toHaveLength(300);
  });
});

describe('filtry i wyszukiwanie', () => {
  it('rodzaj, stan i NIP z kreskami albo bez zawężają razem, a adres to pamięta', async () => {
    await otworz(szescdziesiat());
    await wybierz('Rodzaj', 'Spółki');
    expect(nazwy()).toHaveLength(15);
    await wybierz('Stan', 'Czeka na klienta');
    expect(nazwy()).toEqual(['Firma 46', 'Firma 51', 'Firma 56']);
    for (const nip of ['999-000-00-51', '9990000051']) {
      wpisz(nip);
      expect(nazwy()).toEqual(['Firma 51']);
      expect(karty()).toHaveLength(1);
      expect(status()).toBe('Pokazano 1 z 60 klientów');
    }
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      miesiac: '2026-11', rodzaj: 'spolka', stan: 'czeka', szukaj: '9990000051',
    });
  });

  it('firmę bez KSeF pokazuje filtr „Do decyzji”, a „Gotowy” nie', async () => {
    await otworz([wiersz(1), wiersz(2, { ksef_podlaczony: false })]);
    await wybierz('Stan', 'Do decyzji');
    expect(nazwy()).toEqual(['Firma 02']);
    await wybierz('Stan', 'Gotowy');
    expect(nazwy()).toEqual(['Firma 01']);
  });

  it('powrót na adres z filtrami odtwarza widok', async () => {
    await otworz(szescdziesiat(), '?miesiac=2026-11&rodzaj=spolka&stan=czeka&szukaj=firma+5');
    expect(nazwy()).toEqual(['Firma 51', 'Firma 56']);
    expect(pole().value).toBe('firma 5');
  });

  it('nowy adres bez filtrów (zakładka, inny miesiąc) czyści pole i listę', async () => {
    await otworz(szescdziesiat(), '?miesiac=2026-11&rodzaj=spolka&szukaj=51');
    act(() => window.history.replaceState(null, '', '/biuro/klienci?miesiac=2026-10'));
    expect(pole().value).toBe('');
    expect(nazwy()).toHaveLength(60);
  });

  it('nieznany filtr w adresie pokazuje wszystkich', async () => {
    await otworz(szescdziesiat(), '?rodzaj=inny&stan=toString');
    expect(nazwy()).toHaveLength(60);
  });

  it('pusty wynik ma komunikat i wyjście', async () => {
    await otworz(szescdziesiat(), '?miesiac=2026-11&rodzaj=spolka');
    wpisz('Firma 01');
    expect(wierszeTabeli()).toHaveLength(0);
    expect(host.textContent).toContain('Żaden klient nie pasuje');
    await kliknij([...host.querySelectorAll('button')].find((b) => b.textContent === 'Pokaż wszystkich') ?? null);
    expect(nazwy()).toHaveLength(60);
    expect(pole().value).toBe('');
    expect(window.location.search).toBe('?miesiac=2026-11');
  });
});

describe('„Dokumenty kompletne”', () => {
  const spolka = (z: Partial<BiuroStanMiesiacaRow> = {}) => wiersz(1, { rodzaj: 'spolka', ...z });
  const dokumenty = () => [kropki(wierszeTabeli()[0]!)[0], kropki(karty()[0]!)[0]];
  const OTWARTE = ['Dokumenty: do zrobienia', 'Dokumenty: do zrobienia'];
  const ZROBIONE = ['Dokumenty: zrobione', 'Dokumenty: zrobione'];

  it('jest przy spółce i przy działalności, której dokumentów KSeF nie przyniesie albo która ma już komplet', async () => {
    await otworz([wiersz(0), spolka(), wiersz(2, { ksef_podlaczony: false }), wiersz(3, { dokumenty_komplet_o: CZAS })]);
    expect(wierszeTabeli().map((w) => przycisk(w)?.textContent)).toEqual([
      undefined, 'Dokumenty kompletne', 'Dokumenty kompletne', 'Cofnij komplet',
    ]);
  });

  it('wysłany miesiąc bez KSeF nie ma powodu, a komplet da się dalej oznaczyć i cofnąć (Z-177)', async () => {
    const WYSLANY = { ksef_podlaczony: false, zatwierdzono_o: CZAS, kwoty_wyslano_o: CZAS };
    await otworz([wiersz(1, WYSLANY), wiersz(2, { ...WYSLANY, dokumenty_komplet_o: CZAS }), wiersz(3, { ...WYSLANY, kwoty_wyslano_o: null })]);
    expect(wierszeTabeli().map((w) => przycisk(w)?.textContent)).toEqual(['Dokumenty kompletne', 'Cofnij komplet', 'Dokumenty kompletne']);
    expect(wierszeTabeli().map(braki)).toEqual(['Miesiąc jest zatwierdzony, kwoty są wysłane.', 'Miesiąc jest zatwierdzony, kwoty są wysłane.', `Miesiąc jest już zatwierdzony. ${BEZ_KSEF}`]);
  });

  it('działalność bez KSeF: komplet od biura zamyka brak, a cofnięcie go przywraca', async () => {
    await otworz([wiersz(1, { ksef_podlaczony: false })]);
    expect(braki(wierszeTabeli()[0]!)).toBe(BEZ_KSEF);
    await kliknij(przycisk(wierszeTabeli()[0]!));
    expect(dokumenty()).toEqual(ZROBIONE);
    // „Gotowy” może powiedzieć tylko serwer: do nowych stanów firma ma „Liczymy”.
    expect(braki(wierszeTabeli()[0]!)).toBe('Liczymy stan…');
    await odswiezZeStanem();
    expect(braki(wierszeTabeli()[0]!)).toBe('Niczego nie brakuje, miesiąc czeka na zatwierdzenie.');
    poChwili();
    await kliknij(przycisk(wierszeTabeli()[0]!));
    expect(dokumenty()).toEqual(OTWARTE);
    expect(braki(wierszeTabeli()[0]!)).toBe('Liczymy stan…');
    // Kto może zapisać i że baza przyjmuje działalność, sprawdza tests/rls-biuro-miesiac.test.ts.
    expect(mocks.zapis.mock.calls).toEqual([true, false].map((p_komplet) => [
      'biuro_oznacz_dokumenty', { p_tenant: uuid(1), p_miesiac: '2026-11-01', p_komplet },
    ]));
  });

  it('po odmowie firma dalej pasuje do filtra, więc zostaje na liście z tym samym stanem', async () => {
    mocks.zapis.mockResolvedValue({ data: null, error: { code: '57014', message: 'timeout' } });
    await otworz([spolka()], '?miesiac=2026-11&stan=brak_dokumentow');
    await kliknij(przycisk(wierszeTabeli()[0]!));
    expect(nazwy()).toEqual(['Firma 01']);
    expect(dokumenty()).toEqual(OTWARTE);
  });

  it('kropka zmienia się dopiero po odpowiedzi serwera i da się to cofnąć', async () => {
    let odpowiedz!: (w: unknown) => void;
    mocks.zapis.mockReturnValueOnce(new Promise((r) => (odpowiedz = r)));
    await otworz([spolka()]);
    await kliknij(przycisk(wierszeTabeli()[0]!));
    expect(dokumenty()).toEqual(OTWARTE);
    expect(przycisk(wierszeTabeli()[0]!)!.disabled).toBe(true);
    await act(async () => odpowiedz({ data: null, error: null }));
    expect(dokumenty()).toEqual(ZROBIONE);
    expect(braki(wierszeTabeli()[0]!)).toBe('Liczymy stan…');
    expect(mocks.revalidate).toHaveBeenCalledWith('/biuro/klienci');
    expect(mocks.sukces).toHaveBeenCalledExactlyOnceWith('Dokumenty kompletne: Firma 01');

    expect(przycisk(karty()[0]!)!.textContent).toBe('Cofnij komplet');
    poChwili();
    await kliknij(przycisk(karty()[0]!));
    expect(dokumenty()).toEqual(OTWARTE);
    expect(mocks.zapis.mock.calls).toEqual([true, false].map((p_komplet) => [
      'biuro_oznacz_dokumenty', { p_tenant: uuid(1), p_miesiac: '2026-11-01', p_komplet },
    ]));
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  describe('przy filtrze „Brak dokumentów”', () => {
    const BRAK = '?miesiac=2026-11&stan=brak_dokumentow';
    const spolki = () => [1, 2, 3].map((i) => wiersz(i, { rodzaj: 'spolka' }));
    const pierwszy = () => przycisk(wierszeTabeli()[0]!)!;

    it('dwa szybkie kliknięcia w to samo miejsce oznaczają jedną firmę, a wiersz zostaje', async () => {
      let odpowiedz!: (w: unknown) => void;
      mocks.zapis.mockReturnValueOnce(new Promise((r) => (odpowiedz = r)));
      await otworz(spolki(), BRAK);
      await kliknij(pierwszy());
      await kliknij(pierwszy());
      await act(async () => odpowiedz({ data: null, error: null }));
      // Zapis szybszy od drugiego kliknięcia: ono trafia już w „Cofnij komplet”.
      await kliknij(pierwszy());
      expect(mocks.zapis).toHaveBeenCalledTimes(1);
      expect(nazwy()).toEqual(['Firma 01', 'Firma 02', 'Firma 03']);
      expect(karty()).toHaveLength(3);
      expect(pierwszy().textContent).toBe('Cofnij komplet');
      expect(kropki(wierszeTabeli()[0]!)[0]).toBe('Dokumenty: zrobione');
    });

    it('zostaje też, gdy nowe dane z serwera przyjdą przed odpowiedzią akcji i po niej', async () => {
      let odpowiedz!: (w: unknown) => void;
      mocks.zapis.mockReturnValueOnce(new Promise((r) => (odpowiedz = r)));
      await otworz(spolki(), BRAK);
      await kliknij(pierwszy());
      mocks.wiersze = [wiersz(1, { rodzaj: 'spolka', dokumenty_komplet_o: CZAS }), ...spolki().slice(1)];
      await odswiez();
      expect(nazwy()).toEqual(['Firma 01', 'Firma 02', 'Firma 03']);
      await act(async () => odpowiedz({ data: null, error: null }));
      expect(nazwy()).toEqual(['Firma 01', 'Firma 02', 'Firma 03']);
      expect(pierwszy().textContent).toBe('Cofnij komplet');
    });

    it.each<[string, () => Promise<void> | void, () => Promise<void> | void]>([
      ['stanu', () => wybierz('Stan', 'Gotowy'), () => wybierz('Stan', 'Brak dokumentów')],
      ['rodzaju', () => wybierz('Rodzaj', 'Spółki'), () => wybierz('Rodzaj', 'Każdy rodzaj')],
      ['szukania', () => wpisz('Firma'), () => wpisz('')],
      [
        'miesiąca',
        () => act(() => window.history.replaceState(null, '', '/biuro/klienci?miesiac=2026-10&stan=brak_dokumentow')),
        () => act(() => window.history.replaceState(null, '', `/biuro/klienci${BRAK}`)),
      ],
    ])('znika po zmianie %s, także po powrocie do tego samego widoku', async (_opis, zmien, wroc) => {
      await otworz(spolki(), BRAK);
      await kliknij(pierwszy());
      expect(nazwy()).toHaveLength(3);
      await zmien();
      await odswiezZeStanem();
      await wroc();
      await odswiezZeStanem();
      expect(nazwy()).toEqual(['Firma 02', 'Firma 03']);
    });
  });

  it('zapis w listopadzie nie przechodzi na październik, choć jego stanów jeszcze nie ma (Z-117)', async () => {
    await otworz([spolka()]);
    await kliknij(przycisk(wierszeTabeli()[0]!));
    expect(dokumenty()).toEqual(ZROBIONE);
    mocks.wstrzymaj = true;
    await otworz([spolka()], '?miesiac=2026-10');
    expect(dokumenty()).toEqual(OTWARTE);
    expect(przycisk(wierszeTabeli()[0]!)!.textContent).toBe('Dokumenty kompletne');
    expect(braki(wierszeTabeli()[0]!)).toBe('Liczymy stan…');
  });

  it('zerwane połączenie przed końcem liczenia: „Nie udało się sprawdzić”, a nie wieczne „Liczymy stan…”', async () => {
    const { TablicaKlientow } = await import('@/app/(dashboard)/biuro/klienci/_components/tablica-klientow');
    const zerwane = Promise.reject(new Error('Connection closed'));
    await act(async () => root.render(<TablicaKlientow wiersze={[wiersz(1)]} stany={zerwane} uKlientow={null} osoby={[]} widok={null} miesiac="2026-11" trwa={false} />));
    expect(braki(wierszeTabeli()[0]!)).toBe('Nie udało się sprawdzić. Odśwież stronę za chwilę.');
    expect(status()).toBe('Liczba klientów: 1');
  });

  it('stan policzony w trakcie zapisu nie gubi tego, co zapisano', async () => {
    let odpowiedz!: (w: unknown) => void;
    mocks.zapis.mockReturnValueOnce(new Promise((r) => (odpowiedz = r)));
    await otworz([spolka()]);
    await kliknij(przycisk(wierszeTabeli()[0]!));
    await odswiez();
    await act(async () => odpowiedz({ data: null, error: null }));
    expect(dokumenty()).toEqual(ZROBIONE);
    expect(braki(wierszeTabeli()[0]!)).toBe('Liczymy stan…');
  });

  it('trwający zapis nie wstrzymuje filtrów', async () => {
    let odpowiedz!: (w: unknown) => void;
    mocks.zapis.mockReturnValueOnce(new Promise((r) => (odpowiedz = r)));
    await otworz([wiersz(0), spolka()]);
    await kliknij(przycisk(wierszeTabeli()[1]!));
    await wybierz('Rodzaj', 'Działalności');
    expect(nazwy()).toEqual(['Firma 00']);
    await act(async () => odpowiedz({ data: null, error: null }));
  });

  it('utrata połączenia w przeglądarce: stan bez zmian i komunikat', async () => {
    // Rzut poza `try` akcji odrzuca obietnicę w przeglądarce tak samo jak zerwane połączenie.
    mocks.revalidate.mockImplementation(() => {
      throw new TypeError('Failed to fetch');
    });
    await otworz([spolka()]);
    await kliknij(przycisk(wierszeTabeli()[0]!));
    expect(dokumenty()).toEqual(OTWARTE);
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
    expect(przycisk(wierszeTabeli()[0]!)!.disabled).toBe(false);
  });

  it('nowy odczyt z serwera wygrywa z tym, co ekran zapamiętał', async () => {
    await otworz([spolka()]);
    await kliknij(przycisk(wierszeTabeli()[0]!));
    expect(dokumenty()).toEqual(ZROBIONE);
    mocks.wiersze = [spolka()];
    await odswiez();
    expect(dokumenty()).toEqual(OTWARTE);
  });

  it.each([
    ['odmowa bazy', () => mocks.zapis.mockResolvedValue({ data: null, error: { code: '42501', message: 'insufficient_role' } }), 'Nie masz już dostępu do tej firmy. Odśwież stronę.'],
    ['błąd bazy', () => mocks.zapis.mockResolvedValue({ data: null, error: { code: '57014', message: 'timeout' } }), 'Nie udało się zapisać. Spróbuj ponownie za chwilę.'],
    ['sesja wygasła', () => mocks.sesja.mockRejectedValue(new ActionAuthError('Niezalogowany')), 'Niezalogowany'],
    ['awaria sprawdzenia sesji', () => mocks.sesja.mockRejectedValue(new Error('fetch failed')), 'Nie udało się zapisać. Spróbuj ponownie za chwilę.'],
    ['wyłączona flaga', () => { mocks.flaga = false; }, 'Panel biura jest niedostępny. Odśwież stronę.'],
  ])('%s: stan bez zmian i komunikat', async (_opis, ustaw, komunikat) => {
    await otworz([spolka()]);
    ustaw();
    await kliknij(przycisk(wierszeTabeli()[0]!));
    expect(dokumenty()).toEqual(OTWARTE);
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(komunikat);
    expect(mocks.revalidate).not.toHaveBeenCalled();
    expect(przycisk(wierszeTabeli()[0]!)!.disabled).toBe(false);
  });

  it.each([
    ['zły identyfikator', { tenantId: 'x', miesiac: '2026-11', komplet: true }],
    ['zły miesiąc', { tenantId: uuid(1), miesiac: '2026-13', komplet: true }],
    ['przyszły miesiąc', { tenantId: uuid(1), miesiac: '2027-01', komplet: true }],
    ['zła wartość', { tenantId: uuid(1), miesiac: '2026-11', komplet: 'tak' }],
  ])('akcja odrzuca: %s', async (_opis, wejscie) => {
    expect(await oznaczDokumentyAction(wejscie as never)).toMatchObject({ success: false });
    expect(mocks.zapis).not.toHaveBeenCalled();
  });
});
