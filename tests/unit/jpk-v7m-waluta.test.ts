import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MemoryTables, Row } from './helpers/baza-w-pamieci';

const db = vi.hoisted(() => ({ tables: {} as MemoryTables }));
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => memoryClient(db.tables) };
});

import { assertOutgoingInvoicesInPln, JPK_V7M_CURRENCY_REFUSAL_PREFIX, OutgoingInvoiceCurrencyNotSupportedError } from '@/lib/exports/currency-guard';
import { sprawdzJpkV7m } from '@/lib/bezpieczniki/jpk-v7m';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import type { JpkInvoice } from '@/lib/exports/jpk-fa-generator';
import { generateJpkV7m, summarizeJpkV7m, type JpkV7mInputData } from '@/lib/exports/jpk-v7m-generator';
import { validateJpkV7m } from '@/lib/exports/jpk-v7m-validator';
import { buildInvoiceFromForm } from '@/lib/invoices/build-from-form';
import { invoiceFormSchema, type InvoiceFormValues } from '@/lib/schemas/invoice-form';

/**
 * Oznaczenia GTU w JPK_V7M(3): plan kompletnej aplikacji, krok 2.6, część
 * 2b-2 (RP-JPK-GTU-01). Reguły tylko ze źródeł urzędowych:
 *
 * - § 10 ust. 3 rozporządzenia MFiR z 15.10.2019 (Dz.U. 2019 poz. 1988):
 *   ewidencja zawiera oznaczenia dostaw i usług 01-13; XSD JPK_V7M(3) w repo
 *   (`lib/exports/schemas/jpk-v7m3/schemat.xsd`): w wierszu sprzedaży po
 *   `TypDokumentu` sekwencja GTU_01..GTU_13 (`TWybor1`, wartość 1), przed
 *   procedurami i polami K_;
 * - MF, „Pytania i odpowiedzi JPK_VAT z deklaracją” (podatki.gov.pl, odczyt
 *   14.11.2026, oznaczenia GTU): wiele oznaczeń dla jednej faktury bez
 *   dzielenia jej na wpisy (pyt. 2); oznaczeniu podlegają też faktury FP
 *   (pyt. 3); faktura korygująca dostaje GTU, gdy dotyczy towaru albo usługi
 *   z GTU, a korekta samych pozycji bez GTU nie (pyt. 8).
 *
 * Korekta dostaje kody pozycji, których dotyczy (część 2b-3,
 * `tests/unit/jpk-v7m-gtu-korekta.test.ts`). Tu korekta bez koperty i korekta
 * faktury z importu, których oznaczeń pozycji FaktWay nie zna: odmowa
 * z wyjściem, a nie zgadywanie.
 *
 * Prawdziwa ścieżka: wartości formularza przez schemat (`invoiceFormSchema`)
 * i budowanie faktury (`buildInvoiceFromForm`) do `fa3_data`, odczyt eksportu
 * (`fetchInvoicesForExport`), plik z walidacją XSD MF i strażnikiem
 * (`sprawdzJpkV7m`). Atrapa tylko bazy (w pamięci).
 */

const T = 'firma-waluta';
const NIP = '1234567890';
const KSEF = (n: number) => `${NIP}-20261105-0100001AF6${String(n).padStart(2, '0')}-B${n % 10}`;

