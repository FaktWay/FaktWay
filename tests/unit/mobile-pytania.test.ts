/** Pytania od biura w aplikacji (Z-030). Decyzje, wysyłka i magazyn to prawdziwe funkcje; części z React Native (osobny workspace) sprawdza odczyt źródła. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PYTANIA_PRZYKLADOWE } from '../../mobile/src/dane-przykladowe/pulpit';
import { ID_ODPOWIEDZI, type OdpowiedzNaPytanieOdpowiedz, type PytaniaOdpowiedz, type PytanieOdBiura } from '../../mobile/src/lib/api/kontrakt-pytania';
import { utworzKlienta, type Wynik } from '../../mobile/src/lib/api/rdzen';
import { kluczOdczytu, pobierzOdczyt, wpisOdczytu, wpiszOdczyt } from '../../mobile/src/lib/odczyty';
import {
  bezPytania,
  koniecPytan,
  krokPoPrzelewie,
  licznik,
  listaFirmy,
  nastepne,
  poOdpowiedzi,
  poPrzelewie,
  POCZATEK,
  ponowienie,
  przyciskiPytania,
  SCIEZKA_PYTAN,
  utworzDotykanie,
  utworzWysylanie,
  wierszeSprzedawcow,
  wierszPytan,
  zdanieKlopotu,
  zgraj,
  type PoPrzelewie,
  type Przebieg,
} from '../../mobile/src/lib/pytania';
import { wyczyscMagazyny } from '../../mobile/src/stan/czyszczenie';

const plik = (sciezka: string) => readFileSync(join(__dirname, '../../mobile/src', sciezka), 'utf8');

const WERSJA = 'a'.repeat(64);
const FIRMA_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const FIRMA_B = 'bbbbbbbb-0000-4000-8000-000000000002';

const pytanie = (id: string, zmiany: Partial<PytanieOdBiura> = {}): PytanieOdBiura => ({
  id,
  wersja: WERSJA,
  rodzaj: 'expense.review',
  pytanie: 'Czy to wydatek Twojej firmy, a sprzedawca, kwota i data się zgadzają?',
  kwotaGr: 12_300,
  waluta: 'PLN',
  kontrahent: 'Stacja Paliw Rondo',
  data: '2026-12-03',
  kosztId: `koszt-${id}`,
  sprzedawcy: [],
  odpowiedzi: [{ id: ID_ODPOWIEDZI.zgadzaSie, etykieta: 'Zgadza się' }],
  ...zmiany,
});
const P1 = pytanie('p1');
const P2 = pytanie('p2');
const P3 = pytanie('p3');
const lista = (...pytania: PytanieOdBiura[]): PytaniaOdpowiedz => ({ wlaczone: true, mozeOdpowiadac: true, pytania });

describe('kolejność i licznik', () => {
  it('dwa pytania: pierwsze, po odpowiedzi drugie, potem koniec', () => {
    let s = zgraj(POCZATEK, [P1, P2]);
    expect([s.biezace, licznik(s)]).toEqual(['p1', 'Pytanie 1 z 2']);

    s = zgraj(poOdpowiedzi(s, 'p1'), [P2]);
    expect([s.biezace, licznik(s)]).toEqual(['p2', 'Pytanie 2 z 2']);

    s = zgraj(poOdpowiedzi(s, 'p2'), []);
    expect(s.biezace).toBeNull();
    expect(s.odpowiedziane).toEqual(['p1', 'p2']);
  });

  it('odpowiedź, której lista jeszcze nie zna, nie wraca na ekran', () => {
    const s = zgraj(poOdpowiedzi(zgraj(POCZATEK, [P1, P2]), 'p1'), [P1, P2]);
    expect([s.biezace, licznik(s)]).toEqual(['p2', 'Pytanie 2 z 2']);
  });

  it('odświeżona lista bez pytania, zanim wróciła odpowiedź: licznik go nie gubi', () => {
    const s = poOdpowiedzi(zgraj(zgraj(POCZATEK, [P1, P2]), [P2]), 'p1');
    expect([s.biezace, licznik(s)]).toEqual(['p2', 'Pytanie 2 z 2']);
  });

  it('pytanie zamknięte gdzie indziej znika bez liczenia go jako odpowiedzi', () => {
    const s = zgraj(zgraj(POCZATEK, [P1, P2, P3]), [P2, P3]);
    expect([s.biezace, licznik(s), s.odpowiedziane]).toEqual(['p2', 'Pytanie 1 z 2', []]);
    expect(zgraj(zgraj(POCZATEK, [P1]), []).biezace).toBeNull();
  });

  it('nowe pytanie dochodzi na koniec i nie przestawia tego na ekranie', () => {
    const s = zgraj(zgraj(POCZATEK, [P2]), [P1, P2]);
    expect([s.biezace, licznik(s), s.kolejnosc]).toEqual(['p2', 'Pytanie 1 z 2', ['p2', 'p1']]);
  });

  it('„Następne” przechodzi dalej bez odpowiedzi i wraca do pominiętych', () => {
    let s = nastepne(zgraj(POCZATEK, [P1, P2, P3]));
    expect([s.biezace, licznik(s)]).toEqual(['p2', 'Pytanie 2 z 3']);
    s = nastepne(poOdpowiedzi(s, 'p2'));
    expect([s.biezace, licznik(s)]).toEqual(['p1', 'Pytanie 1 z 3']);
    const jedno = zgraj(POCZATEK, [P1]);
    expect(nastepne(jedno).biezace).toBe('p1');
  });

  it('ta sama lista nie zmienia stanu, więc ekran nie rysuje się w kółko', () => {
    const s = zgraj(POCZATEK, [P1, P2]);
    expect(zgraj(s, [P1, P2])).toBe(s);
    const pusty = zgraj(POCZATEK, []);
    expect(zgraj(pusty, [])).toBe(pusty);
  });
});

describe('wiersz na Pulpicie', () => {
  it.each([
    [1, '1 pytanie od biura'],
    [2, '2 pytania od biura'],
    [5, '5 pytań od biura'],
    [12, '12 pytań od biura'],
    [22, '22 pytania od biura'],
  ])('%i: „%s”', (ile, tytul) => {
    const pytania = Array.from({ length: ile }, (_, i) => pytanie(`p${i}`));
    expect(wierszPytan({ stan: 'gotowe', dane: lista(...pytania) })).toEqual({ rodzaj: 'pytania', tytul });
  });

  it('bez pytań, przy wyłączonej funkcji i w trakcie wczytywania wiersza nie ma', () => {
    expect(wierszPytan({ stan: 'gotowe', dane: lista() })).toBeNull();
    expect(wierszPytan({ stan: 'gotowe', dane: { wlaczone: false, mozeOdpowiadac: false, pytania: [P1] } })).toBeNull();
    expect(wierszPytan({ stan: 'ladowanie' })).toBeNull();
    expect(wierszPytan(null)).toBeNull();
  });

  it('nieudany odczyt mówi o sobie, a nie wygląda jak brak pytań; stare pytania zostają', () => {
    expect(wierszPytan({ stan: 'blad', blad: 'Nie możemy się połączyć.' })).toEqual({ rodzaj: 'blad', zdanie: 'Nie możemy się połączyć.' });
    expect(wierszPytan({ stan: 'blad', blad: 'Nie możemy się połączyć.' }, true)).toBeNull();
    expect(wierszPytan({ stan: 'gotowe', dane: lista(P1), blad: 'Nie możemy się połączyć.' })).toEqual({ rodzaj: 'pytania', tytul: '1 pytanie od biura' });
  });
});

describe('przyciski pytania', () => {
  const opis = (p: PytanieOdBiura) => przyciskiPytania(p, true).map((x) => [x.tytul, x.wyglad, x.akcja]);

  it('koszt ze zdjęcia: „Zgadza się” i „Popraw” z formularzem kosztu', () => {
    expect(opis(P1)).toEqual([
      ['Zgadza się', 'glowny', { rodzaj: 'odpowiedz', id: 'zgadza_sie' }],
      ['Popraw', 'drugorzedny', { rodzaj: 'koszt', id: 'koszt-p1' }],
    ]);
  });

  it('koszt bez kursu waluty: jeden przycisk, bez „Zgadza się”', () => {
    const p = pytanie('p1', { odpowiedzi: [], waluta: 'EUR' });
    expect(opis(p)).toEqual([['Uzupełnij kwotę w złotych', 'glowny', { rodzaj: 'koszt', id: 'koszt-p1' }]]);
  });

  it('brakujące dokumenty: „Dodaj zdjęcie” i „Nie mam tych dokumentów”', () => {
    const p = pytanie('p1', { rodzaj: 'expense.missing', kosztId: null, odpowiedzi: [{ id: ID_ODPOWIEDZI.nieMamDokumentow, etykieta: 'Nie mam tych dokumentów' }] });
    expect(opis(p)).toEqual([
      ['Dodaj zdjęcie', 'glowny', { rodzaj: 'zdjecie' }],
      ['Nie mam tych dokumentów', 'drugorzedny', { rodzaj: 'odpowiedz', id: 'nie_mam_dokumentow' }],
    ]);
  });

  it('brakujące dokumenty: na ekranie są wszyscy sprzedawcy, ze zwykłą kwotą, gdy jest znana', () => {
    const p = pytanie('p1', {
      rodzaj: 'expense.missing',
      sprzedawcy: [
        { nazwa: 'Telekom Wschód', zwykle: { kwotaGr: 9_840, waluta: 'PLN' } },
        { nazwa: 'Biuro Kwadrat', zwykle: null },
        { nazwa: 'Serwer w chmurze', zwykle: { kwotaGr: 2_000, waluta: 'EUR' } },
      ],
    });
    expect(wierszeSprzedawcow(p)).toEqual({
      naglowek: 'Brakuje dokumentów',
      wiersze: [
        { tytul: 'Telekom Wschód', podtytul: 'Zwykle 98,40\u00a0zł' },
        { tytul: 'Biuro Kwadrat', podtytul: undefined },
        { tytul: 'Serwer w chmurze', podtytul: 'Zwykle 20,00\u00a0€' },
      ],
    });
    expect(wierszeSprzedawcow({ ...p, sprzedawcy: p.sprzedawcy.slice(0, 1) })?.naglowek).toBe('Brakuje dokumentu');
    expect(wierszeSprzedawcow(P1)).toBeNull();
    expect(plik('app/(zakladki)/(pulpit)/pytania.tsx')).toContain('sprzedawcy.wiersze.map(');
  });

  it('wybór z listy: odpowiedzi równorzędne w kolejności serwera, „Nie wiem” na końcu i mniej wyraźnie', () => {
    const p = pytanie('p1', {
      rodzaj: 'payment.unknown',
      kosztId: null,
      odpowiedzi: [
        { id: 'prywatny', etykieta: 'Prywatny' },
        { id: ID_ODPOWIEDZI.nieWiem, etykieta: 'Nie wiem, zapytaj biuro' },
        { id: 'firmowy', etykieta: 'Firmowy' },
      ],
    });
    expect(opis(p).map(([tytul, wyglad]) => [tytul, wyglad])).toEqual([
      ['Prywatny', 'drugorzedny'],
      ['Firmowy', 'drugorzedny'],
      ['Nie wiem, zapytaj biuro', 'tekst'],
    ]);
  });

  it('bez prawa odpowiedzi nie ma żadnego przycisku', () => {
    expect(przyciskiPytania(P1, false)).toEqual([]);
  });

  it('żaden przycisk nie prowadzi do przeglądarki, także na ekranie', () => {
    const akcje = [P1, pytanie('a', { odpowiedzi: [] }), pytanie('b', { rodzaj: 'expense.missing' }), pytanie('c', { rodzaj: 'expense.rule' }), pytanie('d', { rodzaj: 'expense.vehicle' })]
      .flatMap((p) => przyciskiPytania(p, true))
      .map((x) => x.akcja.rodzaj);
    expect(new Set(akcje)).toEqual(new Set(['odpowiedz', 'koszt', 'zdjecie']));
    for (const zrodlo of ['app/(zakladki)/(pulpit)/pytania.tsx', 'stan/pytania.tsx', 'lib/pytania.ts'].map(plik)) {
      expect(zrodlo).not.toMatch(/na-stronie|otworzStrone|wydatekNaStronie|openURL|openBrowser|https?:/);
    }
  });
});

const zapisana: Wynik<OdpowiedzNaPytanieOdpowiedz> = { ok: true, status: 200, dane: { zapisana: true, juzBylo: false } };

describe('wysłanie odpowiedzi', () => {
  function zestaw(zapytaj: Parameters<ReturnType<typeof utworzWysylanie>>[0]['zapytaj']) {
    const usun = vi.fn();
    const odNowa = vi.fn();
    const start = vi.fn();
    const zegar = { teraz: 0 };
    const wyslij = utworzWysylanie(() => zegar.teraz);
    return { usun, odNowa, start, zegar, wyslij: (p = P1, id = 'zgadza_sie', firma = FIRMA_A) => wyslij({ zapytaj, usun, odNowa, start }, p, id, firma) };
  }

  it('wysyła wersję i id odpowiedzi do firmy ekranu, a zapisane pytanie schodzi z listy', async () => {
    const zapytaj = vi.fn(async () => zapisana);
    const z = zestaw(zapytaj);
    expect(await z.wyslij()).toEqual({ rodzaj: 'zapisana' });
    expect(zapytaj).toHaveBeenCalledExactlyOnceWith('biuro/pytania/p1/odpowiedz', { metoda: 'POST', cialo: { wersja: WERSJA, odpowiedz: 'zgadza_sie' }, firmaEkranu: FIRMA_A });
    expect(z.usun).toHaveBeenCalledExactlyOnceWith('p1');
    expect(z.odNowa).not.toHaveBeenCalled();
  });

  it('drugie dotknięcie w trakcie pierwszego nie startuje, także z inną odpowiedzią; po wyniku znów można', async () => {
    let odpowiedz: (w: Wynik<OdpowiedzNaPytanieOdpowiedz>) => void = () => undefined;
    const zapytaj = vi.fn(() => new Promise<Wynik<OdpowiedzNaPytanieOdpowiedz>>((gotowe) => (odpowiedz = gotowe)));
    const z = zestaw(zapytaj);
    const pierwsze = z.wyslij();
    expect(await z.wyslij()).toBeNull();
    expect(await z.wyslij(P1, 'inna')).toBeNull();
    expect(zapytaj).toHaveBeenCalledTimes(1);
    expect(z.start).toHaveBeenCalledTimes(1);
    odpowiedz(zapisana);
    await pierwsze;
    expect(z.usun).toHaveBeenCalledTimes(1);
    z.zegar.teraz = 1000;
    void z.wyslij(P2);
    expect(zapytaj).toHaveBeenCalledTimes(2);
  });

  it('podwójne stuknięcie nie odpowiada na następne pytanie, które właśnie weszło pod palec', async () => {
    const zapytaj = vi.fn(async () => zapisana);
    const z = zestaw(zapytaj);
    await z.wyslij(P1);
    z.zegar.teraz = 300;
    expect(await z.wyslij(P2)).toBeNull();
    expect(zapytaj).toHaveBeenCalledTimes(1);
    z.zegar.teraz = 700;
    expect(await z.wyslij(P2)).toEqual({ rodzaj: 'zapisana' });
  });

  /** Prawdziwy klient API aplikacji, atrapą jest tylko `fetch`. */
  const klient = (pobierz: () => Promise<{ ok: boolean; status: number; headers: { get: () => null }; json: () => Promise<unknown> }>) => {
    const api = utworzKlienta({ adres: 'http://x.test', token: async () => ({ token: 't' }), odswiez: async () => 'ok', pobierz });
    return <T,>(sciezka: string, { firmaEkranu, ...opcje }: { firmaEkranu?: string | null }) => api<T>(sciezka, { ...opcje, firma: firmaEkranu });
  };
  const odmowa = (status: number, code: string, message: string) => klient(async () => ({ ok: false, status, headers: { get: () => null }, json: async () => ({ error: { code, message } }) }));

  it('brak sieci zostawia pytanie ze zdaniem i ponowieniem, a ponowienie wysyła to samo', async () => {
    let siec = false;
    const pobierz = vi.fn(async () => {
      if (!siec) throw new TypeError('Network request failed');
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ zapisana: true, juzBylo: true }) };
    });
    const z = zestaw(klient(pobierz));
    expect(await z.wyslij()).toEqual({ rodzaj: 'nieudana', zdanie: 'Nie możemy się połączyć. Sprawdź internet i spróbuj ponownie.', ponow: true });
    expect(z.usun).not.toHaveBeenCalled();
    expect(z.odNowa).not.toHaveBeenCalled();
    siec = true;
    expect(await z.wyslij()).toEqual({ rodzaj: 'zapisana' });
    expect(pobierz.mock.calls[1]).toEqual(pobierz.mock.calls[0]);
  });

  it('503 zostawia ponowienie i wczytuje listę: pytanie mogło z niej zejść na czas zapisu', async () => {
    const z = zestaw(odmowa(503, 'service_unavailable', 'x'));
    expect(await z.wyslij()).toMatchObject({ rodzaj: 'nieudana', ponow: true });
    expect(z.odNowa).toHaveBeenCalledTimes(1);
    expect(z.usun).not.toHaveBeenCalled();
  });

  it.each([
    [409, 'question_closed'],
    [404, 'not_found'],
  ])('%i odświeża listę i nie liczy pytania jako odpowiedzi', async (status, kod) => {
    const z = zestaw(odmowa(status, kod, 'Odśwież listę pytań.'));
    expect(await z.wyslij()).toEqual({ rodzaj: 'nieaktualne' });
    expect(z.odNowa).toHaveBeenCalledTimes(1);
    expect(z.usun).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'forbidden'],
    [422, 'question_refused'],
  ])('odmowa %i pokazuje zdanie serwera i odświeża listę, bez ponawiania', async (status, kod) => {
    const z = zestaw(odmowa(status, kod, 'Zdanie serwera.'));
    expect(await z.wyslij()).toEqual({ rodzaj: 'nieudana', zdanie: 'Zdanie serwera.', ponow: false });
    expect(z.odNowa).toHaveBeenCalledTimes(1);
  });

  it('wyjątek w trakcie nie zostawia ekranu zablokowanego', async () => {
    const zapytaj = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce(zapisana);
    const z = zestaw(zapytaj);
    await expect(z.wyslij()).rejects.toThrow('x');
    expect(await z.wyslij()).toEqual({ rodzaj: 'zapisana' });
  });
});

