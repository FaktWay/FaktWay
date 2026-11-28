import { describe, expect, it } from 'vitest';

import { parseFa3Xml } from '@/lib/import/fa3-parser';
import {
  buildImportedInvoiceRow,
  importedInvoiceContent,
  paymentInfoFromParsed,
  type ImportedInvoiceRowInput,
} from '@/lib/import/imported-invoice-row';
import { extractUniqueProducts } from '@/lib/import/import-engine';
import { classifyDiscovered } from '@/lib/ksef/history-sync/classify';

import { historyClient, historyDb } from './helpers/historia-ksef-baza';

/**
 * Import faktur w walucie obcej z KSeF (plan kompletnej aplikacji, krok 2.1, D56).
 * Za wyłącznikiem `foreignCurrencyEnabled` (domyślnie wyłączonym) parser przyjmuje
 * plik z `KodWaluty` innym niż PLN i zapisuje: kod waluty, kwoty w tej walucie
 * (tak jak w pliku), kurs z każdej pozycji (`FaWiersz/KursWaluty`) i podatek
 * w złotych (`P_14_xW`) wprost z pliku. Nic nie przeliczamy i nie zgadujemy:
 * kurs i VAT w złotych to wartości faktury wystawcy. Bez wyłącznika zostaje
 * odmowa z powodem (`faktura w walucie …`).
 */

