// @vitest-environment jsdom
/**
 * „Ten miesiąc” i Pulpit po odpowiedzi na pytanie w księgach (Z-143). Prawdziwe: hook `useTenMiesiac`,
 * `useSwiezyPoPowrocie` i magazyn; atrapy: nawigacja, stan aplikacji i serwer. Ekrany są w osobnym
 * workspace, więc to, że ich używają, sprawdza odczyt źródła. Przed zmianą „Ten miesiąc” po powrocie
 * z Ewidencji, KPiR i VAT nie pytał i stał ze starą kwotą.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  naWierzchu: true,
  stanAplikacji: new Set<(s: string) => void>(),
  /** Pytania, na które serwer jeszcze nie odpowiedział, w kolejności wysłania. */
  pytania: [] as { sciezka: string; firmaEkranu?: string; odpowiedz: (w: unknown) => void }[],
  konto: { konto: { konto: { id: 'konto-1' } }, firma: { id: 'firma-1' } } as { konto: unknown; firma: { id: string } },
}));

// `expo-router` i `react-native` to w testach jeden plik (vitest.config.ts).
vi.mock('../stubs/aplikacja', () => ({
  useIsFocused: () => m.naWierzchu,
  AppState: { addEventListener: (_: string, f: (s: string) => void) => (m.stanAplikacji.add(f), { remove: () => m.stanAplikacji.delete(f) }) },
}));
vi.mock('../../mobile/src/stan/dane', () => ({
  useKontoFirmy: () => ({
    ...m.konto,
    zapytaj: (sciezka: string, opcje?: { firmaEkranu?: string }) =>
      new Promise((odpowiedz) => {
        m.pytania.push({ sciezka, firmaEkranu: opcje?.firmaEkranu, odpowiedz });
      }),
  }),
}));

import { nieOdswiezono } from '../../mobile/src/lib/ten-miesiac';
import { wyczyscMagazyny } from '../../mobile/src/stan/czyszczenie';

/** Po nazwie, nie przez zwykły import: kontrola typów strony wciągnęłaby inaczej ekrany aplikacji, których paczek CI strony nie ma. */
const zAplikacji = (sciezka: string) => import(/* @vite-ignore */ `../../mobile/src/${sciezka}`);
const { useTenMiesiac } = (await zAplikacji('stan/ksiegowosc')) as {
  useTenMiesiac: (miesiac?: string) => { stan: string; dane?: { podpis: string }; blad?: string; odswiez: () => Promise<void> } | null;
};
const { useSwiezyPoPowrocie } = (await zAplikacji('stan/swiezy')) as { useSwiezyPoPowrocie: (odswiez: () => void, bezSieci: boolean) => void };

const plik = (sciezka: string) => readFileSync(join(__dirname, '../../mobile/src', sciezka), 'utf8');
const EKRAN = plik('app/(zakladki)/ksiegowosc/index.tsx');
const PULPIT = plik('komponenty/pulpit-konta.tsx');
const PRZED = 'przed odpowiedzią';
const PO = 'po odpowiedzi';

const kwoty = (podpis: string, miesiac = '2026-11') => ({ ok: true, status: 200, dane: { miesiac, podpis } });
const blad = { ok: false, blad: { rodzaj: 'polaczenie', status: 0, komunikat: 'Nie możemy się połączyć. Sprawdź internet i spróbuj ponownie.' } };

let korzen: Root;
let pojemnik: HTMLElement;

/** Tyle ekranu, ile dotyczy odświeżania: kwota i zdanie, że się nie odświeżyła. */
function Ekran({ miesiac, bezSieci = false }: { miesiac?: string; bezSieci?: boolean }) {
  const ten = useTenMiesiac(miesiac);
  useSwiezyPoPowrocie(() => void ten?.odswiez(), bezSieci);
  return createElement('p', null, [ten?.stan, ten?.dane?.podpis, nieOdswiezono(ten?.blad, bezSieci)].filter(Boolean).join(' | '));
}

const rysuj = (props: { miesiac?: string; bezSieci?: boolean } = {}) => act(async () => korzen.render(createElement(Ekran, props)));
const odpowiedz = (ktore: number, w: unknown) => act(async () => m.pytania[ktore]!.odpowiedz(w));
/** Wejście na ekran księgi nad „Ten miesiąc” i powrót. */
async function wyjdzIWroc(props = {}) {
  m.naWierzchu = false;
  await rysuj(props);
  m.naWierzchu = true;
  await rysuj(props);
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  m.naWierzchu = true;
  m.pytania.length = 0;
  m.konto.firma = { id: 'firma-1' };
  pojemnik = document.createElement('div');
  korzen = createRoot(pojemnik);
});

