import type { SupabaseClient } from '@supabase/supabase-js';
import fc from 'fast-check';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BRAK_ODCZYTU_POCZATKU, BRAK_PRZY_ETACIE, BRAK_ZDROWOTNEJ_OD_DOCHODU, brakPrzychodu, kwotyKlienta, UWAGA_ZDROWOTNEJ, UWAGA_ZUS } from '@/lib/biuro/kwoty-miesiaca';
import { BRAK_PO_ZASILKU, kwotyDoZapisu, przeszkody, pytaniaDoBiura } from '@/lib/biuro/zatwierdzenie';
import { zbudujEwidencje, type FakturaEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir } from '@/lib/ksiegowosc/kpir';
import { brakujace, PARAMETRY, type ParametryRoku } from '@/lib/ksiegowosc/parametry';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czytajTenMiesiac } from '@/lib/ksiegowosc/ten-miesiac-dane';

import { dane as daneEkranu, ok, zeStanemPrzychodu } from './helpers/miesiac-klienta';
import { STOPA_FUNDUSZU_PRACY_PB, zeStopaFunduszuPracy } from './helpers/fundusz-pracy';

/**
 * Odbiór modułu działalności w zakresie miesiąca klienta biura (Z-023):
 * `czytajTenMiesiac` dla pracownika biura, z podpisanymi sekcjami składek
 * i zdrowotnej. Oczekiwane kwoty są wpisane na stałe z zatwierdzonych reguł
 * (R-0010, R-0011, R-0040, R-0042, R-0043, R-0046), nie z funkcji modułu.
 * Atrapy: baza i rola pracownika. Parametry są podstawione w `PARAMETRY`, więc `brakujace`, `parametryRoku`,
 * księgi z faktur, silnik i strażnik są prawdziwe.
 */

const m = vi.hoisted(() => ({
  profil: null as unknown,
  faktury: [] as unknown[],
  rozliczenia: [] as unknown[],
}));

vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({
  ...(await orig<typeof import('@/lib/biuro/widok-kwot')>()),
  widziKwotyBiura: async (_firma: string, osoba: string) => osoba === 'pracownik',
  firmaMaBiuro: async () => true,
}));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()),
  czytajWersjeProfilu: async () => [m.profil],
}));
const ksiega = (rok: number) => ({ rok, faktury: m.faktury as FakturaEwidencji[], wpisy: [], wersje: [m.profil as WersjaProfilu], kursy: new Map() });
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajEwidencje: async (_c: unknown, _t: string, rok: number) => ({ ok: true, ewidencja: zbudujEwidencje(ksiega(rok)) }),
}));
vi.mock('@/lib/ksiegowosc/kpir-dane', () => ({
  czytajKpir: async (_c: unknown, _t: string, rok: number) => ({ ok: true, kpir: zbudujKpir({ ...ksiega(rok), koszty: [] }) }),
}));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/vat-dane')>()),
  czytajVat: async () => ({ ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true }),
}));

const Z_PLIKU = { ...PARAMETRY };
const podstaw = (rok: number, p: ParametryRoku) => void ((PARAMETRY as Record<number, ParametryRoku>)[rok] = p);
/** Parametry z podpisem sekcji składek i zdrowotnej; `stopaFp: null` i `bezLiczby`: liczby brak, tak jak w pliku. */
function parametry({ stopaFp = STOPA_FUNDUSZU_PRACY_PB as number | null, bezLiczby = null as string | null, podpisZus = true } = {}) {
  for (const [rok, zPliku] of Object.entries(Z_PLIKU)) {
    const p = structuredClone(zeStopaFunduszuPracy(zPliku, stopaFp));
    p.zdrowotna.sprawdzila = { kto: 'test', data: '2026-12-01' };
    p.zus.sprawdzila = podpisZus ? p.zdrowotna.sprawdzila : null;
    // Kwot ryczałtu na 2027 r. tu nie ma, także gdy już będą w parametrach.
    if (p.rok === 2027) for (const k of ['ryczaltDo60Tys', 'ryczaltDo300Tys', 'ryczaltPonad300Tys'] as const) p.zdrowotna.liczby[k].wartosc = null;
    if (bezLiczby) (p.zus.liczby as Record<string, { wartosc: number | null }>)[bezLiczby].wartosc = null;
    podstaw(Number(rok), p);
  }
}
afterAll(() => {
  for (const [rok, p] of Object.entries(Z_PLIKU)) podstaw(Number(rok), p);
});

/** Baza z rozliczeniami z `m.rozliczenia`, domyślnie bez zapłaconych i zatwierdzonych; oznaczeń sprzedaży (Z-087) nie ma. */
const baza = {
  from: (tabela: string) => {
    const wiersze = tabela === 'tax_settlements' ? m.rozliczenia : [];
    const l: Record<string, unknown> = {};
    for (const metoda of ['select', 'eq', 'lte', 'or', 'order']) l[metoda] = () => l;
    l.range = async () => ({ data: wiersze, count: wiersze.length, error: null });
    return l;
  },
} as unknown as SupabaseClient;

