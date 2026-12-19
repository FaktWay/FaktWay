import { hasKsefCurrencyRate } from '@/lib/expenses/ksef-currency-review';
import { ocrAmountsAwaitingPln } from '@/lib/expenses/ocr-currency-review';
import { HOME_CURRENCY } from '@/lib/ocr/currency';
import type { Json } from '@/types/database';

/**
 * W jakiej walucie są kwoty zapisane przy koszcie (`net_amount`, `vat_amount`,
 * `gross_amount`): `'PLN'`, kod waluty obcej albo `null`, gdy nie wiadomo.
 * Kwot w walucie obcej nie wolno podpisać „zł” (portal księgowej, krok 6.2).
 *
 * Koszt z KSeF: waluta faktury zakupu. W walucie obcej runner skrzynki
 * zapisuje złote tylko ze śladem kursu NBP (`hasKsefCurrencyRate`), bez niego
 * kwoty zostają w walucie faktury: ta sama reguła co jednostka kwot na
 * ekranie wydatku (`components/expenses/expense-edit-form.tsx`). Brak albo zły
 * kod waluty faktury to `null`.
 *
 * Koszt ze zdjęcia: bez kursu NBP odczyt zapisuje kwoty w walucie dokumentu
 * (`process-ocr`, `costInPln`). Reguła jak na listach w aplikacji
 * (`ocrAmountsAwaitingPln`): złote przy walucie PLN, przy śladzie kursu (`fx`)
 * albo po potwierdzeniu klienta (`pln_confirmation`), także gdy koszt jest
 * poza KPiR. Samo włączenie do KPiR nie dowodzi, że kwoty są w złotych.
 */
export interface ExpenseAmountsFields {
  source: string;
  ksef_invoice_id: string | null;
  issue_date: string;
  ocr_extracted_data: Json | null | undefined;
}

export function expenseAmountsCurrency(
  expense: ExpenseAmountsFields,
  ksefInvoiceCurrency: string | null | undefined,
): string | null {
  if (expense.source === 'ksef_inbox' || expense.ksef_invoice_id) {
    if (!expense.ksef_invoice_id) return null;
    const currency = ksefInvoiceCurrency?.trim().toUpperCase() ?? '';
    if (!/^[A-Z]{3}$/.test(currency)) return null;
    if (currency === HOME_CURRENCY) return HOME_CURRENCY;
    return hasKsefCurrencyRate(expense.ocr_extracted_data ?? null, currency, expense.issue_date)
      ? HOME_CURRENCY
      : currency;
  }

  return ocrAmountsAwaitingPln(expense.ocr_extracted_data) ?? HOME_CURRENCY;
}
