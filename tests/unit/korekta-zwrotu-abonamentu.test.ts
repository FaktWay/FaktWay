import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildRefundCorrection,
  isRefundCorrectionEnabled,
  REFUND_CORRECTION_BLOCK_MESSAGES,
  type BuildRefundCorrectionInput,
} from '@/lib/billing/refund-correction';
import { generateCorrectionInvoiceXml } from '@/lib/ksef/fa3-correction-generator';
import { validateInvoiceXml } from '@/lib/xml/validator';
import { calculateCorrectionTotals } from '@/lib/invoices/calculator';

/**
 * D14 (NZ-ABON-01), art. 106j ust. 1 pkt 1 ustawy o VAT: zwrot pieniędzy za
 * abonament daje fakturę korygującą do faktury za abonament. Niezmienniki:
 *  - korekta całej płatności = anulowanie: kwoty faktury z minusem, bez
 *    przeliczania (faktura liczy VAT od brutto),
 *  - XML FA(3) korekty przechodzi XSD,
 *  - zwrot częściowy, bez numeru KSeF, w obcej walucie albo drugi zwrot
 *    kończy się odmową z komunikatem dla operatora (fail-closed),
 *  - wyłącznik domyślnie wyłączony.
 */

const PARENT_ID = '11111111-1111-4111-8111-111111111111';

function input(over: Partial<BuildRefundCorrectionInput> = {}): BuildRefundCorrectionInput {
  return {
    refund: { id: 'r1', amountCents: 2999, currency: 'PLN', status: 'succeeded' },
    payment: { id: 'p1', amountCents: 2999, currency: 'pln', status: 'refunded', vatInvoiceId: PARENT_ID },
    issueDate: '2026-11-28',
    parent: {
      id: PARENT_ID,
      internalNumber: 'FF/2026/11/0007',
      issueDate: '2026-11-20',
      ksefNumber: '1234567890-20261120-ABCDEF123456-AB',
      ksefStatus: 'accepted',
      netTotal: 24.38,
      vatTotal: 5.61,
      grossTotal: 29.99,
      seller: { nip: '1234567890', name: 'Operator Testowy', address: { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' } },
      buyer: { nip: '9876543210', name: 'Klient Testowy', address: { countryCode: 'PL', addressLine1: 'ul. Klienta 2', addressLine2: '00-002 Warszawa' } },
      lines: [{ name: 'FaktWay — subskrypcja miesięczna (listopad 2026)', unit: 'usł.', quantity: 1, unitPriceNet: 24.38, vatRate: '23', netAmount: 24.38, vatAmount: 5.61, grossAmount: 29.99 }],
      hasCorrection: false,
    },
    ...over,
  };
}

describe('korekta faktury za abonament po zwrocie (D14)', () => {
  it('zwrot całej płatności: anulowanie z kwotami faktury z minusem', () => {
    const built = buildRefundCorrection(input());
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.correctionData.correctionType).toBe('cancellation');
    expect(built.correctionData.correctionCause).toBe('nowa_okolicznosc');
    expect(built.correctionData.parentInvoiceId).toBe(PARENT_ID);
    expect(built.invoice.type).toBe('KOR');
    expect([built.invoice.netTotal, built.invoice.vatTotal, built.invoice.grossTotal]).toEqual([-24.38, -5.61, -29.99]);
    expect(built.invoice.lines[0]).toMatchObject({ quantity: -1, netAmount: -24.38, vatAmount: -5.61, grossAmount: -29.99 });
    expect(built.invoice.internalNumber).toBe('');
    // Sumy z koperty (tym liczy się XML i JPK) są zgodne z zapisem faktury korekty.
    const totals = calculateCorrectionTotals(built.correctionData);
    expect([totals.netDelta, totals.vatDelta, totals.grossDelta]).toEqual([-24.38, -5.61, -29.99]);
  });

  it('XML FA(3) korekty zgodny z XSD, z numerem KSeF faktury korygowanej', async () => {
    const built = buildRefundCorrection(input());
    if (!built.ok) throw new Error('korekta nie powstała');
    const xml = generateCorrectionInvoiceXml({ ...built.correctionData, internalNumber: 'FF/2026/11/0008' });
    expect(xml).toContain('<NrKSeFFaKorygowanej>1234567890-20261120-ABCDEF123456-AB</NrKSeFFaKorygowanej>');
    expect(xml).toContain('<DataWystFaKorygowanej>2026-11-20</DataWystFaKorygowanej>');
    expect(xml).toContain('<P_15>-29.99</P_15>');
    expect((await validateInvoiceXml(xml)).valid).toBe(true);
  });

  const odmowy: Array<[string, Partial<BuildRefundCorrectionInput>, keyof typeof REFUND_CORRECTION_BLOCK_MESSAGES]> = [
    ['zwrot częściowy', { refund: { id: 'r1', amountCents: 1000, currency: 'PLN', status: 'succeeded' } }, 'partial_refund'],
    ['zwrot niepotwierdzony', { refund: { id: 'r1', amountCents: 2999, currency: 'PLN', status: 'pending' } }, 'refund_not_succeeded'],
    ['zwrot w obcej walucie', { refund: { id: 'r1', amountCents: 2999, currency: 'EUR', status: 'succeeded' } }, 'currency_not_pln'],
    ['płatność nie jest zwrócona', { payment: { id: 'p1', amountCents: 2999, currency: 'pln', status: 'succeeded', vatInvoiceId: PARENT_ID } }, 'payment_not_refunded'],
    ['płatność bez faktury', { payment: { id: 'p1', amountCents: 2999, currency: 'pln', status: 'refunded', vatInvoiceId: null }, parent: null }, 'no_vat_invoice'],
  ];
  it.each(odmowy)('odmowa: %s', (_nazwa, over, powod) => {
    const built = buildRefundCorrection(input(over));
    expect(built).toEqual({ ok: false, reason: powod });
    // Fail-closed z wyjściem: każdy powód ma komunikat, co zrobić.
    expect(REFUND_CORRECTION_BLOCK_MESSAGES[powod].length).toBeGreaterThan(20);
  });

  it('odmowa: faktura bez numeru KSeF, już skorygowana, inna kwota albo więcej pozycji', () => {
    const base = input().parent!;
    expect(buildRefundCorrection(input({ parent: { ...base, ksefStatus: 'sending', ksefNumber: null } }))).toEqual({ ok: false, reason: 'parent_not_in_ksef' });
    expect(buildRefundCorrection(input({ parent: { ...base, hasCorrection: true } }))).toEqual({ ok: false, reason: 'already_corrected' });
    expect(buildRefundCorrection(input({ parent: { ...base, grossTotal: 30.0 } }))).toEqual({ ok: false, reason: 'parent_amount_mismatch' });
    expect(buildRefundCorrection(input({ parent: { ...base, lines: [...base.lines, ...base.lines] } }))).toEqual({ ok: false, reason: 'parent_shape' });
  });
});

describe('wyłącznik korekty zwrotu abonamentu', () => {
  beforeEach(() => vi.unstubAllEnvs());
  afterEach(() => vi.unstubAllEnvs());

  it('domyślnie wyłączony, włącza go tylko 1', () => {
    expect(isRefundCorrectionEnabled()).toBe(false);
    vi.stubEnv('FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU', 'true');
    expect(isRefundCorrectionEnabled()).toBe(false);
    vi.stubEnv('FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU', '1');
    expect(isRefundCorrectionEnabled()).toBe(true);
  });
});
