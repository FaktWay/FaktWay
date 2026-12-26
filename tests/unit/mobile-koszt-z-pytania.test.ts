// @vitest-environment jsdom
/**
 * Z pytania biura do kosztu i z powrotem (Z-153). Prawdziwe: trasy aplikacji na dysku, magazyn odczytów i hook `usePrzebieg`;
 * atrapa: serwer. Przed zmianą formularz otwarty z pytania był w zakładce Koszty i tam zostawiał klienta po zapisie.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { PytaniaOdpowiedz, PytanieOdBiura } from '../../mobile/src/lib/api/kontrakt-pytania';
import { oznaczNieaktualne, pobierzOdczyt, kluczOdczytu, subskrybujOdczyty, wpisOdczytu } from '../../mobile/src/lib/odczyty';
import { koniecPytan, licznik, SCIEZKA_PYTAN, zgraj, POCZATEK, poKoszcie, poOdpowiedzi, type Przebieg } from '../../mobile/src/lib/pytania';
import { poZapisieKosztu } from '../../mobile/src/lib/wydatek/po-zapisie';
import { kosztyZPytan, napisPowrotu, skadOtwarto, trasaKosztu, trasaZdjecia, type Skad } from '../../mobile/src/lib/wydatek/skad';
import { wyczyscMagazyny } from '../../mobile/src/stan/czyszczenie';

const FIRMA_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const FIRMA_B = 'bbbbbbbb-0000-4000-8000-000000000002';

/** Po nazwie: kontrola typów strony nie wciąga ekranów aplikacji (wzór `mobile-ten-miesiac-odswiezanie.test.tsx`). */
const zAplikacji = (sciezka: string) => import(/* @vite-ignore */ `../../mobile/src/${sciezka}`);
const { usePrzebieg } = (await zAplikacji('stan/przebieg-pytan')) as {
  usePrzebieg: (
    pytania: { dane?: PytaniaOdpowiedz; firma: string | null; odNowa: () => void; odswiez: () => Promise<void> },
    opcje: { wstrzymaj: boolean; poZapisie: (pytanie: string) => void; poSprawdzeniu: () => void },
  ) => { przebieg: Przebieg; sprawdzane?: string };
};

const SRC = join(__dirname, '../../mobile/src');
const plik = (sciezka: string) => readFileSync(join(SRC, sciezka), 'utf8');
const ZAKLADKI = join(SRC, 'app/(zakladki)');

/** Plik ekranu dla adresu trasy: grupa `(pulpit)` nie ma nazwy w adresie. */
function ekranTrasy(pathname: string): string {
  const pasuje = ['', '(pulpit)'].map((g) => join(ZAKLADKI, g, `${pathname.slice(1)}.tsx`)).filter((p) => existsSync(p));
  expect(pasuje, `ekran ${pathname}`).toHaveLength(1);
  return pasuje[0]!;
}
/** Stos, w którym leży ekran: najbliższy `_layout.tsx`. „Wstecz” i `router.back()` cofają w tym stosie. */
function stos(ekran: string): string {
  let katalog = dirname(ekran);
  while (!existsSync(join(katalog, '_layout.tsx'))) katalog = dirname(katalog);
  return katalog;
}

let korzen: Root | undefined;
/** Rysuje hook i oddaje jego ostatni wynik. */
async function rysuj<T>(hook: () => T) {
  const wynik = { teraz: undefined as T };
  const Ekran = () => {
    wynik.teraz = hook();
    return null;
  };
  korzen = createRoot(document.createElement('div'));
  const odNowa = () => act(async () => korzen!.render(createElement(Ekran)));
  await odNowa();
  return { wynik, odNowa };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  await act(async () => korzen?.unmount());
  korzen = undefined;
  wyczyscMagazyny();
});