const fa3 = (opts: { waluta?: string; kursy?: (string | undefined)[]; vatPln?: string | null } = {}) => {
  const kursy = opts.kursy ?? ['4.5005'];
  const wiersze = kursy
    .map(
      (k, i) =>
        `<FaWiersz><NrWierszaFa>${i + 1}</NrWierszaFa><P_7>Usługa ${i + 1}</P_7><P_8A>szt.</P_8A><P_8B>1</P_8B><P_9A>1000</P_9A><P_11>1000.00</P_11><P_12>23</P_12>${k === undefined ? '' : `<KursWaluty>${k}</KursWaluty>`}</FaWiersz>`,
    )
    .join('\n    ');
  const vatPln = opts.vatPln === undefined ? '1035.12' : opts.vatPln;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Faktura xmlns="http://crd.gov.pl/wzor/2025/06/25/13775/">
  <Podmiot1><DaneIdentyfikacyjne><NIP>5260001246</NIP><Nazwa>Sprzedawca</Nazwa></DaneIdentyfikacyjne></Podmiot1>
  <Podmiot2><DaneIdentyfikacyjne><NIP>7740001454</NIP><Nazwa>Nabywca</Nazwa></DaneIdentyfikacyjne></Podmiot2>
  <Fa>
    ${opts.waluta === undefined ? '' : `<KodWaluty>${opts.waluta}</KodWaluty>`}
    <P_1>2026-09-15</P_1>
    <P_2>FV/1/2026</P_2>
    <P_13_1>1000.00</P_13_1>
    <P_14_1>230.00</P_14_1>
    ${vatPln === null ? '' : `<P_14_1W>${vatPln}</P_14_1W>`}
    <P_15>1230.00</P_15>
    <RodzajFaktury>VAT</RodzajFaktury>
    ${wiersze}
  </Fa>
</Faktura>`;
};

const dozwolone = { allowForeignCurrency: true } as const;

describe('parseFa3Xml: waluta obca przy włączonym wyłączniku', () => {
  it('bez opcji nadal odmowa z powodem (wyłącznik wyłączony)', () => {
    expect(() => parseFa3Xml(fa3({ waluta: 'EUR' }))).toThrow('faktura w walucie EUR');
  });

  it('z opcją: kod waluty, kwoty w walucie jak w pliku, kurs z pozycji i VAT w złotych z pliku', () => {
    const r = parseFa3Xml(fa3({ waluta: 'eur ' }), dozwolone);
    expect(r.currency).toBe('EUR');
    expect(r.totals).toMatchObject({ netTotal: 1000, vatTotal: 230, grossTotal: 1230 });
    expect(r.foreignCurrency).toEqual({
      code: 'EUR',
      lineRates: ['4.5005'],
      vatPln: { P_14_1W: '1035.12' },
    });
    expect(r.warnings.join('\n')).not.toContain('kursu');
  });

  it('kursy różne w pozycjach zostają przy swoich pozycjach, w kolejności pliku', () => {
    const r = parseFa3Xml(fa3({ waluta: 'USD', kursy: ['4.4080', '4.5005'] }), dozwolone);
    expect(r.foreignCurrency?.lineRates).toEqual(['4.4080', '4.5005']);
  });

  it('podatek w walucie bez P_14_xW i bez kursu: ostrzeżenie, nie zgadujemy złotych', () => {
    const r = parseFa3Xml(fa3({ waluta: 'EUR', kursy: [undefined], vatPln: null }), dozwolone);
    expect(r.foreignCurrency).toEqual({ code: 'EUR', lineRates: [undefined], vatPln: {} });
    expect(r.warnings.join('\n')).toContain('nie podaje kursu ani podatku w złotych');
  });

  it('kod waluty spoza ISO 4217 (nie 3 litery) to odmowa także przy opcji', () => {
    expect(() => parseFa3Xml(fa3({ waluta: 'EU' }), dozwolone)).toThrow('faktura w walucie EU');
    expect(() => parseFa3Xml(fa3({ waluta: 'E1R' }), dozwolone)).toThrow('faktura w walucie E1R');
  });

  it('złote z opcją: wynik bez pól walutowych (jak dotąd)', () => {
    const r = parseFa3Xml(fa3({ waluta: 'PLN', kursy: [undefined], vatPln: null }), dozwolone);
    expect(r.currency).toBeUndefined();
    expect(r.foreignCurrency).toBeUndefined();
  });
});

describe('zapis zaimportowanej faktury walutowej', () => {
  const input: ImportedInvoiceRowInput = {
    tenantId: 't1',
    direction: 'incoming',
    origin: 'ksef_import' as ImportedInvoiceRowInput['origin'],
    ksefStatus: 'accepted',
    ksefEnvironment: 'test',
    ksefAcceptedAt: null,
    ksefNumber: null,
    notes: null,
    provenance: {},
  };

  it('nagłówek i payment_data niosą walutę z pliku; fa3_data.parsed kurs i VAT w złotych', () => {
    const parsed = parseFa3Xml(fa3({ waluta: 'EUR' }), dozwolone);
    const { content, amounts } = importedInvoiceContent(parsed);
    const row = buildImportedInvoiceRow(parsed, input, content, amounts);
    expect(row.currency).toBe('EUR');
    expect(row.gross_total).toBe(1230);
    expect(paymentInfoFromParsed(parsed).currency).toBe('EUR');
    expect((row.fa3_data as { parsed: { foreignCurrency: unknown } }).parsed.foreignCurrency).toEqual({
      code: 'EUR',
      lineRates: ['4.5005'],
      vatPln: { P_14_1W: '1035.12' },
    });
  });

  it('złote bez zmian: PLN w nagłówku i w payment_data', () => {
    const parsed = parseFa3Xml(fa3({ waluta: 'PLN', kursy: [undefined], vatPln: null }));
    const { content, amounts } = importedInvoiceContent(parsed);
    expect(buildImportedInvoiceRow(parsed, input, content, amounts).currency).toBe('PLN');
    expect(paymentInfoFromParsed(parsed).currency).toBe('PLN');
  });
});

describe('historia KSeF: odkrywanie faktury walutowej', () => {
  const meta = {
    ksefNumber: '1234567890-20260910-AAAAAAAAAAAA-01',
    invoiceNumber: 'FV/1/2026',
    issueDate: '2026-09-10',
    invoiceType: 'VAT',
    grossAmount: 123,
    currency: 'EUR',
    seller: { nip: '1111111111', name: 'Sprzedawca' },
    buyer: { identifier: { type: 'Nip', value: '1234567890' }, name: 'Nabywca' },
  };
  const ctx = (allow?: () => Promise<boolean>) => ({
    admin: historyClient(historyDb({ invoices: [], ksef_history_items: [] })) as never,
    tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    environment: 'test' as const,
    direction: 'outgoing' as const,
    streamId: 'strumien-out',
    ...(allow ? { allowForeignCurrency: allow } : {}),
  });
  const now = new Date('2026-10-22T10:00:00.000Z');

  it('bez zgody wyłącznika: blocked currency_not_supported', async () => {
    const out = await classifyDiscovered(ctx(), [meta as never], now);
    expect(out[0]).toMatchObject({ status: 'blocked', reason_code: 'currency_not_supported' });
  });

  it('wyłącznik wyłączony albo błąd odczytu: nadal blocked', async () => {
    expect((await classifyDiscovered(ctx(async () => false), [meta as never], now))[0]).toMatchObject({ status: 'blocked' });
    const err = await classifyDiscovered(ctx(async () => { throw new Error('baza'); }), [meta as never], now);
    expect(err[0]).toMatchObject({ status: 'blocked', reason_code: 'currency_not_supported' });
  });

  it('wyłącznik włączony: pending do pobrania', async () => {
    const out = await classifyDiscovered(ctx(async () => true), [meta as never], now);
    expect(out[0]).toMatchObject({ status: 'pending', reason_code: null, currency: 'EUR' });
  });
});

describe('katalog produktów z faktury walutowej', () => {
  it('cena z pliku jest w walucie: katalog (złote) dostaje produkt bez ceny; złote jak dotąd z ceną', () => {
    const eur = parseFa3Xml(fa3({ waluta: 'EUR' }), dozwolone);
    expect([...extractUniqueProducts([eur]).values()][0]).toMatchObject({ name: 'Usługa 1', defaultPriceNet: null });
    const pln = parseFa3Xml(fa3({ waluta: 'PLN', kursy: [undefined], vatPln: null }));
    expect([...extractUniqueProducts([pln]).values()][0]).toMatchObject({ defaultPriceNet: 1000 });
  });
});
