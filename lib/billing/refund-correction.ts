/**
 * Korekta faktury za abonament po zwrocie pieniędzy w Stripe (decyzja D14,
 * NZ-ABON-01; plan kompletnej aplikacji, abonament, R1).
 *
 * Zwrot pieniędzy obniża podstawę opodatkowania faktury za abonament, więc
 * podatnik "wystawia fakturę korygującą" (art. 106j ust. 1 pkt 1 ustawy o VAT),
 * a obniżenie rozlicza w okresie wystawienia korekty (art. 29a ust. 13).
 * Klucz idempotencji korekty to identyfikator zwrotu (`stripe_refunds.id`):
 * jeden zwrot = najwyżej jedna korekta (UNIQUE w `billing_refund_corrections`).
 *
 * Ten plik to czysta logika: z zapisu zwrotu, płatności i faktury pierwotnej
 * buduje kopertę korekty albo zwraca powód odmowy (fail-closed). Zapis,
 * numer i wysyłka do KSeF: `refund-correction-issue.ts`.
 *
 * Zakres automatu: zwrot CAŁEJ płatności w złotych = anulowanie faktury
 * (korekta `cancellation`, kwoty pozycji z zapisu faktury z minusem). Zwrot
 * częściowy albo drugi zwrot do tej samej płatności wymaga rozbicia kwoty na
 * netto i VAT według wzoru, którego nie potwierdziła księgowa, więc kończy się
 * odmową `partial_refund` z wyjściem operatora (korekta ręczna).
 */

import { toGrosze } from '@/lib/xml/invoice-calculator';
import type { BuyerParty, Invoice, InvoiceLineItem, SellerParty } from '@/types/invoice';
import type { CorrectionInvoiceData, InvoiceLine } from '@/types/invoice-types';

/** Wyłącznik: bez `1` żadna korekta zwrotu nie powstaje (nowa funkcja, domyślnie wyłączona). */
export const REFUND_CORRECTION_FLAG = 'FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU';

export function isRefundCorrectionEnabled(): boolean {
  return process.env[REFUND_CORRECTION_FLAG]?.trim() === '1';
}

export const REFUND_CORRECTION_REASON = 'Zwrot płatności za abonament FaktWay (zwrot Stripe).';

export type RefundCorrectionBlock =
  | 'refund_not_succeeded'
  | 'partial_refund'
  | 'currency_not_pln'
  | 'payment_not_refunded'
  | 'no_vat_invoice'
  | 'parent_not_in_ksef'
  | 'parent_shape'
  | 'parent_amount_mismatch'
  | 'buyer_not_company'
  | 'already_corrected';

/** Komunikat dla operatora: co się stało i co zrobić (AGENTS.md, protokół naprawy, pkt 4). */
export const REFUND_CORRECTION_BLOCK_MESSAGES: Record<RefundCorrectionBlock, string> = {
  refund_not_succeeded: 'Zwrot nie ma w Stripe stanu "succeeded". Poczekaj na potwierdzenie zwrotu i ponów korektę.',
  partial_refund: 'To zwrot częściowy albo kolejny zwrot do tej płatności. Korektę faktury za abonament wystaw ręcznie (kwotę netto i VAT ustal z księgową), a potem oznacz zwrot jako obsłużony.',
  currency_not_pln: 'Zwrot nie jest w złotych, a faktury za abonament są w złotych. Korektę wystaw ręcznie.',
  payment_not_refunded: 'Płatność nie ma stanu "zwrócona". Uzgodnij płatność ze Stripe, potem ponów korektę.',
  no_vat_invoice: 'Płatność nie ma faktury VAT, więc nie ma czego korygować.',
  parent_not_in_ksef: 'Faktura za abonament nie ma jeszcze numeru KSeF. Poczekaj na przyjęcie faktury w KSeF i ponów korektę.',
  parent_shape: 'Faktura za abonament ma nietypowy kształt (nie jedna pozycja). Korektę wystaw ręcznie.',
  parent_amount_mismatch: 'Kwota faktury za abonament nie zgadza się z kwotą płatności. Uzgodnij płatność i fakturę, potem ponów korektę.',
  buyer_not_company: 'Faktura za abonament nie ma nabywcy z NIP. Korektę wystaw ręcznie.',
  already_corrected: 'Ta faktura ma już korektę. Sprawdź listę faktur operatora.',
};

export interface RefundCorrectionRefund {
  id: string;
  amountCents: number;
  currency: string;
  status: string;
}

export interface RefundCorrectionPayment {
  id: string;
  amountCents: number;
  currency: string;
  status: string;
  vatInvoiceId: string | null;
}

export interface RefundCorrectionParentLine {
  name: string;
  unit: string;
  quantity: number;
  unitPriceNet: number;
  vatRate: string;
  netAmount: number;
  vatAmount: number;
  grossAmount: number;
}

export interface RefundCorrectionParent {
  id: string;
  internalNumber: string;
  issueDate: string;
  ksefNumber: string | null;
  ksefStatus: string | null;
  netTotal: number;
  vatTotal: number;
  grossTotal: number;
  seller: SellerParty;
  buyer: BuyerParty;
  lines: RefundCorrectionParentLine[];
  /** Czy faktura ma już jakąkolwiek korektę (z zapisu `parent_invoice_id`). */
  hasCorrection: boolean;
  /** Adnotacje P_16 i P_18A faktury pierwotnej; brak = 2. */
  annotations?: { cashMethod?: 1 | 2; splitPayment?: 1 | 2 };
  bankAccount?: string;
}