describe('miejsce powrotu', () => {
  const Z_PYTANIA: Skad = { ekran: 'pytania', pytanie: 'q1' };
  const Z_LISTY: Skad = { ekran: 'wydatki' };
  /** Ekran czyta parametry trasy przez `useLocalSearchParams`: te, których trasa nie niesie, są puste. */
  const zParametrow = (params: { pytanie?: string; id?: string }) => skadOtwarto(params);
  const PULPIT = stos(ekranTrasy('/pytania'));
  const KOSZTY = join(ZAKLADKI, 'koszty');

  it('formularz i „Dodaj wydatek” z pytania leżą w tym samym stosie co pytania, więc „Wstecz” i zapis wracają do nich', () => {
    expect(stos(ekranTrasy(trasaKosztu(Z_PYTANIA, 'k1').pathname))).toBe(PULPIT);
    expect(stos(ekranTrasy(trasaZdjecia(Z_PYTANIA).pathname))).toBe(PULPIT);
  });

  it('otwarte z listy wydatków wracają do listy', () => {
    expect(stos(ekranTrasy(trasaKosztu(Z_LISTY, 'k1').pathname))).toBe(KOSZTY);
    expect(stos(ekranTrasy(trasaZdjecia(Z_LISTY).pathname))).toBe(KOSZTY);
    expect(trasaKosztu(Z_LISTY, 'k1')).toEqual({ pathname: '/koszty/[id]', params: { id: 'k1' } });
  });

  it('po zdjęciu formularz „Sprawdź odczyt” pamięta pytanie, od którego się zaczęło', () => {
    const arkusz = zParametrow(trasaZdjecia(Z_PYTANIA).params);
    const formularz = trasaKosztu(arkusz, 'nowy-koszt', 'file:///zdjecie.jpg');
    expect(formularz.params).toEqual({ id: 'nowy-koszt', pytanie: 'q1', zdjecie: 'file:///zdjecie.jpg' });
    expect(zParametrow(formularz.params)).toEqual(Z_PYTANIA);
    expect(zParametrow(trasaKosztu(zParametrow(trasaZdjecia(Z_LISTY).params), 'k1').params)).toEqual(Z_LISTY);
  });

  it('napis powrotu mówi, dokąd', () => {
    expect([napisPowrotu(Z_PYTANIA), napisPowrotu(Z_LISTY)]).toEqual(['Wróć do pytań', 'Wróć do wydatków']);
  });

  it('ekrany idą tymi trasami, a formularz oddaje zapis do `poZapisieKosztu`', () => {
    const pytania = plik('app/(zakladki)/(pulpit)/pytania.tsx');
    expect(pytania).toContain("koszt: (id) => router.push(trasaKosztu({ ekran: 'pytania', pytanie: p.id }, id))");
    expect(pytania).toContain("zdjecie: () => router.push(trasaZdjecia({ ekran: 'pytania', pytanie: p.id }))");
    expect(pytania).not.toContain('/koszty/');
    const formularz = plik('app/(zakladki)/koszty/[id].tsx');
    expect(formularz).toContain('{ skad, firma: naKoncie ? firmaWydatku : null, uwaga }');
    expect(formularz).toMatch(/odNowa: poZapisie,\n\s*naWierzchu: \(\) => nawigacja\.isFocused\(\),/);
    expect(formularz).toContain('zapisany(w.uwaga);');
    expect(formularz).toContain('poZapisie={widok.odNowa}');
    const arkusz = plik('app/(zakladki)/koszty/dodaj.tsx');
    expect(arkusz.match(/router\.replace\(trasaKosztu\(skad, /g)).toHaveLength(2);
    expect(arkusz).not.toContain("'/koszty/[id]'");
    expect(arkusz).toContain('kosztyZPytan.zglos(skad, naKoncie ? firma : null, false);');
  });

  it('każdy ekran pod pytaniami to ten sam ekran co w Kosztach', () => {
    const ekrany = readdirSync(join(ZAKLADKI, '(pulpit)/pytania'), { recursive: true, encoding: 'utf8' }).filter((p) => p.endsWith('.tsx')).sort();
    expect(ekrany.map((p) => plik(`app/(zakladki)/(pulpit)/pytania/${p}`).match(/export \{ default \} from '(.*)';/)?.[1])).toEqual([
      '@/app/(zakladki)/koszty/[id]',
      '@/app/(zakladki)/koszty/dodaj',
    ]);
  });
});

const pytanie = (id: string, rodzaj: PytanieOdBiura['rodzaj'] = 'expense.review'): PytanieOdBiura => ({
  id, wersja: 'a'.repeat(64), rodzaj, pytanie: 'Czy to wydatek Twojej firmy?', kwotaGr: 12_300, waluta: 'PLN', kontrahent: 'Stacja Paliw Rondo',
  data: '2026-12-03', kosztId: `koszt-${id}`, sprzedawcy: [], odpowiedzi: [],
});
const P1 = pytanie('p1');
const P2 = pytanie('p2');

describe('powrót do pytań po zapisie kosztu', () => {
  /** Serwer pytań: lista, którą odda na następne pytanie, i czekające odpowiedzi. */
  let naSerwerze: PytanieOdBiura[];
  let pytan: number;
  const zapytaj = async () => {
    pytan += 1;
    return { ok: true as const, status: 200, dane: { wlaczone: true, mozeOdpowiadac: true, pytania: naSerwerze } };
  };
  const pobierz = (firma: string) => pobierzOdczyt({ konto: 'konto-1', firma, sciezka: SCIEZKA_PYTAN }, zapytaj as never);
  let zapisane: string[];
  let poSprawdzeniu: number;
  let wstrzymaj: boolean;

  async function ekranPytan() {
    await pobierz(FIRMA_A);
    const e = await rysuj(() => {
      const firma = FIRMA_A;
      return usePrzebieg(
        {
          dane: useSyncExternalStore(subskrybujOdczyty, () => wpisOdczytu(kluczOdczytu('konto-1', firma, SCIEZKA_PYTAN))).dane as PytaniaOdpowiedz,
          firma,
          odNowa: () => oznaczNieaktualne('konto-1', firma, (s) => s === SCIEZKA_PYTAN),
          odswiez: () => pobierz(firma),
        },
        { wstrzymaj, poZapisie: (id) => void zapisane.push(id), poSprawdzeniu: () => void (poSprawdzeniu += 1) },
      );
    });
    return { ...e, zapiszKoszt: (id: string, firma = FIRMA_A) => act(async () => kosztyZPytan.zglos({ ekran: 'pytania', pytanie: id }, firma)) };
  }

  beforeEach(() => {
    naSerwerze = [P1, P2];
    pytan = 0;
    zapisane = [];
    poSprawdzeniu = 0;
    wstrzymaj = false;
  });

  it('zamknięte pytanie schodzi i liczy się jako załatwione, a po ostatnim jest ekran końca', async () => {
    const { wynik, zapiszKoszt } = await ekranPytan();
    expect([wynik.teraz.przebieg.biezace, licznik(wynik.teraz.przebieg)]).toEqual(['p1', 'Pytanie 1 z 2']);

    naSerwerze = [P2];
    await zapiszKoszt('p1');
    expect(pytan).toBe(2);
    expect([wynik.teraz.przebieg.biezace, licznik(wynik.teraz.przebieg)]).toEqual(['p2', 'Pytanie 2 z 2']);
    expect([zapisane, poSprawdzeniu, wynik.teraz.sprawdzane]).toEqual([['p1'], 1, undefined]);

    naSerwerze = [];
    await zapiszKoszt('p2');
    expect(wynik.teraz.przebieg).toMatchObject({ biezace: null, odpowiedziane: ['p1', 'p2'] });
    expect(koniecPytan(false).tytul).toBe('Dziękujemy, to wszystko');
  });

  it('zdjęcie odczytane, a formularz porzucony: pytanie zamknięte odczytem liczy się, a prośba o rachunek zostaje', async () => {
    const { wynik } = await ekranPytan();
    naSerwerze = [];
    await act(async () => kosztyZPytan.zglos({ ekran: 'pytania', pytanie: 'p1' }, FIRMA_A, false));
    expect([wynik.teraz.przebieg.odpowiedziane, wynik.teraz.przebieg.kolejnosc, zapisane]).toEqual([['p1'], ['p1'], []]);
  });

  it('pytanie, które serwer dalej oddaje, jest pokazane jeszcze raz', async () => {
    const { wynik, zapiszKoszt } = await ekranPytan();
    await zapiszKoszt('p1');
    expect([wynik.teraz.przebieg.biezace, licznik(wynik.teraz.przebieg), wynik.teraz.przebieg.odpowiedziane]).toEqual(['p1', 'Pytanie 1 z 2', []]);
    // Drugi zapis kosztu do tego samego pytania też jest zgłoszeniem.
    naSerwerze = [P2];
    await zapiszKoszt('p1');
    expect(licznik(wynik.teraz.przebieg)).toBe('Pytanie 2 z 2');
  });

  it('w trakcie wysyłania odpowiedzi pytanie, które zeszło z listy, czeka na wynik', async () => {
    wstrzymaj = true;
    const { wynik, odNowa } = await ekranPytan();
    expect(wynik.teraz.przebieg.kolejnosc).toEqual([]);
    wstrzymaj = false;
    await odNowa();
    wstrzymaj = true;
    naSerwerze = [P2];
    await act(async () => pobierz(FIRMA_A));
    expect(wynik.teraz.przebieg.biezace).toBe('p1');
  });

  it('bez zapisu („Wstecz”, anulowanie) zostaje to samo pytanie', async () => {
    const { wynik, odNowa } = await ekranPytan();
    await act(async () => pobierz(FIRMA_A));
    await odNowa();
    expect([wynik.teraz.przebieg.biezace, zapisane]).toEqual(['p1', []]);
  });

  it('zapis w innej firmie nie rusza pytań tej', async () => {
    const { wynik, zapiszKoszt } = await ekranPytan();
    await zapiszKoszt('p1', FIRMA_B);
    expect([wynik.teraz.przebieg.kolejnosc, zapisane, pytan]).toEqual([['p1', 'p2'], [], 1]);
  });

  it('ekran otwarty po zapisie nie bierze go za nowy', async () => {
    kosztyZPytan.zglos({ ekran: 'pytania', pytanie: 'p1' }, FIRMA_A);
    await ekranPytan();
    expect([zapisane, pytan]).toEqual([[], 1]);
  });

  it('koszt otwarty z listy wydatków niczego nie zgłasza', () => {
    const przed = kosztyZPytan.ostatni();
    kosztyZPytan.zglos({ ekran: 'wydatki' }, FIRMA_A);
    expect(kosztyZPytan.ostatni()).toBe(przed);
  });

  it('lista bez pytania, która przyszła przed zgłoszeniem zapisu, też daje dobry licznik', () => {
    const s = zgraj(poKoszcie(zgraj(zgraj(POCZATEK, [P1, P2]), [P2]), 'p1'), [P2]);
    expect([s.biezace, licznik(s)]).toEqual(['p2', 'Pytanie 2 z 2']);
    expect(zgraj(s, [P2])).toBe(s);
  });

  it('pytanie zamknięte dokumentem, które serwer otwiera z tym samym id (np. po poprawce daty), wraca na ekran', () => {
    let s = zgraj(poKoszcie(zgraj(POCZATEK, [P1]), 'p1'), []);
    expect([s.biezace, s.odpowiedziane]).toEqual([null, ['p1']]);
    s = zgraj(s, [P1]);
    expect([s.biezace, licznik(s), s.odpowiedziane]).toEqual(['p1', 'Pytanie 1 z 1', []]);
    expect(zgraj(s, [P1])).toBe(s);
  });

  it('po odpowiedzi na pytanie, z którego wcześniej zapisano koszt, stara lista go nie przywraca', () => {
    const s = poOdpowiedzi(zgraj(poKoszcie(zgraj(POCZATEK, [P1, P2]), 'p1'), [P1, P2]), 'p1');
    expect([zgraj(s, [P1, P2]).biezace, licznik(zgraj(s, [P2]))]).toEqual(['p2', 'Pytanie 2 z 2']);
  });

  it('prośba o rachunek do przelewu znika po zapisie kosztu, a ekran końca mówi wtedy, że to wszystko', () => {
    const ekran = plik('app/(zakladki)/(pulpit)/pytania.tsx');
    expect(ekran).toMatch(/poZapisie: \(id\) => \{\n\s*setKrok\(\(k\) => \(k\?\.p\.id === id \? null : k\)\);\n\s*setBezRachunku\(\(x\) => x\.filter\(\(y\) => y !== id\)\);/);
    expect(ekran).toContain('koniecPytan(bezRachunku.length > 0)');
  });
});

describe('formularz po zapisie', () => {
  /** Stos ekranów: `wroc` zdejmuje wierzch, jak `goBack`. Formularz jest na wierzchu, dopóki klient nie wyjdzie. */
  function formularz(wroc = ['pytania', 'formularz']) {
    const stan = { ekrany: wroc, odNowa: 0, uwaga: undefined as undefined | { tekst: string; tak: (() => void) | null } };
    const zapisz = (uwaga?: string) =>
      poZapisieKosztu({ skad: { ekran: 'pytania', pytanie: 'p1' }, firma: FIRMA_A, uwaga }, {
        odNowa: () => void (stan.odNowa += 1),
        naWierzchu: () => stan.ekrany.at(-1) === 'formularz',
        pokazUwage: (tekst, tak) => void (stan.uwaga = { tekst, tak }),
        wroc: () => void stan.ekrany.pop(),
      });
    return { stan, zapisz };
  }

  it('zgłasza koszt pytaniu w swojej firmie, wczytuje go od nowa i wraca do pytań', () => {
    const { stan, zapisz } = formularz();
    zapisz();
    expect(kosztyZPytan.ostatni()).toEqual({ pytanie: 'p1', firma: FIRMA_A, zapisany: true });
    expect([stan.ekrany, stan.odNowa, stan.uwaga]).toEqual([['pytania'], 1, undefined]);
  });

  it('klient wyszedł przed odpowiedzią serwera: zapis jest zgłoszony, a ekran pytań zostaje; uwaga „poza KPiR” jest bez przycisku powrotu', () => {
    const { stan, zapisz } = formularz(['pulpit', 'pytania']);
    zapisz();
    zapisz('Poza KPiR');
    expect(kosztyZPytan.ostatni()).toEqual({ pytanie: 'p1', firma: FIRMA_A, zapisany: true });
    expect([stan.ekrany, stan.uwaga]).toEqual([['pulpit', 'pytania'], { tekst: 'Poza KPiR', tak: null }]);
  });

  it('poza KPiR: zgłoszenie od razu, powrót dopiero po „Wróć do pytań” i tylko z formularza', () => {
    const { stan, zapisz } = formularz();
    zapisz('Poza KPiR');
    expect([kosztyZPytan.ostatni()?.pytanie, stan.ekrany.length, stan.uwaga?.tekst]).toEqual(['p1', 2, 'Poza KPiR']);
    stan.uwaga!.tak!();
    stan.uwaga!.tak!();
    expect(stan.ekrany).toEqual(['pytania']);
  });
});
