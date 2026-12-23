import { describe, expect, it } from 'vitest';

import type { DaneKlienta, KosztKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { podwojonaMediana, wyjatki } from '@/lib/biuro/wyjatki';

import { blad, dane, id, koszt, ok, zapis } from './helpers/miesiac-klienta';

/** Z-029: wyjątki z powodem. */
const historia = (...kwotyGr: number[]) => kwotyGr.map((bruttoGr, i) => koszt(100 + i, { dataWystawienia: '2026-10-05', bruttoGr }));
/** Pięć kosztów z medianą 500,00 zł. */
const PIEC = historia(10_000, 50_000, 50_000, 60_000, 900_000);
const wynik = (miesiac: KosztKlienta[], h: KosztKlienta[] = PIEC, o: Partial<DaneKlienta> = {}) => wyjatki(dane({ koszty: ok({ miesiac, historia: h }), ...o }));

describe('wyjatki', () => {
  it('koszt opisany, od znanego dostawcy i o zwykłej kwocie nie jest wyjątkiem', () => {
    expect(wynik([koszt(1)])).toEqual({ otwarte: [], bledy: [] });
  });

  it('koszt do opisania', () => {
    expect(wynik([koszt(1, { opisany: false })]).otwarte).toEqual([
      {
        klucz: `koszt:${id(1)}:12300`, tytul: 'Koszt do opisania: Hurtownia Testowa',
        powod: 'Koszt 123,00 zł brutto z 10.11.2026 nie jest opisany.', link: `/expenses/${id(1)}`,
      },
    ]);
  });

  it('nowy dostawca: brak kosztu od tego NIP w historii', () => {
    const [w] = wynik([koszt(1, { nip: '1234567890' })]).otwarte;
    expect(w).toMatchObject({ tytul: 'Nowy dostawca: Hurtownia Testowa', powod: 'W 6 poprzednich miesiącach nie było kosztu od tego dostawcy (NIP 1234567890).' });
    expect(w!.klucz).not.toContain('1234567890');
    expect(wynik([koszt(1, { nip: null })]).otwarte).toEqual([]);
  });

  it.each([
    ['tuż pod trzykrotnością i równo z nią', 150_000, PIEC, false],
    ['grosz ponad trzykrotność', 150_001, PIEC, true],
    ['999,99 zł przy małej medianie', 99_999, historia(100, 100, 100, 100, 100), false],
    ['1 000,00 zł przy małej medianie', 100_000, historia(100, 100, 100, 100, 100), true],
    ['historia z 4 kosztów', 900_000, historia(100, 100, 100, 100), false],
    ['parzysta historia, mediana 400,00 zł i pół grosza: równo pod', 120_001, historia(1, 40_000, 40_000, 40_001, 40_001, 90_000), false],
    ['parzysta historia, mediana 400,00 zł i pół grosza: nad', 120_002, historia(1, 40_000, 40_000, 40_001, 40_001, 90_000), true],
  ])('kwota nietypowa: %s', (_opis, bruttoGr, h, nietypowa) => {
    expect(wynik([koszt(1, { bruttoGr })], h).otwarte).toHaveLength(nietypowa ? 1 : 0);
  });

  it('powód kwoty nietypowej ma kwotę, medianę i wielkość historii; waluta bez kursu nie jest porównywana', () => {
    expect(wynik([koszt(1, { bruttoGr: 150_001 })]).otwarte[0]).toMatchObject({
      tytul: 'Nietypowa kwota: Hurtownia Testowa',
      powod: 'Kwota 1 500,01 zł brutto to ponad 3 razy więcej niż typowy koszt firmy: mediana z 5 kosztów z 6 poprzednich miesięcy to 500,00 zł.',
    });
    expect(wynik([koszt(1, { bruttoGr: 900_000, waluta: 'EUR' })]).otwarte).toEqual([]);
    const zEuro = [...historia(100, 100, 100, 100), koszt(120, { waluta: 'EUR' })];
    expect(wynik([koszt(1, { bruttoGr: 900_000 })], zEuro).otwarte).toEqual([]);
  });

  it('kilka powodów przy jednym koszcie to jeden wyjątek', () => {
    const { otwarte } = wynik([koszt(1, { opisany: false, nip: '1234567890', bruttoGr: 200_000 })]);
    expect(otwarte).toHaveLength(1);
    expect(otwarte[0]!.tytul).toBe('Koszt do opisania, nowy dostawca, nietypowa kwota: Hurtownia Testowa');
    expect(otwarte[0]!.powod).toMatch(/nie jest opisany\. W 6 poprzednich .* Kwota 2 000,00 zł/);
  });

  it('koszt, o który pytamy klienta, nie jest do opisania, ale inne powody zostają', () => {
    const pytania = ok([{ id: id(50), kosztId: id(1), utworzono: '2026-12-01T10:00:00Z' }]);
    expect(wynik([koszt(1, { opisany: false })], PIEC, { pytania }).otwarte).toEqual([]);
    expect(wynik([koszt(1, { opisany: false, nip: '1234567890' })], PIEC, { pytania }).otwarte[0]!.tytul).toBe('Nowy dostawca: Hurtownia Testowa');
  });

  it('sprawdzony wyjątek znika i nie wraca, a zmiana kwoty daje nowy klucz', () => {
    const doOpisania = koszt(1, { opisany: false });
    const { klucz } = wynik([doOpisania]).otwarte[0]!;
    const sprawdzony = { zapis: ok(zapis({ sprawdzone_wyjatki: [klucz] })) };
    expect(wynik([doOpisania], PIEC, sprawdzony).otwarte).toEqual([]);
    expect(wynik([{ ...doOpisania }], [...PIEC].reverse(), sprawdzony).otwarte).toEqual([]);
    const zmieniony = wynik([{ ...doOpisania, bruttoGr: 12_301 }], PIEC, sprawdzony).otwarte;
    expect(zmieniony).toHaveLength(1);
    expect(zmieniony[0]!.klucz).not.toBe(klucz);
  });

  it.each(['koszty', 'pytania', 'zapis'] as const)('błąd części „%s” jest w wyniku, więc pusta lista nie wygląda na czystą', (czesc) => {
    expect(wyjatki(dane({ [czesc]: blad('Awaria.') })).bledy).toEqual(['Awaria.']);
  });
});

it('podwojona mediana: nieparzysta, parzysta, pusta', () => {
  expect([podwojonaMediana([5, 1, 3]), podwojonaMediana([4, 1, 3, 2]), podwojonaMediana([])]).toEqual([6, 5, null]);
});
