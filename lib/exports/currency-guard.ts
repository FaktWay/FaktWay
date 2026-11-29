import { roundToCents, summarizeVatPerRate, toGrosze, vatInPln } from '@/lib/xml/invoice-calculator';
import type { VatRate } from '@/types/invoice';

/**
 * Raporty PLN i faktury sprzedaży w walucie obcej (plan kompletnej aplikacji,
 * krok 2.1, decyzja D56, art. 31a ust. 1 i 2 oraz art. 106e ust. 11 ustawy o VAT).
 *
 * Faktura w złotych przechodzi bez zmian. Faktura w walucie obcej wchodzi do
 * raportu w złotych tylko wtedy, gdy ma kurs zapisany przy fakturze
 * (`fa3_data.exchangeRate`), pozycje (`fa3_data.lines`) i jest zwykłą fakturą VAT:
 * netto razy kurs, podatek każdej stawki razy kurs do grosza (`P_14_xW`, D56
 * pkt 1 i 4), brutto jako suma. Brak waluty, kursu albo pozycji, niespójne
 * kwoty, zaliczka, rozliczenie i korekta w walucie to dalej odmowa
 * (`OutgoingInvoiceCurrencyNotSupportedError`): kurs przy zaliczce i korekcie
 * czeka na księgową (złoty przypadek G29).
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
  invoiceType: string;
  importedFromKsef?: boolean;
  exchangeRate?: number;
}

/**
 * Faktury sprzedaży dla JPK_V7M (krok 2.1, D56 punkt 5): złotówki bez zmian, waluta
 * obca tylko na zwykłej fakturze z kursem z dokumentu (dodatnim, najwyżej 6 miejsc
 * po przecinku). Brak waluty nie potwierdza złotówek. Zaliczka, rozliczenie, korekta
 * i import z KSeF w walucie czekają na G29: odmowa z numerem faktury i wyjściem.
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
    let usable = false;
    if (typeof inv.exchangeRate === 'number') {
      try {
        vatInPln(1, inv.exchangeRate);
        usable = true;
      } catch {
        usable = false;
      }
    }
    if (!usable) {
      throw new JpkV7mCurrencyRefusalError(
        inv.invoiceNumber,
        `dokument w ${currency} nie ma zapisanego kursu NBP większego od zera (najwyżej 6 miejsc po przecinku).`,
      );
    }
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const VAT_RATES: readonly string[] = ['23', '8', '5', '0', 'zw', 'oo', 'np', 'np_ii'];

export interface AmountsInPln {
  net: number;
  vat: number;
  gross: number;
}

/**
 * Kwoty faktury w walucie obcej w złotych: netto razy kurs, podatek stawek razy
 * kurs (suma `P_14_xW`), brutto jako suma obu. `null`, gdy kursu albo pozycji
 * nie da się użyć (kurs spoza zapisu FA(3), pozycje niespójne z netto faktury).
 */
export function foreignAmountsInPln(input: {
  netTotal: number;
  rate: unknown;
  lines: unknown;
}): AmountsInPln | null {
  if (typeof input.rate !== 'number' || !Number.isFinite(input.rate) || input.rate <= 0) return null;
  if (!Array.isArray(input.lines) || input.lines.length === 0) return null;
  const items: Array<{ vatRate: VatRate; netAmount: number; vatAmount: number }> = [];
  for (const line of input.lines) {
    if (!isRecord(line)) return null;
    const { vatRate, netAmount, vatAmount } = line;
    if (typeof vatRate !== 'string' || !VAT_RATES.includes(vatRate)) return null;
    if (typeof netAmount !== 'number' || typeof vatAmount !== 'number') return null;
    if (!Number.isFinite(netAmount) || !Number.isFinite(vatAmount)) return null;
    items.push({ vatRate: vatRate as VatRate, netAmount, vatAmount });
  }
  const netSum = roundToCents(items.reduce((s, l) => s + l.netAmount, 0));
  // Granica jednego grosza jak w walidatorze faktury: pozycje muszą się zgadzać z sumą faktury.
  if (!Number.isFinite(input.netTotal) || Math.abs(toGrosze(netSum) - toGrosze(input.netTotal)) > 1) return null;
  try {
    // `vatInPln` liczy kwotę razy kurs do grosza, połówka w górę; netto i podatek
    // liczone tak samo osobno dla każdej stawki (jak pola K_19 i K_20 w JPK_V7M).
    const groups = summarizeVatPerRate(items as never);
    const rate = input.rate;
    const net = roundToCents(groups.reduce((s, group) => s + vatInPln(group.netSum, rate), 0));
    const vat = roundToCents(groups.reduce((s, group) => s + vatInPln(group.vatSum, rate), 0));
    return { net, vat, gross: roundToCents(net + vat) };
  } catch {
    return null;
  }
}

