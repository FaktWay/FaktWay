'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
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

/** Katalog i cenniki kontrahentów są w złotych, więc faktura w innej walucie nie bierze z nich ceny (Z-109). */
const foreignCurrencyText = (currency: string) =>
  `Ceny w katalogu są w złotych, a faktura jest w ${currency}, więc cenę pozycji wpiszesz albo sprawdzisz w polu ceny.`;

const currencyOf = (form: UseFormReturn<InvoiceFormValues>) => form.getValues('currency')?.trim().toUpperCase() || 'PLN';
const isForeign = (currency: string) => currency !== 'PLN';

/** Usuwa z pozycji ceny wstawione z katalogu; cena wpisana ręcznie zostaje. Zwraca, czy coś usunęła. */
function clearCatalogPrices(
  form: UseFormReturn<InvoiceFormValues>,
  index: number,
  catalogNet: RefObject<number | null>,
  catalogGross: RefObject<number | null>,
): boolean {
  const opts = { shouldDirty: true, shouldTouch: true, shouldValidate: form.formState.isSubmitted };
  const net = catalogNet.current !== null && form.getValues(`lines.${index}.unitPriceNet`) === catalogNet.current;
  const gross = catalogGross.current !== null && form.getValues(`lines.${index}.unitPriceGross`) === catalogGross.current;
  // NaN to puste pole ceny, jak po ręcznym wyczyszczeniu (`valueAsNumber`). Ukryte pole ceny netto
  // musi być liczbą, inaczej zatrzymałoby zapis faktury w cenach brutto (`ustawCenyBrutto`).
  if (net) form.setValue(`lines.${index}.unitPriceNet`, form.getValues('pricesGross') === true ? 0 : Number.NaN, opts);
  if (gross) form.setValue(`lines.${index}.unitPriceGross`, undefined, opts);
  catalogNet.current = null;
  catalogGross.current = null;
  return net || gross;
}

/**
 * Zero w widocznym polu ceny netto zamienia na puste pole (NaN): puste zatrzyma zapis, a zero
 * przepuściłoby pozycję za 0 EUR. W cenach brutto pole jest ukryte i zostaje liczbą.
 */
function blankZeroNet(form: UseFormReturn<InvoiceFormValues>, index: number) {
  if (form.getValues('pricesGross') === true || form.getValues(`lines.${index}.unitPriceNet`) !== 0) return;
  form.setValue(`lines.${index}.unitPriceNet`, Number.NaN, { shouldDirty: true, shouldTouch: true, shouldValidate: form.formState.isSubmitted });
}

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
 *
 * Faktura w walucie innej niż złoty nie dostaje ceny wcale: 1 000 zł stałoby się 1 000 EUR.
 * Pole ceny zostaje puste, a cena wpisana ręcznie zostaje; pod polem jest zdanie dlaczego. Tak
 * samo znika cena z katalogu, gdy klient zmieni walutę już po wyborze produktu.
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
  /** Cena netto wstawiona z katalogu do tej pozycji (do cofnięcia, gdy faktura zmieni potem walutę). */
  const catalogNet = useRef<number | null>(null);
  /** Cena brutto wstawiona z katalogu do tej pozycji (do cofnięcia przy produkcie bez ceny brutto). */
  const catalogGross = useRef<number | null>(null);
  /** Cena netto do wpisania ręcznie: w cenach brutto ukryte pole ma 0, a po powrocie na netto musi być puste. */
  const netToEnter = useRef(false);
  /** Zdanie o cenie w walucie obcej; znika po powrocie do złotych. */
  const [priceNotice, setPriceNotice] = useState(false);
  const currency = useWatch({ control: form.control, name: 'currency' })?.trim().toUpperCase() || 'PLN';
  const pricesGross = useWatch({ control: form.control, name: 'pricesGross' }) === true;

  /** NIP nabywcy z formularza: z włączonym cennikiem kontrahenta podpowiedź bierze jego ceny (krok 2.6). */
  const buyerNip = useWatch({ control: form.control, name: 'buyerNip' });

  const field = form.register(`lines.${index}.name`);

  // Pole waluty stoi pod pozycjami, więc walutę często zmienia się po wyborze produktu.
  useEffect(() => {
    const subscription = form.watch((_values, { name }) => {
      const foreign = isForeign(currencyOf(form));
      if (name === 'pricesGross') {
        if (foreign && netToEnter.current) blankZeroNet(form, index);
        return;
      }
      if (name !== 'currency') return;
      if (!foreign) setPriceNotice(false);
      else if (clearCatalogPrices(form, index, catalogNet, catalogGross)) {
        netToEnter.current = true;
        setPriceNotice(true);
      }
    });
    return () => subscription.unsubscribe();
  }, [form, index]);

  function choose(p: ProductSuggestion): string | null {
    const opts = { shouldDirty: true, shouldTouch: true, shouldValidate: form.formState.isSubmitted };
    form.setValue(`lines.${index}.name`, p.name, opts);
    form.setValue(`lines.${index}.unit`, p.unit, opts);
    const foreign = isForeign(currencyOf(form));
    setPriceNotice(foreign);
    if (foreign) {
      clearCatalogPrices(form, index, catalogNet, catalogGross);
      netToEnter.current = true;
      blankZeroNet(form, index);
    } else if (p.priceNet !== null) {
      form.setValue(`lines.${index}.unitPriceNet`, p.priceNet, opts);
      catalogNet.current = p.priceNet;
    }
    let grossNote: string | null = null;
    if (!foreign && form.getValues('pricesGross') === true) {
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
    const contractorNote = p.contractorPrice && !foreign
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
      notice={priceNotice && isForeign(currency) ? foreignCurrencyText(currency) : null}
      pricesGross={pricesGross}
      buyerNip={buyerNip}
      id={id}
      ariaLabel={ariaLabel}
      placeholder={placeholder}
    />
  );
}
