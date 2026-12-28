// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import type { PodsumowaniePaczki, StanZlecenia } from '@/lib/biuro/paczka-zlecenie';

import { daneZWiersza } from './helpers/stan-klientow';

/**
 * Z-181: „Pobierz paczkę miesiąca” na prawdziwej stronie „Klienci”. Atrapą są baza, nawigacja i cztery akcje; same akcje
 * sprawdza `biuro-paczka-akcje.test.ts`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
  addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
})) as typeof window.matchMedia;

const m = vi.hoisted(() => ({ wiersze: [] as unknown[], osoby: [] as unknown[], podsumuj: vi.fn(), zlec: vi.fn(), stan: vi.fn(), link: vi.fn() }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  usePathname: () => '/biuro/klienci',
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true }));
vi.mock('@/lib/biuro/kwoty-zapis', async (orig) => ({ ...(await orig<object>()), czytajWyslaneKlientow: async () => ({ ok: true, firmy: new Map() }) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (nazwa: string) => ({ data: nazwa === 'biuro_stan_miesiaca' ? m.wiersze : nazwa === 'moje_biura' ? ['biuro-1'] : nazwa === 'biuro_osoby' ? m.osoby : 0, error: null }),
  }),
}));
vi.mock('@/lib/biuro/miesiac-klienta-dane', async (orig) => ({
  ...(await orig<object>()),
  czytajDaneKlientow: async (_klient: unknown, wiersze: BiuroStanMiesiacaRow[], miesiac: string) => wiersze.map((w) => daneZWiersza(w, miesiac)),
}));
vi.mock('@/app/actions/biuro-paczka', () => ({ podsumujPaczkeAction: m.podsumuj, zlecPaczkeAction: m.zlec, stanPaczkiAction: m.stan, linkPaczkiAction: m.link }));

const { default: KlienciPage } = await import('@/app/(dashboard)/biuro/klienci/page');

const uuid = (n: number) => `00298182-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PACZKA = uuid(500);
const MIESIAC = '2026-11';
const SKROT = 'a'.repeat(64);
const wiersz = (n: number): BiuroStanMiesiacaRow => ({
  tenant_id: uuid(n), nazwa: `Firma ${n}`, nip: '1234567890', rodzaj: n === 3 ? 'spolka' : 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0,
  najstarszy_miesiac_pytan: null, koszty_do_opisania: 0, dokumenty: 1, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: null,
  dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null,
});
/** Zaznaczanie jest w biurze, w którym pracują co najmniej dwie osoby (Z-180). */
const ZESPOL = [901, 902].map((n, i) => ({ biuro_id: uuid(900), user_id: uuid(n), nazwa: `Osoba ${n}`, rola: i === 0 ? 'wlasciciel' : 'pracownik', ja: i === 0, firmy: [] }));
const plan = (o: Partial<PodsumowaniePaczki> = {}) => ({ success: true, podsumowanie: { skrot: SKROT, wchodza: ['Firma 1', 'Firma 3'], pominieci: [{ powod: 'Miesiąc czeka na zatwierdzenie.', firmy: ['Firma 2'] }], bezDostepu: 0, ...o } });
const trwa = (gotowych: number): StanZlecenia => ({ stan: 'trwa', id: PACZKA, miesiac: MIESIAC, gotowych, wszystkich: 31 });
const gotowa = (o: Partial<Extract<StanZlecenia, { stan: 'gotowa' }>> = {}): StanZlecenia => ({
  stan: 'gotowa', id: PACZKA, miesiac: MIESIAC, gotowych: 31, wszystkich: 31, wygasa: '2026-12-11T12:00:00Z', pliki: [{ nr: 1, rozmiar: 5 * 1024 * 1024 }], ...o,
});
const ustawStan = (stan: StanZlecenia) => m.stan.mockResolvedValue({ success: true, stan });