/** Wiersz faktury sprzedaży z bazy, z kwotami w walucie dokumentu. */
export interface PlnConvertibleRow {
  currency?: string | null;
  net_total?: number | string | null;
  vat_total?: number | string | null;
  gross_total?: number | string | null;
  invoice_kind?: string | null;
  /** `fa3_data->exchangeRate` (alias zapytania) albo kurs w całym `fa3_data`. */
  fx_rate?: unknown;
  /** `fa3_data->lines` (alias zapytania) albo pozycje w całym `fa3_data`. */
  fx_lines?: unknown;
  fa3_data?: unknown;
}

/**
 * Wiersz w złotych: złote bez zmian, waluta obca po kursie z faktury (kwoty
 * `net_total`, `vat_total`, `gross_total`, waluta „PLN”, pola pomocnicze
 * kursu zdjęte). Odmowa jak `assertOutgoingInvoicesInPln`, gdy faktury nie da
 * się przeliczyć.
 */
export function outgoingRowToPln<T extends PlnConvertibleRow>(row: T): T {
  const currency = row.currency?.trim().toUpperCase();
  if (currency === 'PLN') {
    if (!('fx_rate' in row) && !('fx_lines' in row)) return row;
    const { fx_rate: _rate, fx_lines: _lines, ...zlote } = row;
    return zlote as unknown as T;
  }
  if (!currency || row.invoice_kind !== 'regular') throw new OutgoingInvoiceCurrencyNotSupportedError();
  const fa3 = isRecord(row.fa3_data) ? row.fa3_data : {};
  const exchangeRate = row.fx_rate ?? fa3.exchangeRate;
  const rate = isRecord(exchangeRate) ? exchangeRate.rate : undefined;
  const amounts = foreignAmountsInPln({
    netTotal: Number(row.net_total),
    rate,
    lines: row.fx_lines ?? fa3.lines,
  });
  if (!amounts) throw new OutgoingInvoiceCurrencyNotSupportedError();
  const { fx_rate: _rate, fx_lines: _lines, ...rest } = row;
  return {
    ...rest,
    currency: 'PLN',
    net_total: amounts.net,
    ...('vat_total' in row ? { vat_total: amounts.vat } : {}),
    gross_total: amounts.gross,
  } as unknown as T;
}

export function outgoingRowsToPln<T extends PlnConvertibleRow>(rows: readonly T[]): T[] {
  return rows.map(outgoingRowToPln);
}

/** Faktura eksportu (`JpkInvoice`) w kształcie potrzebnym do przeliczenia na złote. */
export interface PlnConvertibleExportInvoice {
  currency?: string | null;
  invoiceType: string;
  exchangeRate?: number;
  netTotal: number;
  vatTotal: number;
  grossTotal: number;
  lines: ReadonlyArray<{ vatRate: string; netAmount: number; vatAmount?: number }>;
}

/**
 * Faktura eksportu w złotych (KPiR w pliku Excel): złote bez zmian; zwykła faktura
 * w walucie obcej z kursem po kursie z faktury (`foreignAmountsInPln`); reszta odmowa.
 */
export function exportInvoiceToPln<T extends PlnConvertibleExportInvoice>(inv: T): T {
  if (inv.currency?.trim().toUpperCase() === 'PLN') return inv;
  if (!inv.currency || inv.invoiceType !== 'regular') throw new OutgoingInvoiceCurrencyNotSupportedError();
  // Stawki z VAT bez kwoty podatku pozycji to brak danych, nie zero (odmowa zamiast zgadywania).
  if (inv.lines.some((l) => l.vatAmount === undefined && ['23', '8', '5'].includes(l.vatRate))) {
    throw new OutgoingInvoiceCurrencyNotSupportedError();
  }
  const amounts = foreignAmountsInPln({
    netTotal: inv.netTotal,
    rate: inv.exchangeRate,
    lines: inv.lines.map((l) => ({ vatRate: l.vatRate, netAmount: l.netAmount, vatAmount: l.vatAmount ?? 0 })),
  });
  if (!amounts) throw new OutgoingInvoiceCurrencyNotSupportedError();
  return { ...inv, currency: 'PLN', netTotal: amounts.net, vatTotal: amounts.vat, grossTotal: amounts.gross };
}