describe('po odpowiedzi o przelewie, do którego trzeba dokumentu (Z-165)', () => {
  const przelew = (id: string) => pytanie(id, {
    rodzaj: 'payment.unknown', pytanie: 'Za co był ten przelew?', kwotaGr: 185_000, kontrahent: 'Jan Testowy', data: '2026-11-14', kosztId: null,
    odpowiedzi: [
      { id: ID_ODPOWIEDZI.mamRachunek, etykieta: 'Podwykonawca, mam rachunek' }, { id: 'prywatne', etykieta: 'Prywatne' },
      { id: ID_ODPOWIEDZI.inne, etykieta: 'Inne' }, { id: ID_ODPOWIEDZI.nieWiem, etykieta: 'Nie wiem, zapytaj biuro' },
    ],
  });
  const Q1 = przelew('q1');
  const Q2 = przelew('q2');

  /** Jak na ekranie: krok powstaje tylko w `usun`, które wysyłka woła po zapisie. */
  async function odpowiedzNa(p: PytanieOdBiura, id: string, lista: PytanieOdBiura[], wynik: Wynik<OdpowiedzNaPytanieOdpowiedz> = { ok: true, status: 200, dane: { zapisana: true, juzBylo: false } }) {
    let stan: Przebieg = zgraj(POCZATEK, lista);
    let krok: PoPrzelewie | null = null;
    await utworzWysylanie(() => 0)(
      { start: () => undefined, zapytaj: async () => wynik, odNowa: () => undefined, usun: () => { stan = poOdpowiedzi(stan, p.id); krok = poPrzelewie(p, id); } },
      p, id, FIRMA_A,
    );
    return { stan, krok: krok as PoPrzelewie | null };
  }
  const przyciski = ({ stan, krok }: Awaited<ReturnType<typeof odpowiedzNa>>) => krok && krokPoPrzelewie(krok, stan).przyciski.map((x) => [x.tytul, x.wyglad, x.akcja.rodzaj]);

  it('„mam rachunek”: zdjęcie jako główny przycisk i „Następne pytanie”, a po ostatnim „Gotowe”', async () => {
    const pierwsze = await odpowiedzNa(Q1, ID_ODPOWIEDZI.mamRachunek, [Q1, Q2]);
    expect(przyciski(pierwsze)).toEqual([['Dodaj zdjęcie rachunku', 'glowny', 'zdjecie'], ['Następne pytanie', 'drugorzedny', 'dalej']]);
    expect(krokPoPrzelewie(pierwsze.krok!, pierwsze.stan)).toMatchObject({ tytul: 'Odpowiedź zapisana', opis: expect.stringContaining('rachunku') });
    expect(pierwsze.stan.biezace).toBe('q2');
    expect(przyciski(await odpowiedzNa(Q1, ID_ODPOWIEDZI.mamRachunek, [Q1]))).toEqual([['Dodaj zdjęcie rachunku', 'glowny', 'zdjecie'], ['Gotowe', 'drugorzedny', 'dalej']]);
  });

  it('„Inne”: zdjęcie jest drugorzędne, bo dokumentu może nie być', async () => {
    expect(przyciski(await odpowiedzNa(Q1, ID_ODPOWIEDZI.inne, [Q1, Q2]))).toEqual([['Następne pytanie', 'glowny', 'dalej'], ['Dodaj zdjęcie rachunku', 'drugorzedny', 'zdjecie']]);
    expect(przyciski(await odpowiedzNa(Q1, ID_ODPOWIEDZI.inne, [Q1]))?.[0]).toEqual(['Gotowe', 'glowny', 'dalej']);
  });

  it('pytanie, które doszło w tym czasie, zmienia „Gotowe” w „Następne pytanie”', async () => {
    const { stan, krok } = await odpowiedzNa(Q1, ID_ODPOWIEDZI.mamRachunek, [Q1]);
    expect(krokPoPrzelewie(krok!, zgraj(stan, [Q2])).przyciski[1]?.tytul).toBe('Następne pytanie');
  });

  it.each(['prywatne', ID_ODPOWIEDZI.nieWiem])('„%s”: od razu następne pytanie, jak dotąd', async (id) => {
    const wynik = await odpowiedzNa(Q1, id, [Q1, Q2]);
    expect([wynik.krok, wynik.stan.biezace]).toEqual([null, 'q2']);
  });

  it('„Inne” przy innym rodzaju pytania nie prosi o rachunek', () => {
    expect(poPrzelewie({ ...Q1, rodzaj: 'expense.vehicle' }, ID_ODPOWIEDZI.inne)).toBeNull();
  });

  it.each<[string, Wynik<OdpowiedzNaPytanieOdpowiedz>]>([
    ['brak internetu', { ok: false, blad: { rodzaj: 'polaczenie', status: 0, komunikat: 'Brak internetu.' } }],
    ['nieudany zapis', { ok: false, blad: { rodzaj: 'serwer', status: 503, komunikat: 'Spróbuj ponownie.' } }],
  ])('%s: pytanie zostaje, a prośby o rachunek nie ma', async (_opis, wynik) => {
    const po = await odpowiedzNa(Q1, ID_ODPOWIEDZI.mamRachunek, [Q1, Q2], wynik);
    expect([po.krok, po.stan.biezace]).toEqual([null, 'q1']);
  });

  describe('dotknięcia', () => {
    const ODPOWIEDZ = { rodzaj: 'odpowiedz', id: 'zgadza_sie' } as const;
    const akcje = [ODPOWIEDZ, { rodzaj: 'koszt', id: 'k1' }, { rodzaj: 'zdjecie' }, { rodzaj: 'dalej' }] as const;
    const ekran = () => {
      let teraz = 0;
      const zrobione: string[] = [];
      const d = utworzDotykanie(() => teraz);
      const co = { odpowiedz: (id: string) => zrobione.push(`odpowiedz ${id}`), koszt: (id: string) => zrobione.push(`koszt ${id}`), zdjecie: () => zrobione.push('zdjecie'), dalej: () => zrobione.push('dalej') };
      return { zrobione, zapis: d.nowaTresc, dotknij: (chwila: number, akcja: (typeof akcje)[number]) => { teraz = chwila; d.dotknij(akcja, co); } };
    };

    it('każdy przycisk robi swoje: „Następne pytanie” nie otwiera aparatu', () => {
      const e = ekran();
      akcje.forEach((a, i) => e.dotknij(i * 1_000, a));
      expect(e.zrobione).toEqual(['odpowiedz zgadza_sie', 'koszt k1', 'zdjecie', 'dalej']);
    });

    it('podwójne stuknięcie odpowiedzi nie otwiera aparatu ani nie pomija prośby', () => {
      const e = ekran();
      e.zapis();
      for (const a of akcje) e.dotknij(599, a);
      expect(e.zrobione).toEqual([]);
      e.dotknij(600, { rodzaj: 'zdjecie' });
      expect(e.zrobione).toEqual(['zdjecie']);
    });

    it('podwójne stuknięcie „Następne pytanie” nie rusza pytania, które właśnie weszło pod palec', () => {
      const e = ekran();
      e.zapis();
      e.dotknij(5_000, { rodzaj: 'dalej' });
      for (const a of akcje) e.dotknij(5_200, a);
      expect(e.zrobione).toEqual(['dalej']);
      e.dotknij(5_700, ODPOWIEDZ);
      expect(e.zrobione).toEqual(['dalej', 'odpowiedz zgadza_sie']);
    });
  });

  it('koniec po „mam rachunek” nie mówi, że to wszystko, bo dokumentu może jeszcze nie być', () => {
    expect(koniecPytan(false)).toEqual({ tytul: 'Dziękujemy, to wszystko', opis: 'Twoje odpowiedzi są zapisane.' });
    expect(koniecPytan(true)).toEqual({ tytul: 'Odpowiedzi zapisane', opis: expect.stringContaining('zakładce Koszty') });
  });

  it('ekran: krok i przerwa ustawiają się razem z zapisem, a każdy przycisk idzie przez te same dotknięcia', () => {
    const ekran = plik('app/(zakladki)/(pulpit)/pytania.tsx');
    expect(ekran).toMatch(/const nowyKrok = poPrzelewie\(p, id\);\n\s*setKrok\(nowyKrok\);[^]*?dotykanie\.nowaTresc\(\);\n\s*pytania\.usun\(pytanieId\);/);
    // Aparat i formularz otwarte z pytania wracają do niego: `mobile-koszt-z-pytania.test.ts` (Z-153).
    expect(ekran).toContain("zdjecie: () => router.push(trasaZdjecia({ ekran: 'pytania', pytanie: p.id }))");
    expect(ekran).toContain('dalej: () => setKrok(null)');
    expect(ekran).toContain('onPress={() => dotkniecie(krok.p, x)}');
    expect(ekran).toContain('onPress={() => (trwa ? undefined : dotkniecie(p, x))}');
  });
});

