/**
 * Wystawienie korekty faktury za abonament po zwrocie (D14, NZ-ABON-01):
 * odczyt zapisu, budowa koperty (`refund-correction.ts`), zapis w jednej
 * transakcji bazy (RPC `create_billing_refund_correction`, 00230) i zlecenie
 * wysyłki do KSeF zwykłym zleceniem `invoice/submit.requested`.
 *
 * Ponowienie od zera (worker i operator wołają to samo wiele razy):
 *   1. Korekta jest zapisana, gdy RPC zwróci numer. Drugie wywołanie dla tego
 *      samego zwrotu (UNIQUE `stripe_refund_id`) zwraca ten sam wiersz z
 *      `created = false`, nic nie dubluje.
 *   2. Zlecenie KSeF zawsze buduje się z ZAPISANEGO wiersza (`fa3_data`,
 *      `special_data`), więc ponowienie wysyła dokładnie to, co zapisano.
 *      Zdublowane zlecenie nie wysyła drugi raz: wysyłkę przejmuje jeden
 *      wiersz faktury (dzierżawa `sendAttemptId`, AUD-10).
 *   3. Znacznik `ksef_enqueued_at` ustawia warunkowy UPDATE (`IS NULL`); bez
 *      niego ponowienie kolejkuje jeszcze raz.
 *
 * Odmowa (zwrot częściowy, faktura bez numeru KSeF, wyłącznik) zapisuje powód
 * w `billing_refund_corrections.blocked_reason` i oddaje komunikat z tym, co
 * zrobić. Wyjście operatora: akcja `issueRefundCorrectionAction`
 * (`app/admin/users/[userId]/billing-actions.ts`) i runbook
 * `docs/runbooks/korekta-zwrotu-abonamentu.md`.
 */

import { randomUUID } from 'node:crypto';

import { logAuditSystem } from '@/lib/audit/log-system';
import { getOperatorTenant, isSelfInvoicingConfigured } from '@/lib/billing/operator-config';
import {
  buildRefundCorrection,
  isRefundCorrectionEnabled,
  REFUND_CORRECTION_BLOCK_MESSAGES,
  type RefundCorrectionBlock,
  type RefundCorrectionParent,
} from '@/lib/billing/refund-correction';
import { paidDateInPoland } from '@/lib/billing/self-invoice';
import { sendJobEvent } from '@/lib/jobs/enqueue';
import { invoiceSubmitRequested } from '@/lib/jobs/events';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { recordSendRefusal } from '@/lib/ksef/send-attempt-ledger';
import { createAdminClient } from '@/lib/supabase/admin';
import type { BuyerParty, Invoice, SellerParty } from '@/types/invoice';
import type { CorrectionInvoiceData } from '@/types/invoice-types';

export type IssueRefundCorrectionResult =
  | { status: 'disabled'; message: string }
  | { status: 'created' | 'existing'; invoiceId: string; internalNumber: string }
  | { status: 'blocked'; reason: RefundCorrectionBlock; message: string }
  | { status: 'error'; message: string };

type Row = Record<string, unknown>;
type Db = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: string) => Filter;
    };
    upsert: (row: Row, options: { onConflict: string }) => Promise<{ error: { message: string } | null }>;
    update: (row: Row) => {
      eq: (column: string, value: string) => {
        is: (column: string, value: null) => {
          select: (columns: string) => { maybeSingle: () => Promise<{ data: Row | null; error: { message: string } | null }> };
        };
      };
    };
  };
  rpc: (name: string, args: Row) => Promise<{ data: unknown; error: { message: string } | null }>;
};
type Filter = {
  eq: (column: string, value: string) => Filter;
  maybeSingle: () => Promise<{ data: Row | null; error: { message: string } | null }>;
  then: PromiseLike<{ data: Row[] | null; error: { message: string } | null }>['then'];
};

const DISABLED_MESSAGE =
  'Korekty faktur za abonament po zwrocie są wyłączone. Włącz je po potwierdzeniu księgowej (zmienna FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU=1), potem ponów korektę tego zwrotu.';

function num(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

function asObject<T>(value: unknown): T | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as T) : null;
}

async function recordBlocked(db: Db, refundId: string, paymentId: string, operatorTenantId: string, reason: string): Promise<void> {
  const { error } = await db.from('billing_refund_corrections').upsert({
    stripe_refund_id: refundId,
    payment_id: paymentId,
    operator_tenant_id: operatorTenantId,
    status: 'blocked',
    blocked_reason: reason,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'stripe_refund_id' });
  if (error) throw new Error('Zapis powodu odmowy korekty zwrotu nie powiódł się: ' + error.message);
}