export interface BuildRefundCorrectionInput {
  refund: RefundCorrectionRefund;
  payment: RefundCorrectionPayment;
  parent: RefundCorrectionParent | null;
  /** Dzień wystawienia korekty (dziś, czas polski): KSeF przyjmuje korektę tylko z dzisiejszą datą. */
  issueDate: string;
}

export type BuildRefundCorrectionResult =
  | { ok: true; invoice: Invoice; correctionData: CorrectionInvoiceData }
  | { ok: false; reason: RefundCorrectionBlock };

const cents = toGrosze;

export function buildRefundCorrection(input: BuildRefundCorrectionInput): BuildRefundCorrectionResult {
  const { refund, payment, parent, issueDate } = input;
  const refuse = (reason: RefundCorrectionBlock): BuildRefundCorrectionResult => ({ ok: false, reason });

  if (refund.status !== 'succeeded') return refuse('refund_not_succeeded');
  if (refund.currency.toUpperCase() !== 'PLN' || payment.currency.toUpperCase() !== 'PLN') return refuse('currency_not_pln');
  // Zwrot całej płatności: tylko wtedy znamy rozbicie (kwoty faktury z zapisu).
  if (!Number.isSafeInteger(refund.amountCents) || refund.amountCents <= 0 ||
      refund.amountCents !== payment.amountCents) return refuse('partial_refund');
  if (payment.status !== 'refunded') return refuse('payment_not_refunded');
  if (!payment.vatInvoiceId || !parent || parent.id !== payment.vatInvoiceId) return refuse('no_vat_invoice');
  if (parent.hasCorrection) return refuse('already_corrected');
  if (parent.ksefStatus !== 'accepted' || !parent.ksefNumber) return refuse('parent_not_in_ksef');
  if (parent.lines.length !== 1) return refuse('parent_shape');
  const line = parent.lines[0]!;
  if (cents(parent.grossTotal) !== payment.amountCents ||
      cents(line.grossAmount) !== cents(parent.grossTotal) ||
      cents(line.netAmount) !== cents(parent.netTotal) ||
      cents(line.vatAmount) !== cents(parent.vatTotal) ||
      cents(parent.netTotal) + cents(parent.vatTotal) !== cents(parent.grossTotal)) {
    return refuse('parent_amount_mismatch');
  }
  const buyer = parent.buyer;
  if (!buyer.nip) return refuse('buyer_not_company');
  if (line.vatRate !== '23') return refuse('parent_shape');

  const before: InvoiceLine = {
    name: line.name,
    unit: line.unit,
    quantity: line.quantity,
    unitPriceNet: line.unitPriceNet,
    vatRate: '23',
    // Stan przed to faktura, jak ją wystawiono (VAT od brutto), nie liczona od nowa.
    recordedAmounts: { netAmount: line.netAmount, vatAmount: line.vatAmount, grossAmount: line.grossAmount },
  };

  const sellerData = {
    nip: parent.seller.nip,
    name: parent.seller.name,
    address: {
      countryCode: parent.seller.address.countryCode,
      addressLine1: parent.seller.address.addressLine1,
      addressLine2: parent.seller.address.addressLine2 ?? '',
    },
  };
  const buyerAddress = {
    countryCode: buyer.address.countryCode,
    addressLine1: buyer.address.addressLine1,
    addressLine2: buyer.address.addressLine2 ?? '',
  };

  const correctionData: CorrectionInvoiceData = {
    invoiceType: 'correction',
    // Numer nadaje baza (kolejny w miesiącu, jak faktury za abonament) i wpisuje do obu kopii.
    internalNumber: '',
    issueDate,
    paymentMethod: 'card',
    paymentDueDate: issueDate,
    ...(parent.bankAccount ? { bankAccount: parent.bankAccount } : {}),
    parentInvoiceId: parent.id,
    parentInvoiceNumber: parent.internalNumber,
    parentInvoiceIssueDate: parent.issueDate,
    parentKsefNumber: parent.ksefNumber,
    correctionType: 'cancellation',
    correctionReason: REFUND_CORRECTION_REASON,
    // D35: zwrot po sprzedaży to nowa okoliczność, więc korekta w okresie jej wystawienia (art. 29a ust. 13).
    correctionCause: 'nowa_okolicznosc',
    typKorekty: '2',
    annotations: {
      cashMethod: parent.annotations?.cashMethod === 1 ? 1 : 2,
      splitPayment: parent.annotations?.splitPayment === 1 ? 1 : 2,
    },
    seller: sellerData,
    buyer: { type: 'b2b', idType: 'nip', nip: buyer.nip, name: buyer.name, address: buyerAddress },
    linesBefore: [before],
  };

  const storedLine: InvoiceLineItem = {
    ordinal: 1,
    name: line.name,
    unit: line.unit,
    quantity: -line.quantity,
    unitPriceNet: line.unitPriceNet,
    vatRate: '23',
    netAmount: -line.netAmount + 0,
    vatAmount: -line.vatAmount + 0,
    grossAmount: -line.grossAmount + 0,
  };
  const gross = -parent.grossTotal + 0;
  const invoice: Invoice = {
    internalNumber: '',
    type: 'KOR',
    issueDate,
    seller: { ...parent.seller, address: { ...sellerData.address } },
    buyer: {
      nip: buyer.nip,
      name: buyer.name,
      address: buyerAddress,
      jst: 2,
      gv: 2,
    },
    lines: [storedLine],
    netTotal: -parent.netTotal + 0,
    vatTotal: -parent.vatTotal + 0,
    grossTotal: gross,
    payment: {
      amountDue: gross,
      currency: 'PLN',
      dueDate: issueDate,
      method: 'card',
      bankAccount: parent.bankAccount,
    },
  };

  return { ok: true, invoice, correctionData };
}
