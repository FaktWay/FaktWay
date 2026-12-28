// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import type { GotowaPaczka, PodsumowaniePaczki, StanPaczek } from '@/lib/biuro/paczka-zlecenie';

import { daneZWiersza } from './helpers/stan-klientow';

/**
 * Z-181: „Pobierz paczkę miesiąca” na prawdziwej stronie „Klienci”. Atrapą są baza, nawigacja i akcje; same akcje
 * sprawdza `biuro-paczka-akcje.test.ts`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
  addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
})) as typeof window.matchMedia;

const m = vi.hoisted(() => ({ wiersze: [] as unknown[], osoby: [] as unknown[], podsumuj: vi.fn(), zlec: vi.fn(), stan: vi.fn(), ponow: vi.fn(), link: vi.fn(), dane: vi.fn(), panel: true }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  usePathname: () => '/biuro/klienci',
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async (flaga: string) => flaga === 'biuroEnabled' && m.panel }));
vi.mock('@/lib/biuro/kwoty-zapis', async (orig) => ({ ...(await orig<object>()), czytajWyslaneKlientow: async () => ({ ok: true, firmy: new Map() }) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (nazwa: string) => ({ data: nazwa === 'biuro_stan_miesiaca' ? m.wiersze : nazwa === 'moje_biura' ? ['biuro-1'] : nazwa === 'biuro_osoby' ? m.osoby : 0, error: null }),
  }),
}));
vi.mock('@/lib/biuro/miesiac-klienta-dane', async (orig) => ({
  ...(await orig<object>()),
  czytajDaneKlientow: async (_klient: unknown, wiersze: BiuroStanMiesiacaRow[], miesiac: string) => { await m.dane(); return wiersze.map((w) => daneZWiersza(w, miesiac)); },
}));
vi.mock('@/app/actions/biuro-paczka', () => ({ podsumujPaczkeAction: m.podsumuj, zlecPaczkeAction: m.zlec, stanPaczkiAction: m.stan, ponowPaczkeAction: m.ponow, linkPaczkiAction: m.link }));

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
const ZESPOL = [901, 902].map((n, i) => ({ biuro_id: uuid(900), user_id: uuid(n), nazwa: `Osoba ${n}`, rola: i === 0 ? 'wlasciciel' : 'pracownik', ja: i === 0, widok: null, firmy: [] }));
const plan = (o: Partial<PodsumowaniePaczki> = {}) => ({ success: true, podsumowanie: { skrot: SKROT, wchodza: ['Firma 1', 'Firma 3'], pominieci: [{ powod: 'Miesiąc czeka na zatwierdzenie.', firmy: ['Firma 2'] }], bezDostepu: 0, ...o } });
const stanem = (o: Partial<StanPaczek> = {}): StanPaczek => ({ trwa: null, blad: null, gotowe: [], ...o });
const trwa = (gotowych: number, utknela = false) => stanem({ trwa: { id: PACZKA, miesiac: MIESIAC, gotowych, wszystkich: 31, utknela } });
const paczka = (o: Partial<GotowaPaczka> = {}): GotowaPaczka => ({ id: PACZKA, miesiac: MIESIAC, gotowych: 31, wszystkich: 31, wygasa: '2026-12-11T12:00:00Z', pliki: [{ nr: 1, rozmiar: 5 * 1024 * 1024 }], ...o });
const ustawStan = (stan: StanPaczek) => m.stan.mockResolvedValue({ success: true, stan });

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
  m.panel = true;
  m.stan.mockReset();
  ustawStan(stanem());
  m.dane.mockReset().mockResolvedValue(undefined);
  m.ponow.mockReset().mockResolvedValue({ success: true, stan: trwa(0, true) });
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
  it('flaga `biuroEnabled` wyłączona: całej strony z listą nie ma, więc nie ma też przycisku ani pytania o paczkę', async () => {
    m.panel = false;
    await expect(otworz()).rejects.toThrow('NOT_FOUND');
    expect(przycisk('Pobierz paczkę miesiąca')).toBeUndefined();
    expect(m.stan).not.toHaveBeenCalled();
  });

  it('bez zaznaczenia bierze klientów z widoku, mówi, kto nie wejdzie i dlaczego, a zleca dopiero po potwierdzeniu', async () => {
    m.podsumuj.mockResolvedValue(plan({ bezDostepu: 2 }));
    await otworz(MIESIAC, '&szukaj=Firma');
    await kliknij('Pobierz paczkę miesiąca');
    expect(m.podsumuj).toHaveBeenCalledWith({ miesiac: MIESIAC, firmy: [uuid(1), uuid(2), uuid(3)], biuro: undefined });
    expect(okno()).toContain('Dotyczy wszystkich klientów widocznych na liście.');
    expect(okno()).toContain('Paczka obejmie 2 klientów.Firma 1, Firma 3');
    expect(okno()).toContain('Miesiąc czeka na zatwierdzenie. (1)Firma 2');
    expect(okno()).toContain('Paczka nie obejmie 2 klientów, do których nie masz już dostępu.');
    expect(m.zlec).not.toHaveBeenCalled();

    await kliknij('Przygotuj paczkę');
    expect(m.zlec).toHaveBeenCalledWith({ miesiac: MIESIAC, firmy: [uuid(1), uuid(2), uuid(3)], biuro: undefined, skrot: SKROT });
    expect(okno()).toBe('');
    expect(postep()).toContain('Paczka za listopad 2026 powstaje: 0 z 31.');
    expect(przycisk('Pobierz paczkę miesiąca')!.disabled).toBe(true);
  });

  it('zawężony widok daje tylko tych klientów, a zaznaczenie wygrywa z widokiem', async () => {
    m.osoby = ZESPOL;
    await otworz(MIESIAC, '&rodzaj=dzialalnosc');
    await kliknij('Pobierz paczkę miesiąca');
    expect(m.podsumuj).toHaveBeenLastCalledWith({ miesiac: MIESIAC, firmy: [uuid(1), uuid(2)], biuro: undefined });
    await kliknij('Anuluj');
    await act(async () => host.querySelector<HTMLElement>('tbody [aria-label="Zaznacz: Firma 2"]')!.click());
    await kliknij('Pobierz paczkę miesiąca');
    expect(m.podsumuj).toHaveBeenLastCalledWith({ miesiac: MIESIAC, firmy: [uuid(2)], biuro: undefined });
    expect(okno()).toContain('Dotyczy zaznaczonych klientów.');
  });

  it('klienci dwóch biur: okno pyta o biuro i zleca paczkę dla wybranego', async () => {
    m.podsumuj.mockResolvedValueOnce({ success: true, biura: [{ id: uuid(801), nazwa: 'Biuro A' }, { id: uuid(802), nazwa: 'Biuro B' }] });
    await otworz();
    await kliknij('Pobierz paczkę miesiąca');
    expect(okno()).toContain('Wybierz biuro.');
    await kliknij('Biuro B');
    expect(m.podsumuj).toHaveBeenLastCalledWith(expect.objectContaining({ biuro: uuid(802) }));
    await kliknij('Przygotuj paczkę');
    expect(m.zlec).toHaveBeenCalledWith(expect.objectContaining({ biuro: uuid(802) }));
  });

  it('przy filtrze stanu przycisk czeka, aż stany się policzą: inaczej objąłby klientów spoza filtra', async () => {
    let policz!: () => void;
    m.dane.mockReturnValue(new Promise<void>((ok) => { policz = ok; }));
    await otworz(MIESIAC, '&stan=brak_dokumentow');
    expect(przycisk('Pobierz paczkę miesiąca')!.disabled).toBe(true);
    await act(async () => policz());
    await minie(0);
    expect(przycisk('Pobierz paczkę miesiąca')!.disabled).toBe(false);
    await kliknij('Pobierz paczkę miesiąca');
    expect(m.podsumuj).toHaveBeenCalledWith({ miesiac: MIESIAC, firmy: [uuid(3)], biuro: undefined });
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
    expect(okno()).toContain('Paczka obejmie 1 klienta.Firma 1');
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
    ustawStan(stanem({ gotowe: [paczka()] }));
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
    ustawStan(stanem({ gotowe: [paczka({ gotowych: 29, pliki: [{ nr: 1, rozmiar: 1024 }, { nr: 2, rozmiar: 1024 }] })] }));
    m.link.mockResolvedValue({ success: false, error: 'Nie masz już dostępu do jednej z firm z tej paczki. Przygotuj nową, bez niej.' });
    await otworz();
    expect(postep()).toContain('Weszło 29 z 31, powody są w zestawieniu.');
    await kliknij('Pobierz plik 2 z 2');
    expect(m.link).toHaveBeenCalledWith({ id: PACZKA, nr: 2 });
    expect(postep()).toContain('Przygotuj nową, bez niej.');
  });

  it('nieudana paczka ma powód, a przycisk pozwala zlecić ją jeszcze raz', async () => {
    ustawStan(stanem({ blad: { miesiac: MIESIAC, powod: 'Do paczki nie wszedł żaden klient.', powody: [{ powod: 'Dokumenty tego klienta przekraczają 150 MB.', ile: 2 }] } }));
    await otworz();
    expect(postep()).toContain('Paczka za listopad 2026 nie powstała. Do paczki nie wszedł żaden klient.Dokumenty tego klienta przekraczają 150 MB. (2)');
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

  it('poprzednia paczka w toku: zdanie o niej znika, gdy będzie gotowa', async () => {
    m.zlec.mockResolvedValue({ success: true, stan: trwa(3), juzTrwa: 'Nowej paczki nie zleciliśmy, bo poprzednia jeszcze powstaje.' });
    await otworz();
    await kliknij('Pobierz paczkę miesiąca');
    await kliknij('Przygotuj paczkę');
    expect(postep()).toContain('Nowej paczki nie zleciliśmy');
    ustawStan(stanem({ gotowe: [paczka()] }));
    await minie(3_000);
    expect(postep()).toContain('jest gotowa');
    expect(postep()).not.toContain('nie zleciliśmy');
  });

  it('nowe zlecenie nie chowa gotowej paczki z innego miesiąca', async () => {
    ustawStan({ ...trwa(1), gotowe: [paczka({ id: uuid(501), miesiac: '2026-10' }), paczka({ id: uuid(502), miesiac: '2026-09' })] });
    await otworz();
    expect(postep()).toContain('Paczka za listopad 2026 powstaje: 1 z 31.');
    await kliknij('Pobierz październik 2026');
    expect(m.link).toHaveBeenCalledWith({ id: uuid(501), nr: 1 });
  });

  it('zlecenie, z którym od kilku minut nic się nie dzieje, da się ruszyć z ekranu', async () => {
    ustawStan(trwa(0, true));
    await otworz();
    expect(postep()).toContain('Od kilku minut nic się nie dzieje.');
    await kliknij('Spróbuj jeszcze raz');
    expect(m.ponow).toHaveBeenCalledTimes(1);
    expect(przycisk('Spróbuj jeszcze raz')).toBeUndefined();
  });

  it('awaria od pierwszego pytania, bez znanej paczki: po pięciu próbach ekran daje spokój', async () => {
    m.stan.mockResolvedValue({ success: false, error: 'Spróbujemy jeszcze raz za chwilę.' });
    await otworz();
    for (let i = 0; i < 10; i++) await minie(30_000);
    expect(m.stan).toHaveBeenCalledTimes(5);
    expect(postep()).toContain('Odśwież stronę za chwilę.');
    expect(postep()).not.toContain('Spróbujemy');
  });

  it('po awarii odczytu pyta dalej, coraz rzadziej, a po odmowie przestaje', async () => {
    ustawStan(trwa(5));
    await otworz();
    m.stan.mockResolvedValue({ success: false, error: 'Spróbujemy jeszcze raz za chwilę.' });
    await minie(3_000);
    expect(postep()).toContain('Spróbujemy jeszcze raz');
    const pytan = () => m.stan.mock.calls.length;
    const po = pytan();
    await minie(5_000);
    expect(pytan()).toBe(po);
    await minie(1_000);
    expect(pytan()).toBe(po + 1);

    m.stan.mockResolvedValue({ success: false, error: 'Zaloguj się jeszcze raz.', koniec: true });
    await minie(30_000);
    const przyOdmowie = pytan();
    for (let i = 0; i < 10; i++) await minie(30_000);
    expect(pytan()).toBe(przyOdmowie);
    expect(postep()).toContain('Zaloguj się jeszcze raz.');
  });
});
