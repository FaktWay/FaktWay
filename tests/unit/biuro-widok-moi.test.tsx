// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

import { daneZWiersza } from './helpers/stan-klientow';

/**
 * Z-180: „Moi” i „Wszyscy” na „Dziś” i „Klientach”, od wierszy bazy do liczb na ekranie. Atrapą jest baza, sesja
 * i nawigacja. Wysyłkę w widoku sprawdza `biuro-wysylka.test.ts`, a następnego klienta `biuro-nastepny-gotowy.test.tsx`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;

const m = vi.hoisted(() => ({
  wiersze: [] as unknown[],
  osoby: { data: [] as unknown, error: null as { message: string } | null },
  pojazdy: [] as unknown[],
  /** Firmy, dla których strona czytała stany, po jednej liście na odczyt. */
  odczyty: [] as string[][],
  wstrzymaj: false,
  zapisy: [] as unknown[],
  bladZapisu: false,
  podsumuj: vi.fn(),
  sciezka: '/biuro',
}));

const klient = {
  rpc: async (nazwa: string) => {
    if (nazwa === 'moje_biura') return { data: ['biuro-1'], error: null };
    if (nazwa === 'biuro_stan_miesiaca') return { data: m.wiersze, error: null };
    if (nazwa === 'biuro_klienci_bez_dostepu') return { data: 0, error: null };
    if (nazwa === 'biuro_pojazdy_z_ue') return { data: m.pojazdy, error: null };
    if (nazwa === 'biuro_osoby') return m.osoby;
    throw new Error(`nieznana funkcja ${nazwa}`);
  },
  from: (tabela: string) => ({
    update: (zmiana: object) => ({
      eq: async (kolumna: string, wartosc: string) => {
        m.zapisy.push({ tabela, zmiana, kolumna, wartosc });
        return { error: m.bladZapisu ? { message: 'awaria' } : null };
      },
    }),
  }),
};
// Paczka miesiąca (Z-181) pyta o swój stan zaraz po wejściu; sprawdza ją `biuro-paczka-ekran.test.tsx`.
vi.mock('@/app/actions/biuro-paczka', () => ({ stanPaczkiAction: async () => ({ success: true, stan: { trwa: null, blad: null, gotowe: [] } }) }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  usePathname: () => m.sciezka,
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: () => {}, prefetch: () => {}, refresh: () => {}, replace: () => {} }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/biuro/miesiac-klienta-dane', async (orig) => ({
  ...(await orig<object>()),
  czytajDaneKlientow: async (_klient: unknown, wiersze: BiuroStanMiesiacaRow[], miesiac: string) => {
    m.odczyty.push(wiersze.map((w) => w.nazwa));
    return m.wstrzymaj ? new Promise(() => {}) : wiersze.map((w) => daneZWiersza(w, miesiac));
  },
}));
vi.mock('@/app/actions/biuro-wysylka', () => ({ podsumujWysylkeAction: m.podsumuj, wyslijKwotyAction: vi.fn() }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: async () => ({ success: true }) }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient, createAdminClient: () => klient }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireVerifiedUser: async () => ({ supabase: klient, user: { id: JA, email: null } }) }));

const { default: Dzis } = await import('@/app/(dashboard)/biuro/page');
const { default: Klienci } = await import('@/app/(dashboard)/biuro/klienci/page');

const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const JA = uuid(901);
const OLA = uuid(902);

const wiersz = (i: number, z: Partial<BiuroStanMiesiacaRow> = {}): BiuroStanMiesiacaRow => ({
  tenant_id: uuid(i), nazwa: `Firma ${i}`, nip: `999000000${i}`, rodzaj: 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0,
  najstarszy_miesiac_pytan: null, koszty_do_opisania: 0, dokumenty: 4, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: null,
  dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null, ...z,
});
const PYTANIE = { pytania_otwarte: 1, najstarsze_pytanie_o: '2026-12-20T10:00:00Z' };
/** Moje: 1 gotowa, 2 do decyzji. Oli: 3 gotowa, 4 z pytaniem i starszą sprawą. Bez osoby: 5 gotowa, 6 spółka z kompletem. */
const FIRMY = [
  wiersz(1), wiersz(2, { koszty_do_opisania: 1 }), wiersz(3), wiersz(4, { ...PYTANIE, starsze_pytania: 2, najstarszy_miesiac_pytan: '2026-10-01' }),
  wiersz(5), wiersz(6, { rodzaj: 'spolka', dokumenty_komplet_o: '2026-12-05T10:00:00Z' }),
];
const osoby = (moje: number[] = [1, 2], oli: number[] = [3, 4], widok: string | null = null) => [
  { biuro_id: uuid(900), user_id: JA, nazwa: 'Anna Nowak', rola: 'pracownik', ja: true, widok, firmy: moje.map(uuid) },
  { biuro_id: uuid(900), user_id: OLA, nazwa: 'Ola Żak', rola: 'wlasciciel', ja: false, widok: null, firmy: oli.map(uuid) },
];

