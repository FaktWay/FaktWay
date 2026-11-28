import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { clearOperatorCache } from '@/lib/billing/operator-config';
import { issueRefundCorrection } from '@/lib/billing/refund-correction-issue';
import { buildSelfInvoiceDraft, insertSelfInvoice } from '@/lib/billing/self-invoice';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * D14 (NZ-ABON-01) na prawdziwej bazie: zwrot całej płatności za abonament
 * daje jedną fakturę korygującą (anulowanie) do faktury operatora.
 *
 * Kod aplikacji (`issueRefundCorrection`, `create_billing_refund_correction`,
 * 00230) idzie prawdziwą ścieżką; podmienione są tylko klient serwisowy
 * (lokalna baza testowa), kolejka zleceń KSeF, dziennik prób i audyt.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey)
  : (null as unknown as SupabaseClient);

const mocks = vi.hoisted(() => ({
  client: null as unknown,
  send: vi.fn(),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.client }));
vi.mock('@/lib/jobs/enqueue', () => ({ sendJobEvent: mocks.send }));
vi.mock('@/lib/ksef/claim-environment', () => ({ requireConfiguredKsefEnvironment: () => 'test' }));
vi.mock('@/lib/ksef/send-attempt-ledger', () => ({ recordSendRefusal: vi.fn() }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: vi.fn() }));
mocks.client = admin;

const OPERATOR = randomUUID();
const CUSTOMER = randomUUID();
const RUN = randomUUID().replaceAll('-', '').slice(0, 12);
const STRIPE_CUSTOMER = `cus_rls${RUN}`;
const STRIPE_SUBSCRIPTION = `sub_rls${RUN}`;
const PAID_AT = '2026-10-02T10:00:00.000Z';
const GROSS_CENTS = 2999;

let subscriptionId = '';
let sequence = 0;

interface Scenario {
  paymentId: string;
  parentId: string;
  refundId: string;
}

/** Opłacona płatność z fakturą przyjętą w KSeF i zwrotem w całości (jak po akcji admina). */
async function refundedPayment(refundCents = GROSS_CENTS): Promise<Scenario> {
  sequence += 1;
  const ref = `${RUN}${String(sequence).padStart(4, '0')}`;
  const stripeInvoiceId = `in_rls${ref}`;
  const paymentId = randomUUID();
  const { error } = await admin.from('stripe_payments').insert({
    id: paymentId,
    tenant_id: CUSTOMER,
    subscription_id: subscriptionId,
    stripe_invoice_id: stripeInvoiceId,
    stripe_payment_intent_id: `pi_rls${ref}`,
    stripe_charge_id: `ch_rls${ref}`,
    stripe_payment_refs_verified: true,
    status: 'succeeded',
    amount_cents: GROSS_CENTS,
    currency: 'pln',
    paid_at: PAID_AT,
    last_webhook_payload: {
      id: stripeInvoiceId,
      status: 'paid',
      currency: 'pln',
      amount_paid: GROSS_CENTS,
      customer: STRIPE_CUSTOMER,
      subscription: STRIPE_SUBSCRIPTION,
    },
  });
  if (error) throw new Error(`insert payment: ${error.message}`);

  const draft = await buildSelfInvoiceDraft(CUSTOMER, {
    grossCents: GROSS_CENTS, paidAt: PAID_AT, stripeInvoiceId, plan: 'monthly',
  });
  if (!draft) throw new Error('draft nie powstał');
  const inserted = await insertSelfInvoice(draft.invoice, OPERATOR, stripeInvoiceId, paymentId, CUSTOMER);

  const accepted = await admin.from('invoices')
    .update({ ksef_status: 'accepted', ksef_environment: 'test', ksef_number: `1234567890-20261002-${ref.toUpperCase()}-AB` })
    .eq('id', inserted.invoiceId);
  if (accepted.error) throw new Error(`accept parent: ${accepted.error.message}`);

  const refundId = randomUUID();
  const refund = await admin.from('stripe_refunds').insert({
    id: refundId,
    tenant_id: CUSTOMER,
    payment_id: paymentId,
    stripe_refund_id: `re_rls${ref}`,
    amount_cents: refundCents,
    currency: 'PLN',
    status: 'succeeded',
  });
  if (refund.error) throw new Error(`insert refund: ${refund.error.message}`);
  const paid = await admin.from('stripe_payments').update({ status: 'refunded' }).eq('id', paymentId);
  if (paid.error) throw new Error(`mark refunded: ${paid.error.message}`);
  return { paymentId, parentId: inserted.invoiceId, refundId };
}

