import { vatInPln } from '@/lib/xml/invoice-calculator';

/**
 * Kwoty faktur sprzedaży w raportach PLN nie mają tutaj kursu ani osobnych
 * wartości podatkowych w PLN. Brak waluty także nie potwierdza złotówek.
 */
export class OutgoingInvoiceCurrencyNotSupportedError extends Error {
  constructor(message?: string) {
    super(
      message ??
        'Raport wstrzymany: faktura sprzedaży nie ma potwierdzonej waluty PLN. ' +
          'Faktury walutowe wymagają uzgodnienia z księgową.',
    );
    this.name = 'OutgoingInvoiceCurrencyNotSupportedError';
  }
}

export function assertOutgoingInvoicesInPln(
  invoices: readonly { currency?: string | null }[],
): void {
  if (invoices.some((invoice) => invoice.currency?.trim().toUpperCase() !== 'PLN')) {
    throw new OutgoingInvoiceCurrencyNotSupportedError();
  }
}

/** Początek komunikatu odmowy JPK_V7M przy fakturze w walucie: job eksportu pokazuje go klientowi. */
export const JPK_V7M_CURRENCY_REFUSAL_PREFIX = 'Raport wstrzymany: faktura w walucie';

export class JpkV7mCurrencyRefusalError extends OutgoingInvoiceCurrencyNotSupportedError {
  constructor(number: string, reason: string) {
    super(
      `${JPK_V7M_CURRENCY_REFUSAL_PREFIX} ${number || 'bez numeru'}: ${reason} ` +
        'Wystaw dokument w złotych albo napisz do nas przez Pomoc, a ustawimy go z księgową.',
    );
    this.name = 'JpkV7mCurrencyRefusalError';
  }
}

export interface InvoiceForPlnConversion {
  invoiceNumber: string;
  currency?: string | null;
  invoiceType: 'regular' | 'correction' | 'advance' | 'final';
  importedFromKsef?: boolean;
  exchangeRate?: { rate: number } | null;
}

/** Kurs zapisywalny w FA(3): dodatni, najwyżej 6 miejsc po przecinku (ten sam warunek co `vatInPln`). */
export function isUsableExchangeRate(rate: unknown): rate is number {
  if (typeof rate !== 'number') return false;
  try {
    vatInPln(1, rate);
    return true;
  } catch {
    return false;
  }
}

/**
 * Faktury sprzedaży dla JPK_V7M (krok 2.1, D56 punkt 5): złotówki bez zmian,
 * waluta obca tylko na zwykłej fakturze z kursem z dokumentu. Brak waluty nie
 * potwierdza złotówek. Zaliczka, rozliczenie, korekta i import z KSeF w walucie
 * czekają na G29 (kurs przy zaliczce i korekcie): odmowa z numerem i wyjściem.
 */
export function assertOutgoingInvoicesConvertibleToPln(invoices: readonly InvoiceForPlnConversion[]): void {
  for (const inv of invoices) {
    const currency = inv.currency?.trim().toUpperCase();
    if (currency === 'PLN') continue;
    if (!currency || !/^[A-Z]{3}$/.test(currency)) throw new OutgoingInvoiceCurrencyNotSupportedError();
    if (inv.invoiceType !== 'regular') {
      throw new JpkV7mCurrencyRefusalError(
        inv.invoiceNumber,
        `zaliczka, faktura końcowa i korekta w ${currency} czekają na uzgodnienie kursu z księgową.`,
      );
    }
    if (inv.importedFromKsef) {
      throw new JpkV7mCurrencyRefusalError(
        inv.invoiceNumber,
        `faktura zaimportowana z KSeF w ${currency} nie ma kursu z dokumentu wystawcy.`,
      );
    }
    if (!isUsableExchangeRate(inv.exchangeRate?.rate)) {
      throw new JpkV7mCurrencyRefusalError(
        inv.invoiceNumber,
        `dokument w ${currency} nie ma zapisanego kursu NBP większego od zera (najwyżej 6 miejsc po przecinku).`,
      );
    }
  }
}

/** Kurs faktury do przeliczenia na złote albo `null` dla złotówek (po `assertOutgoingInvoicesConvertibleToPln`). */
export function plnConversionRate(inv: InvoiceForPlnConversion): number | null {
  return inv.currency?.trim().toUpperCase() === 'PLN' ? null : (inv.exchangeRate?.rate ?? null);
}
