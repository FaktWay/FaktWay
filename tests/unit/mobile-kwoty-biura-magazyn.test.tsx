// @vitest-environment jsdom
/**
 * Zapłata oznaczona w „Do zapłaty” i odświeżanie kwot od biura (Z-164). Prawdziwe: `useKwotyBiura`, `useOdczyt`,
 * `useSwiezyPoPowrocie`, `zapiszZaplateKwoty` i magazyn odczytów; atrapy: nawigacja, konto, serwer
 * i dzisiejszy dzień. Jak ekrany z tego korzystają, sprawdza `mobile-kwoty-biura-ekrany.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KwotaOdBiura, KwotyBiuraWyslane } from '../../mobile/src/lib/api/kontrakt-kwoty-biura';
import type { WidokKwot } from '../../mobile/src/lib/kwoty-biura';

const m = vi.hoisted(() => ({
  stanAplikacji: new Set<(s: string) => void>(),
  /** Pytania w kolejności wysłania; odpowiada na nie test. */
  pytania: [] as { sciezka: string; odpowiedz: (w: unknown) => void }[],
}));

vi.mock('../stubs/aplikacja', () => ({
  useIsFocused: () => true,
  AppState: { addEventListener: (_: string, f: (s: string) => void) => (m.stanAplikacji.add(f), { remove: () => m.stanAplikacji.delete(f) }) },
}));
vi.mock('../../mobile/src/stan/dane', () => ({
  useKontoFirmy: () => ({
    konto: { konto: { id: 'konto-1' } },
    firma: { id: 'firma-1' },
    zapytaj: (sciezka: string) => new Promise((odpowiedz) => { m.pytania.push({ sciezka, odpowiedz }); }),
  }),
}));

import { wyczyscMagazyny } from '../../mobile/src/stan/czyszczenie';

/** Po nazwie, nie przez zwykły import: kontrola typów strony wciągnęłaby inaczej ekrany aplikacji, których paczek CI strony nie ma. */
const zAplikacji = (sciezka: string) => import(/* @vite-ignore */ `../../mobile/src/${sciezka}`);

/**
 * `stan/kwoty-biura.tsx` importuje przez `@/`, a to w testach strony jest katalog główny, nie `mobile/src`. Uruchamiamy więc
 * jego prawdziwy kod, a za każdy import podstawiamy prawdziwy moduł aplikacji; atrapą jest tylko „dziś” ze stanu faktur.
 */
