'use client';

import { useEffect, useId, useRef, useState, type ChangeEvent, type FocusEvent, type KeyboardEvent } from 'react';
import type { UseFormRegisterReturn } from 'react-hook-form';

import { suggestProductsAction } from '@/app/actions/produkty';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { formatPlMoney } from '@/lib/format/pl';
import {
  PRODUCT_SUGGESTIONS_MIN_QUERY,
  PRODUCT_VAT_RATE_LABELS,
  type ProductSuggestion,
} from '@/lib/produkty/model';
import { cn } from '@/lib/utils';

/** Przerwa po ostatnim znaku, zanim pójdzie zapytanie do katalogu. */
const DEBOUNCE_MS = 250;

const UNAVAILABLE = 'Podpowiedzi z katalogu są chwilowo niedostępne, nazwę wpiszesz ręcznie.';

/**
 * Druga linia podpowiedzi: jednostka, cena i stawka, jeśli produkt je ma. Cena
 * według metody dokumentu: w cenach brutto cena brutto z katalogu, inaczej netto.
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

function countText(n: number): string {
  return `${n} ${n === 1 ? 'podpowiedź' : 'podpowiedzi'} z katalogu. Strzałki wybierają, Enter wstawia.`;
}

/**
 * Pole z podpowiedzią produktów z katalogu (plan kompletnej aplikacji, krok 2.6).
 * Po wpisaniu co najmniej dwóch znaków pokazuje pod polem produkty firmy z tą
 * frazą w nazwie; wybór strzałkami i Enterem albo kliknięciem woła `onChoose`,
 * który wstawia dane do formularza konkretnego dokumentu i zwraca uwagę dla
 * klienta albo `null`. Bez wyboru nic się nie podmienia; nazwę dalej można
 * wpisać ręcznie.
 *
 * Wzorzec combobox z listą (WAI-ARIA): `aria-expanded`, `aria-controls`,
 * `aria-activedescendant`, liczba podpowiedzi w regionie `role="status"`.
 * Lista stoi w układzie pod polem, nie nad nim, bo wiersze siatki pozycji
 * leżą w kontenerze z przewijaniem w bok, który ucinałby warstwę nad treścią.
 * Starsza odpowiedź katalogu nie nadpisuje nowszej (licznik zapytań).
 */
export function ProductSuggestInput({
  field,
  onChoose,
  notice = null,
  pricesGross = false,
  buyerNip,
  multiline = false,
  id,
  ariaLabel,
  placeholder,
  className,
  invalid,
  describedBy,
  maxLength,
  rows,
}: {
  field: UseFormRegisterReturn;
  /** Wstawia produkt do formularza dokumentu; zwraca uwagę dla klienta albo `null`. */
  onChoose: (p: ProductSuggestion) => string | null;
  /** Zdanie, które zależy od reszty formularza (np. od waluty), a nie tylko od wyboru produktu. */
  notice?: string | null;
  pricesGross?: boolean;
  /** NIP nabywcy: z włączonym cennikiem kontrahenta podpowiedź bierze jego ceny (krok 2.6). */
  buyerNip?: string;
  multiline?: boolean;
  id?: string;
  ariaLabel?: string;
  placeholder?: string;
  className?: string;
  invalid?: boolean;
  describedBy?: string;
  maxLength?: number;
  rows?: number;
}) {
  const listId = `${useId()}-podpowiedzi`;
  const [items, setItems] = useState<ProductSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [unavailable, setUnavailable] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const Control = multiline ? Textarea : Input;

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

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
    const noteText = onChoose(p);
    setItems([]);
    close();
    setNote(noteText);
    setStatus(noteText ? `Wstawiono z katalogu: ${p.name}. ${noteText}` : `Wstawiono z katalogu: ${p.name}.`);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) {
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
      <Control
        id={id}
        aria-label={ariaLabel}
        placeholder={placeholder}
        className={className}
        maxLength={maxLength}
        {...(multiline ? { rows } : {})}
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        {...field}
        onChange={(e: ChangeEvent<HTMLInputElement & HTMLTextAreaElement>) => {
          void field.onChange(e);
          schedule(e.target.value);
        }}
        onBlur={(e: FocusEvent<HTMLInputElement & HTMLTextAreaElement>) => {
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
      {notice ? <p role="status" className="text-muted-foreground mt-1 text-xs">{notice}</p> : null}
      <span role="status" className="sr-only">
        {status}
      </span>
    </div>
  );
}