const TENANT = { id: T, nip: NIP, name: 'Firma testowa', address: { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' } };

type Pozycja = InvoiceFormValues['lines'][number];
const pozycja = (o: Partial<Pozycja> = {}): Pozycja => ({ name: 'Usługa', unit: 'usł.', quantity: 1, unitPriceNet: 1000, vatRate: '23', ...o });

/** Wartości formularza zwykłej faktury (nabywca z przykładów testów formularza). */
function formularz(numer: string, lines: Pozycja[], o: Partial<InvoiceFormValues> = {}): InvoiceFormValues {
  return {
    internalNumber: numer,
    issueDate: '2026-11-05',
    saleDate: '',
    buyerNip: '5252241585',
    buyerName: 'Klient Sp. z o.o.',
    buyerAddressLine1: 'ul. B 2',
    buyerAddressLine2: '00-002 Warszawa',
    buyerEmail: '',
    buyerIsConsumer: false,
    buyerPesel: '',
    buyerIdDocument: '',
    paymentMethod: 'transfer',
    paymentDueDate: '2026-11-19',
    bankAccount: 'PL61109010140000071219812874',
    notes: '',
    splitPayment: false,
    lines,
    ...o,
  };
}

let ksefLicznik = 0;

/** Faktura z formularza tak, jak zapisuje ją aplikacja: schemat, budowanie, wiersz z `fa3_data`. */
function zFormularza(numer: string, lines: Pozycja[], o: Partial<InvoiceFormValues> = {}, wiersz: Row = {}): Row {
  const parsed = invoiceFormSchema.safeParse(formularz(numer, lines, o));
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const invoice = buildInvoiceFromForm(parsed.data, TENANT, null, false);
  return {
    id: `inv-${numer}`,
    tenant_id: T,
    direction: 'outgoing',
    invoice_kind: 'regular',
    invoice_type: 'VAT',
    origin: 'app',
    ksef_status: 'accepted',
    ksef_environment: 'test',
    currency: 'PLN',
    internal_number: numer,
    ksef_number: KSEF(++ksefLicznik),
    issue_date: invoice.issueDate,
    sale_date: invoice.saleDate ?? null,
    buyer_nip: invoice.buyer.nip ?? null,
    buyer_data: invoice.buyer,
    seller_data: invoice.seller,
    net_total: invoice.netTotal,
    vat_total: invoice.vatTotal,
    gross_total: invoice.grossTotal,
    fa3_data: invoice,
    parent_invoice_id: null,
    correction_type: null,
    special_data: null,
    advance_invoice_ids: [],
    ...wiersz,
  };
}

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  ksefLicznik = 0;
  db.tables = {
    tenants: [{ id: T, nip: NIP, name: 'Firma testowa', address_json: null }],
    invoices: [],
    invoice_line_items: [],
    expenses: [],
  };
});

async function dane() {
  return fetchInvoicesForExport({ tenantId: T, periodStart: '2026-11-01', periodEnd: '2026-11-30', direction: 'issued' });
}

function plik(issuedInvoices: JpkInvoice[]): JpkV7mInputData {
  return {
    issuer: { nip: NIP, name: 'Firma testowa', email: 'biuro@example.test', taxOfficeCode: '1433' },
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    generatedAt: new Date('2026-12-05T10:00:00Z'),
    issuedInvoices,
    expenses: [],
    previousSurplus: 0,
  };
}

const wiersze = (xml: string) => [...xml.matchAll(/<SprzedazWiersz>([\s\S]*?)<\/SprzedazWiersz>/g)].map((m) => m[1]!);
const wierszFaktury = (xml: string, numer: string) =>
  wiersze(xml).find((w) => w.includes(`<DowodSprzedazy>${numer}</DowodSprzedazy>`)) ?? '';
/** Oznaczenia GTU wiersza w kolejności pliku, z wartością („GTU_06=1”). */

async function bezUwag(xml: string) {
  expect((await validateJpkV7m(xml)).errors).toEqual([]);
  expect(sprawdzJpkV7m(xml, '2026-11')).toEqual([]);
}


/**
 * JPK_V7M(3) z fakturami w walucie obcej: plan kompletnej aplikacji, krok 2.1,
 * decyzja D56 punkt 5 (RP-WAL-01). Podstawa (K_19 i dalej) to netto w walucie
 * razy kurs z faktury (art. 31a ustawy o VAT), podatek (K_20 i dalej) to kwota
 * podatku w złotych `P_14_xW`: podatek stawki w walucie razy kurs, do grosza
 * (art. 106e ust. 11; przykład MF nr 20: 3118,80 x 4,5005 = 14 036,16).
 * Reguła z D56, pewność średnia (podział K_19 i K_20) do potwierdzenia przez
 * księgową na G29 przed włączeniem u klientów. Zaliczka, rozliczenie i korekta
 * w walucie czekają na G29: odmowa z wyjściem. Prawdziwa ścieżka: wiersz
 * `invoices` z `fa3_data.exchangeRate`, `fetchInvoicesForExport`, plik z XSD MF
 * i strażnikiem. Atrapa tylko bazy.
 */
