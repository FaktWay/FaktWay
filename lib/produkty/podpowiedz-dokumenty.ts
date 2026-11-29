/**
 * Reguły wstawiania produktu z katalogu do pozycji proformy, zaliczki i korekty
 * (plan kompletnej aplikacji, krok 2.6). Bez bazy i Next: czysta logika dla
 * przeglądarki i testów. Zwykła faktura VAT ma te same reguły wprost w
 * `ProductNameInput` (część 2a); tu są trzy dokumenty, które dochodzą.
 *
 * Zasada wspólna: katalog niczego nie narzuca po cichu. Stawka, której
 * dokument nie przyjmuje albo która przy zwolnieniu z VAT zmieniłaby sposób
 * opodatkowania, nie jest wstawiana, a klient widzi dlaczego. Brak ceny
 * brutto to brak, nie cena netto.
 */

import type { GlobalFlag } from '@/lib/feature-flags/types';

import { PRODUCT_VAT_RATE_LABELS, type ProductSuggestion, type ProductVatRate } from './model';

export const FLAGA_PODPOWIEDZI_DOKUMENTOW = 'catalogHintsDocumentsEnabled' as const satisfies GlobalFlag;

/** Stawki z podatkiem: firma zwolniona z VAT nie dostaje ich po cichu z katalogu. */
const STAWKI_Z_PODATKIEM: readonly ProductVatRate[] = ['23', '8', '5'];

/**
 * Stawka pozycji z katalogu. `dozwolone` to stawki, które dokument przyjmuje
 * (proforma: `QUOTE_VAT_RATES`; korekta: stawki z listy wyboru tabeli). Wynik
 * `rate: null` znaczy „stawka pozycji zostaje”; `note` mówi klientowi dlaczego.
 */
export function stawkaZKatalogu(
  p: ProductSuggestion,
  dozwolone: readonly string[],
  vatExempt: boolean,
): { rate: ProductVatRate | null; note: string | null } {
  if (!p.vatRate) return { rate: null, note: null };
  const etykieta = PRODUCT_VAT_RATE_LABELS[p.vatRate];
  if (vatExempt && STAWKI_Z_PODATKIEM.includes(p.vatRate)) {
    return {
      rate: null,
      note: `Produkt ma w katalogu stawkę ${etykieta}, a firma ma ustawione zwolnienie z VAT, więc stawka pozycji została bez zmian. Stawkę zmienisz w polu VAT pozycji.`,
    };
  }
  if (!dozwolone.includes(p.vatRate)) {
    return {
      rate: null,
      note: `Produkt ma w katalogu stawkę ${etykieta}, której ten dokument nie przyjmuje, więc stawka pozycji została bez zmian. Stawkę wybierzesz w polu VAT pozycji.`,
    };
  }
  return { rate: p.vatRate, note: null };
}

/** Cena pozycji z katalogu według metody dokumentu: brutto albo netto. Brak ceny brutto to brak, nie cena netto. */
export function cenaZKatalogu(p: ProductSuggestion, brutto: boolean): { value: number | null; note: string | null } {
  if (!brutto) return { value: p.priceNet, note: null };
  if (p.priceGross !== null) return { value: p.priceGross, note: null };
  return {
    value: null,
    note: 'Produkt nie ma w katalogu ceny brutto, więc cenę brutto pozycji wpiszesz albo sprawdzisz w polu ceny.',
  };
}

/**
 * Korekta „przed i po” bierze kody pozycji (PKWiU, GTU) z faktury korygowanej
 * (`withCodesFromBefore`), nie z formularza. Kody produktu z katalogu nie
 * trafią więc do pliku KSeF ani do JPK_V7M; klient musi o tym wiedzieć.
 */
export function notaKodowKorekty(p: ProductSuggestion): string | null {
  const kody = [p.pkwiuCode ? `PKWiU ${p.pkwiuCode}` : null, p.gtuCode].filter(Boolean).join(', ');
  if (!kody) return null;
  return `Produkt ma w katalogu kody (${kody}), ale korekta bierze kody pozycji z faktury korygowanej, więc tych kodów nie przeniesiemy do pliku KSeF ani do JPK_V7M. Sprawdź, czy pozycja ich wymaga.`;
}
