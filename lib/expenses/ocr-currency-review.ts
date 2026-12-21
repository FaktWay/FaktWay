import { hasKsefCurrencyRate } from '@/lib/expenses/ksef-currency-review';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import type { Json } from '@/types/database';

/**
 * Koszt ze zdjęcia (OCR) w walucie obcej, dla której nie było kursu NBP
 * (`lib/jobs/runners/process-ocr.ts`, `cost.kind === 'missing_rate'`):
 * kwoty w wierszu są w walucie dokumentu, koszt jest poza KPiR, a ślad
 * waluty to `ocr_extracted_data.currency` bez `fx` (E17b).
 *
 * Do KPiR wchodzi dopiero wtedy, gdy klient wpisze kwoty w złotych i to
 * potwierdzi (`reviewExpenseAction`, pole `confirmPlnAmounts`). Potwierdzenie
 * zostaje w śladzie jako `pln_confirmation` (kto i kiedy) obok oryginalnego
 * odczytu dokumentu, który się nie zmienia. Od tej chwili kwoty są w złotych:
 * formularz i listy podpisują je „zł”, a kolejne zmiany nie wymagają
 * ponownego potwierdzenia.
 *
 * Moduł bez zależności serwerowych: używa go akcja, formularz i listy.
 */

export const PLN_CONFIRMATION_KEY = 'pln_confirmation';

const HOME_CURRENCY = 'PLN';

type TraceObject = { [key: string]: Json | undefined };

function asObject(raw: Json | null | undefined): TraceObject | null {
  return raw !== null && raw !== undefined && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

function foreignCode(value: Json | undefined): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) && code !== HOME_CURRENCY ? code : null;
}

/**
 * Waluta obca dokumentu z OCR (z kursem albo bez). `null` dla złotych, braku
 * śladu i śladu KSeF (koszty KSeF mają własną ścieżkę:
 * `lib/expenses/ksef-currency-review.ts`).
 */
export function ocrForeignCurrency(raw: Json | null | undefined): string | null {
  const trace = asObject(raw);
  if (!trace || trace.source === 'ksef_inbox') return null;
  return foreignCode(trace.currency);
}

/**
 * Kod waluty, w której są kwoty kosztu OCR, dopóki nie ma ich w złotych:
 * dokument w walucie obcej bez kursu NBP (`fx`) i bez potwierdzenia klienta.
 * `null` = kwoty w złotych.
 */
export function ocrAmountsAwaitingPln(raw: Json | null | undefined): string | null {
  const currency = ocrForeignCurrency(raw);
  if (!currency) return null;
  const trace = asObject(raw)!;
  if (asObject(trace.fx) || asObject(trace[PLN_CONFIRMATION_KEY])) return null;
  return currency;
}

/**
 * Klient potwierdził już, że kwoty kosztu OCR w walucie obcej są w złotych
 * (`withPlnConfirmation`). Żądanie, które niesie pole potwierdzenia jeszcze raz
 * (tak albo nie), przyszło z ekranu otwartego przed tamtym zapisem: formularz
 * strony i telefonu wysyła je tylko przy kwotach w walucie
 * (`lib/expenses/review.ts`).
 */
export function ocrPlnConfirmed(raw: Json | null | undefined): boolean {
  if (!ocrForeignCurrency(raw)) return false;
  return asObject(asObject(raw)![PLN_CONFIRMATION_KEY]) !== null;
}

/** Kwota brutto z dokumentu (w jego walucie), jeśli ślad ją ma. */
export function ocrDocumentGross(raw: Json | null | undefined): number | null {
  const gross = asObject(raw)?.gross_amount;
  return typeof gross === 'number' && Number.isFinite(gross) ? gross : null;
}

/**
 * Kategoria kosztu sprzed przeliczenia od złotych (`lib/expenses/review.ts`).
 * Gdy automat zmienia kategorię w zapisie klienta, ślad potwierdzenia ją
 * zachowuje: kolumna KPiR kosztu zmieniła się bez wyboru klienta.
 */
export type PlnConfirmationCategoryBefore = {
  kpir_column: string | null;
  category_label: string | null;
  categorization_method: string | null;
  categorization_confidence: number | null;
};

/** Ślad z potwierdzeniem, że kwoty są w złotych; oryginalny odczyt bez zmian. */
export function withPlnConfirmation(
  raw: Json | null | undefined,
  confirmedBy: string,
  confirmedAt: string,
  categoryBefore?: PlnConfirmationCategoryBefore,
): Json {
  return {
    ...(asObject(raw) ?? {}),
    [PLN_CONFIRMATION_KEY]: {
      confirmed_by: confirmedBy,
      confirmed_at: confirmedAt,
      ...(categoryBefore ? { category_before: { ...categoryBefore } } : {}),
    },
  };
}

