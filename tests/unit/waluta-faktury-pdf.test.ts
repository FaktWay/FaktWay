import PDFDocument from 'pdfkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  load: vi.fn(), save: vi.fn(), render: vi.fn(), flag: vi.fn(),
  exists: vi.fn(), download: vi.fn(), upload: vi.fn(), offlineQueueEntry: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => {
        const query = { eq: () => query, maybeSingle: async () => ({ data: mocks.row, error: null }) };
        return query;
      },
    }),
  }),
}));

import { loadInvoiceForPdf } from '@/lib/pdf/invoice-data';
import { renderInvoicePdf } from '@/lib/pdf/invoice-renderer';
import { kursZDokumentu, wydrukZKursemMozliwy } from '@/lib/pdf/waluta-wydruk';
import type { Invoice } from '@/types/invoice';

/**
 * Krok 2.1 (D56), wydruk faktury w walucie obcej: kwoty w walucie, VAT w złotych
 * po kursie z faktury (art. 106e ust. 11 ustawy o VAT) i wiersz z kursem i tabelą
 * NBP (art. 31a). Bez kursu albo przy wyłączniku walut wydruk dostaje odmowę FZ-021.
 */

const KURS = { rate: 4.3, tableNo: '228/A/NBP/2026', tableDate: '2026-11-26' };

function faktura(z: Partial<Invoice> = {}, currency = 'EUR'): Invoice {
  return {
    internalNumber: 'FV 1/11/2026', type: 'VAT', issueDate: '2026-11-27', saleDate: '2026-11-27',
    seller: { nip: '5260001246', name: 'Sprzedawca', address: { countryCode: 'PL', addressLine1: 'ul. A 1', addressLine2: '00-001 Warszawa' } },
    buyer: { nip: '5252241585', name: 'Nabywca', address: { countryCode: 'DE', addressLine1: 'Hauptstr. 1', addressLine2: '10115 Berlin' } },
    lines: [{ ordinal: 1, name: 'Usługa', unit: 'szt', quantity: 1, unitPriceNet: 1000, netAmount: 1000, vatRate: '23', vatAmount: 230, grossAmount: 1230 }],
    netTotal: 1000, vatTotal: 230, grossTotal: 1230,
    payment: { amountDue: 1230, currency, dueDate: '2026-12-11', method: 'transfer', bankAccount: 'PL61109010140000071219812874' },
    ...(currency === 'PLN' ? {} : { exchangeRate: KURS }),
    ...z,
  } as Invoice;
}

