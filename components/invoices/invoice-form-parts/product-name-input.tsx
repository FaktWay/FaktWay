'use client';

import { useRef } from 'react';
import { useWatch, type UseFormReturn } from 'react-hook-form';

import { TAXED_VAT_RATES } from '@/lib/invoices/vat-exemption';
import { PRODUCT_VAT_RATE_LABELS, type ProductSuggestion } from '@/lib/produkty/model';
import type { InvoiceFormValues } from '@/lib/schemas/invoice-form';

import { ProductSuggestInput } from './product-suggest-input';

/** Produkt bez ceny brutto w fakturze w cenach brutto (plan cen brutto, PR (d)). */
const CONTRACTOR_PRICE_USED = 'Cena z cennika tego kontrahenta; możesz ją zmienić w polu ceny.';
/** Cennik kontrahenta nie ma ceny w metodzie tej faktury: cena z katalogu nie jest podstawiana. */
const CONTRACTOR_PRICE_MISSING_NET = 'Cennik tego kontrahenta nie ma ceny netto tego produktu, więc cenę netto wpiszesz sam.';
const CONTRACTOR_PRICE_MISSING_GROSS = 'Cennik tego kontrahenta nie ma ceny brutto tego produktu, więc cenę brutto wpiszesz sam.';
const NO_GROSS_PRICE = 'Produkt nie ma w katalogu ceny brutto, więc cenę brutto pozycji wpiszesz albo sprawdzisz w polu ceny.';

/** Firma zwolniona z VAT, produkt ze stawką z podatkiem: stawka pozycji zostaje, klient widzi dlaczego. */
function exemptRateText(p: ProductSuggestion): string {
  const rate = p.vatRate ? PRODUCT_VAT_RATE_LABELS[p.vatRate] : '';
  return `Produkt ma w katalogu stawkę ${rate}, a firma ma ustawione zwolnienie z VAT, więc stawka pozycji została bez zmian. Stawkę zmienisz w polu VAT pozycji.`;
}

/**
 * Pole nazwy pozycji z podpowiedzią produktów z katalogu (plan kompletnej
 * aplikacji, krok 2.6, część 2a). Po wpisaniu co najmniej dwóch znaków
 * pokazuje pod polem produkty firmy z tą frazą w nazwie; wybór strzałkami
 * i Enterem albo kliknięciem wstawia nazwę, jednostkę, cenę netto i stawkę
 * VAT (cenę i stawkę tylko wtedy, gdy produkt je ma). Ilości nie zmienia.
 * Nazwę dalej można wpisać ręcznie; bez wyboru nic się nie podmienia.
 *
 * Firma zwolniona z VAT (`vatExempt`, nowe pozycje dostają „zw”): stawka
 * z podatkiem z katalogu (23, 8, 5 %, `TAXED_VAT_RATES`) nie zastępuje
 * stawki pozycji, a pod polem stoi informacja, gdzie ją zmienić. Sprzedaż
 * opodatkowaną przy zwolnieniu przedmiotowym klient ustawia ręcznie, jak
 * dotąd; przy art. 113 wysyłkę i tak zatrzymuje odmowa
 * `exemptTenantTaxedInvoiceMessage`.
 *
 * Wzorzec combobox z listą (WAI-ARIA): `aria-expanded`, `aria-controls`,
 * `aria-activedescendant`, liczba podpowiedzi w regionie `role="status"`.
 * Lista stoi w układzie pod polem, nie nad nim, bo wiersze siatki pozycji
 * leżą w kontenerze z przewijaniem w bok, który ucinałby warstwę nad treścią.
 * Starsza odpowiedź katalogu nie nadpisuje nowszej (licznik zapytań).
 *
 * Faktura w cenach brutto (plan cen brutto, PR (d)): wybór wstawia cenę brutto
 * produktu z katalogu (00213) do pola ceny brutto pozycji. Produkt bez ceny
 * brutto nie wstawia tam niczego (brak, nie 0 i nie cena netto), cofa cenę
 * brutto wstawioną wcześniej z katalogu (jak PKWiU i GTU) i mówi, że cenę
 * trzeba wpisać; cena wpisana ręcznie zostaje. Faktura w cenach netto bierze
 * cenę netto jak dotąd, bez ceny brutto w pozycji.
 */
