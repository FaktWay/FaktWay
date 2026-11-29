import { describe, expect, it } from 'vitest';

import { generateCorrectionInvoiceXml } from '@/lib/ksef/fa3-correction-generator';
import { amountsOf, JpkDocumentNotSupportedError, type JpkInvoice } from '@/lib/exports/jpk-fa-generator';
import { sprawdzFa3 } from '@/lib/bezpieczniki/fa3';
import { generateFA3Xml, InvoiceValidationError } from '@/lib/xml/fa3-generator';
import { domainVatRateFromFa3P12, FA3_P12_BY_VAT_RATE } from '@/lib/xml/fa3-p12';
import {
  finalizeInvoice,
  getVatPercentage,
  validateInvoice,
  type InvoiceInput,
} from '@/lib/xml/invoice-calculator';
import { validateInvoiceXml } from '@/lib/xml/validator';
import type { BuyerEU, CorrectionInvoiceData, InvoiceLine } from '@/types/invoice-types';
import type { VatRate } from '@/types/invoice';

/**
 * Krok 2.3 (PR2): stawki „0 WDT” (P_13_6_2) i „0 EX” (P_13_6_3) w generatorach.
 *
 * Przepis: art. 41 ust. 3 (WDT) i art. 41 ust. 4 (eksport) ustawy o VAT, stawka 0 %;
 * pola FA(3): P_13_6_2 i P_13_6_3 bez P_14_*, P_12 „0 WDT” albo „0 EX”.
 * Warunki stawki (numer VAT-UE nabywcy z UE, nabywca spoza UE) pilnuje `validateInvoice`;
 * dowody wywozu i terminy to osobny moduł (RP-EX-01, `lib/invoices/eksport-dowody.ts`).
 */

const SELLER = {
  nip: '5260001246',
  name: 'Eksporter sp. z o.o.',
  address: { countryCode: 'PL', addressLine1: 'ul. Przykładowa 1', addressLine2: '00-001 Warszawa' },
};

const NABYWCA_DE = {
  vatUeNumber: 'DE123456789',
  name: 'Kunde GmbH',
  address: { countryCode: 'DE', addressLine1: 'Hauptstrasse 1', addressLine2: '10115 Berlin' },
};

const NABYWCA_US = {
  noIdMarker: true,
  name: 'Customer Inc.',
  address: { countryCode: 'US', addressLine1: '1 Main Street', addressLine2: 'New York, NY 10001' },
};

const NABYWCA_PL = {
  nip: '5252241585',
  name: 'Klient sp. z o.o.',
  address: { countryCode: 'PL', addressLine1: 'ul. Klienta 10', addressLine2: '02-001 Warszawa' },
};

function faktura(vatRate: VatRate, buyer: InvoiceInput['buyer'], unitPriceNet = 1000) {
  return finalizeInvoice({
    internalNumber: 'FV 2026/11/001',
    type: 'VAT',
    issueDate: '2026-11-20',
    saleDate: '2026-11-20',
    seller: SELLER,
    buyer,
    lines: [{ ordinal: 1, name: 'Towar na sprzedaż zagraniczną', unit: 'szt.', quantity: 2, unitPriceNet, vatRate }],
    payment: {
      currency: 'PLN',
      dueDate: '2026-12-04',
      method: 'transfer',
      bankAccount: 'PL61109010140000071219812874',
      bankName: 'Santander Bank Polska',
    },
  });
}