async function wydrukowane(invoice: Invoice): Promise<string[]> {
  const text = vi.spyOn(PDFDocument.prototype, 'text');
  await renderInvoicePdf(invoice);
  return text.mock.calls.map((c) => String(c[0]));
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

describe('renderer: faktura w walucie obcej', () => {
  it('kwoty w walucie, VAT w złotych po kursie (230 × 4,3 = 989,00) i wiersz z tabelą NBP', async () => {
    const t = await wydrukowane(faktura());
    expect(t).toContain('Kurs: 1 EUR = 4,3000 PLN (tabela NBP nr 228/A/NBP/2026 z dnia 2026-11-26)');
    expect(t.some((x) => /^Do zapłaty: 1\s?230,00 EUR$/.test(x))).toBe(true);
    expect(t.some((x) => /netto 1\s?000,00  VAT 230,00 EUR {2}\(VAT 989,00 PLN\)/.test(x))).toBe(true);
    expect(t.some((x) => x.includes('PLN') && x.startsWith('Do zapłaty'))).toBe(false);
  });

  it('kurs wpisany ręcznie: napis o ręcznym kursie i dniu kursu, bez udawania tabeli NBP', async () => {
    const t = await wydrukowane(faktura({ exchangeRate: { rate: 4.25, tableNo: 'wpisany ręcznie', tableDate: '2026-11-26' } }));
    expect(t).toContain('Kurs: 1 EUR = 4,2500 PLN (kurs wpisany ręcznie, dzień kursu 2026-11-26)');
    expect(t.some((x) => x.includes('tabela NBP'))).toBe(false);
  });

  it('złote: bez wiersza z kursem, „Do zapłaty” w PLN jak dotąd', async () => {
    const t = await wydrukowane(faktura({}, 'PLN'));
    expect(t.some((x) => x.startsWith('Kurs:'))).toBe(false);
    expect(t.some((x) => /^Do zapłaty: 1\s?230,00 PLN$/.test(x))).toBe(true);
  });
});

describe('loader: kurs z fa3_data', () => {
  const wiersz = (o: Record<string, unknown>) => ({
    id: 'inv-1', tenant_id: 'ten-1', internal_number: 'FV 1/11/2026', invoice_type: 'VAT', issue_date: '2026-11-27',
    net_total: 1000, vat_total: 230, gross_total: 1230, currency: 'EUR', seller_data: {}, buyer_data: {}, payment_data: { currency: 'EUR' },
    invoice_line_items: [], ...o,
  });

  it('czyta kurs w pełnym kształcie, a zły kształt, kurs zerowy i ponad 6 miejsc to brak kursu', async () => {
    mocks.row = wiersz({ exchange_rate: KURS });
    expect((await loadInvoiceForPdf('inv-1', 'ten-1'))?.invoice.exchangeRate).toEqual(KURS);
    for (const zly of [null, 'x', [], { rate: 4.3 }, { ...KURS, rate: 0 }, { ...KURS, rate: 4.1234567 }, { ...KURS, tableDate: '26.11.2026' }, { ...KURS, tableNo: ' ' }]) {
      mocks.row = wiersz({ exchange_rate: zly });
      expect((await loadInvoiceForPdf('inv-1', 'ten-1'))?.invoice.exchangeRate, JSON.stringify(zly)).toBeUndefined();
    }
    expect(kursZDokumentu(KURS)).toEqual(KURS);
  });
});

describe('wydrukZKursemMozliwy', () => {
  it('zwykła VAT z kursem i zgodną walutą tak; bez kursu, korekta, paragon i inna waluta płatności nie', () => {
    expect(wydrukZKursemMozliwy(faktura(), 'EUR')).toBe(true);
    expect(wydrukZKursemMozliwy(faktura({ exchangeRate: undefined }), 'EUR')).toBe(false);
    expect(wydrukZKursemMozliwy(faktura({ type: 'KOR' }), 'EUR')).toBe(false);
    expect(wydrukZKursemMozliwy(faktura({ receipt: { number: '1', date: '2026-11-27' } as never }), 'EUR')).toBe(false);
    expect(wydrukZKursemMozliwy(faktura(), 'USD')).toBe(false);
    expect(wydrukZKursemMozliwy(faktura({}, 'PLN'), 'PLN')).toBe(true);
  });
});

describe('generateInvoicePdf: waluta obca za wyłącznikiem', () => {
  const dane = (invoice: Invoice, currency = 'EUR') => ({
    invoice, tenantId: 'tenant-a', invoiceId: 'invoice', issueDate: '2026-11-27', ksefNumber: null, ksefStatus: 'draft',
    internalNumberMissing: false, offlineIdempotencyKey: null, sellerNip: '5260001246', xmlSha256Hex: null,
    correctedInvoice: null, receiptInvoiceMarker: false, pdfStoragePath: null, pdfGeneratedAt: null,
    updatedAt: '2026-11-27T10:00:00Z', currency,
  });

  async function wolaj(invoice: Invoice, flag: () => Promise<boolean>) {
    vi.resetModules();
    vi.doMock('@/lib/pdf/invoice-data', () => ({ loadInvoiceForPdf: mocks.load, saveInvoicePdfPath: mocks.save, invoiceHasOfflineQueueEntry: mocks.offlineQueueEntry }));
    vi.doMock('@/lib/pdf/invoice-renderer', () => ({ renderInvoicePdf: mocks.render }));
    vi.doMock('@/lib/invoices/waluty-wylacznik', () => ({ czyWalutyWlaczone: flag }));
    vi.doMock('@/lib/pdf/pdf-storage', async (orig) => ({
      ...(await orig<typeof import('@/lib/pdf/pdf-storage')>()),
      invoicePdfExists: mocks.exists, downloadInvoicePdf: mocks.download, uploadInvoicePdf: mocks.upload,
    }));
    mocks.load.mockResolvedValue(dane(invoice));
    mocks.render.mockResolvedValue(Buffer.from('nowy'));
    mocks.exists.mockResolvedValue(false);
    mocks.offlineQueueEntry.mockResolvedValue(false);
    const { generateInvoicePdf } = await import('@/lib/pdf/invoice-pdf');
    return generateInvoicePdf('invoice', 'tenant-a');
  }

  it('wyłącznik włączony i kurs przy fakturze: wydruk powstaje', async () => {
    expect(await wolaj(faktura(), async () => true)).toMatchObject({ success: true });
    expect(mocks.render).toHaveBeenCalled();
  });

  it('wyłącznik wyłączony albo błąd jego odczytu: odmowa FZ-021 z wyjściem, bez wydruku', async () => {
    for (const flag of [async () => false, async () => { throw new Error('baza'); }]) {
      vi.clearAllMocks();
      const wynik = await wolaj(faktura(), flag);
      expect(wynik).toMatchObject({ success: false, code: 'CURRENCY_NOT_SUPPORTED' });
      expect(mocks.render).not.toHaveBeenCalled();
    }
  });

  it('wyłącznik włączony, ale brak kursu przy fakturze (np. zakup z KSeF): odmowa, bez wydruku', async () => {
    const wynik = await wolaj(faktura({ exchangeRate: undefined }), async () => true);
    expect(wynik).toMatchObject({ success: false, code: 'CURRENCY_NOT_SUPPORTED' });
    expect(mocks.render).not.toHaveBeenCalled();
  });
});
