import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-011: „Pobierz UPO ponownie” w /admin/ksef/<id>. Atrapa bazy stosuje warunki
 * zapytań, więc widać, których wpisów dotknął zapis. Bramka admina jest prawdziwa.
 */
const ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OPERATOR = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', email: 'operator@example.test', email_confirmed_at: '2026-01-01' };

type Row = Record<string, unknown>;
const m = vi.hoisted(() => ({
  admin: vi.fn(), send: vi.fn(), audit: vi.fn(), mfa: vi.fn(), env: vi.fn((): string | null => 'test'),
  tables: {} as Record<string, Record<string, unknown>[]>,
  beforeUpdate: null as (() => void) | null,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); } }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})), createAdminClient: m.admin }));
vi.mock('@/lib/auth/verified-mfa', () => ({ getVerifiedMfaState: m.mfa }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: m.audit }));
vi.mock('@/lib/jobs/enqueue', () => ({ sendJobEvent: m.send }));
vi.mock('@/lib/ksef/claim-environment', () => ({ configuredKsefEnvironment: m.env, requireConfiguredKsefEnvironment: () => 'test' }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: m.admin }));

import { operatorRetryUpoAction } from '@/app/admin/ksef/actions';
import { UPO_IDENTITY_MISMATCH, UPO_MAX_DOWNLOAD_ATTEMPTS, UPO_PERMANENT_ERROR, UPO_RETRY_EXHAUSTED } from '@/lib/ksef/upo-limits';

function client() {
  return { from(table: string) {
    const predicates: Array<(r: Row) => boolean> = [];
    let patch: Row | null = null;
    const run = () => {
      if (patch) m.beforeUpdate?.();
      const rows = (m.tables[table] ?? []).filter((r) => predicates.every((ok) => ok(r)));
      if (patch) rows.forEach((r) => Object.assign(r, patch));
      return rows.map((r) => ({ ...r }));
    };
    const b = {
      select: () => b,
      eq: (k: string, v: unknown) => { predicates.push((r) => r[k] === v); return b; },
      in: (k: string, vs: unknown[]) => { predicates.push((r) => vs.includes(r[k])); return b; },
      or: (filter: string) => {
        expect(filter).toBe(`last_error.is.null,last_error.neq.${UPO_IDENTITY_MISMATCH}`);
        predicates.push((r) => r.last_error !== UPO_IDENTITY_MISMATCH);
        return b;
      },
      update: (p: Row) => { patch = p; return b; },
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: run(), error: null }).then(ok),
    };
    return b;
  } };
}
const invoice = (patch: Row = {}): Row => ({ id: ID, tenant_id: TENANT, direction: 'outgoing', ksef_status: 'accepted', ksef_number: 'K-1',
  ksef_environment: 'test', seller_nip: '1234567890', tenants: { nip: '1234567890' }, ...patch });
const receipt = (patch: Row = {}): Row => ({ id: 'upo-1', invoice_id: ID, tenant_id: TENANT, ksef_number: 'K-1', status: 'failed',
  download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_attempt_at: '2026-12-20T09:00:00Z', last_error: `${UPO_RETRY_EXHAUSTED}: 503`, ...patch });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('ADMIN_EMAILS', OPERATOR.email);
  m.beforeUpdate = null;
  m.env.mockReturnValue('test');
  m.admin.mockImplementation(client);
  m.mfa.mockResolvedValue({ status: 'verified', user: OPERATOR });
  m.send.mockResolvedValue({ ids: ['job'] });
  m.tables = { invoices: [invoice()], upo_receipts: [receipt(), receipt({ id: 'upo-2', invoice_id: OTHER_ID, ksef_number: 'K-2' })] };
});
afterEach(() => vi.unstubAllEnvs());

