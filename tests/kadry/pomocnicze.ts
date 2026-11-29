import { PARAMETRY_KADR, type ParametryKadr } from '@/lib/kadry/parametry';
import type { WejscieRachunku } from '@/lib/kadry/rachunek/typy';

/** Rejestr z podpisem księgowej, żeby testować silnik tak, jak będzie liczył po potwierdzeniu parametrów. */
export function podpisz(parametry: ParametryKadr): ParametryKadr {
  const podpis = { kto: 'Księgowa Testowa', data: '2026-11-29' };
  return {
    ...parametry,
    placa: { ...parametry.placa, sprawdzila: podpis },
    skladki: { ...parametry.skladki, sprawdzila: podpis },
    podatek: { ...parametry.podatek, sprawdzila: podpis },
  };
}

export const REJESTR_PODPISANY: Readonly<Record<number, ParametryKadr>> = {
  2026: podpisz(PARAMETRY_KADR[2026]),
};

export function wejscie(nadpisania: Partial<WejscieRachunku> = {}): WejscieRachunku {
  return {
    typUmowy: 'zlecenie',
    dataWyplaty: '2026-06-10',
    dataPostawieniaDoDyspozycji: null,
    przychodGr: 500_000,
    koszty: 'zwykle',
    tytul: 'jedyny',
    podstawaInnegoTytuluGr: null,
    naRzeczWlasnegoPracodawcy: false,
    chorobowe: true,
    ulgaDlaMlodych: false,
    minuty: null,
    dotychczas: { podstawaLimituSpolecznychGr: 0, kosztyAutorskieGr: 0, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 },
    ...nadpisania,
  };
}