let host: HTMLDivElement;
let root: Root;

async function otworz(sciezka: '/biuro' | '/biuro/klienci', reszta = '') {
  m.sciezka = sciezka;
  m.odczyty = [];
  const adres = `${sciezka}?miesiac=2026-11${reszta}`;
  window.history.replaceState(null, '', adres);
  const p = new URLSearchParams(window.location.search);
  const searchParams = Promise.resolve(Object.fromEntries([...new Set(p.keys())].map((k) => [k, p.getAll(k).length > 1 ? p.getAll(k) : p.get(k)!])));
  const strona = await (sciezka === '/biuro' ? Dzis : Klienci)({ searchParams });
  await act(async () => root.render(strona));
}
const tekst = () => host.textContent ?? '';
const podsumowanie = () => [...host.querySelectorAll('[data-podsumowanie] p')].map((p) => p.textContent);
const przelacznik = () => host.querySelector('nav[aria-label="Czyi klienci"]');
const wybrany = () => przelacznik()?.querySelector('[aria-current="page"]')?.textContent;
const link = (nazwa: string) => [...host.querySelectorAll('a')].find((a) => a.textContent === nazwa);
/** Firmy z listy pracy na „Dziś” albo z tabeli klientów. */
const firmy = () => [...host.querySelectorAll('ul[id^="dzis-lista"] li a, tbody tr a')].flatMap((a) => (/^Firma \d+$/.test(a.textContent!) ? [a.textContent] : []));
const zdaniaOsob = () => [...host.querySelectorAll('ul[id^="dzis-lista"] [data-prowadzi], tbody [data-prowadzi]')].map((e) => e.textContent);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-23T12:00:00Z'), toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.assign(m, { wiersze: FIRMY, osoby: { data: osoby(), error: null }, pojazdy: [], wstrzymaj: false, zapisy: [], bladZapisu: false });
  m.podsumuj.mockReset().mockResolvedValue({ success: false, error: 'x' });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('„Dziś”', () => {
  it('w „Moi” liczy i czyta tylko moich i klientów bez osoby', async () => {
    await otworz('/biuro', '&widok=moi');
    expect(m.odczyty).toEqual([['Firma 1', 'Firma 2', 'Firma 5', 'Firma 6']]);
    expect(podsumowanie()).toEqual(['3 działalności: 2 gotowe, 0 czeka na odpowiedź, 1 do Twojej decyzji', '1 spółka: 1 ma komplet dokumentów']);
    expect(firmy()).toEqual(['Firma 2']);
    expect(link('3 klienci z miesiącem gotowym albo zatwierdzonym')?.getAttribute('href')).toBe('/biuro/klienci?miesiac=2026-11&widok=moi');
    expect(host.querySelector('[data-bez-osoby]')?.textContent).toBe('Klienci bez osoby prowadzącej w widoku „Moi”: 2.');
    // Starsza sprawa jest u klienta Oli.
    expect(tekst()).not.toContain('Starsze miesiące');
    expect(tekst()).toContain('Sprawy Twoich klientów, listopad 2026.');
    expect(tekst()).toContain('Działalności: 3 z 3 bez wysłanych kwot');
  });

  it('w „Wszyscy” jest jak dotąd, z nazwiskiem przy kliencie', async () => {
    await otworz('/biuro', '&widok=wszyscy');
    expect(podsumowanie()[0]).toBe('5 działalności: 3 gotowe, 1 czeka na odpowiedź, 1 do Twojej decyzji');
    expect(firmy()).toEqual(['Firma 2', 'Firma 4']);
    expect(zdaniaOsob()).toEqual(['Prowadzi: Ty', 'Prowadzi: Ola Żak']);
    expect(host.querySelector('[data-bez-osoby]')).toBeNull();
    expect(host.querySelector('a[href^="/biuro?miesiac=2026-10"]')?.getAttribute('href')).toBe('/biuro?miesiac=2026-10&widok=wszyscy');
  });

  it('każdy link z „Dziś” prowadzi w tym samym widoku, a liczba gotowych zgadza się z listą, którą otwiera', async () => {
    await otworz('/biuro', '&widok=moi');
    const adresy = [...host.querySelectorAll('a')].filter((a) => a.closest('nav') === null).map((a) => a.getAttribute('href')!);
    expect(adresy.length).toBeGreaterThan(3);
    expect(adresy.filter((a) => !a.includes('widok=moi'))).toEqual([]);
    await otworz('/biuro/klienci', link('2 gotowe')!.getAttribute('href')!.replace('/biuro/klienci?miesiac=2026-11', ''));
    expect(firmy()).toEqual(['Firma 1', 'Firma 5']);
  });

  it('samochód z UE cudzego klienta jest tylko w „Wszyscy”, a klienta bez osoby także w „Moi”', async () => {
    const auto = (i: number) => ({ tenant_id: uuid(i), nazwa: `Klient z autem ${i}`, expense_id: `k-${i}`, dokument: 'RE-1', data: '2026-11-18' });
    m.pojazdy = [auto(3), auto(5)];
    const auta = () => [...host.querySelectorAll('section[aria-labelledby="dzis-pojazdy"] li a')].map((a) => a.textContent);
    await otworz('/biuro', '&widok=moi');
    expect(auta()).toEqual(['Klient z autem 5']);
    await otworz('/biuro', '&widok=wszyscy');
    expect(auta()).toEqual(['Klient z autem 3', 'Klient z autem 5']);
  });

  it('gdy każdego klienta prowadzi ktoś inny, mówi to i prowadzi do wszystkich', async () => {
    m.osoby.data = osoby([], [1, 2, 3, 4, 5, 6]);
    for (const sciezka of ['/biuro', '/biuro/klienci'] as const) {
      await otworz(sciezka, '&widok=moi');
      expect(tekst()).toContain('Nie prowadzisz żadnego klienta');
      expect(tekst()).not.toContain('Biuro nie ma jeszcze klientów');
      const wszyscy = link('Pokaż wszystkich klientów')!;
      expect(wszyscy.getAttribute('href')).toBe(`${sciezka}?miesiac=2026-11&widok=wszyscy`);
      wszyscy.addEventListener('click', (e) => e.preventDefault());
      await act(async () => wszyscy.click());
      expect(m.zapisy).toMatchObject([{ zmiana: { biuro_widok: 'wszyscy' } }]);
      m.zapisy = [];
    }
  });
});

