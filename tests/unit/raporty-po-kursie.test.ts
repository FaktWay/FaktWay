import ExcelJS from 'exceljs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/ksef/claim-environment', () => ({
  requireConfiguredKsefEnvironment: () => 'production',
}));

import {
  OutgoingInvoiceCurrencyNotSupportedError,
  outgoingRowToPln,
  outgoingRowsToPln,
} from '@/lib/exports/currency-guard';
import { generateKpirXlsx } from '@/lib/exports/kpir-generator';
import type { JpkInvoice } from '@/lib/exports/jpk-fa-generator';
import { summarizeJpkV7m } from '@/lib/exports/jpk-v7m-generator';
import { getKpirData } from '@/lib/reports/kpir-data';
import type { PageContext } from '@/lib/supabase/page-context';

/**
 * Krok 2.1 planu kompletnej aplikacji, raporty po kursie z faktury (D56, art. 31a
 * ust. 1 i 2 oraz art. 106e ust. 11 ustawy o VAT): faktura w walucie obcej z kursem
 * zapisanym przy fakturze wchodzi do KPiR i JPK_V7M w złotych (netto razy kurs,
 * podatek stawki razy kurs do grosza jak `P_14_xW`). Bez kursu, zaliczka, rozliczenie
 * i korekta w walucie dalej odmawiają (złoty przypadek G29 czeka na księgową).
 * Przykład liczbowy: 1000 EUR netto 23 % i 500 EUR netto 8 %, kurs 4,5005.
 */

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KURS = { rate: 4.5005, tableNo: '180/A/NBP/2026', tableDate: '2026-09-09' };
const POZYCJE = [
  { ordinal: 1, name: 'Usługa', unit: 'szt.', quantity: 1, unitPriceNet: 1000, netAmount: 1000, vatRate: '23', vatAmount: 230, grossAmount: 1230 },
  { ordinal: 2, name: 'Towar', unit: 'szt.', quantity: 1, unitPriceNet: 500, netAmount: 500, vatRate: '8', vatAmount: 40, grossAmount: 540 },
];
// 1500 × 4,5005 = 6750,75; 230 × 4,5005 = 1035,115 → 1035,12; 40 × 4,5005 = 180,02.
const NETTO_PLN = 6750.75;
const VAT_PLN = 1215.14;
const BRUTTO_PLN = 7965.89;

function eur(o: Record<string, unknown> = {}) {
  return {
    currency: 'EUR', net_total: 1500, vat_total: 270, gross_total: 1770, invoice_kind: 'regular',
    fx_rate: KURS, fx_lines: POZYCJE, ...o,
  };
}

describe('outgoingRowToPln: wiersz faktury sprzedaży w złotych po kursie z faktury', () => {
  it('EUR z kursem: netto razy kurs, VAT stawek razy kurs do grosza, brutto z sumy', () => {
    expect(outgoingRowToPln(eur())).toMatchObject({
      currency: 'PLN', net_total: NETTO_PLN, vat_total: VAT_PLN, gross_total: BRUTTO_PLN,
    });
  });

  it('kurs i pozycje z całego fa3_data też wystarczają', () => {
    const { fx_rate, fx_lines, ...reszta } = eur();
    const row = { ...reszta, fa3_data: { exchangeRate: fx_rate, lines: fx_lines } };
    expect(outgoingRowToPln(row)).toMatchObject({ currency: 'PLN', net_total: NETTO_PLN, gross_total: BRUTTO_PLN });
  });

  it('złote przechodzą bez zmian, także bez kursu', () => {
    const pln = { currency: 'PLN', net_total: 1000, vat_total: 230, gross_total: 1230 };
    expect(outgoingRowToPln(pln)).toEqual(pln);
  });

  it.each([
    ['brak kursu', eur({ fx_rate: undefined })],
    ['kurs zerowy', eur({ fx_rate: { ...KURS, rate: 0 } })],
    ['brak pozycji', eur({ fx_lines: undefined })],
    ['pozycje nie sumują się do netto', eur({ net_total: 1400 })],
    ['zaliczka', eur({ invoice_kind: 'advance' })],
    ['rozliczenie', eur({ invoice_kind: 'final' })],
    ['korekta', eur({ invoice_kind: 'correction' })],
    ['brak waluty', eur({ currency: null })],
  ])('odmawia: %s', (_nazwa, row) => {
    expect(() => outgoingRowToPln(row)).toThrow(OutgoingInvoiceCurrencyNotSupportedError);
  });

  it('lista: jedna faktura bez kursu zatrzymuje całość', () => {
    expect(() => outgoingRowsToPln([eur(), eur({ fx_rate: undefined })])).toThrow(OutgoingInvoiceCurrencyNotSupportedError);
    expect(outgoingRowsToPln([eur(), { currency: 'PLN', net_total: 10, vat_total: 2, gross_total: 12 }]).map((r) => r.net_total)).toEqual([NETTO_PLN, 10]);
  });
});

type Row = Record<string, unknown>;

function faktura(o: Row): Row {
  return {
    tenant_id: TENANT, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'production',
    issue_date: '2026-09-10', sale_date: '2026-09-10', advance_invoice_ids: [], buyer_data: null,
    internal_number: 'FV/1/2026', ...eur(), ...o,
  };
}

