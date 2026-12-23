import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { DEKLARACJA_Z_EWIDENCJI, WZORY_JPK_V7M, type Wzor } from '@/lib/bezpieczniki/jpk-v7m';
import { parseJpkV7mXml, sumaVatGr } from '@/lib/import/jpk-v7m-parser';

import { PRZYPADKI, ZIARNO } from '../generatory/ustawienia';

/**
 * Odczyt JPK_V7M(3) (Z-022) na losowych kwotach w każdym polu K_ schematu.
 * Wzory pochodzą z opisów pól MF (`WZORY_JPK_V7M`), nie z tabeli parsera:
 *
 * - podatek wiersza sprzedaży liczy się jak PodatekNalezny, zakupu jak
 *   PodatekNaliczony;
 * - suma rejestru sprzedaży to PodatekNalezny, czyli bez faktur FP;
 * - netto wiersza sprzedaży liczy się jak P_37 (bez pól 12 i 14), zakupu
 *   to K_40 + K_42;
 * - kwoty wracają w groszach bez straty, także ujemne.
 */
const opcje = ZIARNO === undefined ? { numRuns: PRZYPADKI } : { numRuns: PRZYPADKI, seed: ZIARNO };

const zapis = (gr: number) => `${gr < 0 ? '-' : ''}${Math.floor(Math.abs(gr) / 100)}.${String(Math.abs(gr) % 100).padStart(2, '0')}`;
const kwoty = (numery: readonly string[]) =>
  fc.dictionary(fc.constantFrom(...numery.map((nr) => `K_${nr}`)), fc.integer({ min: -9_999_999_999, max: 9_999_999_999 }));
const wiersze = fc.record({
  sprzedaz: fc.array(kwoty(DEKLARACJA_Z_EWIDENCJI.sprzedaz), { maxLength: 6 }),
  // Co który wiersz sprzedaży to faktura do paragonu (0: żaden).
  coKtoryFp: fc.integer({ min: 0, max: 3 }),
  zakupy: fc.array(kwoty(DEKLARACJA_Z_EWIDENCJI.zakupy), { maxLength: 6 }),
});

type Kwoty = Record<string, number>;
/** Schemat dopuszcza podstawę i podatek tylko razem: drugie pole pary dostaje jawne 0. */
const PARY = ['15', '17', '19', '23', '25', '27', '29', '31', '40', '42'].map((nr) => [`K_${nr}`, `K_${Number(nr) + 1}`] as const);
const zParami = (k: Kwoty): Kwoty => {
  const pelne = { ...k };
  for (const [a, b] of PARY) if (a in k || b in k) Object.assign(pelne, { [a]: k[a] ?? 0, [b]: k[b] ?? 0 });
  return pelne;
};
const pola = (k: Kwoty) => Object.entries(zParami(k)).map(([pole, gr]) => `<${pole}>${zapis(gr)}</${pole}>`).join('');
const plik = (sprzedaz: Kwoty[], zakupy: Kwoty[], fp: (i: number) => boolean) =>
  '<JPK xmlns="http://crd.gov.pl/wzor/2025/12/19/14090/"><Naglowek><KodFormularza kodSystemowy="JPK_V7M (3)">JPK_VAT</KodFormularza><CelZlozenia>1</CelZlozenia><Rok>2026</Rok><Miesiac>8</Miesiac></Naglowek>' +
  '<Podmiot1><OsobaNiefizyczna><NIP>1234567890</NIP></OsobaNiefizyczna></Podmiot1><Ewidencja>' +
  sprzedaz.map((k, i) => `<SprzedazWiersz><LpSprzedazy>${i + 1}</LpSprzedazy><NrKontrahenta>BRAK</NrKontrahenta><DowodSprzedazy>S/${i}</DowodSprzedazy><DataWystawienia>2026-08-01</DataWystawienia><BFK>1</BFK>${fp(i) ? '<TypDokumentu>FP</TypDokumentu>' : ''}${pola(k)}</SprzedazWiersz>`).join('') +
  `<SprzedazCtrl><LiczbaWierszySprzedazy>${sprzedaz.length}</LiczbaWierszySprzedazy></SprzedazCtrl>` +
  zakupy.map((k, i) => `<ZakupWiersz><LpZakupu>${i + 1}</LpZakupu><NrDostawcy>BRAK</NrDostawcy><DowodZakupu>Z/${i}</DowodZakupu><DataZakupu>2026-08-01</DataZakupu><DI>1</DI>${pola(k)}</ZakupWiersz>`).join('') +
  `<ZakupCtrl><LiczbaWierszyZakupow>${zakupy.length}</LiczbaWierszyZakupow></ZakupCtrl></Ewidencja></JPK>`;

const suma = (k: Kwoty, nazwy: readonly string[]) => nazwy.reduce((a, pole) => a + (k[pole] ?? 0), 0);
const wzor = (k: Kwoty, w: Wzor) => suma(k, w.plus) - suma(k, w.minus);
const PODSTAWY = WZORY_JPK_V7M.P_37.plus.map((p) => p.replace('P_', 'K_'));

describe('odczyt JPK_V7M(3): losowe kwoty', () => {
  it('netto i podatek każdego wiersza zgadzają się ze wzorami MF', () => {
    fc.assert(
      fc.property(wiersze, ({ sprzedaz, zakupy, coKtoryFp }) => {
        const fp = (i: number) => coKtoryFp > 0 && i % coKtoryFp === 0;
        const wynik = parseJpkV7mXml(plik(sprzedaz, zakupy, fp));
        if (!wynik.ok) throw new Error(wynik.komunikat);
        expect(wynik.plik.sprzedaz.map((w) => [w.nettoGr, w.vatGr])).toEqual(
          sprzedaz.map((k) => [suma(k, PODSTAWY), wzor(k, WZORY_JPK_V7M.podatekNalezny)]),
        );
        expect(wynik.plik.zakupy.map((w) => [w.nettoGr, w.vatGr])).toEqual(
          zakupy.map((k) => [suma(k, ['K_40', 'K_42']), wzor(k, WZORY_JPK_V7M.podatekNaliczony)]),
        );
        expect(sumaVatGr(wynik.plik.sprzedaz)).toBe(sprzedaz.reduce((a, k, i) => a + (fp(i) ? 0 : wzor(k, WZORY_JPK_V7M.podatekNalezny)), 0));
        expect(sumaVatGr(wynik.plik.zakupy)).toBe(zakupy.reduce((a, k) => a + wzor(k, WZORY_JPK_V7M.podatekNaliczony), 0));
      }),
      opcje,
    );
  });
});