async function modulKwot() {
  const plik = join(__dirname, '../../mobile/src/stan/kwoty-biura.tsx');
  const { outputText } = ts.transpileModule(readFileSync(plik, 'utf8'), { fileName: plik, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const importy: Record<string, unknown> = { '@/stan/faktury': { useStanFaktur: () => ({ dzis: '2026-12-15' }) } };
  for (const nazwa of ['lib/kwoty-biura', 'lib/odczyty', 'stan/ksiegowosc', 'stan/odczyt']) importy[`@/${nazwa}`] = await zAplikacji(nazwa);
  const exports = {};
  new Function('exports', 'require', outputText)(exports, (nazwa: string) => {
    if (!(nazwa in importy)) throw new Error(`stan/kwoty-biura.tsx ma nowy import: ${nazwa}`);
    return importy[nazwa];
  });
  return exports as {
    useKwotyBiura: (miesiac?: string) => { widok: WidokKwot; odswiez: () => Promise<void> };
    zapiszZaplateKwoty: (konto: string, firma: string, miesiac: string, id: string, zaplacone: boolean) => void;
  };
}
const { useKwotyBiura, zapiszZaplateKwoty } = await modulKwot();
const { useSwiezyPoPowrocie } = (await zAplikacji('stan/swiezy')) as { useSwiezyPoPowrocie: (odswiez: () => void, bezSieci: boolean) => void };

const zus: KwotaOdBiura = {
  stan: 'kwota', id: 'zus-1', rodzaj: 'zus_spoleczne', nazwa: 'Składki społeczne', kwotaGr: 164_681, termin: '2026-12-21', zaplaconoO: null, przelew: 'Rachunek składkowy ZUS.', poprzednia: null,
};
const kwoty = (miesiac: string, id: string): KwotyBiuraWyslane => ({
  biuro: { nazwa: 'Rachunkowe Testowe' }, miesiac, mozeOznaczycZaplate: true, stan: 'wyslane',
  zatwierdzono: { o: '2026-12-10T09:00:00Z', przezObecneBiuro: true }, pozycje: [{ ...zus, id }],
});
const LISTOPAD = 'biuro/kwoty?miesiac=2026-11';

/** Tyle z Pulpitu albo z „Ten miesiąc”, ile trzeba: miesiąc i czy składka jest zapłacona. */
function Ekran({ miesiac }: { miesiac?: string }) {
  const { widok, odswiez } = useKwotyBiura(miesiac);
  useSwiezyPoPowrocie(() => void odswiez(), false);
  const opis = widok.rodzaj === 'kwoty' ? `${widok.miesiac} ${widok.skladki[0]?.zaplacono ? 'zapłacona' : 'niezapłacona'} ${widok.sumaGr}` : widok.rodzaj;
  return createElement('p', null, opis);
}

let korzen: Root;
let pojemnik: HTMLElement;
const widac = () => [...pojemnik.querySelectorAll('p')].map((p) => p.textContent);
/** Ekrany otwarte naraz: `undefined` to Pulpit, który pyta o ostatni wysłany miesiąc. */
const rysuj = (...miesiace: (string | undefined)[]) =>
  act(async () => korzen.render(createElement('div', null, miesiace.map((miesiac, i) => createElement(Ekran, { key: i, miesiac })))));
const odpowiedz = (ktore: number, dane: KwotyBiuraWyslane) => act(async () => m.pytania[ktore]!.odpowiedz({ ok: true, status: 200, dane }));
const sciezki = () => m.pytania.map((p) => p.sciezka);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Dzień na zegarze telefonu: `zapiszZaplateKwoty` bierze z niego czas zapłaty.
  vi.useFakeTimers({ now: new Date('2026-12-15T10:00:00Z'), toFake: ['Date'] });
  m.pytania.length = 0;
  pojemnik = document.createElement('div');
  korzen = createRoot(pojemnik);
});
afterEach(async () => {
  await act(async () => korzen.unmount());
  wyczyscMagazyny();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('zapłata oznaczona w telefonie', () => {
  const zaplac = (miesiac: string, id: string, zaplacone = true) => act(async () => zapiszZaplateKwoty('konto-1', 'firma-1', miesiac, id, zaplacone));

  it('zapłacona składka znika z Pulpitu od razu, bez czekania na serwer, i idzie nowe pytanie', async () => {
    await rysuj(undefined);
    await odpowiedz(0, kwoty('2026-11', 'zus-1'));
    expect(widac()).toEqual(['2026-11 niezapłacona 164681']);
    await zaplac('2026-11', 'zus-1');
    expect(widac()).toEqual(['2026-11 zapłacona 0']);
    // Nowa wersja odczytu: ekran sam pyta serwer jeszcze raz.
    expect(sciezki()).toEqual(['biuro/kwoty', 'biuro/kwoty']);
    await zaplac('2026-11', 'zus-1', false);
    expect(widac()).toEqual(['2026-11 niezapłacona 164681']);
  });

  it('ten sam miesiąc otwarty z menu i na Pulpicie: oba mówią to samo', async () => {
    await rysuj(undefined, '2026-10');
    await odpowiedz(0, kwoty('2026-11', 'zus-1'));
    expect(sciezki()).toEqual(['biuro/kwoty', 'biuro/kwoty?miesiac=2026-10']);
    await odpowiedz(1, kwoty('2026-10', 'zus-10'));
    await zaplac('2026-10', 'zus-10');
    expect(widac()).toEqual(['2026-11 niezapłacona 164681', '2026-10 zapłacona 0']);
    await zaplac('2026-11', 'zus-1');
    expect(widac()).toEqual(['2026-11 zapłacona 0', '2026-10 zapłacona 0']);
    expect(sciezki()).not.toContain(LISTOPAD);
  });

  it('odpowiedź na pytanie sprzed zapłaty jej nie cofa', async () => {
    await rysuj(undefined);
    await odpowiedz(0, kwoty('2026-11', 'zus-1'));
    vi.setSystemTime(new Date('2026-12-15T10:03:00Z'));
    await act(async () => m.stanAplikacji.forEach((f) => f('active')));
    expect(m.pytania).toHaveLength(2);
    await zaplac('2026-11', 'zus-1');
    await odpowiedz(1, kwoty('2026-11', 'zus-1'));
    expect(widac()).toEqual(['2026-11 zapłacona 0']);
    expect(m.pytania).toHaveLength(3);
  });
});

describe('powrót do aplikacji', () => {
  it('po przerwie dłuższej niż 2 minuty pyta serwer i pokazuje nowe kwoty, po krótszej nie', async () => {
    await rysuj(undefined);
    await odpowiedz(0, kwoty('2026-10', 'zus-10'));
    const wroc = (o: string, stan = 'active') => (vi.setSystemTime(new Date(o)), act(async () => m.stanAplikacji.forEach((f) => f(stan))));
    await wroc('2026-12-15T10:01:59Z');
    // Samo zejście w tło to nie powrót.
    await wroc('2026-12-15T10:05:00Z', 'background');
    expect(m.pytania).toHaveLength(1);
    await wroc('2026-12-15T10:05:00Z');
    expect(m.pytania).toHaveLength(2);
    await odpowiedz(1, kwoty('2026-11', 'zus-1'));
    expect(widac()).toEqual(['2026-11 niezapłacona 164681']);
  });
});