describe('stawki 0 WDT i 0 EX: kalkulacja', () => {
  it('VAT 0 %, brutto równe netto', () => {
    expect(getVatPercentage('wdt')).toBe(0);
    expect(getVatPercentage('ex')).toBe(0);
    const f = faktura('wdt', NABYWCA_DE, 1234.56);
    expect(f.vatTotal).toBe(0);
    expect(f.grossTotal).toBe(f.netTotal);
    expect(f.netTotal).toBe(2469.12);
  });

  it('mapa P_12 ma „0 WDT” i „0 EX”', () => {
    expect(FA3_P12_BY_VAT_RATE.wdt).toBe('0 WDT');
    expect(FA3_P12_BY_VAT_RATE.ex).toBe('0 EX');
  });

  it('import z KSeF zostaje dosłowny: „0 WDT” i „0 EX” nie zamieniają się na stawkę FaktWay', () => {
    expect(domainVatRateFromFa3P12('0 WDT')).toBeNull();
    expect(domainVatRateFromFa3P12('0 EX')).toBeNull();
  });
});

describe('stawki 0 WDT i 0 EX: faktura zwykła FA(3)', () => {
  it('WDT: P_13_6_2 bez P_14, P_12 „0 WDT”, nabywca KodUE+NrVatUE, zgodna z XSD', async () => {
    const xml = generateFA3Xml(faktura('wdt', NABYWCA_DE), { prettyPrint: false });
    expect(xml).toContain('<P_13_6_2>2000.00</P_13_6_2>');
    expect(xml).not.toContain('P_13_6_3');
    expect(xml).not.toMatch(/<P_14_/);
    expect(xml).toContain('<P_12>0 WDT</P_12>');
    expect(xml).toContain('<KodUE>DE</KodUE><NrVatUE>123456789</NrVatUE>');
    expect(xml).toContain('<P_15>2000.00</P_15>');
    const wynik = await validateInvoiceXml(xml);
    expect(wynik.errors).toEqual([]);
    expect(wynik.valid).toBe(true);
    expect(sprawdzFa3(xml)).toEqual([]);
  });

  it('EX: P_13_6_3 bez P_14, P_12 „0 EX”, nabywca spoza UE, zgodna z XSD', async () => {
    const xml = generateFA3Xml(faktura('ex', NABYWCA_US), { prettyPrint: false });
    expect(xml).toContain('<P_13_6_3>2000.00</P_13_6_3>');
    expect(xml).not.toContain('P_13_6_2');
    expect(xml).not.toMatch(/<P_14_/);
    expect(xml).toContain('<P_12>0 EX</P_12>');
    const wynik = await validateInvoiceXml(xml);
    expect(wynik.errors).toEqual([]);
    expect(wynik.valid).toBe(true);
    expect(sprawdzFa3(xml)).toEqual([]);
  });

  it('WDT i eksport w jednej fakturze trafiają do osobnych pól w kolejności schematu', async () => {
    const f = finalizeInvoice({
      ...faktura('wdt', NABYWCA_DE),
      lines: [
        { ordinal: 1, name: 'A', unit: 'szt.', quantity: 1, unitPriceNet: 100, vatRate: 'wdt' },
        { ordinal: 2, name: 'B', unit: 'szt.', quantity: 1, unitPriceNet: 50, vatRate: 'ex' },
      ],
    } as unknown as InvoiceInput);
    const xml = generateFA3Xml(f, { prettyPrint: false, validate: false });
    expect(xml.indexOf('<P_13_6_2>100.00</P_13_6_2>')).toBeGreaterThan(-1);
    expect(xml.indexOf('<P_13_6_2>')).toBeLessThan(xml.indexOf('<P_13_6_3>50.00</P_13_6_3>'));
  });
});

