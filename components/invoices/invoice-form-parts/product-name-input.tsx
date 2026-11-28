'use client';

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useWatch, type UseFormReturn } from 'react-hook-form';

import { suggestProductsAction } from '@/app/actions/produkty';
import { Input } from '@/components/ui/input';
import { formatPlMoney } from '@/lib/format/pl';
import { TAXED_VAT_RATES } from '@/lib/invoices/vat-exemption';
import {
  PRODUCT_SUGGESTIONS_MIN_QUERY,
  PRODUCT_VAT_RATE_LABELS,
  type ProductSuggestion,
} from '@/lib/produkty/model';
import type { InvoiceFormValues } from '@/lib/schemas/invoice-form';
import { cn } from '@/lib/utils';

/** Przerwa po ostatnim znaku, zanim pójdzie zapytanie do katalogu. */
const DEBOUNCE_MS = 250;

const UNAVAILABLE = 'Podpowiedzi z katalogu są chwilowo niedostępne, nazwę wpiszesz ręcznie.';

/** Produkt bez ceny brutto w fakturze w cenach brutto (plan cen brutto, PR (d)). */
const CONTRACTOR_PRICE_USED = 'Cena z cennika tego kontrahenta; możesz ją zmienić w polu ceny.';
/** Cennik kontrahenta nie ma ceny w metodzie tej faktury: cena z katalogu nie jest podstawiana. */
const CONTRACTOR_PRICE_MISSING_NET = 'Cennik tego kontrahenta nie ma ceny netto tego produktu, więc cenę netto wpiszesz sam.';
const CONTRACTOR_PRICE_MISSING_GROSS = 'Cennik tego kontrahenta nie ma ceny brutto tego produktu, więc cenę brutto wpiszesz sam.';
const NO_GROSS_PRICE = 'Produkt nie ma w katalogu ceny brutto, więc cenę brutto pozycji wpiszesz albo sprawdzisz w polu ceny.';

/**
 * Druga linia podpowiedzi: jednostka, cena i stawka, jeśli produkt je ma. Cena
 * według metody faktury: w cenach brutto cena brutto z katalogu, inaczej netto.
 */