async function loadParent(db: Db, operatorTenantId: string, invoiceId: string): Promise<RefundCorrectionParent | null> {
  const { data: inv, error } = await db.from('invoices')
    .select('id, internal_number, issue_date, ksef_number, ksef_status, net_total, vat_total, gross_total, seller_data, buyer_data, fa3_data, invoice_kind')
    .eq('id', invoiceId).eq('tenant_id', operatorTenantId).maybeSingle();
  if (error) throw new Error('Odczyt faktury za abonament nie powiódł się: ' + error.message);
  if (!inv || inv.invoice_kind !== 'regular') return null;

  const lines = await db.from('invoice_line_items')
    .select('name, unit, quantity, unit_price_net, vat_rate, net_amount, vat_amount, gross_amount')
    .eq('invoice_id', invoiceId);
  if (lines.error) throw new Error('Odczyt pozycji faktury za abonament nie powiódł się: ' + lines.error.message);
  const corrections = await db.from('invoices').select('id').eq('parent_invoice_id', invoiceId);
  if (corrections.error) throw new Error('Odczyt korekt faktury za abonament nie powiódł się: ' + corrections.error.message);

  const seller = asObject<SellerParty>(inv.seller_data);
  const buyer = asObject<BuyerParty>(inv.buyer_data);
  if (!seller || !buyer) return null;
  const fa3 = asObject<{ annotations?: { cashMethod?: 1 | 2; splitPayment?: 1 | 2 }; payment?: { bankAccount?: string } }>(inv.fa3_data);
  return {
    id: invoiceId,
    internalNumber: String(inv.internal_number ?? ''),
    issueDate: String(inv.issue_date ?? ''),
    ksefNumber: typeof inv.ksef_number === 'string' && inv.ksef_number !== '' ? inv.ksef_number : null,
    ksefStatus: typeof inv.ksef_status === 'string' ? inv.ksef_status : null,
    netTotal: num(inv.net_total),
    vatTotal: num(inv.vat_total),
    grossTotal: num(inv.gross_total),
    seller,
    buyer,
    lines: (lines.data ?? []).map((l) => ({
      name: String(l.name),
      unit: String(l.unit),
      quantity: num(l.quantity),
      unitPriceNet: num(l.unit_price_net),
      vatRate: String(l.vat_rate),
      netAmount: num(l.net_amount),
      vatAmount: num(l.vat_amount),
      grossAmount: num(l.gross_amount),
    })),
    hasCorrection: (corrections.data ?? []).length > 0,
    annotations: fa3?.annotations,
    bankAccount: fa3?.payment?.bankAccount,
  };
}

