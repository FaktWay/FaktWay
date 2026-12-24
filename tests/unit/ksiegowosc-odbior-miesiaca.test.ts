import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { kwotyKlienta, UWAGA_ZDROWOTNEJ } from '@/lib/biuro/kwoty-miesiaca';
import { zbudujEwidencje, type FakturaEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir } from '@/lib/ksiegowosc/kpir';
import { brakujace, PARAMETRY, type ParametryRoku } from '@/lib/ksiegowosc/parametry';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czytajTenMiesiac } from '@/lib/ksiegowosc/ten-miesiac-dane';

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
function parametry({ stopaFp = STOPA_FUNDUSZU_PRACY_PB as number | null, bezLiczby = null as string | null } = {}) {
  for (const [rok, zPliku] of Object.entries(Z_PLIKU)) {
    const p = structuredClone(zeStopaFunduszuPracy(zPliku, stopaFp));
    p.zus.sprawdzila = p.zdrowotna.sprawdzila = { kto: 'test', data: '2026-12-01' };
    // Kwot ryczałtu na 2027 r. tu nie ma, także gdy już będą w parametrach.
    if (p.rok === 2027) for (const k of ['ryczaltDo60Tys', 'ryczaltDo300Tys', 'ryczaltPonad300Tys'] as const) p.zdrowotna.liczby[k].wartosc = null;
    if (bezLiczby) (p.zus.liczby as Record<string, { wartosc: number | null }>)[bezLiczby].wartosc = null;
    podstaw(Number(rok), p);
  }
}
afterAll(() => {
  for (const [rok, p] of Object.entries(Z_PLIKU)) podstaw(Number(rok), p);
});

/** Baza bez zapłaconych i zatwierdzonych rozliczeń. */
const baza = (() => {
  const l: Record<string, unknown> = {};
  for (const metoda of ['select', 'eq', 'lte', 'or', 'order']) l[metoda] = () => l;
  l.range = async () => ({ data: [], count: 0, error: null });
  return { from: () => l } as unknown as SupabaseClient;
})();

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
  const lista = kwotyKlienta(dane);
  return {
    dane,
    skladki: dane.wynik.skladki,
    modul: dane.pozycje.find((p) => p.rodzaj === 'zus_spoleczne'),
    zus: lista.find((p) => p.rodzaj === 'zus_spoleczne'),
    zdrowotna: lista.find((p) => p.rodzaj === 'zdrowotna'),
  };
}

const FUNDUSZ = 'składka na Fundusz Pracy czeka na potwierdzenie';
const LISTOPAD = '2026-11';
const TERMIN = '2026-12-21';

beforeEach(() => {
  parametry();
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
    expect((await miesiac(LISTOPAD)).zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 42_086, termin: TERMIN });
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
    expect(w.zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr, termin: TERMIN });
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
    expect((await miesiac(LISTOPAD)).zdrowotna).toEqual({ rodzaj: 'zdrowotna', stan: 'kwota', kwotaGr, termin: TERMIN, uwaga: UWAGA_ZDROWOTNEJ });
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
    expect((await miesiac(ktory)).zdrowotna).toEqual({ rodzaj: 'zdrowotna', stan: 'kwota', kwotaGr, termin, uwaga: UWAGA_ZDROWOTNEJ });
  });
});