const PELNE = { zusEtap: 'pelny', zusOd: null } as const;
const PREFERENCYJNE = { zusEtap: 'preferencyjny', zusOd: '2026-01-01' } as const;
const profil = (z: Partial<WersjaProfilu> = {}): WersjaProfilu => ({
  id: 'p1', validFrom: '2026-01-01', forma: 'ryczalt', stawkaDomyslna: 1200, ...PREFERENCYJNE, chorobowe: true, nrsZus: null, najem: false, ...z,
});
const faktura = (dzien: string, nettoGr: number): FakturaEwidencji => ({
  id: `f-${dzien}`, numer: `FV/${dzien}`, dataWystawienia: dzien, dataSprzedazy: dzien, rodzaj: 'zwykla', nettoGr, waluta: 'PLN', numerKsef: null, fp: false,
  kontrahent: { kraj: 'PL', identyfikator: '5252241585', nazwa: 'Klient', adres: 'ul. Prosta 1, 00-001 Warszawa' }, rozliczoneZaliczkiGr: 0, pozycje: null,
});

async function miesiac(ktory: string) {
  const dane = await czytajTenMiesiac(baza, 't1', ktory, { odbiorca: { biuro: 'pracownik' } });
  if (!dane.ok) throw new Error(dane.braki.join(' '));
  const lista = kwotyKlienta(zeStanemPrzychodu(dane));
  return {
    dane,
    skladki: dane.wynik.skladki,
    modul: dane.pozycje.find((p) => p.rodzaj === 'zus_spoleczne'),
    zus: lista.find((p) => p.rodzaj === 'zus_spoleczne'),
    zdrowotna: lista.find((p) => p.rodzaj === 'zdrowotna'),
    zdrowotnaSilnika: dane.pozycje.find((p) => p.rodzaj === 'zdrowotna'),
    reszta: lista.filter((p) => p.rodzaj !== 'zdrowotna'),
  };
}

/** Lista z tests/filtr/niezmienniki/braki.test.ts (NZ-TRESC-04). */
const TRYB_ROZKAZUJACY =
  /(?<![\p{L}])(?:zapłać\p{L}*|musisz|musicie|powinieneś|powinnaś|powinniście|należy|zalecamy|radzimy|wybierz\p{L}*|opłaca się|lepiej|najkorzystniej\p{L}*|oszczędzisz|zaoszczędzisz|uzupełnij|sprawdź|dodaj|wpisz|zmień|kliknij|przejdź|otwórz|zostaw|wyłącz|włącz|przygotuj|napisz|zapisz|skontaktuj|pamiętaj|ustaw|podaj|złóż|prześlij|wyślij|popraw|zaznacz)(?![\p{L}])/iu;
const FUNDUSZ = 'składka na Fundusz Pracy czeka na potwierdzenie';
const LISTOPAD = '2026-11';
const TERMIN = '2026-12-21';

beforeEach(() => {
  parametry();
  m.rozliczenia = [];
  m.profil = profil();
  m.faktury = [faktura('2026-11-10', 1_000_000)];
});

describe('składki społeczne za listopad 2026', () => {
  it.each([
    ['pełne z chorobowym (R-0011)', { ...PELNE, chorobowe: true }, 178_829],
    ['preferencyjne bez chorobowego (R-0046)', { ...PREFERENCYJNE, chorobowe: false }, 42_086],
    ['pełne bez chorobowego (R-0010)', { ...PELNE, chorobowe: false }, 164_982],
  ])('%s, bez Funduszu Pracy', async (_nazwa, ustawienia, kwotaGr) => {
    m.profil = profil(ustawienia);
    const w = await miesiac(LISTOPAD);
    expect(w.skladki?.razemGr).toBe(kwotaGr);
    expect(w.modul).toMatchObject({ ok: true, spoleczneBezFpGr: kwotaGr });
  });

  it('pełne z Funduszem Pracy: biuro widzi „brak” z powodem, preferencyjne mają kwotę i termin', async () => {
    m.profil = profil(PELNE);
    const pelne = await miesiac(LISTOPAD);
    expect(pelne.skladki?.funduszPracyGr).toBeGreaterThan(0);
    expect(pelne.zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: expect.stringContaining(FUNDUSZ) });
    m.profil = profil({ chorobowe: false });
    expect((await miesiac(LISTOPAD)).zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 42_086, termin: TERMIN, uwaga: UWAGA_ZUS });
  });
});