describe('operatorRetryUpoAction (Z-011)', () => {
  it.each(['pending', 'failed'])('wpis %s: zeruje licznik tylko tego wpisu, zleca pobranie i zapisuje audyt', async (status) => {
    m.tables.upo_receipts[0].status = status;
    const other = { ...m.tables.upo_receipts[1] };

    await expect(operatorRetryUpoAction(ID)).resolves.toMatchObject({ success: true });

    expect(m.tables.upo_receipts[0]).toMatchObject({ status: 'pending', download_attempts: 0, last_error: null });
    expect(m.tables.upo_receipts[1]).toEqual(other);
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(m.send).toHaveBeenCalledWith({
      name: 'invoice/upo.requested', groupId: '1234567890',
      data: { invoiceId: ID, tenantId: TENANT, ksefNumber: 'K-1', nip: '1234567890', environment: 'test', attemptsBefore: 0 },
    });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'invoice.operator_retry_upo', tenantId: TENANT, userId: OPERATOR.id, entityId: ID,
      metadata: expect.objectContaining({ previousStatus: status, previousAttempts: UPO_MAX_DOWNLOAD_ATTEMPTS, queued: true }),
    }));
  });

  it('wpis zamknięty błędem trwałym też się otwiera: znika kod, przez który automat go omija', async () => {
    m.tables.upo_receipts[0].last_error = `${UPO_PERMANENT_ERROR} KSEF_NUMBER_INVALID: 21405`;
    await expect(operatorRetryUpoAction(ID)).resolves.toMatchObject({ success: true });
    expect(m.tables.upo_receipts[0]).toMatchObject({ download_attempts: 0, last_error: null });
  });

  it.each([
    ['UPO pobrane', () => { Object.assign(m.tables.upo_receipts[0], { status: 'downloaded' }); }],
    ['UPO w archiwum', () => { Object.assign(m.tables.upo_receipts[0], { status: 'archived' }); }],
    ['wpis niezgodny z fakturą', () => { Object.assign(m.tables.upo_receipts[0], { last_error: UPO_IDENTITY_MISMATCH }); }],
    ['wpis innej firmy', () => { Object.assign(m.tables.upo_receipts[0], { tenant_id: 'inna' }); }],
    ['wpis z innym numerem KSeF', () => { Object.assign(m.tables.upo_receipts[0], { ksef_number: 'K-9' }); }],
    ['brak wpisu', () => { m.tables.upo_receipts.shift(); }],
    ['faktura nieprzyjęta', () => { m.tables.invoices = [invoice({ ksef_status: 'failed' })]; }],
    ['faktura kosztowa', () => { m.tables.invoices = [invoice({ direction: 'incoming' })]; }],
    ['inne środowisko', () => { m.tables.invoices = [invoice({ ksef_environment: 'production' })]; }],
    ['nieznane środowisko', () => { m.env.mockReturnValue(null); }],
    ['brak NIP-u', () => { m.tables.invoices = [invoice({ seller_nip: null, tenants: { nip: null } })]; }],
    ['brak faktury', () => { m.tables.invoices = []; }],
  ])('odmawia z komunikatem, bez zapisu, zlecenia i audytu: %s', async (_name, arrange) => {
    arrange();
    const before = structuredClone(m.tables.upo_receipts);
    const result = await operatorRetryUpoAction(ID);
    expect(result).toEqual({ success: false, error: expect.stringMatching(/\S/) });
    expect(m.tables.upo_receipts).toEqual(before);
    expect(m.send).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it.each([
    ['zadanie pobrało UPO', { status: 'downloaded', last_error: null }],
    ['cron oznaczył wpis jako niezgodny z fakturą', { status: 'failed', last_error: UPO_IDENTITY_MISMATCH }],
  ])('%s między odczytem a zapisem: wpis zostaje bez zmian', async (_name, change) => {
    m.beforeUpdate = () => { Object.assign(m.tables.upo_receipts[0], change); };
    await expect(operatorRetryUpoAction(ID)).resolves.toMatchObject({ success: false });
    expect(m.tables.upo_receipts[0]).toMatchObject({ ...change, download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS });
    expect(m.send).not.toHaveBeenCalled();
  });

  it('kolejka nie przyjęła zlecenia: błąd mówi, co dalej, a audyt ma ślad wyzerowania; drugie kliknięcie zleca', async () => {
    m.send.mockRejectedValueOnce(new Error('kolejka'));
    await expect(operatorRetryUpoAction(ID)).resolves.toEqual({ success: false, error: expect.stringContaining('jeszcze raz') });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ queued: false }) }));
    await expect(operatorRetryUpoAction(ID)).resolves.toMatchObject({ success: true });
  });

  it.each([
    ['użytkownik innej firmy', { status: 'verified', user: { ...OPERATOR, id: 'u', email: 'klient@example.test' } }, '/dashboard'],
    ['niezalogowany', { status: 'unauthenticated' }, '/login'],
    ['operator bez drugiego składnika', { status: 'challenge_required', user: OPERATOR }, '/login/two-factor'],
  ])('%s: odmowa przed kluczem serwisowym', async (_name, state, target) => {
    m.mfa.mockResolvedValue(state);
    await expect(operatorRetryUpoAction(ID)).rejects.toThrow(`REDIRECT ${target}`);
    expect(m.admin).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });
});
