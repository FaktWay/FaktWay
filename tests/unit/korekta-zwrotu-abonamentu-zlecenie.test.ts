import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const OPERATOR = '22222222-2222-4222-8222-222222222222';
const PARENT = '11111111-1111-4111-8111-111111111111';
const CORRECTION = '33333333-3333-4333-8333-333333333333';

const state = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  upserts: [] as Array<{ table: string; row: Row }>,
  updates: [] as Array<{ table: string; row: Row }>,
  rpc: vi.fn(),
  send: vi.fn(),
  audit: vi.fn(),
  refusal: vi.fn(),
}));

function table(name: string) {
  return {
    select: () => {
      const filters: Array<[string, unknown]> = [];
      const rows = () => (state.tables[name] ?? []).filter((r) => filters.every(([c, v]) => r[c] === v));
      const f = {
        eq: (c: string, v: unknown) => { filters.push([c, v]); return f; },
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        then: (ok: (v: { data: Row[]; error: null }) => unknown) => Promise.resolve({ data: rows(), error: null }).then(ok),
      };
      return f;
    },
    upsert: async (row: Row) => { state.upserts.push({ table: name, row }); return { error: null }; },
    update: (row: Row) => {
      const chain = {
        eq: () => chain,
        is: () => chain,
        select: () => chain,
        maybeSingle: async () => { state.updates.push({ table: name, row }); return { data: {}, error: null }; },
      };
      return chain;
    },
  };
}

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: table, rpc: state.rpc }) }));
vi.mock('@/lib/billing/operator-config', () => ({
  isSelfInvoicingConfigured: () => true,
  getOperatorTenant: async () => ({ tenantId: OPERATOR, nip: '1234567890', name: 'Operator', address: { countryCode: 'PL', addressLine1: 'a', addressLine2: 'b' }, bankAccount: null }),
}));
vi.mock('@/lib/jobs/enqueue', () => ({ sendJobEvent: state.send }));
vi.mock('@/lib/jobs/events', () => ({ invoiceSubmitRequested: { create: (data: unknown) => ({ name: 'invoice/submit.requested', data }) } }));
vi.mock('@/lib/ksef/claim-environment', () => ({ requireConfiguredKsefEnvironment: () => 'test' }));
vi.mock('@/lib/ksef/send-attempt-ledger', () => ({ recordSendRefusal: state.refusal }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: state.audit }));

import { issueRefundCorrection } from '@/lib/billing/refund-correction-issue';

function seed(refundAmount = 2999) {
  state.tables = {
    stripe_refunds: [{ id: 'refund-1', payment_id: 'pay-1', amount_cents: refundAmount, currency: 'PLN', status: 'succeeded' }],
    stripe_payments: [{ id: 'pay-1', amount_cents: 2999, currency: 'pln', status: 'refunded', vat_invoice_id: PARENT }],
    invoices: [{
      id: PARENT, tenant_id: OPERATOR, invoice_kind: 'regular', internal_number: 'FF/2026/11/0007', issue_date: '2026-11-20',
      ksef_number: '1234567890-20261120-ABCDEF123456-AB', ksef_status: 'accepted', net_total: 24.38, vat_total: 5.61, gross_total: 29.99,
      seller_data: { nip: '1234567890', name: 'Operator', address: { countryCode: 'PL', addressLine1: 'a', addressLine2: 'b' } },
      buyer_data: { nip: '9876543210', name: 'Klient', address: { countryCode: 'PL', addressLine1: 'c', addressLine2: 'd' } },
      fa3_data: {},
    }],
    invoice_line_items: [{ invoice_id: PARENT, name: 'FaktWay — subskrypcja miesięczna (listopad 2026)', unit: 'usł.', quantity: 1, unit_price_net: 24.38, vat_rate: '23', net_amount: 24.38, vat_amount: 5.61, gross_amount: 29.99 }],
    billing_refund_corrections: [],
  };
}