describe('parametry bez samej stopy Funduszu Pracy', () => {
  it.each([[true, 45_618, '92ed3f8f517d7b3913349c428a426bf217b6536d5c99a8f1e33f043ef821a0e6'], [false, 42_086, '4d501e00882a94b749ec97b768016bf83ad3fdf8c89023f352214d151566c405']])('preferencyjne (chorobowe: %s): ta sama kwota i ten sam skrót', async (chorobowe, kwotaGr, skrot) => {
    m.profil = profil({ chorobowe });
    // Skróty policzone kodem sprzed zmiany: zatwierdzona pozycja nie dostaje nowej wersji.
    const pelneParametry = (await miesiac(LISTOPAD)).modul;
    parametry({ stopaFp: null });
    expect(brakujace(2026, ['zus'])).toMatchObject([{ powod: 'brak_liczby', liczby: ['stopaFunduszPracy'] }]);
    const w = await miesiac(LISTOPAD);
    expect(pelneParametry).toMatchObject({ kwotaGr, wejsciaHash: skrot });
    expect(w.modul).toMatchObject({ ok: true, kwotaGr, wejsciaHash: skrot });
    expect(w.modul).toEqual(pelneParametry);
    expect(w.zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr, termin: TERMIN, uwaga: UWAGA_ZUS });
  });

  it('ulga na start: 0,00 zł to kwota', async () => {
    parametry({ stopaFp: null });
    expect(brakujace(2026, ['zus'])).toMatchObject([{ powod: 'brak_liczby', liczby: ['stopaFunduszPracy'] }]);
    m.profil = profil({ zusEtap: 'ulga_na_start', zusOd: '2026-09-01' });
    expect((await miesiac(LISTOPAD)).zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 0, termin: TERMIN });
  });

  it('pełne: „brak” z tym samym powodem w module i u klienta biura', async () => {
    m.profil = profil(PELNE);
    const zeStopa = (await miesiac(LISTOPAD)).zus;
    parametry({ stopaFp: null });
    expect(brakujace(2026, ['zus'])).toMatchObject([{ powod: 'brak_liczby', liczby: ['stopaFunduszPracy'] }]);
    const w = await miesiac(LISTOPAD);
    expect(w.zus).toEqual(zeStopa);
    expect(w.modul).toMatchObject({ ok: false, brak: expect.stringContaining(FUNDUSZ) });
    expect(w.zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: w.modul && !w.modul.ok ? w.modul.brak : '' });
    expect(w.zdrowotna).toMatchObject({ stan: 'kwota' });
  });

  it.each(['stopaEmerytalna', 'stopaRentowa', 'stopaChorobowa', 'stopaWypadkowaOdKwietnia'])('brak innej stopy (%s) zatrzymuje składki jak dotąd', async (klucz) => {
    for (const stopa of [STOPA_FUNDUSZU_PRACY_PB, null]) {
      for (const etap of [PELNE, PREFERENCYJNE]) {
        parametry({ stopaFp: stopa, bezLiczby: klucz });
        m.profil = profil(etap);
        expect((await miesiac(LISTOPAD)).zus).toMatchObject({ stan: 'brak', powod: expect.stringContaining('Brak części parametrów ZUS') });
      }
    }
  });
});

describe('składka zdrowotna', () => {
  it.each([
    ['tuż pod 60 000 zł', 5_999_999, 49_835],
    ['60 000 zł', 6_000_000, 49_835],
    ['tuż nad 60 000 zł', 6_000_001, 83_058],
    ['tuż pod 300 000 zł', 29_999_999, 83_058],
    ['300 000 zł', 30_000_000, 83_058],
    ['tuż nad 300 000 zł', 30_000_001, 149_504],
  ])('ryczałt, przychód od początku roku %s (R-0040)', async (_nazwa, przychodGr, kwotaGr) => {
    // Połowa roku wcześniej: próg liczy się narastająco, nie z samego listopada.
    m.faktury = [faktura('2026-03-10', 5_000_000), faktura('2026-11-10', przychodGr - 5_000_000)];
    expect((await miesiac(LISTOPAD)).zdrowotnaSilnika).toMatchObject({ ok: true, kwotaGr, termin: { faktyczny: TERMIN } });
  });

  it('ryczałt bez kwot na 2027 r.: styczeń 2027 to „brak” z powodem, grudzień 2026 ma 498,35 zł', async () => {
    m.faktury = [faktura('2026-12-10', 1_000_000), faktura('2027-01-11', 1_000_000)];
    expect((await miesiac('2026-12')).zdrowotna).toMatchObject({ stan: 'kwota', kwotaGr: 49_835 });
    expect((await miesiac('2027-01')).zdrowotna).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: expect.stringContaining('nie są jeszcze ogłoszone') });
  });

  it.each([
    ['skala za styczeń 2027 r., dochód z grudnia 10 000,00 zł (R-0042)', 'skala', '2027-01', '2026-12-10', 1_000_000, 90_000, '2027-02-22'],
    ['skala za styczeń 2027 r., dochód z grudnia 500,00 zł', 'skala', '2027-01', '2026-12-10', 50_000, 43_254, '2027-02-22'],
    ['liniowy za luty 2027 r., dochód ze stycznia 300,00 zł (R-0043)', 'liniowy', '2027-02', '2027-01-11', 30_000, 44_550, '2027-03-22'],
    ['skala, minimum za listopad 2026 r.', 'skala', LISTOPAD, '2026-10-12', 30_000, 43_254, TERMIN],
    ['liniowy, minimum za listopad 2026 r.', 'liniowy', LISTOPAD, '2026-10-12', 30_000, 43_254, TERMIN],
  ] as const)('%s', async (_nazwa, forma, ktory, dzien, dochodGr, kwotaGr, termin) => {
    m.profil = profil({ forma, stawkaDomyslna: null });
    m.faktury = [faktura(dzien, dochodGr)];
    const w = await miesiac(ktory);
    expect(w.zdrowotnaSilnika).toMatchObject({ ok: true, kwotaGr, termin: { faktyczny: termin } });
    // Z-102: klient biura ma „brak” także przy składce najniższej.
    expect(w.zdrowotna).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: BRAK_ZDROWOTNEJ_OD_DOCHODU });
  });
});

