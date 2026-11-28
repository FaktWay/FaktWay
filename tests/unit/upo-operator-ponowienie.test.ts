import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * D1 (plan zero): „Pobierz UPO ponownie” w /admin/ksef: wyjście operatora dla
 * wpisu, który wyczerpał limit prób. Atrapa bazy trzyma tylko fakturę i wpis UPO.
 */
const ID = '11111111-1111-4111-8111-111111111111';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OPERATOR = { userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', email: 'operator@example.test' };

const m = vi.hoisted(() => ({
  send: vi.fn(), audit: vi.fn(), env: vi.fn((): string | null => 'test'),
  invoice: null as Record<string, unknown> | null,
  receipt: null as Record<string, unknown> | null,
  updates: [] as Array<Record<string, unknown>>,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('@/lib/auth/admin-guard', () => ({ requireAdmin: vi.fn(async () => OPERATOR) }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: m.audit }));
vi.mock('@/lib/jobs/enqueue', () => ({ sendJobEvent: m.send }));
vi.mock('@/lib/ksef/claim-environment', () => ({
  configuredKsefEnvironment: m.env, requireConfiguredKsefEnvironment: () => 'test',
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from(table: string) {
      let patch: Record<string, unknown> | null = null;
      const b = {
        select: () => b, eq: () => b, in: () => b,
        update: (p: Record<string, unknown>) => { patch = p; return b; },
        maybeSingle: async () => ({ data: table === 'invoices' ? m.invoice : m.receipt, error: null }),
        then: (resolve: (v: unknown) => unknown) => {
          if (patch && m.receipt) { m.updates.push(patch); Object.assign(m.receipt, patch); }
          return Promise.resolve({ data: patch ? [{ id: 'r' }] : [], error: null }).then(resolve);
        },
      };
      return b;
    },
  }),
}));

import { operatorRetryUpoAction } from '@/app/admin/ksef/actions';
import { UPO_RETRY_EXHAUSTED } from '@/lib/ksef/upo-limits';

beforeEach(() => {
  vi.clearAllMocks(); m.updates = []; m.env.mockReturnValue('test');
  m.invoice = { id: ID, tenant_id: TENANT, direction: 'outgoing', ksef_status: 'accepted', ksef_number: 'K-1',
    ksef_environment: 'test', seller_nip: '1234567890', tenants: { nip: '1234567890' } };
  m.receipt = { id: 'r', status: 'failed', last_error: `${UPO_RETRY_EXHAUSTED}: 400` };
});

describe('operatorRetryUpoAction (D1)', () => {
  it('zeruje licznik i zleca pobranie z grupą NIP, z audytem', async () => {
    await expect(operatorRetryUpoAction(ID)).resolves.toMatchObject({ success: true });
    expect(m.updates).toEqual([{ status: 'pending', download_attempts: 0, last_error: null }]);
    expect(m.send).toHaveBeenCalledWith(expect.objectContaining({
      name: 'invoice/upo.requested', groupId: '1234567890',
      data: { invoiceId: ID, tenantId: TENANT, ksefNumber: 'K-1', nip: '1234567890', environment: 'test' },
    }));
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'invoice.operator_retry_upo', tenantId: TENANT }));
  });
  it.each([
    ['UPO już pobrane', () => { m.receipt = { id: 'r', status: 'downloaded', last_error: null }; }],
    ['niespójność UPO', () => { m.receipt = { id: 'r', status: 'failed', last_error: 'UPO_IDENTITY_MISMATCH' }; }],
    ['faktura nieprzyjęta', () => { m.invoice = { ...m.invoice, ksef_status: 'failed' }; }],
    ['inne środowisko', () => { m.invoice = { ...m.invoice, ksef_environment: 'production' }; }],
    ['brak wpisu UPO', () => { m.receipt = null; }],
    ['KSEF_ENV nieustawione', () => { m.env.mockReturnValue(null); }],
  ])('odmawia z komunikatem, bez zapisu i zlecenia: %s', async (_name, arrange) => {
    arrange();
    const result = await operatorRetryUpoAction(ID);
    expect(result.success).toBe(false);
    expect(m.updates).toEqual([]); expect(m.send).not.toHaveBeenCalled();
  });
});