describe('zlecenie korekty zwrotu abonamentu (D14)', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    state.upserts = [];
    state.updates = [];
    seed();
  });

  it('wyłącznik wyłączony: nic nie czyta, nie zapisuje i nie wysyła', async () => {
    const result = await issueRefundCorrection('refund-1');
    expect(result.status).toBe('disabled');
    expect(state.rpc).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
    expect(state.upserts).toEqual([]);
  });

  it('zwrot częściowy: odmowa zapisana z powodem, bez RPC i bez wysyłki', async () => {
    vi.stubEnv('FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU', '1');
    seed(1000);
    const result = await issueRefundCorrection('refund-1');
    expect(result).toMatchObject({ status: 'blocked', reason: 'partial_refund' });
    expect(state.upserts).toEqual([{ table: 'billing_refund_corrections', row: expect.objectContaining({ stripe_refund_id: 'refund-1', status: 'blocked', blocked_reason: 'partial_refund' }) }]);
    expect(state.rpc).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });

  it('zwrot całej płatności: RPC z kopertą anulowania, potem jedno zlecenie KSeF z zapisanego wiersza', async () => {
    vi.stubEnv('FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU', '1');
    state.rpc.mockResolvedValue({ data: [{ invoice_id: CORRECTION, internal_number: 'FF/2026/11/0008', created: true }], error: null });
    const correctionData = { invoiceType: 'correction', correctionType: 'cancellation', internalNumber: 'FF/2026/11/0008' };
    state.tables.invoices!.push({ id: CORRECTION, tenant_id: OPERATOR, fa3_data: { type: 'KOR', internalNumber: 'FF/2026/11/0008' }, special_data: { correctionData }, ksef_status: 'draft' });

    const result = await issueRefundCorrection('refund-1');

    expect(result).toEqual({ status: 'created', invoiceId: CORRECTION, internalNumber: 'FF/2026/11/0008' });
    const args = state.rpc.mock.calls[0]![1] as Row;
    expect(args.p_refund_id).toBe('refund-1');
    expect((args.p_correction_data as Row).correctionType).toBe('cancellation');
    expect(state.send).toHaveBeenCalledTimes(1);
    const event = state.send.mock.calls[0]![0] as { data: Row };
    expect(event.data.invoiceId).toBe(CORRECTION);
    expect(event.data.correctionData).toEqual(correctionData);
    expect(state.updates).toEqual([{ table: 'billing_refund_corrections', row: expect.objectContaining({ ksef_enqueued_at: expect.any(String) }) }]);
  });

  it('ponowienie po zapisie bez zlecenia: nie tworzy drugiej korekty, tylko kolejkuje zapisaną', async () => {
    vi.stubEnv('FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU', '1');
    state.tables.billing_refund_corrections = [{ stripe_refund_id: 'refund-1', correction_invoice_id: CORRECTION, ksef_enqueued_at: null }];
    state.tables.invoices!.push({ id: CORRECTION, tenant_id: OPERATOR, fa3_data: { type: 'KOR' }, special_data: { correctionData: { invoiceType: 'correction' } } });

    const result = await issueRefundCorrection('refund-1');

    expect(result.status).toBe('existing');
    expect(state.rpc).not.toHaveBeenCalled();
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it('ponowienie po zleceniu: nic nie wysyła drugi raz', async () => {
    vi.stubEnv('FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU', '1');
    state.tables.billing_refund_corrections = [{ stripe_refund_id: 'refund-1', correction_invoice_id: CORRECTION, ksef_enqueued_at: '2026-11-28T10:00:00Z' }];

    const result = await issueRefundCorrection('refund-1');

    expect(result.status).toBe('existing');
    expect(state.rpc).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });

  it('odmowa bazy przy zapisie: wynik error z treścią, bez zlecenia KSeF', async () => {
    vi.stubEnv('FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU', '1');
    state.rpc.mockResolvedValue({ data: null, error: { message: 'Billing VAT invoice already has a correction' } });
    const result = await issueRefundCorrection('refund-1');
    expect(result).toMatchObject({ status: 'error' });
    expect(state.send).not.toHaveBeenCalled();
  });
});