/**
 * Z-102: w firmie prowadzonej przez biuro program nie zna wszystkich zapłaconych składek społecznych ani kosztów z księgi biura.
 * Kwoty wpisane z reguł: pełne składki z chorobowym to 1 788,29 zł miesięcznie (R-0011), progi 60 000 i 300 000 zł (R-0041-v1),
 * składka przy ryczałcie 498,35, 830,58 i 1 495,04 zł (R-0040-v1), skala 9 % i liniowy 4,9 % dochodu (R-0042-v2).
 */
describe('Z-102: składka zdrowotna klienta biura', () => {
  const PELNE_SKLADKI_GR = 178_829;
  const zPrzychodem = async (ktory: string, przychodGr: number) => {
    m.faktury = [faktura(`${ktory.slice(0, 4)}-01-10`, przychodGr)];
    return (await miesiac(ktory)).zdrowotna;
  };
  const zKwota = (kwotaGr: number) => expect.objectContaining({ stan: 'kwota', kwotaGr, uwaga: UWAGA_ZDROWOTNEJ });
  /** Bez pola `uwaga`: `toEqual` porównuje wszystkie pola. */
  const zProgiem = (progZl: string) => ({ rodzaj: 'zdrowotna', stan: 'brak', powod: expect.stringContaining(`ponad próg ${progZl}`) });
  const PROG_60 = '60 000,00 zł';
  const PROG_300 = '300 000,00 zł';

  it.each([
    ['skala', 1_000_000, 90_000],
    ['liniowy', 1_000_000, 49_000],
    ['skala', -100_000, 43_254],
    ['liniowy', -100_000, 43_254],
  ] as const)('%s, dochód %s gr: silnik ma kwotę %s gr, a klient biura „brak” z powodem', async (forma, dochodGr, kwotaGr) => {
    m.profil = profil({ forma, stawkaDomyslna: null });
    m.faktury = [faktura('2026-10-12', dochodGr)];
    const w = await miesiac(LISTOPAD);
    expect(w.zdrowotnaSilnika).toMatchObject({ ok: true, kwotaGr });
    expect(w.zdrowotna).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: BRAK_ZDROWOTNEJ_OD_DOCHODU });
  });

  it.each([
    [6_000_000, zKwota(49_835)],
    [6_500_000, zProgiem(PROG_60)],
    [8_000_000, zKwota(83_058)],
  ])('ryczałt, sierpień 2026 r., przychód od stycznia %s gr', async (przychodGr, oczekiwane) => {
    expect(await zPrzychodem('2026-08', przychodGr)).toEqual(oczekiwane);
  });

  it.each([['2026-01', 1], ['2026-12', 12]] as const)('granice progów w miesiącu %s', async (ktory, miesiecy) => {
    const pomniejszenie = PELNE_SKLADKI_GR * miesiecy;
    for (const [progGr, prog, nizsza, wyzsza] of [[6_000_000, PROG_60, 49_835, 83_058], [30_000_000, PROG_300, 83_058, 149_504]] as const) {
      expect(await zPrzychodem(ktory, progGr)).toEqual(zKwota(nizsza));
      expect(await zPrzychodem(ktory, progGr + 1)).toEqual(zProgiem(prog));
      expect(await zPrzychodem(ktory, progGr + pomniejszenie)).toEqual(zProgiem(prog));
      expect(await zPrzychodem(ktory, progGr + pomniejszenie + 1)).toEqual(zKwota(wyzsza));
    }
  });

  it('niezmiennik: kwota jest dokładnie wtedy, gdy żadne pomniejszenie do pełnych składek od stycznia jej nie zmienia', async () => {
    // Wzór z reguł, niezależny od kodu; skrajne pomniejszenia wystarczą, bo składka rośnie z przychodem.
    const skladka = (przychodGr: number) => (przychodGr <= 6_000_000 ? 49_835 : przychodGr <= 30_000_000 ? 83_058 : 149_504);
    const widziane = new Set<string>();
    const przychod = fc.oneof(fc.integer({ min: 1, max: 40_000_000 }), fc.integer({ min: 5_900_000, max: 8_300_000 }), fc.integer({ min: 29_900_000, max: 32_300_000 }));
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 12 }), przychod, async (nr, przychodGr) => {
        const kwotaGr = skladka(przychodGr);
        const pewna = kwotaGr === skladka(przychodGr - PELNE_SKLADKI_GR * nr);
        const wynik = await zPrzychodem(`2026-${String(nr).padStart(2, '0')}`, przychodGr);
        widziane.add(`${pewna} ${kwotaGr}`);
        expect(wynik).toEqual(pewna ? zKwota(kwotaGr) : zProgiem(kwotaGr === 83_058 ? PROG_60 : PROG_300));
      }),
      { numRuns: 300, seed: 102 },
    );
    // Losowanie trafiło w każdą kwotę i w „brak” przy obu progach.
    expect([...widziane].sort()).toEqual(['false 149504', 'false 83058', 'true 149504', 'true 49835', 'true 83058']);
  });

  it('zapłata zapisana w module obniża przychód, z którego wychodzi próg', async () => {
    const zaplaconeGr = 42_086;
    m.rozliczenia = [{
      id: 'r1', okres: '2026-01-01', rodzaj: 'zus_spoleczne', wersja: 1, kwota_gr: zaplaconeGr, termin: '2026-02-20', status: 'zaplacone', wejscia_hash: 'x',
      zatwierdzone_o: '2026-02-16T10:00:00Z', zaplacone_o: '2026-02-16', spoleczne_bez_fp: zaplaconeGr,
    }];
    expect(await zPrzychodem('2026-08', 6_000_000 + zaplaconeGr)).toEqual(zKwota(49_835));
    expect(await zPrzychodem('2026-08', 6_000_000 + zaplaconeGr + 1)).toEqual(zProgiem(PROG_60));
    m.rozliczenia = [];
    expect(await zPrzychodem('2026-08', 6_000_000 + zaplaconeGr)).toEqual(zProgiem(PROG_60));
  });

  it.each(['prognozowanePrzecietneWynagrodzenie', 'podstawaPelnaProc', 'stopaEmerytalna', 'stopaRentowa', 'stopaChorobowa', 'stopaWypadkowaOdKwietnia'])(
    'bez podstawy pełnych składek w parametrach roku (%s) kwota jest tylko do 60 000 zł',
    async (klucz) => {
      parametry({ bezLiczby: klucz });
      expect(await zPrzychodem('2026-08', 6_000_000)).toEqual(zKwota(49_835));
      expect(await zPrzychodem('2026-08', 6_000_001)).toEqual(zProgiem(PROG_60));
      expect(await zPrzychodem('2026-08', 20_000_000)).toEqual(zProgiem(PROG_60));
      expect(await zPrzychodem('2026-08', 90_000_000)).toEqual(zProgiem(PROG_300));
    },
  );

  it.each([
    ['stopaWypadkowaOdKwietnia', '2026-03', zKwota(83_058)],
    ['stopaWypadkowaOdKwietnia', '2026-04', zProgiem(PROG_60)],
    ['stopaWypadkowaDoMarca', '2026-08', zProgiem(PROG_60)],
  ])('stopa wypadkowa zmienia się w kwietniu: bez %s, miesiąc %s, przychód 80 000 zł', async (klucz, ktory, oczekiwane) => {
    parametry({ bezLiczby: klucz });
    expect(await zPrzychodem(ktory, 8_000_000)).toEqual(oczekiwane);
  });

  it('bez podpisu sekcji ZUS kwota jest tylko do 60 000 zł, jak bez podstawy składek (D7)', async () => {
    parametry({ podpisZus: false });
    expect(await zPrzychodem('2026-08', 6_000_000)).toEqual(zKwota(49_835));
    expect(await zPrzychodem('2026-08', 6_000_001)).toEqual(zProgiem(PROG_60));
    // Z podpisem to 830,58 zł: przychód jest nad progiem także po odjęciu pełnych składek.
    expect(await zPrzychodem('2026-08', 8_000_000)).toEqual(zProgiem(PROG_60));
    expect(await zPrzychodem('2026-08', 90_000_000)).toEqual(zProgiem(PROG_300));
  });

  it('stopy Funduszu Pracy nie potrzeba: nie obniża przychodu', async () => {
    parametry({ stopaFp: null });
    expect(await zPrzychodem('2026-08', 8_000_000)).toEqual(zKwota(83_058));
  });

  it('„brak” zdrowotnej nie zmienia składek społecznych, podatku ani VAT', async () => {
    const lista = [
      { rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 45_618, termin: TERMIN, uwaga: UWAGA_ZUS },
      { rodzaj: 'podatek_dochodowy', stan: 'liczy_program', tekst: 'liczy Twój program' },
      { rodzaj: 'vat', stan: 'liczy_program', tekst: 'liczy Twój program' },
    ];
    m.faktury = [faktura('2026-01-10', 6_500_000)];
    for (const forma of ['ryczalt', 'skala', 'liniowy'] as const) {
      m.profil = profil({ forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null });
      const w = await miesiac(LISTOPAD);
      expect(w.zdrowotna).toMatchObject({ stan: 'brak' });
      expect(w.reszta).toEqual(lista);
    }
  });

  it('uwaga przy kwocie mówi o przychodzie spoza FaktWay i z poprzedniego roku i o składkach wyższych niż pełne za klienta', async () => {
    // Osoba współpracująca na pełnych składkach: 80 000 zł minus 2 × 14 306,32 zł to już pierwszy próg, a program o niej nie wie.
    expect(8_000_000 - 2 * 8 * PELNE_SKLADKI_GR).toBeLessThan(6_000_000);
    const pozycja = await zPrzychodem('2026-08', 8_000_000);
    if (pozycja?.stan !== 'kwota') throw new Error('oczekiwana kwota');
    for (const slowa of [/tylko przychód zapisany w FaktWay/, /sprzed założenia konta/, /drugiej działalności/, /zakończona/, /przychód z poprzedniego roku/, /najwyżej pełne składki społeczne za siebie/, /osoby współpracujące/, /zaległe/, /zapłacone z góry/, /zagraniczne/, /wyższej podstawy/]) {
      expect(pozycja.uwaga).toMatch(slowa);
    }
  });

  it('powody spełniają NZ-TRESC-04 i mówią, gdzie jest kwota', async () => {
    const zRyczaltu = await zPrzychodem('2026-08', 6_500_000);
    if (zRyczaltu?.stan !== 'brak') throw new Error('oczekiwany brak');
    expect(zRyczaltu.powod).toContain('65 000,00 zł');
    expect(BRAK_ZDROWOTNEJ_OD_DOCHODU).toMatch(/składek społecznych.*księdze biura/);
    const nieznany = brakPrzychodu({ stan: 'niepewny', rok: '2026', odMiesiaca: '2026-12', klucz: 'k' });
    for (const powod of [zRyczaltu.powod, BRAK_ZDROWOTNEJ_OD_DOCHODU, nieznany, BRAK_ODCZYTU_POCZATKU]) {
      // Reguły z tests/filtr/niezmienniki/braki.test.ts: nazwa braku w pierwszym zdaniu, skutek dla tej składki, bez trybu rozkazującego.
      expect(powod.split(/\.\s+(?=[\p{Lu}„])/u)[0]).toMatch(/kwot[ay]|próg/iu);
      expect(powod).toMatch(/składki zdrowotnej nie pokazujemy/iu);
      expect(powod).toMatch(/ma program biura/);
      expect(powod).not.toMatch(/[—–]/);
      expect(powod).not.toMatch(TRYB_ROZKAZUJACY);
    }
  });
});