describe('„Klienci”', () => {
  it('w „Moi” lista, liczba i stany są tylko z tego widoku, a przy kliencie widać tylko brak osoby', async () => {
    await otworz('/biuro/klienci', '&widok=moi');
    expect(firmy()).toEqual(['Firma 1', 'Firma 2', 'Firma 5', 'Firma 6']);
    expect(m.odczyty).toEqual([['Firma 1', 'Firma 2', 'Firma 5', 'Firma 6']]);
    expect(tekst()).toContain('Liczba klientów: 4');
    expect(tekst()).toContain('Twoi klienci, listopad 2026.');
    expect(zdaniaOsob()).toEqual(['Bez osoby prowadzącej', 'Bez osoby prowadzącej']);
    expect(link('Firma 1')?.getAttribute('href')).toBe(`/biuro/klient/${uuid(1)}?miesiac=2026-11&widok=moi`);
  });

  it('okno „Wyślij klientom” wysyła z widokiem listy i mówi, kogo dotyczy', async () => {
    const otworzOkno = () => act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Wyślij klientom')!.click());
    await otworz('/biuro/klienci', '&widok=moi');
    await otworzOkno();
    expect(m.podsumuj).toHaveBeenLastCalledWith({ miesiac: '2026-11', widok: 'moi' });
    expect(document.body.textContent).toContain('Dotyczy Twoich klientów i klientów bez osoby prowadzącej, bez względu na filtry. Klientom innych osób nic nie wyślemy.');
  });

  it('gdy nie wiadomo, kto kogo prowadzi, okno z „Moi” dalej pyta o „Moi”, więc serwer odmówi', async () => {
    m.osoby = { data: null, error: { message: 'awaria' } };
    await otworz('/biuro/klienci', '&widok=moi');
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Wyślij klientom')!.click());
    expect(m.podsumuj).toHaveBeenLastCalledWith({ miesiac: '2026-11', widok: 'moi' });
  });

  it('po przejściu z „Moi” do „Wszyscy” stan nowych firm dopiero się liczy, a nie „nie udało się sprawdzić”', async () => {
    await otworz('/biuro/klienci', '&widok=moi');
    m.wstrzymaj = true;
    await otworz('/biuro/klienci', '&widok=wszyscy');
    expect(firmy()).toHaveLength(6);
    expect([...host.querySelectorAll('tbody [data-braki]')].map((e) => e.textContent).filter((z) => z?.startsWith('Nie udało się'))).toEqual([]);
    expect(tekst()).toContain('Liczymy stan…');
  });
});