describe('stawki 0 WDT i 0 EX: warunki stawki (fail-closed z wyjściem)', () => {
  it('WDT dla nabywcy z NIP (Polska) jest odrzucona z komunikatem o numerze VAT-UE', () => {
    const bledy = validateInvoice(faktura('wdt', NABYWCA_PL), new Date('2026-11-20'));
    expect(bledy.join(' ')).toMatch(/0 WDT/);
    expect(bledy.join(' ')).toMatch(/VAT-UE/);
    expect(() => generateFA3Xml(faktura('wdt', NABYWCA_PL), { generatedAt: new Date('2026-11-20') })).toThrow(
      InvoiceValidationError,
    );
  });

  it('WDT dla nabywcy bez numeru VAT-UE jest odrzucona', () => {
    expect(validateInvoice(faktura('wdt', NABYWCA_US), new Date('2026-11-20')).join(' ')).toMatch(/0 WDT/);
  });

  it('EX dla nabywcy z polskim NIP albo z UE jest odrzucona (to nie eksport)', () => {
    expect(validateInvoice(faktura('ex', NABYWCA_PL), new Date('2026-11-20')).join(' ')).toMatch(/0 EX/);
    expect(validateInvoice(faktura('ex', NABYWCA_DE), new Date('2026-11-20')).join(' ')).toMatch(/0 EX/);
  });

  it('poprawne WDT i EX nie dają błędów walidacji', () => {
    expect(validateInvoice(faktura('wdt', NABYWCA_DE), new Date('2026-11-20'))).toEqual([]);
    expect(validateInvoice(faktura('ex', NABYWCA_US), new Date('2026-11-20'))).toEqual([]);
  });
});

describe('stawki 0 WDT i 0 EX: korekta', () => {
  const NABYWCA_EU: BuyerEU = { type: 'eu', ...NABYWCA_DE };
  const pozycja = (vatRate: InvoiceLine['vatRate'], unitPriceNet: number): InvoiceLine => ({
    name: 'Towar',
    unit: 'szt.',
    quantity: 1,
    unitPriceNet,
    vatRate,
  });
  const korekta: CorrectionInvoiceData = {
    invoiceType: 'correction',
    internalNumber: 'FK 1/11/2026',
    issueDate: '2026-11-22',
    paymentMethod: 'transfer',
    paymentDueDate: '2026-12-06',
    bankAccount: 'PL61109010140000071219812874',
    parentInvoiceId: '00000000-0000-4000-8000-000000000001',
    parentInvoiceNumber: 'FV 2026/11/001',
    parentInvoiceIssueDate: '2026-11-20',
    parentKsefNumber: '5260001246-20261120-ABCDEF123456-01',
    correctionType: 'before_after',
    correctionReason: 'Zmiana ceny towaru',
    typKorekty: '2',
    seller: { ...SELLER, name: 'Sprzedawca testowy' },
    buyer: NABYWCA_EU,
    linesBefore: [pozycja('wdt', 1000)],
    linesAfter: [pozycja('wdt', 900)],
  };

  it('WDT przed/po: różnica w P_13_6_2 bez P_14, oba wiersze „0 WDT”, zgodna z XSD', async () => {
    const xml = generateCorrectionInvoiceXml(korekta, { prettyPrint: false });
    expect(xml).toContain('<P_13_6_2>-100.00</P_13_6_2>');
    expect(xml).not.toMatch(/<P_14_/);
    expect(xml.match(/<P_12>0 WDT<\/P_12>/g)).toHaveLength(2);
    const wynik = await validateInvoiceXml(xml);
    expect(wynik.errors).toEqual([]);
    expect(wynik.valid).toBe(true);
  });
});

describe('stawki 0 WDT i 0 EX: JPK odmawia z nazwą dokumentu do czasu kroku 4.5', () => {
  it.each([
    ['wdt', '0 WDT'],
    ['ex', '0 EX'],
  ])('JPK_FA nie wykazuje stawki „%s” po cichu: odmowa z numerem faktury i kodem „%s”', (rate, kod) => {
    const inv = {
      invoiceNumber: 'FV 2026/11/001',
      invoiceType: 'regular',
      grossTotal: 2000,
      netTotal: 2000,
      vatTotal: 0,
      lines: [{ position: 1, name: 'Towar', unit: 'szt.', quantity: 2, unitPriceNet: 1000, netAmount: 2000, vatRate: rate }],
    } as unknown as JpkInvoice;
    expect(() => amountsOf(inv)).toThrow(JpkDocumentNotSupportedError);
    expect(() => amountsOf(inv)).toThrow(new RegExp(`FV 2026/11/001.*„${kod}”`));
  });
});