export function ProductNameInput({
  form,
  index,
  id,
  ariaLabel,
  placeholder,
  vatExempt = false,
}: {
  form: UseFormReturn<InvoiceFormValues>;
  index: number;
  id?: string;
  ariaLabel?: string;
  placeholder?: string;
  /** Firma zwolniona z VAT: stawka z podatkiem z katalogu nie zastępuje stawki pozycji. */
  vatExempt?: boolean;
}) {
  /** PKWiU wstawione z katalogu do tej pozycji (do cofnięcia przy produkcie bez PKWiU). */
  const catalogPkwiu = useRef<string | null>(null);
  /** GTU wstawione z katalogu do tej pozycji (do cofnięcia przy produkcie bez GTU). */
  const catalogGtu = useRef<string | null>(null);
  /** Cena brutto wstawiona z katalogu do tej pozycji (do cofnięcia przy produkcie bez ceny brutto). */
  const catalogGross = useRef<number | null>(null);
  const pricesGross = useWatch({ control: form.control, name: 'pricesGross' }) === true;

  /** NIP nabywcy z formularza: z włączonym cennikiem kontrahenta podpowiedź bierze jego ceny (krok 2.6). */
  const buyerNip = useWatch({ control: form.control, name: 'buyerNip' });

  const field = form.register(`lines.${index}.name`);

  function choose(p: ProductSuggestion): string | null {
    const opts = { shouldDirty: true, shouldTouch: true, shouldValidate: form.formState.isSubmitted };
    form.setValue(`lines.${index}.name`, p.name, opts);
    form.setValue(`lines.${index}.unit`, p.unit, opts);
    if (p.priceNet !== null) form.setValue(`lines.${index}.unitPriceNet`, p.priceNet, opts);
    let grossNote: string | null = null;
    if (form.getValues('pricesGross') === true) {
      if (p.priceGross !== null) {
        form.setValue(`lines.${index}.unitPriceGross`, p.priceGross, opts);
        catalogGross.current = p.priceGross;
      } else {
        if (catalogGross.current !== null && form.getValues(`lines.${index}.unitPriceGross`) === catalogGross.current) {
          form.setValue(`lines.${index}.unitPriceGross`, undefined, opts);
        }
        catalogGross.current = null;
        grossNote = p.contractorPrice ? CONTRACTOR_PRICE_MISSING_GROSS : NO_GROSS_PRICE;
      }
    }
    // Cennik kontrahenta zastępuje cenę z katalogu w całości: brak ceny netto nie zostawia
    // ceny z poprzedniej podpowiedzi bez słowa.
    const contractorNote = p.contractorPrice
      ? [CONTRACTOR_PRICE_USED, !form.getValues('pricesGross') && p.priceNet === null ? CONTRACTOR_PRICE_MISSING_NET : null]
          .filter(Boolean)
          .join(' ')
      : null;
    const keepExemptRate = vatExempt && p.vatRate !== null && TAXED_VAT_RATES.includes(p.vatRate);
    if (p.vatRate && !keepExemptRate) form.setValue(`lines.${index}.vatRate`, p.vatRate, opts);
    // Krok 2.6, część 2b-1: PKWiU z katalogu, gdy produkt je ma. Produkt bez
    // PKWiU zostawia kod wpisany ręcznie, ale cofa kod wstawiony z katalogu
    // (inaczej przy nazwie produktu B zostałoby PKWiU produktu A).
    if (p.pkwiuCode) {
      form.setValue(`lines.${index}.pkwiuCode`, p.pkwiuCode, opts);
      catalogPkwiu.current = p.pkwiuCode;
    } else if (catalogPkwiu.current !== null) {
      if (form.getValues(`lines.${index}.pkwiuCode`) === catalogPkwiu.current) {
        form.setValue(`lines.${index}.pkwiuCode`, '', opts);
      }
      catalogPkwiu.current = null;
    }
    // Część 2b-2: GTU z katalogu tak samo. Oznaczenie z katalogu idzie do
    // pliku FA(3) i do JPK_V7M, więc produkt bez GTU nie może zostawić GTU
    // poprzedniego produktu; oznaczenie wybrane ręcznie zostaje.
    if (p.gtuCode) {
      form.setValue(`lines.${index}.gtuCode`, p.gtuCode, opts);
      catalogGtu.current = p.gtuCode;
    } else if (catalogGtu.current !== null) {
      if (form.getValues(`lines.${index}.gtuCode`) === catalogGtu.current) {
        form.setValue(`lines.${index}.gtuCode`, '', opts);
      }
      catalogGtu.current = null;
    }
    const exemptNote = keepExemptRate ? exemptRateText(p) : null;
    return [contractorNote, exemptNote, grossNote].filter(Boolean).join(' ') || null;
  }

  return (
    <ProductSuggestInput
      field={field}
      onChoose={choose}
      pricesGross={pricesGross}
      buyerNip={buyerNip}
      id={id}
      ariaLabel={ariaLabel}
      placeholder={placeholder}
    />
  );
}