/** Atrapa PostgREST jak w `faktura-do-paragonu-raporty.test.ts`: pełne wiersze, aliasy są w wierszu. */
function client(invoices: Row[]) {
  const rows = invoices.map((r, i) => ({ id: `inv-${String(i).padStart(4, '0')}`, ...r }));
  return {
    from(table: string) {
      const preds: Array<(r: Row) => boolean> = [];
      let head = false;
      let count = false;
      const q: Record<string, unknown> = {};
      Object.assign(q, {
        select: (_c: string, o?: { head?: boolean; count?: string }) => { head = o?.head === true; count = o?.count === 'exact'; return q; },
        eq: (c: string, v: unknown) => (preds.push((r) => r[c] === v), q),
        is: (c: string, v: unknown) => (preds.push((r) => (r[c] ?? null) === v), q),
        in: (c: string, vs: unknown[]) => (preds.push((r) => vs.includes(r[c])), q),
        gte: (c: string, v: string) => (preds.push((r) => String(r[c]) >= v), q),
        lte: (c: string, v: string) => (preds.push((r) => String(r[c]) <= v), q),
        lt: (c: string, v: string) => (preds.push((r) => String(r[c]) < v), q),
        gt: (c: string, v: string) => (preds.push((r) => String(r[c]) > v), q),
        or: () => q,
        order: () => q,
        range: () => q,
        limit: () => q,
        then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => {
          const src = table === 'invoices' ? rows : [];
          const m = src.filter((r) => preds.every((p) => p(r)));
          return Promise.resolve({ data: head ? null : m, count: head ? 0 : count ? m.length : null, error: null }).then(ok, ko);
        },
      });
      return q;
    },
  } as unknown as PageContext['supabase'];
}

describe('KPiR w Raportach po kursie z faktury (getKpirData)', () => {
  it('faktura w EUR z kursem: przychód w złotych, raport nie jest wstrzymany', async () => {
    const data = await getKpirData(client([faktura({})]), TENANT, { month: '9', year: '2026' });
    expect(data.currencyBlocked).toBeNull();
    expect(data.invoices).toHaveLength(1);
    expect(data.invoices[0]).toMatchObject({ currency: 'PLN', net_total: NETTO_PLN, gross_total: BRUTTO_PLN });
  });

  it('faktura w EUR bez kursu dalej wstrzymuje raport', async () => {
    const data = await getKpirData(client([faktura({ fx_rate: undefined })]), TENANT, { month: '9', year: '2026' });
    expect(data.currencyBlocked).toMatch(/waluty PLN/);
  });
});

function jpk(o: Partial<JpkInvoice> = {}): JpkInvoice {
  return {
    invoiceNumber: 'FV/1/2026', currency: 'EUR', invoiceType: 'regular', issueDate: '2026-09-10', saleDate: '2026-09-10',
    buyerName: 'Klient', netTotal: 1500, vatTotal: 270, grossTotal: 1770, exchangeRate: KURS.rate,
    lines: [
      { position: 1, name: 'Usługa', unit: 'szt.', quantity: 1, unitPriceNet: 1000, netAmount: 1000, vatRate: '23', vatAmount: 230 },
      { position: 2, name: 'Towar', unit: 'szt.', quantity: 1, unitPriceNet: 500, netAmount: 500, vatRate: '8', vatAmount: 40 },
    ],
    ...o,
  } as JpkInvoice;
}

describe('JPK_V7M po kursie z faktury (summarizeJpkV7m)', () => {
  const baza = { expenses: [], previousSurplus: 0 };

  it('faktura w EUR z kursem: podatek należny to P_14_xW z faktury, 1215,14 zł → 1215 zł', () => {
    const s = summarizeJpkV7m({ ...baza, issuedInvoices: [jpk()] });
    expect(s.vatDue).toBe(1215);
  });

  it('ta sama faktura bez kursu odmawia', () => {
    expect(() => summarizeJpkV7m({ ...baza, issuedInvoices: [jpk({ exchangeRate: undefined })] })).toThrow(
      OutgoingInvoiceCurrencyNotSupportedError,
    );
  });

  it('zaliczka w walucie z kursem dalej odmawia (G29)', () => {
    expect(() => summarizeJpkV7m({ ...baza, issuedInvoices: [jpk({ invoiceType: 'advance' })] })).toThrow(
      OutgoingInvoiceCurrencyNotSupportedError,
    );
  });

  it('złote bez zmian: 230 + 40 = 270 zł', () => {
    const s = summarizeJpkV7m({ ...baza, issuedInvoices: [jpk({ currency: 'PLN', exchangeRate: undefined })] });
    expect(s.vatDue).toBe(270);
  });
});

describe('plik Excel KPiR po kursie z faktury (generateKpirXlsx)', () => {
  const dane = (issuedInvoices: JpkInvoice[]) => ({
    issuer: { name: 'Firma', nip: '1234567890' },
    periodStart: '2026-09-01',
    periodEnd: '2026-09-30',
    issuedInvoices,
    expenses: [],
  });

  it('przychód w kolumnie 7 to netto w złotych po kursie', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await generateKpirXlsx(dane([jpk()]))) as never);
    const tekst = JSON.stringify(wb.worksheets.map((sheet) => sheet.getSheetValues()));
    expect(tekst).toContain(String(NETTO_PLN));
    expect(tekst).not.toContain('1500');
  });

  it('bez kursu odmawia', async () => {
    await expect(generateKpirXlsx(dane([jpk({ exchangeRate: undefined })]))).rejects.toThrow(OutgoingInvoiceCurrencyNotSupportedError);
  });
});