describe('zdanie o nieudanej wysyłce', () => {
  it('po zerwanym połączeniu nie twierdzi, że odpowiedź się nie zapisała', () => {
    const k = { p: P1, rodzaj: 'nieudana', zdanie: 'Sprawdź internet.', odpowiedz: 'prywatne' } as const;
    expect(zdanieKlopotu(k, P1)).toEqual({ tytul: 'Nie wiemy, czy odpowiedź się zapisała', opis: 'Sprawdź internet.' });
    expect(zdanieKlopotu({ ...k, odpowiedz: undefined }, P1).tytul).toBe('Odpowiedź nie została przyjęta');
  });

  it('nad innym pytaniem mówi o poprzednim, więc klient nie pominie tego na ekranie', () => {
    expect(zdanieKlopotu({ p: P1, rodzaj: 'nieaktualne' }, P2).tytul).toBe('Poprzednie pytanie zeszło z listy');
    expect(zdanieKlopotu({ p: P1, rodzaj: 'nieaktualne' }, P1).tytul).toBe('To pytanie zmieniło się w międzyczasie');
    expect(zdanieKlopotu({ p: P1, rodzaj: 'nieudana', zdanie: 'x' }, null).tytul).toContain('poprzedniej odpowiedzi');
  });
});

describe('„Wyślij jeszcze raz”', () => {
  const k = { p: P1, rodzaj: 'nieudana', zdanie: 'x', odpowiedz: 'zgadza_sie' } as const;

  it('ponawia to samo pytanie, także po odświeżeniu listy bez zmian', () => {
    expect(ponowienie(k, pytanie('p1'))).toBe('zgadza_sie');
    expect(ponowienie(k, P2)).toBeUndefined();
    expect(ponowienie({ ...k, odpowiedz: undefined }, P1)).toBeUndefined();
  });

  // Poprawka samego kosztu nie zmienia `wersja` (kontrakt-pytania.ts), a na ekranie jest już inna kwota.
  it.each([{ wersja: 'b'.repeat(64) }, { kwotaGr: 99_900 }])('po zmianie pytania (%o) nie ma ponowienia', (zmiana) => {
    const p = pytanie('p1', zmiana);
    expect(ponowienie(k, p)).toBeUndefined();
    expect(zdanieKlopotu(k, p).tytul).toBe('To pytanie zmieniło się w międzyczasie');
  });
});