afterEach(async () => {
  await act(async () => korzen.unmount());
  wyczyscMagazyny();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('„Ten miesiąc” po powrocie', () => {
  it('pyta od nowa: w trakcie stoi poprzednia kwota, potem nowa', async () => {
    await rysuj();
    await odpowiedz(0, kwoty(PRZED));
    expect(pojemnik.textContent).toBe(`gotowe | ${PRZED}`);
    await wyjdzIWroc();
    expect(m.pytania.map((p) => p.sciezka)).toEqual(['ksiegowosc', 'ksiegowosc']);
    expect(pojemnik.textContent).toBe(`gotowe | ${PRZED}`);
    await odpowiedz(1, kwoty(PO));
    expect(pojemnik.textContent).toBe(`gotowe | ${PO}`);
  });

  it('nieudane pytanie zostawia poprzednią kwotę z informacją, a następne udane ją zdejmuje', async () => {
    await rysuj();
    await odpowiedz(0, kwoty(PRZED));
    await wyjdzIWroc();
    await odpowiedz(1, blad);
    expect(pojemnik.textContent).toBe(`gotowe | ${PRZED} | Nie udało się odświeżyć: ${blad.blad.komunikat}`);
    await wyjdzIWroc();
    await odpowiedz(2, kwoty(PO));
    expect(pojemnik.textContent).toBe(`gotowe | ${PO}`);
  });

  it('bez sieci nie pyta, ale mówi, że kwota jest sprzed powrotu; po powrocie sieci pyta', async () => {
    await rysuj();
    await odpowiedz(0, kwoty(PRZED));
    await wyjdzIWroc({ bezSieci: true });
    expect(m.pytania).toHaveLength(1);
    expect(pojemnik.textContent).toContain('Nie udało się odświeżyć: ');
    await rysuj();
    expect(m.pytania).toHaveLength(2);
  });

  it('wolniejsza odpowiedź na pytanie sprzed powrotu nie przykrywa nowej kwoty', async () => {
    await rysuj({ miesiac: '2026-11' });
    await wyjdzIWroc({ miesiac: '2026-11' });
    await odpowiedz(1, kwoty(PO));
    await odpowiedz(0, kwoty(PRZED));
    expect(pojemnik.textContent).toBe(`gotowe | ${PO}`);
  });

  it('nowsze pytanie padło, a starsze przyniosło kwoty: widać je z informacją zamiast pustego ekranu', async () => {
    await rysuj();
    await wyjdzIWroc();
    await odpowiedz(1, blad);
    await odpowiedz(0, kwoty(PRZED));
    expect(pojemnik.textContent).toBe(`gotowe | ${PRZED} | Nie udało się odświeżyć: ${blad.blad.komunikat}`);
  });

  it('powrót do aplikacji pyta, gdy ostatnie pytanie jest starsze niż 2 minuty', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-10T10:00:00Z'), toFake: ['Date'] });
    await rysuj();
    await odpowiedz(0, kwoty(PRZED));
    const powrot = () => act(async () => m.stanAplikacji.forEach((f) => f('active')));
    vi.setSystemTime(new Date('2026-12-10T10:01:00Z'));
    await powrot();
    expect(m.pytania).toHaveLength(1);
    vi.setSystemTime(new Date('2026-12-10T10:03:00Z'));
    await powrot();
    expect(m.pytania).toHaveLength(2);
  });

  it('odpowiedź dla domyślnego miesiąca jest od razu pod jego nazwą (arkusz przelewu)', async () => {
    await rysuj();
    await odpowiedz(0, kwoty(PRZED));
    await rysuj({ miesiac: '2026-11' });
    expect(pojemnik.textContent).toBe(`gotowe | ${PRZED}`);
  });

  it('po zmianie firmy nie ma kwot poprzedniej, a pytanie niesie firmę ekranu', async () => {
    await rysuj();
    await odpowiedz(0, kwoty(PRZED));
    m.konto.firma = { id: 'firma-2' };
    await rysuj();
    expect(pojemnik.textContent).toBe('ladowanie');
    expect(m.pytania.map((p) => p.firmaEkranu)).toEqual(['firma-1', 'firma-2']);
  });

  it('odpowiedź po wylogowaniu niczego nie zapisuje', async () => {
    await rysuj();
    await act(async () => wyczyscMagazyny());
    await odpowiedz(0, kwoty(PRZED));
    expect(pojemnik.textContent).toBe('ladowanie');
  });
});

describe('ekrany', () => {
  it('„Ten miesiąc” firmy bez biura pyta po powrocie i mówi, gdy się nie udało', () => {
    const wyliczenie = EKRAN.slice(EKRAN.indexOf('function EkranKsiegowosciZBazy'), EKRAN.indexOf('function EkranKsiegowosciPrzyklad'));
    expect(wyliczenie).toContain('useSwiezyPoPowrocie(() => void ten?.odswiez(), bezSieci);');
    expect(wyliczenie).toContain('const nieaktualne = nieOdswiezono(ten.blad, bezSieci);');
    expect(wyliczenie).toMatch(/\{nieaktualne \? \([\s\S]{0,160}\{nieaktualne\}/);
  });

  it('Pulpit pyta o te same kwoty po powrocie, a zdanie stoi pod terminami', () => {
    const poPowrocie = PULPIT.slice(PULPIT.indexOf('useSwiezyPoPowrocie(() => {'), PULPIT.indexOf('}, dane.bezSieci);'));
    expect(poPowrocie).toContain('void ten?.odswiez();');
    expect(PULPIT).toContain('stopkaTerminow(reszta, nieOdswiezono(bladTerminow))');
  });

  it('do ksiąg z pytaniami wchodzi się nad „Ten miesiąc”, więc powrót odświeża kwoty', () => {
    for (const ekran of ['vat', 'ewidencja', 'kpir']) expect(EKRAN).toContain(`router.push({ pathname: '/ksiegowosc/${ekran}'`);
  });
});