async function corrections(parentId: string) {
  const { data, error } = await admin.from('invoices')
    .select('id, internal_number, invoice_kind, invoice_type, correction_type, correction_cause, parent_invoice_id, net_total, vat_total, gross_total, special_data, fa3_data')
    .eq('parent_invoice_id', parentId);
  if (error) throw new Error(`read corrections: ${error.message}`);
  return data ?? [];
}

async function cleanup() {
  await admin.from('billing_refund_corrections').delete().eq('operator_tenant_id', OPERATOR);
  await admin.from('invoices').delete().eq('tenant_id', OPERATOR).eq('invoice_kind', 'correction');
  await admin.from('stripe_refunds').delete().eq('tenant_id', CUSTOMER);
  await admin.from('stripe_payments').delete().eq('tenant_id', CUSTOMER);
  await admin.from('invoices')
    .update({ scheduled_deletion_at: '2000-01-01T00:00:00.000Z' })
    .eq('tenant_id', OPERATOR);
  await admin.from('invoices').delete().eq('tenant_id', OPERATOR);
  await admin.from('tenants').delete().in('id', [OPERATOR, CUSTOMER]);
}

describe.skipIf(!hasDatabase)('korekta faktury za abonament po zwrocie (00230, D14)', () => {
  beforeAll(async () => {
    const { error: tenantsError } = await admin.from('tenants').insert([
      { id: OPERATOR, nip: '1234567890', name: 'Operator Testowy' },
      { id: CUSTOMER, nip: '9876543210', name: 'Klient Testowy', stripe_customer_id: STRIPE_CUSTOMER },
    ]);
    if (tenantsError) throw new Error(`insert tenants: ${tenantsError.message}`);
    const { data: claim, error: claimError } = await admin
      .rpc('claim_stripe_subscription_sync', { p_subscription_id: STRIPE_SUBSCRIPTION })
      .single<{ claimed: boolean; claim_token: string; fence: number }>();
    if (claimError || !claim?.claimed) throw new Error(`claim subscription: ${claimError?.message ?? 'busy'}`);
    const { data: applied, error: applyError } = await admin.rpc('apply_stripe_subscription_sync', {
      p_subscription_id: STRIPE_SUBSCRIPTION,
      p_claim_token: claim.claim_token,
      p_fence: claim.fence,
      p_snapshot: {
        tenant_id: CUSTOMER,
        stripe_subscription_id: STRIPE_SUBSCRIPTION,
        stripe_customer_id: STRIPE_CUSTOMER,
        stripe_price_id: 'price_rls',
        status: 'active',
        plan: 'monthly',
        current_period_start: null,
        current_period_end: null,
        trial_start: null,
        trial_end: null,
        cancel_at_period_end: false,
        canceled_at: null,
      },
    });
    if (applyError || applied !== true) throw new Error(`apply subscription: ${applyError?.message ?? 'not written'}`);
    const { data, error } = await admin.from('subscriptions')
      .select('id')
      .eq('stripe_subscription_id', STRIPE_SUBSCRIPTION)
      .single();
    if (error) throw new Error(`read subscription: ${error.message}`);
    subscriptionId = data.id as string;
  });

  beforeEach(() => {
    vi.stubEnv('FAKTFLOW_OPERATOR_TENANT_ID', OPERATOR);
    vi.stubEnv('FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU', '1');
    mocks.send.mockReset();
    clearOperatorCache();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!hasDatabase) return;
    await cleanup();
  });

  it('zwrot całej płatności: jedna korekta z kwotami faktury z minusem i zlecenie KSeF', async () => {
    const s = await refundedPayment();

    const result = await issueRefundCorrection(s.refundId);

    expect(result.status).toBe('created');
    const [correction, ...rest] = await corrections(s.parentId);
    expect(rest).toEqual([]);
    expect(correction.invoice_kind).toBe('correction');
    expect(correction.invoice_type).toBe('KOR');
    expect(correction.correction_type).toBe('cancellation');
    expect(correction.correction_cause).toBe('nowa_okolicznosc');
    expect(correction.internal_number).toMatch(/^FF\/\d{4}\/\d{2}\/\d{4}$/);
    expect([Number(correction.net_total), Number(correction.vat_total), Number(correction.gross_total)]).toEqual([-24.38, -5.61, -29.99]);
    const special = correction.special_data as { correctionData: { internalNumber: string; parentInvoiceId: string } };
    expect(special.correctionData.internalNumber).toBe(correction.internal_number);
    expect(special.correctionData.parentInvoiceId).toBe(s.parentId);
    expect((correction.fa3_data as { internalNumber: string }).internalNumber).toBe(correction.internal_number);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const { data: key } = await admin.from('billing_refund_corrections')
      .select('status, correction_invoice_id, ksef_enqueued_at').eq('stripe_refund_id', s.refundId).single();
    expect(key).toMatchObject({ status: 'created', correction_invoice_id: correction.id });
    expect(key?.ksef_enqueued_at).not.toBeNull();
  });

  it('ponowienie dla tego samego zwrotu: ta sama korekta, bez drugiej i bez drugiej wysyłki', async () => {
    const s = await refundedPayment();
    await issueRefundCorrection(s.refundId);
    mocks.send.mockClear();

    const again = await issueRefundCorrection(s.refundId);

    expect(again.status).toBe('existing');
    expect(await corrections(s.parentId)).toHaveLength(1);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('drugie wywołanie RPC dla tego samego zwrotu zwraca zapisaną korektę (klucz idempotencji)', async () => {
    const s = await refundedPayment();
    await issueRefundCorrection(s.refundId);
    const { data: stored } = await admin.from('invoices').select('fa3_data, special_data').eq('parent_invoice_id', s.parentId).single();
    const second = await admin.rpc('create_billing_refund_correction', {
      p_refund_id: s.refundId,
      p_operator_tenant_id: OPERATOR,
      p_invoice: stored?.fa3_data,
      p_correction_data: (stored?.special_data as { correctionData: unknown }).correctionData,
    });
    expect(second.error).toBeNull();
    expect(await corrections(s.parentId)).toHaveLength(1);
  });

  it('zwrot częściowy: odmowa z powodem w tabeli, bez korekty i bez wysyłki', async () => {
    const s = await refundedPayment(1000);

    const result = await issueRefundCorrection(s.refundId);

    expect(result).toMatchObject({ status: 'blocked', reason: 'partial_refund' });
    expect(await corrections(s.parentId)).toEqual([]);
    expect(mocks.send).not.toHaveBeenCalled();
    const { data: key } = await admin.from('billing_refund_corrections')
      .select('status, blocked_reason, correction_invoice_id').eq('stripe_refund_id', s.refundId).single();
    expect(key).toEqual({ status: 'blocked', blocked_reason: 'partial_refund', correction_invoice_id: null });
  });

  it('wyłącznik wyłączony: nic nie powstaje', async () => {
    vi.stubEnv('FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU', '');
    const s = await refundedPayment();

    const result = await issueRefundCorrection(s.refundId);

    expect(result.status).toBe('disabled');
    expect(await corrections(s.parentId)).toEqual([]);
    const { data } = await admin.from('billing_refund_corrections').select('id').eq('stripe_refund_id', s.refundId);
    expect(data).toEqual([]);
  });
});