let host: HTMLDivElement;
let root: Root;
async function otworz(miesiac = MIESIAC, adres = '') {
  window.history.replaceState(null, '', `/biuro/klienci?miesiac=${miesiac}${adres}`);
  const strona = await KlienciPage({ searchParams: Promise.resolve({ miesiac }) });
  await act(async () => root.render(strona));
  await minie(0);
}
const minie = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const przycisk = (nazwa: string) => [...document.body.querySelectorAll('button')].find((b) => b.textContent!.startsWith(nazwa)) as HTMLButtonElement | undefined;
const kliknij = (nazwa: string) => act(async () => przycisk(nazwa)!.click());
const okno = () => document.body.querySelector('[role="dialog"]')?.textContent ?? '';
const postep = () => host.querySelector('[data-paczka]')?.textContent ?? '';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z') });
  vi.stubEnv('KSEF_ENV', 'test');
  m.wiersze = [wiersz(1), wiersz(2), wiersz(3)];
  m.osoby = [];
  ustawStan({ stan: 'brak' });
  m.podsumuj.mockReset().mockResolvedValue(plan());
  m.zlec.mockReset().mockResolvedValue({ success: true, stan: trwa(0) });
  m.link.mockReset().mockResolvedValue({ success: true, url: '#plik' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('okno „Pobierz paczkę miesiąca”', () => {
  it('bez zaznaczenia bierze klientów z widoku, mówi, kto nie wejdzie i dlaczego, a zleca dopiero po potwierdzeniu', async () => {
    await otworz(MIESIAC, '&szukaj=Firma');
    await kliknij('Pobierz paczkę miesiąca');
    expect(m.podsumuj).toHaveBeenCalledWith({ miesiac: MIESIAC, firmy: [uuid(1), uuid(2), uuid(3)] });
    expect(okno()).toContain('Dotyczy wszystkich klientów widocznych na liście.');
    expect(okno()).toContain('Paczka obejmie 2 klientów:Firma 1, Firma 3');
    expect(okno()).toContain('Miesiąc czeka na zatwierdzenie. (1)Firma 2');
    expect(m.zlec).not.toHaveBeenCalled();

    await kliknij('Przygotuj paczkę');
    expect(m.zlec).toHaveBeenCalledWith({ miesiac: MIESIAC, firmy: [uuid(1), uuid(2), uuid(3)], skrot: SKROT });
    expect(okno()).toBe('');
    expect(postep()).toContain('Paczka za listopad 2026 powstaje: 0 z 31.');
    expect(przycisk('Pobierz paczkę miesiąca')!.disabled).toBe(true);
  });

  it('zawężony widok daje tylko tych klientów, a zaznaczenie wygrywa z widokiem', async () => {
    m.osoby = ZESPOL;
    await otworz(MIESIAC, '&rodzaj=dzialalnosc');
    await kliknij('Pobierz paczkę miesiąca');
    expect(m.podsumuj).toHaveBeenLastCalledWith({ miesiac: MIESIAC, firmy: [uuid(1), uuid(2)] });
    await kliknij('Anuluj');
    await act(async () => host.querySelector<HTMLElement>('tbody [aria-label="Zaznacz: Firma 2"]')!.click());
    await kliknij('Pobierz paczkę miesiąca');
    expect(m.podsumuj).toHaveBeenLastCalledWith({ miesiac: MIESIAC, firmy: [uuid(2)] });
    expect(okno()).toContain('Dotyczy zaznaczonych klientów.');
  });

  it('dwa kliknięcia to jedno zlecenie', async () => {
    let odpowiedz!: (w: unknown) => void;
    m.zlec.mockReturnValue(new Promise((ok) => { odpowiedz = ok; }));
    await otworz();
    await kliknij('Pobierz paczkę miesiąca');
    const potwierdz = przycisk('Przygotuj paczkę')!;
    await act(async () => { potwierdz.click(); potwierdz.click(); });
    expect(przycisk('Przygotuj paczkę')).toBeUndefined();
    await act(async () => odpowiedz({ success: true, stan: trwa(0) }));
    expect(m.zlec).toHaveBeenCalledTimes(1);
  });

  it('lista zmieniona w trakcie czeka na nowe potwierdzenie; nikt nie wchodzi: nie ma czego zlecić; miesiąc, który trwa: bez przycisku', async () => {
    m.zlec.mockResolvedValueOnce({ success: false, error: 'Lista się zmieniła.', podsumowanie: plan({ wchodza: ['Firma 1'] }).podsumowanie });
    await otworz();
    await kliknij('Pobierz paczkę miesiąca');
    await kliknij('Przygotuj paczkę');
    expect(okno()).toContain('Lista się zmieniła.');
    expect(okno()).toContain('Paczka obejmie 1 klienta:Firma 1');
    await kliknij('Anuluj');

    m.podsumuj.mockResolvedValue(plan({ wchodza: [] }));
    await kliknij('Pobierz paczkę miesiąca');
    expect(okno()).toContain('Nikt z tych klientów nie może teraz wejść do paczki.');
    expect(przycisk('Przygotuj paczkę')).toBeUndefined();
    await kliknij('Zamknij');

    await otworz('2026-12');
    expect(przycisk('Pobierz paczkę miesiąca')).toBeUndefined();
  });
});

describe('postęp, powrót na stronę i pobranie', () => {
  it('po powrocie w trakcie pyta dalej, a gotowy plik ma przycisk, rozmiar i termin; potem już nie pyta', async () => {
    ustawStan(trwa(12));
    await otworz();
    expect(postep()).toContain('Paczka za listopad 2026 powstaje: 12 z 31. Możesz wyjść z tej strony');
    ustawStan(gotowa());
    await minie(3_000);
    expect(postep()).toContain('Paczka za listopad 2026 jest gotowa, do pobrania do 11.12.2026, 13:00.');
    expect(przycisk('Pobierz (')!.textContent).toBe('Pobierz (5,0 MB)');
    const pytan = m.stan.mock.calls.length;
    await minie(30_000);
    expect(m.stan).toHaveBeenCalledTimes(pytan);

    await kliknij('Pobierz (');
    expect(m.link).toHaveBeenCalledWith({ id: PACZKA, nr: 1 });
    expect(window.location.hash).toBe('#plik');
  });

  it('kilka plików i klient, który nie wszedł, stoją wprost; odmowa pobrania mówi, co zrobić', async () => {
    ustawStan(gotowa({ gotowych: 29, pliki: [{ nr: 1, rozmiar: 1024 }, { nr: 2, rozmiar: 1024 }] }));
    m.link.mockResolvedValue({ success: false, error: 'Nie masz już dostępu do jednej z firm z tej paczki. Przygotuj nową, bez niej.' });
    await otworz();
    expect(postep()).toContain('Weszło 29 z 31, powody są w zestawieniu.');
    await kliknij('Pobierz plik 2 z 2');
    expect(m.link).toHaveBeenCalledWith({ id: PACZKA, nr: 2 });
    expect(postep()).toContain('Przygotuj nową, bez niej.');
  });

  it('nieudana paczka ma powód, a przycisk pozwala zlecić ją jeszcze raz', async () => {
    ustawStan({ stan: 'blad', id: PACZKA, miesiac: MIESIAC, powod: 'Nie udało się przygotować paczki. Zleć ją ponownie albo napisz do nas.' });
    await otworz();
    expect(postep()).toContain('Paczka za listopad 2026 nie powstała. Nie udało się przygotować paczki. Zleć ją ponownie');
    await kliknij('Pobierz paczkę miesiąca');
    await kliknij('Przygotuj paczkę');
    expect(postep()).toContain('powstaje: 0 z 31');
    expect(postep()).not.toContain('nie powstała');
  });

  it('zgubiona odpowiedź na zlecenie: ekran od razu pyta, czy paczka jednak powstaje', async () => {
    m.zlec.mockRejectedValue(new Error('network'));
    await otworz();
    await kliknij('Pobierz paczkę miesiąca');
    ustawStan(trwa(1));
    await kliknij('Przygotuj paczkę');
    expect(okno()).toContain('Serwer nie odpowiedział.');
    expect(postep()).toContain('powstaje: 1 z 31');
  });
});