describe('pamięć wyboru', () => {
  it('kliknięcie zapisuje widok przy koncie, zachowuje filtry w adresie i nie zostawia nic w przeglądarce', async () => {
    await otworz('/biuro/klienci', '&stan=gotowy&szukaj=firma');
    const moi = [...przelacznik()!.querySelectorAll('a')].find((a) => a.textContent === 'Moi')!;
    expect(moi.getAttribute('href')).toBe('/biuro/klienci?miesiac=2026-11&stan=gotowy&szukaj=firma&widok=moi');
    moi.addEventListener('click', (e) => e.preventDefault());
    await act(async () => moi.click());
    expect(m.zapisy).toEqual([{ tabela: 'users', zmiana: { biuro_widok: 'moi' }, kolumna: 'id', wartosc: JA }]);
    expect([window.localStorage.length, window.sessionStorage.length, document.cookie]).toEqual([0, 0, '']);
  });

  it.each(['', '&widok=inny', '&widok=moi&widok=wszyscy'])('adres „%s” daje zapisany widok, a bez zapisanego „Wszyscy”', async (reszta) => {
    for (const sciezka of ['/biuro', '/biuro/klienci'] as const) {
      m.osoby.data = osoby([1, 2], [3, 4], 'moi');
      await otworz(sciezka, reszta);
      expect([wybrany(), m.odczyty[0]!.length]).toEqual(['Moi', 4]);
      m.osoby.data = osoby();
      await otworz(sciezka, reszta);
      expect([wybrany(), m.odczyty[0]!.length]).toEqual(['Wszyscy', 6]);
    }
  });

  it('adres wygrywa z zapisanym widokiem, a nieudany zapis nie psuje strony', async () => {
    m.osoby.data = osoby([1, 2], [3, 4], 'moi');
    m.bladZapisu = true;
    await otworz('/biuro', '&widok=wszyscy');
    expect(wybrany()).toBe('Wszyscy');
    const wszyscy = przelacznik()!.querySelector<HTMLElement>('[aria-current="page"]')!;
    wszyscy.addEventListener('click', (e) => e.preventDefault());
    await act(async () => wszyscy.click());
    expect(m.zapisy).toHaveLength(1);
    expect(tekst()).toContain('5 działalności');
  });
});

describe('biuro z jedną osobą i nieudany odczyt', () => {
  it.each(['/biuro', '/biuro/klienci'] as const)('%s: bez przełącznika i nazwisk, a widok z adresu nikogo nie chowa', async (sciezka) => {
    m.osoby.data = osoby([1], []).slice(0, 1);
    await otworz(sciezka, '&widok=moi');
    expect([przelacznik(), host.querySelector('[data-prowadzi]')]).toEqual([null, null]);
    expect(m.odczyty[0]).toHaveLength(6);
    expect([...host.querySelectorAll('a')].filter((a) => a.getAttribute('href')!.includes('widok'))).toEqual([]);
    expect(tekst()).not.toMatch(/prowadz|Twoi klienci|Twoich klientów/);
  });

  it.each(['/biuro', '/biuro/klienci'] as const)('%s: gdy nie wiadomo, kto prowadzi, widać wszystkich i zdanie o tym', async (sciezka) => {
    m.osoby = { data: null, error: { message: 'awaria' } };
    await otworz(sciezka, '&widok=moi');
    expect(m.odczyty[0]).toHaveLength(6);
    expect(tekst()).toContain('Nie udało się sprawdzić, kto prowadzi klientów.');
    expect(przelacznik()).toBeNull();
  });
});