function wEur(numer: string, lines: Pozycja[], kurs: number | null = 4.5005, wiersz: Row = {}): Row {
  const w = zFormularza(numer, lines);
  const fa3 = w.fa3_data as Record<string, unknown>;
  return {
    ...w,
    currency: 'EUR',
    fa3_data: {
      ...fa3,
      payment: { ...(fa3.payment as object), currency: 'EUR' },
      ...(kurs === null ? {} : { exchangeRate: { rate: kurs, tableNo: '214/A/NBP/2026', tableDate: '2026-11-04' } }),
    },
    ...wiersz,
  };
}

describe('JPK_V7M(3): faktura w walucie obcej (krok 2.1, D56)', () => {
  it('EUR 1000 netto, 23%, kurs 4,5005: K_19 4500,50, K_20 1035,12 (podatek 230 x kurs); deklaracja P_19 4501, P_20 1035; XSD i strażnik bez uwag', async () => {
    db.tables.invoices!.push(wEur('FV/1/11/2026', [pozycja()]));
    const faktury = (await dane()).issuedInvoices;
    const xml = generateJpkV7m(plik(faktury));
    await bezUwag(xml);
    const w = wierszFaktury(xml, 'FV/1/11/2026');
    expect(w).toContain('<K_19>4500.50</K_19>');
    expect(w).toContain('<K_20>1035.12</K_20>');
    expect(xml).toContain('<PodatekNalezny>1035.12</PodatekNalezny>');
    expect(xml).toContain('<P_19>4501</P_19>');
    expect(xml).toContain('<P_20>1035</P_20>');
    expect(summarizeJpkV7m(plik(faktury)).vatDue).toBe(1035);
  });

  it('podatek to VAT stawki w walucie razy kurs, nie suma przeliczonych pozycji: dwie pozycje po 33,33 EUR, kurs 4,4321', async () => {
    db.tables.invoices!.push(wEur('FV/2/11/2026', [pozycja({ unitPriceNet: 33.33 }), pozycja({ unitPriceNet: 33.33 })], 4.4321));
    const xml = generateJpkV7m(plik((await dane()).issuedInvoices));
    await bezUwag(xml);
    const w = wierszFaktury(xml, 'FV/2/11/2026');
    // VAT w EUR 7,67 + 7,67 = 15,34; 15,34 x 4,4321 = 67,99 (przeliczone osobno wyszłoby 67,98).
    expect(w).toContain('<K_19>295.44</K_19>');
    expect(w).toContain('<K_20>67.99</K_20>');
  });

  it('faktura w złotych i w EUR w jednym pliku: sumy deklaracji dodają złote', async () => {
    db.tables.invoices!.push(zFormularza('FV/3/11/2026', [pozycja()]), wEur('FV/4/11/2026', [pozycja()]));
    const xml = generateJpkV7m(plik((await dane()).issuedInvoices));
    await bezUwag(xml);
    expect(xml).toContain('<P_19>5501</P_19>'); // 1000 + 4500,50 = 5500,50
    expect(xml).toContain('<P_20>1265</P_20>'); // 230 + 1035,12 = 1265,12
    expect(xml).toContain('<PodatekNalezny>1265.12</PodatekNalezny>');
  });

  it('stawki bez podatku (0 i zw) idą po kursie, bez podatku', async () => {
    db.tables.invoices!.push(wEur('FV/5/11/2026', [pozycja({ vatRate: '0' }), pozycja({ vatRate: 'zw', unitPriceNet: 200 })]));
    const xml = generateJpkV7m(plik((await dane()).issuedInvoices));
    const w = wierszFaktury(xml, 'FV/5/11/2026');
    expect(w).toContain('<K_13>4500.50</K_13>');
    expect(w).toContain('<K_10>900.10</K_10>');
    expect(w).not.toContain('<K_20>');
  });

  it('odczyt: kurs z fa3_data.exchangeRate trafia do faktury eksportu, a faktura w złotych go nie ma', async () => {
    db.tables.invoices!.push(wEur('FV/6/11/2026', [pozycja()]), zFormularza('FV/7/11/2026', [pozycja()]));
    const [eur, pln] = (await dane()).issuedInvoices;
    expect(eur!.currency).toBe('EUR');
    expect(eur!.exchangeRate).toEqual({ rate: 4.5005, tableNo: '214/A/NBP/2026', tableDate: '2026-11-04' });
    expect(pln!.exchangeRate).toBeUndefined();
  });

  const odmowa = (numer: string) => new RegExp(`^${JPK_V7M_CURRENCY_REFUSAL_PREFIX} ${numer.replace(/\//g, '\\/')}`);

  it('EUR bez kursu w dokumencie: odmowa z numerem i wyjściem, nie zgadywanie złotych', async () => {
    db.tables.invoices!.push(wEur('FV/8/11/2026', [pozycja()], null));
    const faktury = (await dane()).issuedInvoices;
    expect(() => generateJpkV7m(plik(faktury))).toThrow(odmowa('FV/8/11/2026'));
    expect(() => summarizeJpkV7m(plik(faktury))).toThrow(OutgoingInvoiceCurrencyNotSupportedError);
  });

  it('kurs zerowy, ujemny albo z więcej niż 6 miejscami: odmowa', async () => {
    for (const kurs of [0, -4.5, 4.1234567]) {
      db.tables.invoices = [wEur('FV/9/11/2026', [pozycja()], kurs)];
      const faktury = (await dane()).issuedInvoices;
      expect(() => generateJpkV7m(plik(faktury))).toThrow(odmowa('FV/9/11/2026'));
    }
  });

  it('zaliczka, faktura końcowa i korekta w walucie: odmowa do czasu G29', async () => {
    const baza = wEur('FV/10/11/2026', [pozycja()]);
    for (const wiersz of [
      { invoice_kind: 'advance', invoice_type: 'ZAL' },
      { invoice_kind: 'final', invoice_type: 'ROZ' },
      { invoice_kind: 'correction', invoice_type: 'KOR' },
    ]) {
      db.tables.invoices = [{ ...baza, ...wiersz }];
      const faktury = (await dane()).issuedInvoices;
      expect(() => generateJpkV7m(plik(faktury))).toThrow(OutgoingInvoiceCurrencyNotSupportedError);
    }
  });

  it('faktura z importu KSeF w walucie: odmowa (import nie zna kursu z faktury)', async () => {
    db.tables.invoices!.push(wEur('FV/11/11/2026', [pozycja()], 4.5005, { origin: 'ksef_import' }));
    const faktury = (await dane()).issuedInvoices;
    expect(() => generateJpkV7m(plik(faktury))).toThrow(OutgoingInvoiceCurrencyNotSupportedError);
  });

  it('brak waluty w danych i waluta „pln” małymi: brak nie potwierdza złotych (odmowa), małe litery tak', () => {
    const base = { invoiceNumber: 'FV/12', invoiceType: 'regular', issueDate: '2026-11-05', buyerName: 'K', netTotal: 100, vatTotal: 23, grossTotal: 123,
      lines: [{ position: 1, name: 'U', unit: 'szt.', quantity: 1, unitPriceNet: 100, netAmount: 100, vatRate: '23' }] } as unknown as JpkInvoice;
    expect(() => generateJpkV7m(plik([{ ...base, currency: null }]))).toThrow(OutgoingInvoiceCurrencyNotSupportedError);
    expect(() => generateJpkV7m(plik([{ ...base, currency: ' pln ' }]))).not.toThrow();
  });

  it('raporty w złotych bez zmian: strażnik PLN dalej odmawia faktury w EUR', () => {
    expect(() => assertOutgoingInvoicesInPln([{ currency: 'EUR' }])).toThrow(OutgoingInvoiceCurrencyNotSupportedError);
  });
});