function details(p: ProductSuggestion, pricesGross: boolean): string {
  const price = pricesGross
    ? p.priceGross !== null ? `${formatPlMoney(p.priceGross)} zł brutto` : null
    : p.priceNet !== null ? `${formatPlMoney(p.priceNet)} zł netto` : null;
  return [
    p.unit,
    price,
    p.contractorPrice ? 'cena kontrahenta' : null,
    p.vatRate ? `VAT ${PRODUCT_VAT_RATE_LABELS[p.vatRate]}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Firma zwolniona z VAT, produkt ze stawką z podatkiem: stawka pozycji zostaje, klient widzi dlaczego. */
function exemptRateText(p: ProductSuggestion): string {
  const rate = p.vatRate ? PRODUCT_VAT_RATE_LABELS[p.vatRate] : '';
  return `Produkt ma w katalogu stawkę ${rate}, a firma ma ustawione zwolnienie z VAT, więc stawka pozycji została bez zmian. Stawkę zmienisz w polu VAT pozycji.`;
}

function countText(n: number): string {
  return `${n} ${n === 1 ? 'podpowiedź' : 'podpowiedzi'} z katalogu. Strzałki wybierają, Enter wstawia.`;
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
  const listId = `${useId()}-podpowiedzi`;
  const [items, setItems] = useState<ProductSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [unavailable, setUnavailable] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const request = useRef(0);
  /** PKWiU wstawione z katalogu do tej pozycji (do cofnięcia przy produkcie bez PKWiU). */
  const catalogPkwiu = useRef<string | null>(null);
  /** GTU wstawione z katalogu do tej pozycji (do cofnięcia przy produkcie bez GTU). */
  const catalogGtu = useRef<string | null>(null);
  /** Cena brutto wstawiona z katalogu do tej pozycji (do cofnięcia przy produkcie bez ceny brutto). */
  const catalogGross = useRef<number | null>(null);
  const pricesGross = useWatch({ control: form.control, name: 'pricesGross' }) === true;
  /** NIP nabywcy z formularza: z włączonym cennikiem kontrahenta podpowiedź bierze jego ceny (krok 2.6). */
  const buyerNip = useWatch({ control: form.control, name: 'buyerNip' });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const field = form.register(`lines.${index}.name`);

  function close() {
    setOpen(false);
    setActive(-1);
  }

  /** Unieważnia zaplanowane i trwające zapytanie: ich wynik już się nie pokaże. */
  function cancelPending() {
    request.current += 1;
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }

  function schedule(value: string) {
    cancelPending();
    setNote(null);
    const phrase = value.trim();
    if (phrase.length < PRODUCT_SUGGESTIONS_MIN_QUERY) {
      setItems([]);
      close();
      setUnavailable(false);
      setStatus('');
      return;
    }
    const mine = request.current;
    timer.current = setTimeout(() => {
      timer.current = null;
      void (buyerNip ? suggestProductsAction(phrase, buyerNip) : suggestProductsAction(phrase))
        .catch(() => ({ ok: false as const }))
        .then((res) => {
          if (mine !== request.current) return;
          if (!res.ok) {
            setItems([]);
            close();
            setUnavailable(true);
            setStatus('');
            return;
          }
          setUnavailable(false);
          setItems(res.items);
          setActive(-1);
          setOpen(res.items.length > 0);
          setStatus(res.items.length > 0 ? countText(res.items.length) : '');
        });
    }, DEBOUNCE_MS);
  }

  function choose(p: ProductSuggestion) {
    cancelPending();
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
    setItems([]);
    close();
    const exemptNote = keepExemptRate ? exemptRateText(p) : null;
    const noteText = [contractorNote, exemptNote, grossNote].filter(Boolean).join(' ') || null;
    setNote(noteText);
    setStatus(noteText ? `Wstawiono z katalogu: ${p.name}. ${noteText}` : `Wstawiono z katalogu: ${p.name}.`);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      if (items.length === 0) return;
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setActive(0);
        return;
      }
      setActive((a) => (a + 1) % items.length);
    } else if (e.key === 'ArrowUp') {
      if (!open || items.length === 0) return;
      e.preventDefault();
      setActive((a) => (a <= 0 ? items.length - 1 : a - 1));
    } else if (e.key === 'Enter') {
      const picked = open && active >= 0 ? items[active] : undefined;
      if (picked) {
        e.preventDefault();
        choose(picked);
      }
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        close();
      }
    }
  }

  return (
    <div className="min-w-0">
      <Input
        id={id}
        aria-label={ariaLabel}
        placeholder={placeholder}
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        {...field}
        onChange={(e) => {
          void field.onChange(e);
          schedule(e.target.value);
        }}
        onBlur={(e) => {
          void field.onBlur(e);
          // Zapytanie w locie nie otworzy już listy pod polem, którego klient nie edytuje.
          cancelPending();
          close();
        }}
        onKeyDown={onKeyDown}
      />
      {open ? (
        <ul
          id={listId}
          role="listbox"
          aria-label="Produkty z katalogu"
          className="border-border bg-background mt-1 max-h-60 overflow-y-auto border text-sm shadow-sm"
        >
          {items.map((p, i) => (
            <li
              key={p.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={cn('cursor-pointer px-2 py-1.5', i === active ? 'bg-muted' : 'hover:bg-muted/60')}
              // Fokus zostaje w polu: kliknięcie nie zamyka listy przez `blur`.
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(p)}
            >
              <span className="block truncate">{p.name}</span>
              <span className="text-muted-foreground block truncate text-xs">{details(p, pricesGross)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {unavailable ? <p className="text-muted-foreground mt-1 text-xs">{UNAVAILABLE}</p> : null}
      {note ? <p className="text-muted-foreground mt-1 text-xs">{note}</p> : null}
      <span role="status" className="sr-only">
        {status}
      </span>
    </div>
  );
}
