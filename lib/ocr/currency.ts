/**
 * Koszt z dokumentu w walucie obcej — przeliczenie na złote (KPiR, JPK).
 *
 * Do 29.09 OCR miał polecenie „kwoty w PLN”: faktura za oprogramowanie
 * w EUR albo USD szła do KPiR z liczbą w euro jako złotówki (albo z kursem
 * „z głowy” modelu). Teraz OCR podaje walutę i kwoty z dokumentu, a
 * przeliczenie robi kurs średni NBP z ostatniego dnia roboczego PRZED datą
 * dokumentu (art. 11a ust. 2 PIT), z numerem tabeli zapisanym przy koszcie.
 *
 * VAT z dokumentu walutowego NIE idzie automatycznie do odliczenia: obcy
 * VAT nie jest do odliczenia w Polsce, a przy polskiej fakturze w walucie
 * podatek w złotych jest osobno na fakturze (P_14_xW) i OCR go nie odczyta
 * pewnie — człowiek to potwierdza.
 */

import { describeMissingRate, stampRate, type RateLookup, type RateStamp } from '@/lib/flo/nbp';
import { przeliczNaPln } from '@/lib/ksiegowosc/ewidencja';
import { toGrosze } from '@/lib/xml/invoice-calculator';

export const HOME_CURRENCY = 'PLN';

export interface DocumentAmounts {
  currency?: string | null;
  net_amount: number;
  vat_amount: number;
  gross_amount: number;
}

export type CostInPln =
  | {
      /** Kwoty gotowe do KPiR. */
      kind: 'pln';
      net: number;
      vat: number;
      gross: number;
      /** Ile VAT-u wolno odliczyć — przy walucie obcej zero do potwierdzenia. */
      vatDeductible: number | null;
      fx: RateStamp | null;
      /** Zdanie do pola „uwagi” wydatku — skąd kwota w złotych. */
      note: string | null;
    }
  | {
      /** Kursu nie ma — kwoty zostają w walucie dokumentu i NIE mogą trafić do KPiR. */
      kind: 'missing_rate';
      note: string;
    };

export function documentCurrency(doc: Pick<DocumentAmounts, 'currency'>): string {
  const code = doc.currency?.trim().toUpperCase();
  return code && /^[A-Z]{3}$/.test(code) ? code : HOME_CURRENCY;
}

/** Kolumny `expenses`, z których `storedGrossPln` czyta kwotę i jej walutę. */
export const STORED_GROSS_COLUMNS =
  'gross_amount, currency:ocr_extracted_data->>currency, fx:ocr_extracted_data->fx, pln_confirmation:ocr_extracted_data->pln_confirmation';

/** Ślad w JSON-ie, który coś mówi: pusty obiekt albo tablica niczego nie dowodzi. */
function asTrace(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return Object.keys(value).length > 0 ? (value as Record<string, unknown>) : null;
}

/**
 * Brutto zapisanego kosztu w złotych albo `null`, gdy złotych nie znamy.
 * Kurs przy koszcie (`fx`) albo złote potwierdzone przez klienta
 * (`pln_confirmation`) znaczą, że `gross_amount` jest już w złotych.
 */
export function storedGrossPln(row: Record<string, unknown>): number | null {
  const currency = documentCurrency({ currency: typeof row.currency === 'string' ? row.currency : null });
  const mid = asTrace(row.fx)?.mid;
  const converted = typeof mid === 'number' && Number.isFinite(mid) && mid > 0;
  const confirmed = asTrace(row.pln_confirmation) !== null;
  const gross = Number(row.gross_amount ?? 0);
  return (currency === HOME_CURRENCY || converted || confirmed) && Number.isFinite(gross) ? gross : null;
}

function plMoney(n: number, digits = 2): string {
  return n.toLocaleString('pl-PL', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/**
 * Kurs NBP do notatki kosztu: wszystkie miejsca, którymi liczy `przeliczNaPln`
 * (do ośmiu: IDR ma osiem, HUF, JPY i KRW sześć, FZ-020), i co najmniej cztery,
 * jak w tabeli A. Dotąd cztery na sztywno: notatka „po kursie 0,0110” przy koszcie
 * policzonym kursem 0,011023 nie była śladem kursu (KWN-01).
 */
function kursTekst(mid: number): string {
  return mid.toLocaleString('pl-PL', { minimumFractionDigits: 4, maximumFractionDigits: 8, useGrouping: false });
}

/**
 * Kwoty wydatku w złotych. `vatDeductible: null` przy złotówkach znaczy
 * „reguła jak dotąd” (decyduje wołający, np. zwolnienie z VAT).
 */
export function costInPln(doc: DocumentAmounts, issueDate: string, lookup: RateLookup | null): CostInPln {
  const currency = documentCurrency(doc);
  if (currency === HOME_CURRENCY) {
    return { kind: 'pln', net: doc.net_amount, vat: doc.vat_amount, gross: doc.gross_amount, vatDeductible: null, fx: null, note: null };
  }
  if (!lookup || !lookup.found) {
    const why = lookup && !lookup.found ? describeMissingRate(lookup.reason, currency, issueDate) : `Brak kursu ${currency}.`;
    return {
      kind: 'missing_rate',
      note: `Kwoty w ${currency} (${plMoney(doc.gross_amount)} brutto) — nie przeliczone na złote. ${why} Do czasu poprawki wydatek nie jest liczony do KPiR.`,
    };
  }

  const { rate } = lookup;
  // Kwota razy kurs jedną funkcją na groszach (`przeliczNaPln`, NZ-KURS-03): połówka grosza od zera, bez błędu float (FZ-019).
  const netGr = przeliczNaPln(toGrosze(doc.net_amount), rate.mid);
  const grossGr = przeliczNaPln(toGrosze(doc.gross_amount), rate.mid);
  const net = netGr / 100;
  const gross = grossGr / 100;
  // VAT jako różnica, w groszach: suma w złotych zgadza się co do grosza.
  const vat = (grossGr - netGr) / 100;
  return {
    kind: 'pln',
    net,
    vat,
    gross,
    vatDeductible: 0,
    fx: stampRate(rate, issueDate),
    note: `Przeliczono z ${plMoney(doc.gross_amount)} ${currency} brutto po kursie ${kursTekst(rate.mid)} (tabela ${rate.tableNo} z ${rate.effectiveDate}). VAT z dokumentu w walucie nie jest odliczany automatycznie — sprawdź.`,
  };
}