/**
 * Zwolnienia ze składki zdrowotnej (art. 82 ust. 8-9b ustawy o świadczeniach opieki zdrowotnej, t.j. Dz.U. 2025 poz. 1461).
 * Ust. 9b: „Składka na ubezpieczenie zdrowotne nie jest opłacana przez osobę, o której mowa w art. 66 ust. 1 pkt 1 lit. a, której
 * miesięczna podstawa wymiaru składek na ubezpieczenia społeczne z tego tytułu jest nie wyższa niż minimalne wynagrodzenie
 * obowiązujące w dniu 1 stycznia danego roku (…), w przypadku gdy osoba ta: 1) uzyskuje dodatkowe przychody z tego tytułu
 * w wysokości nie wyższej niż 50 % minimalnego wynagrodzenia obowiązującego w dniu 1 stycznia danego roku oraz 2) opłaca od tych
 * przychodów podatek dochodowy w formie ryczałtu”. Płaca minimalna na 2026 r.: 4 806 zł (Dz.U. 2025 poz. 1242), połowa to 2 403 zł.
 */
describe('zwolnienie ze składki zdrowotnej przy etacie obok i małym ryczałcie', () => {
  const POLOWA_GR = 240_300;
  const ETAT = { zusEtap: 'etat_obok', zusOd: null } as const;
  const ZWOLNIENIE = { rodzaj: 'zdrowotna', stan: 'brak', powod: expect.stringContaining('tej składki może nie być') };
  const KWOTA = expect.objectContaining({ stan: 'kwota', kwotaGr: 49_835, uwaga: UWAGA_ZDROWOTNEJ });
  /** Sam październik 2026 r.; wcześniejsze miesiące mają 30 000 zł, więc liczy się przychód miesiąca, a nie roku. */
  const pazdziernik = async (przychodGr: number, z: Partial<WersjaProfilu> = ETAT) => {
    m.profil = profil(z);
    m.faktury = [faktura('2026-03-10', 3_000_000), ...(przychodGr === 0 ? [] : [faktura('2026-10-12', przychodGr)])];
    return miesiac('2026-10');
  };

  it.each([
    ['korekta większa niż przychód', -50_000, ZWOLNIENIE],
    ['bez przychodu', 0, ZWOLNIENIE],
    ['2 000 zł', 200_000, ZWOLNIENIE],
    ['równo połowa płacy minimalnej', POLOWA_GR, ZWOLNIENIE],
    ['grosz powyżej połowy', POLOWA_GR + 1, KWOTA],
    ['10 000 zł', 1_000_000, KWOTA],
  ])('etat obok, %s', async (_opis, przychodGr, oczekiwane) => {
    const w = await pazdziernik(przychodGr);
    expect(w.zdrowotnaSilnika).toMatchObject({ ok: true, kwotaGr: 49_835 });
    expect(w.zdrowotna).toEqual(oczekiwane);
    // Pensji nie znamy, więc biuro nie dostaje zera z modułu (Z-150); zdrowotnej to nie rusza.
    expect(w.modul).toMatchObject({ ok: true, kwotaGr: 0 });
    expect(w.zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: BRAK_PRZY_ETACIE });
  });

  it.each([
    ['ulga na start', { zusEtap: 'ulga_na_start', zusOd: '2026-06-01' }],
    ['preferencyjne', PREFERENCYJNE],
    ['mały ZUS plus', { zusEtap: 'maly_zus_plus', zusOd: '2026-01-01' }],
    ['pełne', PELNE],
  ] as const)('ten sam mały przychód na etapie „%s” ma kwotę z uwagą, że przy etacie z niską pensją składki może nie być', async (_opis, z) => {
    expect((await pazdziernik(200_000, z)).zdrowotna).toEqual(KWOTA);
  });

  it.each([
    ['sekcja ZUS bez podpisu (D7)', { podpisZus: false }],
    ['brak płacy minimalnej', { bezLiczby: 'placaMinimalna' }],
  ])('%s: połowy płacy minimalnej nie znamy, więc przy etacie obok brak przy każdym przychodzie, a inne etapy bez zmian', async (_opis, zmiana) => {
    parametry(zmiana);
    expect((await pazdziernik(1_000_000)).zdrowotna).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: expect.stringContaining('płaca minimalna na ten rok czeka u nas na potwierdzenie') });
    expect((await pazdziernik(1_000_000, PELNE)).zdrowotna).toEqual(KWOTA);
  });

  it('uwaga przy kwocie wymienia pozostałe zwolnienia, a powody spełniają NZ-TRESC-04', async () => {
    for (const slowa of [/emerytur/, /rent/, /niepełnosprawności/, /zasiłek macierzyński/, /część etatu/, /tej składki może nie być/]) expect(UWAGA_ZDROWOTNEJ).toMatch(slowa);
    const powody: string[] = [];
    for (const przychodGr of [200_000, 1_000_000]) {
      parametry({ podpisZus: przychodGr === 200_000 });
      const { zdrowotna } = await pazdziernik(przychodGr);
      if (zdrowotna?.stan !== 'brak') throw new Error('oczekiwany brak');
      powody.push(zdrowotna.powod);
    }
    expect(powody[0]).toContain('2 000,00 zł');
    expect(powody[0]).toContain('połowa płacy minimalnej (2 403,00 zł). Trzeba to sprawdzić u klienta.');
    for (const tekst of [...powody, UWAGA_ZDROWOTNEJ]) {
      expect(tekst).not.toMatch(/[—–]/);
      expect(tekst).not.toMatch(TRYB_ROZKAZUJACY);
    }
    for (const powod of powody) {
      expect(powod.split(/\.\s+(?=[\p{Lu}„])/u)[0]).toMatch(/kwot[ay]/iu);
      expect(powod).toMatch(/składki zdrowotnej nie pokazujemy/iu);
    }
  });
});