/** Początek odmowy: rozpoznają ją zadanie eksportu, historia eksportu i raport KPiR. */
export const ODMOWA_KOSZTU_W_WALUCIE = 'Koszt w walucie obcej nie ma potwierdzonych złotych: ';

export interface KosztDoSumyWZlotych {
  source: string | null;
  ksef_invoice_id: string | null;
  issue_date: string;
  document_number: string | null;
  ocr_extracted_data?: Json | null;
}

/**
 * Odmowa odczytu okresu (FZ-042): numer, data i waluta najstarszego takiego
 * kosztu, co zrobić (potwierdzić złote w formularzu kosztu albo wyłączyć
 * z KPiR) i ile ich jest. Bez nazwy sprzedawcy: treść odmowy eksportu trafia
 * też do dziennika zadań. Ścieżka operatora:
 * `docs/runbooks/koszt-waluta-bez-zlotych.md`.
 */
export class KosztBezPotwierdzonychZlotychError extends Error {
  constructor(koszt: KosztDoSumyWZlotych, waluta: string, ile: number) {
    const numer = koszt.document_number?.trim() || 'bez numeru';
    const inne = ile > 1 ? ` Takich kosztów w tym okresie jest ${ile}.` : '';
    super(
      `${ODMOWA_KOSZTU_W_WALUCIE}${numer} z ${formatIsoDatePl(koszt.issue_date)} (kwoty w ${waluta}), ` +
        'więc kosztów tego okresu teraz nie liczymy, żeby nie wpisać waluty jako złotych. ' +
        'Po otwarciu tego kosztu w Kosztach wpisuje się kwoty w złotych, zaznacza „Kwoty netto, VAT i brutto są w złotych” i zapisuje (VAT z dokumentu w walucie nie idzie wtedy do odliczenia); ' +
        `koszt spoza firmy wystarczy zapisać z wyłączonym „Uwzględnij w KPiR”.${inne}`,
    );
    this.name = 'KosztBezPotwierdzonychZlotychError';
  }
}

/**
 * Wiersze, które mają wejść do sumy w złotych (KPiR, eksport, karty kosztów).
 * Koszt spoza KSeF z kwotami w walucie bez potwierdzenia rzuca
 * `KosztBezPotwierdzonychZlotychError`: sam `is_deductible` nie dowodzi
 * złotych, bo przed 9.11.2026 formularz włączał taki koszt bez potwierdzenia.
 * Koszty z KSeF sprawdza `assertKsefExpensesReadyForPln`.
 */
export function assertOcrExpensesReadyForPln(koszty: readonly KosztDoSumyWZlotych[]): void {
  const wWalucie = koszty
    .filter((k) => k.source !== 'ksef_inbox' && k.ksef_invoice_id === null)
    .flatMap((koszt) => {
      const waluta = ocrAmountsAwaitingPln(koszt.ocr_extracted_data);
      return waluta ? [{ koszt, waluta }] : [];
    })
    .sort((a, b) => a.koszt.issue_date.localeCompare(b.koszt.issue_date));
  const pierwszy = wWalucie[0];
  if (pierwszy) throw new KosztBezPotwierdzonychZlotychError(pierwszy.koszt, pierwszy.waluta, wWalucie.length);
}

export interface ExpenseAmountsSource {
  source: string | null;
  ksef_invoice_id: string | null;
  issue_date: string;
  ocr_extracted_data: Json | null;
}

/**
 * Waluta kwot wiersza `expenses` dla list: `'PLN'` albo kod waluty, gdy kwoty
 * nie są przeliczone. OCR: bez kursu i bez potwierdzenia klienta. KSeF: ślad
 * waluty bez potwierdzonego kursu (jak `hasKsefCurrencyRate`). Koszt KSeF bez
 * śladu (sprzed obsługi walut) lista traktuje jak złote, bo nie zna waluty
 * faktury; formularz bierze ją z faktury.
 */
export function expenseAmountsCurrency(expense: ExpenseAmountsSource): string {
  if (expense.source === 'ksef_inbox' || expense.ksef_invoice_id !== null) {
    const trace = asObject(expense.ocr_extracted_data);
    const currency = trace?.source === 'ksef_inbox' ? foreignCode(trace.currency) : null;
    if (!currency) return HOME_CURRENCY;
    return hasKsefCurrencyRate(expense.ocr_extracted_data, currency, expense.issue_date)
      ? HOME_CURRENCY
      : currency;
  }
  return ocrAmountsAwaitingPln(expense.ocr_extracted_data) ?? HOME_CURRENCY;
}

/** Jednostka przy kwocie: „zł” dla złotych, inaczej kod waluty. */
export function amountUnit(currency: string): string {
  return currency === HOME_CURRENCY ? 'zł' : currency;
}
