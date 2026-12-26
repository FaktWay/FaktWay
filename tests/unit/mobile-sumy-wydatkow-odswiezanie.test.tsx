// @vitest-environment jsdom
/**
 * Wydatki i VAT do odliczenia nad listą Kosztów (Z-143): kiedy telefon pyta i której odpowiedzi wierzy.
 * Prawdziwe: `useSumyWydatkow`, `useOdczyt`, `useSwiezyPoPowrocie` i magazyn odczytów; atrapy: nawigacja,
 * konto i serwer. Kwoty i zdania sprawdza `mobile-wydatki-podsumowanie.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  naWierzchu: true,
  bezSieci: false,
  firma: 'firma-1',
  pytania: [] as { sciezka: string; firma?: string; odpowiedz: (w: unknown) => void }[],
}));

vi.mock('../stubs/aplikacja', () => ({ useIsFocused: () => m.naWierzchu, AppState: { addEventListener: () => ({ remove: () => undefined }) } }));
vi.mock('../../mobile/src/stan/dane', () => ({
  useKontoFirmy: () => ({
    konto: { konto: { id: 'konto-1' } },
    firma: { id: m.firma },
    zapytaj: (sciezka: string, opcje: { firmaEkranu?: string }) =>
      new Promise((odpowiedz) => {
        m.pytania.push({ sciezka, firma: opcje.firmaEkranu, odpowiedz });
      }),
  }),
}));
vi.mock('../../mobile/src/stan/faktury', () => ({ useStanFaktur: () => ({ dzis: '2026-12-25', dane: { stan: 'gotowe', bezSieci: m.bezSieci } }) }));

import { oznaczNieaktualne } from '../../mobile/src/lib/odczyty';
import { SCIEZKA_PODSUMOWANIA, type SumyMiesiaca } from '../../mobile/src/lib/wydatek/podsumowanie';
import { wyczyscMagazyny } from '../../mobile/src/stan/czyszczenie';

/** Po nazwie, nie przez zwykły import: kontrola typów strony wciągnęłaby inaczej ekrany aplikacji, których paczek CI strony nie ma. */
const zAplikacji = (sciezka: string) => import(/* @vite-ignore */ `../../mobile/src/${sciezka}`);
const { useSumyWydatkow } = (await zAplikacji('stan/sumy-wydatkow')) as { useSumyWydatkow: () => { sumy: SumyMiesiaca } | null };

const STARA = 16_340;
const NOWA = 0;
const suma = (vatDoOdliczeniaGr: number) => ({ ok: true, status: 200, dane: { miesiac: '2026-12', sumy: { ok: true, dane: { wydatkiGr: 102_340, vatDoOdliczeniaGr } } } });

let korzen: Root;
let pojemnik: HTMLElement;

function Ekran() {
  const sumy = useSumyWydatkow()?.sumy;
  return createElement('p', null, sumy?.rodzaj === 'kwoty' ? String(sumy.vatDoOdliczeniaGr) : sumy?.rodzaj);
}

const rysuj = () => act(async () => korzen.render(createElement(Ekran)));
const odpowiedz = (ktore: number, w: unknown) => act(async () => m.pytania[ktore]!.odpowiedz(w));
const wyjdz = () => ((m.naWierzchu = false), rysuj());
const wroc = () => ((m.naWierzchu = true), rysuj());
/** To, co robi `stan/dane.tsx` po każdym zapisie kosztu. */
const zapisKosztu = () => act(async () => oznaczNieaktualne('konto-1', 'firma-1', (sciezka) => sciezka === SCIEZKA_PODSUMOWANIA));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(m, { naWierzchu: true, bezSieci: false, firma: 'firma-1' });
  m.pytania.length = 0;
  pojemnik = document.createElement('div');
  korzen = createRoot(pojemnik);
});
afterEach(async () => {
  await act(async () => korzen.unmount());
  wyczyscMagazyny();
  vi.unstubAllGlobals();
});

describe('sumy miesiąca w Kosztach', () => {
  it('po powrocie na ekran idzie nowe pytanie: w trakcie stoi poprzednia kwota, potem nowa', async () => {
    await rysuj();
    expect(pojemnik.textContent).toBe('ladowanie');
    await odpowiedz(0, suma(STARA));
    await wyjdz();
    await wroc();
    expect(m.pytania.map((p) => p.sciezka)).toEqual([SCIEZKA_PODSUMOWANIA, SCIEZKA_PODSUMOWANIA]);
    expect(pojemnik.textContent).toBe(String(STARA));
    await odpowiedz(1, suma(NOWA));
    expect(pojemnik.textContent).toBe(String(NOWA));
  });

  it('koszt zapisany, zanim przyszła pierwsza odpowiedź: ta odpowiedź się nie liczy', async () => {
    await rysuj();
    await wyjdz();
    await zapisKosztu();
    await wroc();
    await odpowiedz(0, suma(STARA));
    expect(pojemnik.textContent).toBe('ladowanie');
    await odpowiedz(1, suma(NOWA));
    expect(pojemnik.textContent).toBe(String(NOWA));
  });

  it('zapis skończony już po powrocie na listę też odświeża sumy', async () => {
    await rysuj();
    await odpowiedz(0, suma(STARA));
    await wyjdz();
    await wroc();
    await odpowiedz(1, suma(STARA));
    await zapisKosztu();
    expect(m.pytania).toHaveLength(3);
    await odpowiedz(2, suma(NOWA));
    expect(pojemnik.textContent).toBe(String(NOWA));
  });

  it('po zmianie firmy nie ma liczb poprzedniej, także gdy jej odpowiedź się spóźni', async () => {
    await rysuj();
    await odpowiedz(0, suma(STARA));
    await wyjdz();
    await wroc();
    m.firma = 'firma-2';
    await rysuj();
    expect(pojemnik.textContent).toBe('ladowanie');
    await odpowiedz(1, suma(STARA));
    expect(pojemnik.textContent).toBe('ladowanie');
    expect(m.pytania.map((p) => p.firma)).toEqual(['firma-1', 'firma-1', 'firma-2']);
    await odpowiedz(2, suma(NOWA));
    expect(pojemnik.textContent).toBe(String(NOWA));
  });

  it('bez sieci nie ma kwot, a po jej powrocie idzie nowe pytanie', async () => {
    await rysuj();
    await odpowiedz(0, suma(STARA));
    m.bezSieci = true;
    await rysuj();
    expect(pojemnik.textContent).toBe('brak');
    m.bezSieci = false;
    await rysuj();
    expect(m.pytania).toHaveLength(2);
  });

  it('po wylogowaniu spóźniona odpowiedź niczego nie zapisuje', async () => {
    await rysuj();
    await act(async () => wyczyscMagazyny());
    await odpowiedz(0, suma(STARA));
    expect(pojemnik.textContent).toBe('ladowanie');
  });

  it('każdy zapis kosztu w telefonie oznacza sumy jako nieaktualne', () => {
    const dane = readFileSync(join(__dirname, '../../mobile/src/stan/dane.tsx'), 'utf8');
    const odswiezWydatki = dane.slice(dane.indexOf('const odswiezWydatki = '), dane.indexOf('const odswiezWydatki = ') + 900);
    expect(odswiezWydatki).toContain('(sciezka) => sciezka === SCIEZKA_PODSUMOWANIA)');
    expect(dane.match(/void odswiezWydatki\(\);/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