describe('zmiana firmy w trakcie odpowiadania', () => {
  const KONTO = 'konto-1';
  const wpis = (firma: string) => wpisOdczytu(kluczOdczytu(KONTO, firma, SCIEZKA_PYTAN));
  const pobierz = (firma: string, k: ReturnType<typeof konto>) => pobierzOdczyt({ konto: KONTO, firma, sciezka: SCIEZKA_PYTAN }, k.zapytaj);

  /** Atrapa konta: warunek firmy jak w `stan/dane.tsx` (pilnuje go test niżej). */
  function konto(serwer: Record<string, unknown>) {
    const k = { wybrana: FIRMA_A, zadania: [] as { firma: string; sciezka: string }[], odpowiedz: () => undefined as void };
    const zapytaj = async <T,>(sciezka: string, { firmaEkranu }: { firmaEkranu?: string | null }): Promise<Wynik<T>> => {
      const teraz = k.wybrana;
      if (firmaEkranu !== undefined && firmaEkranu !== teraz) return { ok: false, blad: { rodzaj: 'odmowa', status: 0, komunikat: 'inna firma' } };
      k.zadania.push({ firma: teraz, sciezka });
      await new Promise<void>((gotowe) => (k.odpowiedz = gotowe));
      return { ok: true, status: 200, dane: (sciezka === SCIEZKA_PYTAN ? serwer[teraz] : { zapisana: true, juzBylo: false }) as T };
    };
    return Object.assign(k, { zapytaj });
  }

  beforeEach(() => wyczyscMagazyny());

  it('odpowiedź z firmy A wraca po wybraniu B: schodzi z listy A, a lista B zostaje', async () => {
    // To samo id w obu firmach.
    for (const firma of [FIRMA_A, FIRMA_B]) wpiszOdczyt(KONTO, firma, SCIEZKA_PYTAN, lista(P1, P2));
    const k = konto({});
    const wynik = utworzWysylanie()({ zapytaj: k.zapytaj, ...listaFirmy(KONTO, FIRMA_A), start: () => undefined }, P1, 'zgadza_sie', FIRMA_A);
    k.wybrana = FIRMA_B;
    k.odpowiedz();
    expect(await wynik).toEqual({ rodzaj: 'zapisana' });
    expect(k.zadania.map((z) => z.firma)).toEqual([FIRMA_A]);
    expect(wpis(FIRMA_A).dane).toEqual(lista(P2));
    expect(wpis(FIRMA_B).dane).toEqual(lista(P1, P2));
  });

  it('dotknięcie albo ponowienie na ekranie firmy A po wybraniu B nie wysyła niczego', async () => {
    wpiszOdczyt(KONTO, FIRMA_B, SCIEZKA_PYTAN, lista(P1));
    const przed = wpis(FIRMA_B);
    const k = konto({});
    k.wybrana = FIRMA_B;
    const wyslij = utworzWysylanie();
    const ekranA = { zapytaj: k.zapytaj, ...listaFirmy(KONTO, FIRMA_A), start: () => undefined };
    for (let i = 0; i < 2; i++) expect(await wyslij(ekranA, P1, 'zgadza_sie', FIRMA_A)).toMatchObject({ rodzaj: 'nieudana', ponow: false });
    expect(k.zadania).toEqual([]);
    expect(wpis(FIRMA_B)).toBe(przed);
  });

  it('zapis w trakcie odczytu: odpowiedź sprzed zapisu przepada, a magazyn pyta jeszcze raz', async () => {
    const serwer = { [FIRMA_A]: lista(P1, P2) };
    const k = konto(serwer);
    wpiszOdczyt(KONTO, FIRMA_A, SCIEZKA_PYTAN, lista(P1));
    const odczyt = pobierz(FIRMA_A, k);
    listaFirmy(KONTO, FIRMA_A).odNowa();
    k.odpowiedz();
    await vi.waitFor(() => expect(k.zadania).toHaveLength(2));
    expect(wpis(FIRMA_A).dane).toEqual(lista(P1));
    serwer[FIRMA_A] = lista(P2);
    k.odpowiedz();
    await odczyt;
    expect(wpis(FIRMA_A).dane).toEqual(lista(P2));
  });

  it('odczyt firmy A ponawiany po wybraniu B nie zapisuje danych B pod A, a po powrocie do A wczytuje się', async () => {
    wpiszOdczyt(KONTO, FIRMA_A, SCIEZKA_PYTAN, lista(P1, P2));
    const k = konto({ [FIRMA_A]: lista(P2), [FIRMA_B]: lista(P3) });
    const odczyt = pobierz(FIRMA_A, k);
    listaFirmy(KONTO, FIRMA_A).odNowa();
    k.wybrana = FIRMA_B;
    k.odpowiedz();
    await odczyt;
    expect(k.zadania.map((z) => z.firma)).toEqual([FIRMA_A]);
    expect(wpis(FIRMA_A)).toMatchObject({ stan: 'gotowe', dane: lista(P1, P2) });
    expect(wpis(FIRMA_A).blad).toBeUndefined();

    k.wybrana = FIRMA_A;
    const drugi = pobierz(FIRMA_A, k);
    k.odpowiedz();
    await drugi;
    expect(wpis(FIRMA_A).dane).toEqual(lista(P2));
  });

  it('pierwszy odczyt odrzucony po zmianie firmy nie zostaje na zawsze w ładowaniu', async () => {
    const k = konto({ [FIRMA_A]: lista(P1) });
    k.wybrana = FIRMA_B;
    await pobierz(FIRMA_A, k);
    expect([k.zadania, wpis(FIRMA_A).stan]).toEqual([[], 'ladowanie']);
    k.wybrana = FIRMA_A;
    const drugi = pobierz(FIRMA_A, k);
    k.odpowiedz();
    await drugi;
    expect(wpis(FIRMA_A)).toMatchObject({ stan: 'gotowe', dane: lista(P1) });
  });

  it('odmowa serwera (ze statusem HTTP) dalej pokazuje błąd, nie jest brana za zmianę firmy', async () => {
    await pobierzOdczyt({ konto: KONTO, firma: FIRMA_A, sciezka: SCIEZKA_PYTAN }, async () => ({ ok: false, blad: { rodzaj: 'odmowa', status: 403, komunikat: 'Brak prawa.' } }));
    expect(wpis(FIRMA_A)).toMatchObject({ stan: 'blad', blad: 'Brak prawa.' });
  });

  it('klient konta odmawia bez żądania, gdy firma ekranu nie jest wybraną', () => {
    const dane = plik('stan/dane.tsx');
    const odmowa = dane.indexOf('firmaEkranu !== undefined && firmaEkranu !== teraz');
    expect(odmowa).toBeGreaterThan(0);
    expect(dane.slice(odmowa)).toMatch(/^[^\n]*blad: \{ rodzaj: 'odmowa', status: 0, /);
    expect(odmowa).toBeLessThan(dane.indexOf('zapytajApi<T>(sciezka, { ...reszta, firma: teraz })'));
  });

  it('ekran zaczyna od nowa w nowej firmie i bierze firmę z tego samego odczytu co pytania', () => {
    expect(plik('app/(zakladki)/(pulpit)/pytania.tsx')).toContain('key={pytania.firma ??');
    expect(plik('stan/pytania.tsx')).toContain('firma: konto.firma?.id ?? null');
  });
});

describe('usunięcie pytania z odczytu', () => {
  it('zostawia resztę odpowiedzi serwera bez zmian', () => {
    expect(bezPytania(lista(P1, P2), 'p1')).toEqual(lista(P2));
  });
});

describe('ekrany', () => {
  it('Pulpit konta i Pulpit przykładowy mają wiersz pytań jako pierwszy w „Do przejrzenia”', () => {
    const konto = plik('komponenty/pulpit-konta.tsx');
    const sekcje = konto.match(/<Sekcja naglowek="Do przejrzenia"[^\n]*\n\s*(\S+)/g) ?? [];
    expect(sekcje).toHaveLength(4);
    for (const s of sekcje) expect(s).toMatch(/\{wierszPytan\}$/);
    expect(plik('app/(zakladki)/(pulpit)/index.tsx')).toContain('<WierszPytan pytania={pytania} />');
  });

  it('pytania pobierają się przy każdym powrocie na Pulpit i do aplikacji, bez czekania 2 minut', () => {
    expect(plik('komponenty/pulpit-konta.tsx')).toContain('useSwiezyPoPowrocie(() => void pytania.odswiez(), dane.bezSieci, 0)');
  });

  it('ekran trzyma wysyłane pytanie, a po „Zgadza się” odświeża listę kosztów', () => {
    const ekran = plik('app/(zakladki)/(pulpit)/pytania.tsx');
    expect(ekran).toContain('const ponow = ponowienie(klopot, p);');
    expect(ekran).toContain('wstrzymaj: wysylana !== undefined');
    expect(plik('stan/przebieg-pytan.ts')).toContain('pytania.dane && !wstrzymaj ? zgraj(zapamietany, pytaniaDoPokazania(pytania.dane)) : zapamietany');
    expect(ekran).toContain("if (p.rodzaj === 'expense.review') void odswiezWydatki()");
    // Koszt, którego nie ma na liście, doczytuje formularz (Z-153), więc „Popraw” otwiera go od razu.
    expect(ekran).toContain("koszt: (id) => router.push(trasaKosztu({ ekran: 'pytania', pytanie: p.id }, id))");
  });

  it('bez zdań asystenta i bez długich myślników (D13)', () => {
    for (const zrodlo of ['app/(zakladki)/(pulpit)/pytania.tsx', 'lib/pytania.ts', 'komponenty/wiersz-pytan.tsx'].map(plik)) {
      expect(zrodlo).not.toMatch(/[—–]|\bflo\b/i);
    }
  });
});

describe('dane przykładowe', () => {
  it('dwa pytania, a „Popraw” otwiera koszt, który jest na przykładowej liście', async () => {
    const { KOSZTY } = await import('../../mobile/src/dane-przykladowe');
    expect(PYTANIA_PRZYKLADOWE).toHaveLength(2);
    for (const p of PYTANIA_PRZYKLADOWE.filter((x) => x.rodzaj === 'expense.review')) {
      const koszt = KOSZTY.find((k) => k.id === p.kosztId);
      expect([p.kontrahent, p.kwotaGr, p.data]).toEqual([koszt?.dostawca, koszt?.brutto, koszt?.data]);
      expect(koszt?.zrodlo).toBe('zdjecie');
    }
  });
});