/**
 * Czego program nie wie o składkach ZUS (ustawa o systemie ubezpieczeń społecznych, t.j. Dz.U. 2026 poz. 1474): podstawę deklaruje
 * klient, a 60 i 30 % to tylko jej dolna granica (art. 18 ust. 8 i art. 18a ust. 1: „zadeklarowana kwota, nieniższa jednak niż”).
 * Za część miesiąca najniższą podstawę zmniejsza się proporcjonalnie: ust. 9, a przy chorobie z prawem do zasiłku ust. 10.
 * Wakacje składkowe: art. 17a. Emeryt podlega „dobrowolnie”: art. 9 ust. 5. Etat z podstawą niższą od płacy minimalnej:
 * „podlegają również obowiązkowo ubezpieczeniom emerytalnemu i rentowym z innych tytułów”: art. 9 ust. 1a.
 */
describe('uwaga przy kwocie składek ZUS', () => {
  it('kwota od najniższej podstawy ma uwagę, co może ją zmienić, także do zera', async () => {
    expect((await miesiac(LISTOPAD)).zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 45_618, termin: TERMIN, uwaga: UWAGA_ZUS });
    for (const slowa of [/najniższej podstawy/, /wyższą/, /zasiłk/, /wakacji składkowych/, /emeryturę lub rentę/, /zawieszona albo zakończona/, /do zera/]) expect(UWAGA_ZUS).toMatch(slowa);
    for (const tekst of [UWAGA_ZUS, BRAK_PRZY_ETACIE, BRAK_PO_ZASILKU]) {
      expect(tekst).not.toMatch(/[—–]/);
      expect(tekst).not.toMatch(TRYB_ROZKAZUJACY);
    }
  });

  it('ulga na start: zero bez uwagi, a etat obok: „brak”, bo pensji nie znamy (Z-150)', async () => {
    const zero = { rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 0, termin: TERMIN };
    m.profil = profil({ zusEtap: 'ulga_na_start', zusOd: '2026-08-01' });
    expect((await miesiac(LISTOPAD)).zus).toEqual(zero);
    m.profil = profil({ zusEtap: 'etat_obok', zusOd: null });
    expect((await miesiac(LISTOPAD)).zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: BRAK_PRZY_ETACIE });
    expect(BRAK_PRZY_ETACIE).toMatch(/części etatu/);
  });

  // 00271 przyjmuje tylko obie składki, więc klient, który płaci samą zdrowotną, musi mieć składki społeczne równe zero, a nie ich brak.
  // Przy etacie obok zero wpisuje biuro (Z-150).
  it.each<[string, Partial<WersjaProfilu>, number | null]>([
    ['ulga na start', { zusEtap: 'ulga_na_start', zusOd: '2026-08-01' }, null],
    ['etat obok (zbieg tytułów)', { zusEtap: 'etat_obok', zusOd: null }, 0],
  ])('%s: do bazy idą obie składki, społeczne jako 0,00 zł z terminem, i nic nie blokuje zatwierdzenia', async (_opis, ustawienia, wpisanaGr) => {
    m.profil = profil(ustawienia);
    const { dane } = await miesiac(LISTOPAD);
    const kwotyBiura = wpisanaGr === null ? [] : [{ rodzaj: 'zus_spoleczne' as const, kwotaGr: wpisanaGr, kto: 'Osoba Testowa', kiedy: '2026-12-05T10:00:00Z' }];
    const ekran = daneEkranu({ wyliczenie: ok(zeStanemPrzychodu(dane)), kwotyBiura: ok(kwotyBiura) });
    expect(kwotyDoZapisu(ekran)).toMatchObject([
      { rodzaj: 'zus_spoleczne', kwota_gr: 0, termin: TERMIN },
      // Przychód 10 000 zł, więc najniższy próg.
      { rodzaj: 'zdrowotna', kwota_gr: 49_835, termin: TERMIN },
    ]);
    expect(przeszkody(ekran, new Date('2026-12-10T12:00:00Z'))).toEqual([]);
  });

  // Składki społeczne wpływają na zdrowotną, więc kwota ZUS z programu biura nie może iść razem ze zdrowotną policzoną od innych.
  describe.each([0, 42_086, 178_829, 500_000])('ZUS wpisany przez biuro (%i gr) a zdrowotna z programu', (kwotaGr) => {
    const zZus = async (ustawienia: Partial<WersjaProfilu>, przychodGr: number) => {
      m.profil = profil(ustawienia);
      m.faktury = [faktura('2026-11-10', przychodGr)];
      const { dane } = await miesiac(LISTOPAD);
      return daneEkranu({ wyliczenie: ok(zeStanemPrzychodu(dane)), kwotyBiura: ok([{ rodzaj: 'zus_spoleczne', kwotaGr, kto: 'Osoba Testowa', kiedy: '2026-12-05T10:00:00Z' }]) });
    };
    const NA_10_GRUDNIA = new Date('2026-12-10T12:00:00Z');

    it.each<[string, Partial<WersjaProfilu>, number]>([
      ['skala', { forma: 'skala', stawkaDomyslna: null }, 1_000_000],
      ['podatek liniowy', { forma: 'liniowy', stawkaDomyslna: null }, 1_000_000],
      ['ryczałt, próg zależy od składek', {}, 6_500_000],
    ])('%s: „brak” zdrowotnej dalej blokuje', async (_opis, ustawienia, przychodGr) => {
      const ekran = await zZus(ustawienia, przychodGr);
      expect(kwotyDoZapisu(ekran).map((k) => k.rodzaj)).toEqual(['zus_spoleczne']);
      expect(przeszkody(ekran, NA_10_GRUDNIA)).toEqual([expect.stringContaining('Składka zdrowotna: brak kwoty.')]);
    });

    it('ryczałt z dala od progu: kwota jest ta sama przy każdych składkach do pełnych, a o wyższe pyta biuro', async () => {
      const ekran = await zZus({}, 1_000_000);
      expect(kwotyDoZapisu(ekran)).toMatchObject([{ kwota_gr: kwotaGr, zrodlo: 'biuro' }, { kwota_gr: 49_835, zrodlo: 'program' }]);
      expect(pytaniaDoBiura(ekran).map((p) => p.id)).toEqual(['sprzedaz_albo_zawieszenie', 'wyzsze_skladki']);
    });
  });

  it('„brak” nie ma uwagi', async () => {
    m.profil = profil(PELNE);
    expect((await miesiac(LISTOPAD)).zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: expect.stringContaining(FUNDUSZ) });
  });
});