/** Zlecenie KSeF z zapisanego wiersza korekty; ustawia znacznik tylko raz. */
async function enqueueStoredCorrection(db: Db, refundId: string, invoiceId: string, operatorTenantId: string, operatorNip: string): Promise<void> {
  const { data: row, error } = await db.from('invoices')
    .select('id, fa3_data, special_data, ksef_status')
    .eq('id', invoiceId).eq('tenant_id', operatorTenantId).maybeSingle();
  if (error || !row) throw new Error('Odczyt zapisanej korekty zwrotu nie powiódł się');
  const invoice = asObject<Invoice>(row.fa3_data);
  const special = asObject<{ correctionData?: CorrectionInvoiceData }>(row.special_data);
  if (!invoice || !special?.correctionData) throw new Error('Zapisana korekta zwrotu nie ma kompletu danych do wysyłki');

  try {
    await sendJobEvent({
      groupId: operatorTenantId,
      ...invoiceSubmitRequested.create({
        tenantId: operatorTenantId,
        invoiceId,
        invoice,
        nip: operatorNip,
        environment: requireConfiguredKsefEnvironment(),
        correctionData: special.correctionData,
        sendAttemptId: randomUUID(),
      }),
    });
  } catch (e) {
    await recordSendRefusal({
      tenantId: operatorTenantId,
      invoiceId,
      userId: null,
      code: 'ENQUEUE_ERROR',
      message: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
    });
    throw e;
  }

  const { error: markError } = await db.from('billing_refund_corrections')
    .update({ ksef_enqueued_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('stripe_refund_id', refundId).is('ksef_enqueued_at', null)
    .select('stripe_refund_id').maybeSingle();
  if (markError) throw new Error('Znacznik zlecenia KSeF korekty zwrotu nie zapisał się: ' + markError.message);
}

/**
 * `refundRowId` to `stripe_refunds.id` (UUID wiersza), nie `re_…` ze Stripe.
 * Nie rzuca: zwrot pieniędzy jest już wykonany, a błąd korekty ma trafić do
 * operatora (wynik `error` albo `blocked`), nie cofać zwrotu.
 */
export async function issueRefundCorrection(refundRowId: string): Promise<IssueRefundCorrectionResult> {
  if (!isRefundCorrectionEnabled()) return { status: 'disabled', message: DISABLED_MESSAGE };
  try {
    if (!isSelfInvoicingConfigured()) {
      return { status: 'error', message: 'Brak FAKTFLOW_OPERATOR_TENANT_ID: nie wiadomo, od kogo wystawić korektę.' };
    }
    const operator = await getOperatorTenant();
    if (!operator) return { status: 'error', message: 'Nie wczytano danych operatora faktur za abonament.' };
    const db = createAdminClient() as unknown as Db;

    const { data: refund, error: refundError } = await db.from('stripe_refunds')
      .select('id, payment_id, amount_cents, currency, status').eq('id', refundRowId).maybeSingle();
    if (refundError || !refund) return { status: 'error', message: 'Nie znaleziono zwrotu o tym identyfikatorze.' };
    const { data: payment, error: paymentError } = await db.from('stripe_payments')
      .select('id, amount_cents, currency, status, vat_invoice_id').eq('id', String(refund.payment_id)).maybeSingle();
    if (paymentError || !payment) return { status: 'error', message: 'Nie znaleziono płatności tego zwrotu.' };

    const parent = payment.vat_invoice_id ? await loadParent(db, operator.tenantId, String(payment.vat_invoice_id)) : null;
    const built = buildRefundCorrection({
      refund: { id: String(refund.id), amountCents: num(refund.amount_cents), currency: String(refund.currency), status: String(refund.status) },
      payment: {
        id: String(payment.id),
        amountCents: num(payment.amount_cents),
        currency: String(payment.currency),
        status: String(payment.status),
        vatInvoiceId: typeof payment.vat_invoice_id === 'string' ? payment.vat_invoice_id : null,
      },
      parent,
      issueDate: paidDateInPoland(new Date().toISOString()),
    });

    // Korekta już zapisana tym zwrotem: wystarczy dokończyć zlecenie KSeF (ponowienie).
    const { data: mapping } = await db.from('billing_refund_corrections')
      .select('correction_invoice_id, ksef_enqueued_at').eq('stripe_refund_id', refundRowId).maybeSingle();
    if (mapping && typeof mapping.correction_invoice_id === 'string') {
      if (!mapping.ksef_enqueued_at) {
        await enqueueStoredCorrection(db, refundRowId, mapping.correction_invoice_id, operator.tenantId, operator.nip);
      }
      return { status: 'existing', invoiceId: mapping.correction_invoice_id, internalNumber: '' };
    }

    if (!built.ok) {
      await recordBlocked(db, refundRowId, String(payment.id), operator.tenantId, built.reason);
      await logAuditSystem({
        action: 'billing.refund_correction.blocked',
        tenantId: operator.tenantId,
        userId: null,
        entityType: 'stripe_refund',
        entityId: refundRowId,
        metadata: { reason: built.reason, paymentId: String(payment.id) },
      });
      return { status: 'blocked', reason: built.reason, message: REFUND_CORRECTION_BLOCK_MESSAGES[built.reason] };
    }

    const { data, error } = await db.rpc('create_billing_refund_correction', {
      p_refund_id: refundRowId,
      p_operator_tenant_id: operator.tenantId,
      p_invoice: built.invoice,
      p_correction_data: built.correctionData,
    });
    if (error) return { status: 'error', message: 'Zapis korekty zwrotu odmówiony przez bazę: ' + error.message };
    const result = Array.isArray(data) && data.length === 1 ? (data[0] as Row) : null;
    if (!result || typeof result.invoice_id !== 'string' || typeof result.internal_number !== 'string' ||
        typeof result.created !== 'boolean') {
      return { status: 'error', message: 'Baza zwróciła niepełny wynik zapisu korekty zwrotu.' };
    }

    await enqueueStoredCorrection(db, refundRowId, result.invoice_id, operator.tenantId, operator.nip);
    await logAuditSystem({
      action: 'billing.refund_correction.queued',
      tenantId: operator.tenantId,
      userId: null,
      entityType: 'invoice',
      entityId: result.invoice_id,
      metadata: { refundId: refundRowId, paymentId: String(payment.id), internalNumber: result.internal_number },
    });
    return { status: result.created ? 'created' : 'existing', invoiceId: result.invoice_id, internalNumber: result.internal_number };
  } catch (e) {
    return { status: 'error', message: e instanceof Error ? e.message : 'Nieznany błąd korekty zwrotu.' };
  }
}
