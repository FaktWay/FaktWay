import { liczba } from '@/lib/ksiegowosc/parametry/liczba';
import { PARAMETRY_PLAC, type ParametryPlac } from '@/lib/kadry/place/parametry';
import type { WejsciePlacy } from '@/lib/kadry/place/typy';

const PODPIS = { kto: 'Księgowa Testowa', data: '2026-11-29' };

/** Kwota wolna jest w rejestrze produkcyjnym pusta (wpisuje ją księgowa); w testach wartość umowna. */
export const KWOTA_WOLNA_TESTOWA_GR = 350_000;

export function podpiszPlace(p: ParametryPlac, kwotaWolnaGr: number | null = KWOTA_WOLNA_TESTOWA_GR): ParametryPlac {
  return {
    ...p,
    placa: { ...p.placa, sprawdzila: PODPIS },
    skladki: { ...p.skladki, sprawdzila: PODPIS },
    podatek: { ...p.podatek, sprawdzila: PODPIS },
    potracenia: {
      liczby: {
        ...p.potracenia.liczby,
        ...(kwotaWolnaGr === null ? {} : { kwotaWolna: liczba(kwotaWolnaGr, 'gr', 'wartość testowa', 'wysoka') }),
      },
      sprawdzila: PODPIS,
    },
  };
}

export const REJESTR_PLAC_PODPISANY: Readonly<Record<number, ParametryPlac>> = {
  2026: podpiszPlace(PARAMETRY_PLAC[2026]),
};

export function wejsciePlacy(nadpisania: Partial<WejsciePlacy> = {}): WejsciePlacy {
  return {
    okres: '2026-06',
    dataWyplaty: '2026-07-10',
    wynagrodzenieGr: 800_000,
    dodatkiGr: 0,
    etat: { licznik: 1, mianownik: 1 },
    umowaOd: '2026-01-01',
    umowaDo: null,
    koszty: 'zwykle',
    pit2Zlozony: true,
    ulgaDlaMlodych: false,
    stopaWypadkowaPb: 167,
    dotychczas: { podstawaLimituSpolecznychGr: 0, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 },
    potracenia: [],
    ...nadpisania,
  };
}
