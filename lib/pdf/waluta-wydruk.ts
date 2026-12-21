/**
 * Wydruk faktury w walucie obcej (plan kompletnej aplikacji, krok 2.1, D56;
 * art. 31a ust. 1 i 2 oraz art. 106e ust. 11 ustawy o VAT). Czysta logika bez
 * bazy: czyta kurs zapisany przy fakturze (`fa3_data->exchangeRate`) i mówi,
 * czy dokument da się wydrukować z kursem. Wydruk bez kursu nie powstaje
 * (odmowa z wyjściem w `invoice-pdf.ts`), nigdy kurs „w przybliżeniu” ani 1.
 */

import { formatExchangeRate } from '@/lib/xml/invoice-calculator';
import type { Invoice, InvoiceExchangeRate } from '@/types/invoice';

/** Kurs z JSON-u faktury, tylko w pełnym kształcie; inaczej `undefined` (brak kursu). */
export function kursZDokumentu(raw: unknown): InvoiceExchangeRate | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.rate !== 'number' || typeof o.tableNo !== 'string' || typeof o.tableDate !== 'string') return undefined;
  if (o.tableNo.trim() === '' || !/^\d{4}-\d{2}-\d{2}$/.test(o.tableDate)) return undefined;
  try {
    formatExchangeRate(o.rate);
  } catch {
    return undefined;
  }
  return { rate: o.rate, tableNo: o.tableNo.trim(), tableDate: o.tableDate };
}

/**
 * Czy fakturę w walucie `currency` da się wydrukować z kursem: zwykła faktura VAT
 * z kursem z zapisu, z walutą płatności zgodną z walutą wiersza i bez paragonu
 * (reguły jak w `currencyErrors` generatora XML). Złote: zawsze `true`.
 */
export function wydrukZKursemMozliwy(invoice: Invoice, currency: string): boolean {
  if (currency === 'PLN') return true;
  return (
    invoice.type === 'VAT' &&
    invoice.receipt === undefined &&
    invoice.exchangeRate !== undefined &&
    invoice.payment?.currency === currency
  );
}

/** Kurs do druku: `4,2345` (co najmniej 4 miejsca, jak w tabeli NBP, do 6 jak w FA(3)). */
export function kursNaWydruku(rate: number): string {
  return rate.toLocaleString('pl-PL', { minimumFractionDigits: 4, maximumFractionDigits: 6 });
}
