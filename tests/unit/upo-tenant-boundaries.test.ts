import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobContext } from '@/lib/jobs/registry';

type Row = Record<string, unknown>;
type Query = { table: string; operation: 'select' | 'insert' | 'update'; filters: Array<[string, unknown]>; patch?: Row; columns?: string };
const mocks = vi.hoisted(() => ({ admin: vi.fn(), download: vi.fn(), xml: vi.fn(), pdf: vi.fn(), render: vi.fn(), audit: vi.fn(), sentry: vi.fn() }));
vi.mock('@/lib/ksef/submission-log', () => ({
  // A2: bez zamiarów wysyłki do rozstrzygnięcia — runner idzie jak dotąd.
  findOpenKsefSubmissionIntents: vi.fn(async () => []),
  promoteKsefSubmissionIntent: vi.fn(async () => false),
  abandonKsefSubmissionIntent: vi.fn(),
  recordKsefSubmissionIntent: vi.fn(),
  // D-A4-1: weryfikacja cudzego 440 — domyślnie bez sesji w historii i bez znanego numeru.
  findKsefSessionRow: vi.fn(async () => null),
  findSubmissionPayloads: vi.fn(async () => []),
  findTenantInvoiceByKsefNumber: vi.fn(async () => null),
  closeKsefAttempt: vi.fn(),
  markKsefSubmissionsNumberTaken: vi.fn(),
  recordKsefDuplicateCheck: vi.fn(),
  recordKsefAcceptedSession: vi.fn(),
  markKsefAttemptDuplicatePending: vi.fn(),
  recordKsefSubmissionSent: vi.fn(),
  markKsefSubmission: vi.fn(),
  findOpenKsefSubmission: vi.fn(async () => null),
  isOwnKsefSession: vi.fn(async () => false),
  findSessionReferenceForKsefNumber: vi.fn(async () => 'SESJA-TEST'),
}));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: mocks.admin }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.admin }));
vi.mock('@/lib/ksef/upo-client', () => ({ downloadUpoFromKsef: mocks.download }));
vi.mock('@/lib/ksef/upo-storage', () => ({ uploadUpoXml: mocks.xml, uploadUpoPdf: mocks.pdf }));
vi.mock('@/lib/ksef/upo-pdf-generator', () => ({ generateUpoPdf: mocks.render }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: mocks.audit }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: mocks.sentry, addBreadcrumb: vi.fn() }));
import { runDownloadUpo } from '@/lib/jobs/runners/download-upo';
import { runUpoRetryStale } from '@/lib/jobs/runners/upo-retry-stale';
import { UPO_IDENTITY_MISMATCH, UPO_RETRYABLE_RECEIPT } from '@/lib/jobs/runners/upo-identity';
import { RetryAfterError } from '@/lib/jobs/errors';
import { decideRetry } from '@/lib/jobs/retry';
import { recordKsefRateLimit } from '@/lib/ksef/rate-limit-pause';
import { exhaustedUpoDueFilter, UPO_EXHAUSTED_RETRY_MS, UPO_MAX_DOWNLOAD_ATTEMPTS, UPO_PERMANENT_ERROR, UPO_PERMANENT_ERROR_CODES, UPO_RETRY_EXHAUSTED } from '@/lib/ksef/upo-limits';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const RECEIPT = '33333333-3333-4333-8333-333333333333';
const REF = 'TEST-UPO-REFERENCE';
const event = { invoiceId: ID, tenantId: A, ksefNumber: REF, nip: '1234567890', environment: 'test' as const };
const invoice = (patch: Row = {}): Row => ({ id: ID, tenant_id: A, ksef_number: REF, ksef_status: 'accepted', ksef_environment: 'test',
  internal_number: 'TEST-1', issue_date: '2026-01-01', gross_total: 123, buyer_data: { name: 'Test buyer' },
  buyer_nip: '1234567890', seller_nip: '1234567890', tenants: { id: A, name: 'Test seller', nip: '1234567890' }, ...patch });
const oldInvoice = (patch: Row = {}): Row => invoice({
  direction: 'outgoing', created_at: '2000-01-01', updated_at: '2000-01-01',
  ksef_accepted_at: '2000-01-01', submitted_to_ksef_at: '2000-01-01', ...patch,
});
const receipt = (patch: Row = {}): Row => ({ id: RECEIPT, tenant_id: A, invoice_id: ID, ksef_number: REF, ksef_environment: 'test',
  status: 'pending', download_attempts: 0, last_attempt_at: null, last_error: null, created_at: '2000-01-01', ...patch });
let tables: Record<string, Row[]>;
/**
 * Lustro `public.ksef_upo_expected(invoices)` z 00155 (decyzja Bartosza
 * 22.10.2026): UPO tylko dla faktur wysłanych sesją FaktWay; wiersz z historii
 * KSeF (`origin = ksef_import`) — tylko gdy wskazuje go nasza próba wysyłki.
 */
function upoExpected(inv: Row | undefined): boolean {
  if (!inv) return false;
  if (inv.origin !== 'ksef_import') return true;
  return (tables.ksef_submissions ?? []).some((s) => s.tenant_id === inv.tenant_id && (s.invoice_id === inv.id
    || (inv.ksef_number != null && (s.response_ksef_number === inv.ksef_number || s.original_ksef_number === inv.ksef_number))));
}
let errors: Set<string>;
let calls: Query[];
let beforeQuery: ((query: Query) => void) | undefined;
const writes = () => calls.filter((q) => q.operation !== 'select');
function client() {
  return { from(table: string) {
    const q: Query = { table, operation: 'select', filters: [] };
    calls.push(q);
    const predicates: Array<(r: Row) => boolean> = [];
    let one = false;
    let max = Infinity;
    let joinInvoice = false;
    const orderBy: Array<{ key: string; direction: 1 | -1 }> = [];
    const execute = () => {
      beforeQuery?.(q);
      if (errors.has(table)) return { data: null, error: { message: 'PRIVATE-DB-DIAGNOSTIC' } };
      let rows = (tables[table] ?? []).filter((r) => predicates.every((check) => check(r)));
      if (orderBy.length) rows = rows.toSorted((a, b) => orderBy.reduce((result, { key, direction }) => result || direction * (
        typeof a[key] === 'number' ? Number(a[key]) - Number(b[key]) : String(a[key]).localeCompare(String(b[key]))), 0));
      rows = rows.slice(0, max);
      if (q.operation === 'insert') {
        // Real schema has UNIQUE(invoice_id), including foreign-tenant records.
        if ((tables[table] ?? []).some((r) => r.invoice_id === q.patch?.invoice_id)) {
          return { data: null, error: { message: 'PRIVATE-UNIQUE-ERROR' } };
        }
        const inserted = receipt({ ...q.patch });
        (tables[table] ??= []).push(inserted);
        rows = [inserted];
      }
      if (q.operation === 'update') rows.forEach((r) => Object.assign(r, q.patch));
      const result = rows.map((r) => ({ ...r, ...(joinInvoice ? {
        invoices: tables.invoices.find((inv) => inv.id === r.invoice_id) ?? null,
      } : {}) }));
      return { data: one ? result[0] ?? null : result, error: null };
    };
    const builder = {
      select: (cols = '') => { q.columns = cols; joinInvoice = /invoices(!inner)?\(/.test(cols); return builder; },
      // Pole wyliczane PostgREST (00155): `.filter('ksef_upo_expected','eq','true')`
      // na fakturach i `.filter('invoices.ksef_upo_expected', …)` na osadzeniu `invoices!inner`.
      filter: (column: string, operator: string, value: unknown) => {
        expect(operator).toBe('eq'); expect(value).toBe('true');
        q.filters.push([`filter:${column}`, value]);
        if (column === 'ksef_upo_expected') {
          expect(q.table).toBe('invoices');
          predicates.push((r) => upoExpected(r));
        } else if (column === 'invoices.ksef_upo_expected') {
          expect(q.table).toBe('upo_receipts'); expect(q.columns).toContain('invoices!inner(');
          predicates.push((r) => upoExpected((tables.invoices ?? []).find((inv) => inv.id === r.invoice_id)));
        } else throw new Error(`Unexpected computed filter: ${column}`);
        return builder;
      },
      eq: (key: string, value: unknown) => { q.filters.push([key, value]); predicates.push((r) => r[key] === value); return builder; },
      gt: (key: string, value: string) => { q.filters.push([key, value]); predicates.push((r) => String(r[key]) > value); return builder; },
      in: (key: string, value: unknown[]) => { q.filters.push([key, value]); predicates.push((r) => value.includes(r[key])); return builder; },
      lt: (key: string, value: string | number) => {
        predicates.push((r) => (typeof value === 'number' ? Number(r[key]) < value : String(r[key]) < value));
        return builder;
      },
      gte: (key: string, value: number) => { predicates.push((r) => Number(r[key]) >= value); return builder; },
      not: (key: string, operator: string, value: unknown) => {
        expect(operator).toBe('is'); expect(value).toBeNull();
        predicates.push((r) => r[key] != null); return builder;
      },
      is: (key: string, value: unknown) => {
        expect(value).toBeNull();
        if (key === 'upo_receipts') {
          expect(q.table).toBe('invoices'); expect(q.columns).toContain('upo_receipts()');
          predicates.push((r) => !(tables.upo_receipts ?? []).some((receiptRow) => receiptRow.invoice_id === r.id));
        } else if (key === 'ksef_accepted_at') {
          predicates.push((r) => r.ksef_accepted_at == null);
        } else throw new Error(`Unexpected is filter: ${key}`);
        return builder;
      },
      or: (filter: string) => {
        // Składnię tego filtra sprawdza na prawdziwym PostgREST `tests/rls-historia-ksef.test.ts`.
        if (filter === UPO_RETRYABLE_RECEIPT) {
          predicates.push((r) => r.last_error == null ||
            (r.last_error !== UPO_IDENTITY_MISMATCH && !String(r.last_error).startsWith(UPO_PERMANENT_ERROR)));
        } else if (filter.startsWith('last_attempt_at.')) {
          // Z-011: raz na dobę po limicie. Napis musi być dokładnie z `exhaustedUpoDueFilter`.
          const cutoff = filter.slice(filter.lastIndexOf('.lt.') + 4);
          expect(filter).toBe(exhaustedUpoDueFilter(Date.parse(cutoff) + UPO_EXHAUSTED_RETRY_MS));
          predicates.push((r) => r.last_attempt_at == null || String(r.last_attempt_at) < cutoff);
        } else if (filter.startsWith('submitted_to_ksef_at.lt.') && filter.includes(',and(submitted_to_ksef_at.is.null,or(updated_at.lt.')) {
          const [submittedCutoff, remainder] = filter.slice('submitted_to_ksef_at.lt.'.length).split(',and(submitted_to_ksef_at.is.null,or(updated_at.lt.');
          const updatedCutoff = remainder.slice(0, -',updated_at.is.null))'.length);
          predicates.push((r) =>
            (r.submitted_to_ksef_at != null && String(r.submitted_to_ksef_at) < submittedCutoff) ||
            (r.submitted_to_ksef_at == null && (r.updated_at == null || String(r.updated_at) < updatedCutoff)));
        } else throw new Error(`Unexpected or filter: ${filter}`);
        return builder;
      },
      // Jak PostgREST: bez opcji rosnąco.
      order: (key: string, options?: { ascending?: boolean }) => {
        orderBy.push({ key, direction: options?.ascending === false ? -1 : 1 }); return builder;
      },
      limit: (n: number) => { max = n; return builder; },
      update: (patch: Row) => { q.operation = 'update'; q.patch = patch; return builder; },
      insert: (patch: Row) => { q.operation = 'insert'; q.patch = patch; return builder; },
      maybeSingle: () => { one = true; return Promise.resolve(execute()); },
      single: () => { one = true; return Promise.resolve(execute()); },
      then: <T = ReturnType<typeof execute>, E = never>(resolve?: ((v: ReturnType<typeof execute>) => T | PromiseLike<T>) | null,
        reject?: ((e: unknown) => E | PromiseLike<E>) | null) => Promise.resolve(execute()).then(resolve, reject),
    };
    return builder;
  } };
}
const sendEvent = vi.fn();
const context: JobContext = { attempt: 0, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_name, fn) => fn(), sleep: vi.fn(), sendEvent, scheduleAfter: vi.fn() } };
function cachedContext(cache: Record<string, unknown>): JobContext {
  return { ...context, step: { ...context.step, run: async <T>(name: string, fn: () => T | Promise<T>): Promise<T> =>
    name in cache ? cache[name] as T : fn() } };
}
function expectNoExternalEffects() {
  for (const mock of [mocks.download, mocks.xml, mocks.pdf, mocks.render, mocks.audit]) expect(mock).not.toHaveBeenCalled();
  expect(sendEvent).not.toHaveBeenCalled();
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('KSEF_ENV', 'test'); calls = []; errors = new Set(); beforeQuery = undefined;
  tables = { invoices: [invoice()], upo_receipts: [] };
  mocks.admin.mockImplementation(client);
  mocks.download.mockResolvedValue({ success: true, upoXml: '<test/>', upoXmlHash: 'hash', upoId: 'test-upo', acceptanceTimestamp: '2026-01-01' });
  mocks.xml.mockResolvedValue('upo/' + A + '/' + ID + '.xml');
  mocks.render.mockResolvedValue(Buffer.from('test-pdf'));
  mocks.pdf.mockResolvedValue('upo/' + A + '/' + ID + '.pdf');
});
afterEach(() => vi.unstubAllEnvs());

describe('UPO worker boundaries', () => {
  it('rejects old or cross-environment UPO events before privileged reads', async () => {
    await expect(runDownloadUpo({ ...event, environment: 'demo' }, context)).rejects.toThrow('environment');
    await expect(runDownloadUpo({ ...event, environment: undefined } as unknown as typeof event, context)).rejects.toThrow('environment');
    expect(mocks.admin).not.toHaveBeenCalled();
    expectNoExternalEffects();
  });
  it('rejects a legacy accepted invoice without environment provenance', async () => {
    tables.invoices = [invoice({ ksef_environment: null })];
    await expect(runDownloadUpo(event, context)).rejects.toThrow('zaakceptowanej');
    expect(writes()).toEqual([]);
    expectNoExternalEffects();
  });
  it('rejects a legacy downloaded UPO without environment provenance', async () => {
    tables.upo_receipts = [receipt({ ksef_environment: null, status: 'downloaded' })];
    await expect(runDownloadUpo(event, context)).rejects.toThrow('zaakceptowanej');
    expect(writes()).toEqual([]);
    expectNoExternalEffects();
  });
  it('rejects malformed event identity before privileged reads', async () => {
    await expect(runDownloadUpo({ ...event, invoiceId: 'invalid' }, context)).rejects.toThrow('tożsamość');
    expect(mocks.admin).not.toHaveBeenCalled(); expectNoExternalEffects();
  });
  it.each([{ tenant_id: B }, { ksef_number: 'OTHER' }, { ksef_status: 'sending' }])('blocks inconsistent accepted invoice %j before writes', async (patch) => {
    tables.invoices = [invoice(patch)];
    await expect(runDownloadUpo(event, context)).rejects.toThrow('zaakceptowanej');
    expect(writes()).toEqual([]); expectNoExternalEffects();
  });
  it('does not trust a foreign downloaded receipt or overwrite it', async () => {
    tables.upo_receipts = [receipt({ tenant_id: B, status: 'downloaded' })];
    await expect(runDownloadUpo(event, context)).rejects.toThrow('utworzyć');
    expect(tables.upo_receipts[0].tenant_id).toBe(B);
    expect(tables.upo_receipts[0].status).toBe('downloaded'); expectNoExternalEffects();
  });
  it('rejects an own receipt with the wrong KSeF reference even if marked downloaded', async () => {
    tables.upo_receipts = [receipt({ ksef_number: 'OTHER', status: 'downloaded' })];
    await expect(runDownloadUpo(event, context)).rejects.toThrow('zaakceptowanej');
    expect(writes()).toEqual([]); expectNoExternalEffects();
  });
  it('validates the invoice before the already-downloaded fast path', async () => {
    tables.upo_receipts = [receipt({ status: 'downloaded' })]; tables.invoices[0].tenant_id = B;
    await expect(runDownloadUpo(event, context)).rejects.toThrow('zaakceptowanej');
    expectNoExternalEffects(); expect(writes()).toEqual([]);
  });
  it('preserves idempotent success for a verified downloaded receipt', async () => {
    tables.upo_receipts = [receipt({ status: 'downloaded' })];
    await expect(runDownloadUpo(event, context)).resolves.toMatchObject({ skipped: true });
    expectNoExternalEffects(); expect(writes()).toEqual([]);
  });
  it('fails closed on a transient invoice lookup failure without private diagnostics or mutation', async () => {
    errors.add('invoices');
    await expect(runDownloadUpo(event, context)).rejects.toThrow('Nie można sprawdzić faktury');
    expect(writes()).toEqual([]); expectNoExternalEffects();
  });
  it('rechecks a cached receipt against the current row before using a cached download', async () => {
    tables.upo_receipts = [receipt({ invoice_id: OTHER })];
    const cached = cachedContext({ 'upsert-upo-record': receipt(), 'download-from-ksef': { success: true, upoXml: '<cached/>' } });
    await expect(runDownloadUpo(event, cached)).rejects.toThrow('zaakceptowanej');
    expect(writes()).toEqual([]); expectNoExternalEffects();
  });
  it('rejects a cached upsert record from another organization before any effect', async () => {
    tables.upo_receipts = [receipt()];
    await expect(runDownloadUpo(event, cachedContext({ 'upsert-upo-record': receipt({ tenant_id: B }) }))).rejects.toThrow('zaakceptowanej');
    expect(writes()).toEqual([]); expectNoExternalEffects();
  });
  it('stops before storage if receipt ownership changes while KSeF is responding', async () => {
    tables.upo_receipts = [receipt()];
    mocks.download.mockImplementation(async () => {
      tables.upo_receipts[0].tenant_id = B;
      return { success: true, upoXml: '<test/>', upoXmlHash: 'hash', acceptanceTimestamp: '2026-01-01' };
    });
    await expect(runDownloadUpo(event, context)).rejects.toThrow('zaakceptowanej');
    expect(mocks.xml).not.toHaveBeenCalled(); expect(mocks.pdf).not.toHaveBeenCalled(); expect(mocks.audit).not.toHaveBeenCalled();
    expect(tables.upo_receipts[0].status).toBe('pending');
  });
  it('does not upload a PDF if the invoice changes during generation', async () => {
    mocks.render.mockImplementation(async () => { tables.invoices[0].tenant_id = B; return Buffer.from('test'); });
    await expect(runDownloadUpo(event, context)).rejects.toThrow('zaakceptowanej');
    expect(mocks.xml).toHaveBeenCalledTimes(1); expect(mocks.pdf).not.toHaveBeenCalled(); expect(mocks.audit).not.toHaveBeenCalled();
  });
  it('downloads and finalizes a valid receipt with every update scoped to all identity fields', async () => {
    await expect(runDownloadUpo(event, context)).resolves.toMatchObject({ success: true });
    // Numer sesji spoza zdarzenia — z historii wysyłek (AUD-17).
    expect(mocks.download).toHaveBeenCalledWith(A, REF, { invoiceId: ID, sessionReferenceNumber: 'SESJA-TEST' });
    expect(mocks.render).toHaveBeenCalledWith(expect.objectContaining({ sellerName: 'Test seller', buyerName: 'Test buyer' }));
    expect(tables.upo_receipts[0].status).toBe('downloaded');
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    for (const q of calls.filter((q) => q.table === 'invoices')) {
      for (const filter of [['id', ID], ['tenant_id', A], ['ksef_number', REF], ['ksef_status', 'accepted']]) expect(q.filters).toContainEqual(filter);
    }
    for (const q of writes().filter((q) => q.operation === 'update')) {
      for (const filter of [['id', RECEIPT], ['tenant_id', A], ['invoice_id', ID], ['ksef_number', REF]]) expect(q.filters).toContainEqual(filter);
    }
  });
  it('keeps retriable download failures and attempt accounting bounded to the receipt', async () => {
    tables.upo_receipts = [receipt({ status: 'failed', download_attempts: 3 })];
    mocks.download.mockResolvedValue({ success: false, error: 'test-downstream-failure', retryable: true });
    await expect(runDownloadUpo(event, context)).rejects.toThrow('test-downstream-failure');
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'failed', download_attempts: 4 });
    expect(mocks.xml).not.toHaveBeenCalled(); expect(mocks.audit).not.toHaveBeenCalled();
  });
  it('can resume a corrected quarantined receipt only after complete validation', async () => {
    tables.upo_receipts = [receipt({ status: 'failed', last_error: UPO_IDENTITY_MISMATCH })];
    await runDownloadUpo(event, context);
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'downloaded', last_error: null });
  });
});

describe('UPO retry cron boundaries', () => {
  // 00155 (decyzja Bartosza 22.10.2026): historia z KSeF nie ma UPO — przed
  // poprawką cron co godzinę zlecał pobranie UPO dla każdej takiej faktury.
  it('does not request UPO for an accepted invoice downloaded from KSeF history without our send', async () => {
    tables.invoices = [oldInvoice({ origin: 'ksef_import' })];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 0, dispatched: 0 });
    expectNoExternalEffects();
    expect(calls.filter((q) => q.table === 'invoices' && q.operation === 'select')
      .every((q) => q.filters.some(([key]) => key === 'filter:ksef_upo_expected'))).toBe(true);
  });
  it('still requests UPO for a KSeF-history row linked to our send (440 original, PR C)', async () => {
    tables.invoices = [oldInvoice({ origin: 'ksef_import' })];
    tables.ksef_submissions = [{ tenant_id: A, invoice_id: OTHER, original_ksef_number: REF, response_ksef_number: null }];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 1, dispatched: 1 });
  });
  it('does not retry a stale receipt of a KSeF-history invoice (embedded computed filter)', async () => {
    tables.invoices = [oldInvoice({ origin: 'ksef_import' })];
    tables.upo_receipts = [receipt()];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ dispatched: 0 });
    expect(sendEvent).not.toHaveBeenCalled();
    const scan = calls.find((q) => q.table === 'upo_receipts' && q.columns?.includes('invoices!inner('));
    expect(scan?.filters).toContainEqual(['filter:invoices.ksef_upo_expected', 'true']);
  });
  it('finds an old accepted outgoing invoice without a receipt after the submit event was lost', async () => {
    tables.invoices = [oldInvoice()];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 1, dispatched: 1 });
    expect(sendEvent).toHaveBeenCalledWith('re-request-upo', [
      { name: 'invoice/upo.requested', groupId: '1234567890', data: event },
    ]);
    expect(writes()).toEqual([]);
  });
  it('does not let accepted incoming, foreign-environment or fresh invoices generate UPO events', async () => {
    tables.invoices = [
      oldInvoice({ direction: 'incoming' }),
      oldInvoice({ id: OTHER, ksef_environment: 'demo' }),
      oldInvoice({ id: RECEIPT, ksef_accepted_at: new Date().toISOString() }),
    ];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ dispatched: 0 });
    expectNoExternalEffects();
  });
  it.each([
    { seller_nip: null },
    { tenants: { id: A, nip: '9999999999' } },
  ])('requires a stored seller NIP consistent with the current tenant before emitting: %j', async (patch) => {
    tables.invoices = [oldInvoice(patch)];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 1, dispatched: 0 });
    expect(sendEvent).not.toHaveBeenCalled();
    expect(mocks.sentry).toHaveBeenCalledWith(expect.stringContaining('NIP requires reconciliation'),
      expect.objectContaining({ level: 'warning' }));
  });
  it('recovers historical accepted rows with no acceptance timestamp only after their last known timestamp is old', async () => {
    tables.invoices = [oldInvoice({ ksef_accepted_at: null })];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ dispatched: 1 });
    expect(sendEvent).toHaveBeenCalledTimes(1);
    sendEvent.mockClear();
    tables.invoices[0].submitted_to_ksef_at = null;
    tables.invoices[0].updated_at = new Date().toISOString();
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ dispatched: 0 });
    expect(sendEvent).not.toHaveBeenCalled();
  });
  it('uses a historical submit timestamp despite daily later updates', async () => {
    tables.invoices = [oldInvoice({ ksef_accepted_at: null, updated_at: new Date().toISOString() })];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 1, dispatched: 1 });
    expect(sendEvent).toHaveBeenCalledWith('re-request-upo', [
      { name: 'invoice/upo.requested', groupId: '1234567890', data: event },
    ]);
  });
  it('filters freshly updated legacy rows before the page limit so they cannot starve an older missing UPO', async () => {
    tables.invoices = Array.from({ length: 100 }, (_, index) => oldInvoice({
      id: '44444444-4444-4444-8444-' + String(index).padStart(12, '0'),
      ksef_accepted_at: null, submitted_to_ksef_at: null, updated_at: new Date().toISOString(),
    }));
    tables.invoices.push(oldInvoice({ id: OTHER, ksef_accepted_at: null }));
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 1, dispatched: 1 });
    expect(sendEvent).toHaveBeenCalledWith('re-request-upo', [
      { name: 'invoice/upo.requested', groupId: '1234567890', data: { ...event, invoiceId: OTHER } },
    ]);
  });
  it('filters a recent historical submit before the page limit even with old created and updated times', async () => {
    tables.invoices = Array.from({ length: 100 }, (_, index) => oldInvoice({
      id: '44444444-4444-4444-8444-' + String(index).padStart(12, '0'),
      ksef_accepted_at: null, submitted_to_ksef_at: new Date().toISOString(),
    }));
    tables.invoices.push(oldInvoice({ id: OTHER, ksef_accepted_at: null }));
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 1, dispatched: 1 });
    expect(sendEvent).toHaveBeenCalledWith('re-request-upo', [
      { name: 'invoice/upo.requested', groupId: '1234567890', data: { ...event, invoiceId: OTHER } },
    ]);
  });
  it('anti-joins receipts before limiting the batch so old completed UPOs do not starve a missing one', async () => {
    tables.invoices = Array.from({ length: 100 }, (_, index) => oldInvoice({
      id: '44444444-4444-4444-8444-' + String(index).padStart(12, '0'),
    }));
    tables.upo_receipts = tables.invoices.map((row, index) => receipt({
      id: '55555555-5555-4555-8555-' + String(index).padStart(12, '0'),
      invoice_id: row.id, status: 'downloaded',
    }));
    tables.invoices.push(oldInvoice({ id: OTHER }));
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 1, dispatched: 1 });
    expect(sendEvent).toHaveBeenCalledWith('re-request-upo', [
      { name: 'invoice/upo.requested', groupId: '1234567890', data: { ...event, invoiceId: OTHER } },
    ]);
  });
  it('reserves dispatch capacity for a missing UPO even when stale receipts fill their page', async () => {
    tables.invoices = Array.from({ length: 50 }, (_, index) => oldInvoice({
      id: '44444444-4444-4444-8444-' + String(index).padStart(12, '0'),
    }));
    tables.upo_receipts = tables.invoices.map((row, index) => receipt({
      id: '55555555-5555-4555-8555-' + String(index).padStart(12, '0'),
      invoice_id: row.id,
    }));
    tables.invoices.push(oldInvoice({ id: OTHER }));
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 1, dispatched: 51 });
    const batch = sendEvent.mock.calls[0][1] as Array<{ data: { invoiceId: string } }>;
    expect(batch.some((item) => item.data.invoiceId === OTHER)).toBe(true);
  });
  it('reserves a legacy missing-receipt page when known acceptance dates fill their allocation', async () => {
    tables.invoices = Array.from({ length: 75 }, (_, index) => oldInvoice({
      id: '44444444-4444-4444-8444-' + String(index).padStart(12, '0'),
    }));
    tables.invoices.push(oldInvoice({ id: OTHER, ksef_accepted_at: null }));
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ dispatched: 76 });
    const batch = sendEvent.mock.calls[0][1] as Array<{ data: { invoiceId: string } }>;
    expect(batch.some((item) => item.data.invoiceId === OTHER)).toBe(true);
  });
  it.each([false, true])('keyset scans past more than one page of wrong NIPs (legacy=%s)', async (legacy) => {
    const lateId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    tables.invoices = Array.from({ length: 80 }, (_, index) => oldInvoice({
      id: '44444444-4444-4444-8444-' + String(index).padStart(12, '0'),
      ksef_accepted_at: legacy ? null : '2000-01-01',
      seller_nip: null,
    }));
    tables.invoices.push(oldInvoice({ id: lateId, ksef_accepted_at: legacy ? null : '2000-01-01' }));
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 81, dispatched: 1, scanTruncated: false });
    expect(sendEvent).toHaveBeenCalledWith('re-request-upo', [
      { name: 'invoice/upo.requested', groupId: '1234567890', data: { ...event, invoiceId: lateId } },
    ]);
    expect(mocks.sentry).toHaveBeenCalledTimes(1);
    expect(mocks.sentry).toHaveBeenCalledWith(expect.stringContaining('NIP requires reconciliation'),
      expect.objectContaining({ extra: { count: 80 } }));
  });
  it('alerts when the bounded missing-receipt scan reaches its limit', async () => {
    tables.invoices = Array.from({ length: 201 }, (_, index) => oldInvoice({
      id: '44444444-4444-4444-8444-' + String(index).padStart(12, '0'),
      seller_nip: null,
    }));
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({
      missing: 200, dispatched: 0, scanTruncated: true,
    });
    expect(sendEvent).not.toHaveBeenCalled();
    expect(mocks.sentry).toHaveBeenCalledWith(
      expect.stringContaining('scan truncated'), expect.objectContaining({ level: 'warning' }),
    );
  });
  it.each([
    { direction: 'incoming' }, { tenant_id: B }, { ksef_environment: 'demo' },
    { ksef_status: 'sending' }, { ksef_number: 'DIFFERENT' },
  ])('rejects a cached missing-receipt candidate after its invoice changes: %j', async (patch) => {
    const candidate = { id: ID, tenant_id: A, ksef_number: REF };
    tables.invoices = [oldInvoice(patch)];
    await expect(runUpoRetryStale(cachedContext({ 'find-accepted-without-upo': [candidate] })))
      .resolves.toMatchObject({ dispatched: 0 });
    expectNoExternalEffects();
  });
  it('skips a receipt created after the anti-join snapshot, including one from another environment', async () => {
    tables.invoices = [oldInvoice()];
    beforeQuery = (q) => {
      if (q.table === 'upo_receipts' && q.filters.some(([key]) => key === 'invoice_id')) {
        tables.upo_receipts = [receipt({ ksef_environment: 'demo' })];
      }
    };
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ missing: 1, dispatched: 0 });
    expect(sendEvent).not.toHaveBeenCalled();
  });
  it('stops a missing-receipt recovery when the invoice or receipt recheck fails', async () => {
    tables.invoices = [oldInvoice()];
    beforeQuery = (q) => {
      if (q.table === 'invoices' && q.filters.some(([key]) => key === 'id')) errors.add('invoices');
    };
    await expect(runUpoRetryStale(context)).rejects.toThrow('zaakceptowanej faktury');
    expect(sendEvent).not.toHaveBeenCalled();
    beforeQuery = (q) => {
      if (q.table === 'upo_receipts' && q.filters.some(([key]) => key === 'invoice_id')) errors.add('upo_receipts');
    };
    errors.clear();
    await expect(runUpoRetryStale(context)).rejects.toThrow('rekordu UPO faktury');
    expect(sendEvent).not.toHaveBeenCalled();
  });
  it.each(['', ' '.repeat(3), 'X'.repeat(201)])('quarantines a freshly confirmed malformed reference without blocking its valid neighbor', async (ksef_number) => {
    tables.invoices = [invoice(), invoice({ id: OTHER })];
    tables.upo_receipts = [receipt({ ksef_number }), receipt({ id: OTHER, invoice_id: OTHER })];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ dispatched: 1, quarantined: 1 });
    expect(tables.upo_receipts[0].last_error).toBe(UPO_IDENTITY_MISMATCH);
    expect(sendEvent).toHaveBeenCalledWith('re-request-upo', [{ name: 'invoice/upo.requested', groupId: event.nip, data: { ...event, invoiceId: OTHER, attemptsBefore: 0 } }]);
  });
  it('lets a valid receipt past malformed pages on a later run', async () => {
    tables.invoices = [invoice(), invoice({ id: OTHER })];
    tables.upo_receipts = Array.from({ length: 200 }, (_, i) => receipt({ id: '44444444-4444-4444-8444-' + String(i).padStart(12, '0'), ksef_number: '' }));
    tables.upo_receipts.push(receipt({ id: OTHER, invoice_id: OTHER }));
    // Z-010: skan czyta do 200 wpisów, a budżet 50 liczy zlecenia, nie wpisy pominięte.
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ processed: 200, quarantined: 200, dispatched: 0 });
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ processed: 1, quarantined: 0, dispatched: 1 });
  });
  it('skips impossible cached UUIDs without blocking valid candidates or writing unknown rows', async () => {
    tables.upo_receipts = [receipt()];
    const valid = { ...receipt(), invoices: invoice() };
    await expect(runUpoRetryStale(cachedContext({ 'find-stale-upo': [{ ...valid, id: 'bad' }, valid] }))).resolves.toMatchObject({ dispatched: 1, quarantined: 0 });
    expect(writes()).toEqual([]);
  });

  it('quarantines a confirmed wrong-tenant relation and dispatches the valid neighboring receipt', async () => {
    tables.invoices = [invoice({ tenant_id: B }), invoice({ id: OTHER })];
    tables.upo_receipts = [receipt(), receipt({ id: OTHER, invoice_id: OTHER })];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ dispatched: 1, quarantined: 1 });
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'failed', last_error: UPO_IDENTITY_MISMATCH });
    expect(sendEvent).toHaveBeenCalledWith('re-request-upo', [{ name: 'invoice/upo.requested', groupId: event.nip, data: { ...event, invoiceId: OTHER, attemptsBefore: 0 } }]);
    expect(writes()[0].filters).toEqual([['id', RECEIPT], ['tenant_id', A], ['invoice_id', ID], ['ksef_number', REF], ['status', 'pending']]);
  });
  it.each([{ ksef_number: 'OTHER' }, { ksef_status: 'sending' }])('never dispatches a receipt whose invoice changed: %j', async (patch) => {
    tables.invoices = [invoice(patch)]; tables.upo_receipts = [receipt()];
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ dispatched: 0, quarantined: 1 });
    expect(sendEvent).not.toHaveBeenCalled();
  });
  it('does not starve a valid receipt behind fully invalid pages', async () => {
    tables.invoices = [invoice({ tenant_id: B }), invoice({ id: OTHER })];
    tables.upo_receipts = Array.from({ length: 200 }, (_, i) => receipt({ id: '44444444-4444-4444-8444-' + String(i).padStart(12, '0') }));
    tables.upo_receipts.push(receipt({ id: OTHER, invoice_id: OTHER }));
    // Z-010: skan czyta do 200 wpisów, a budżet 50 liczy zlecenia, nie wpisy pominięte.
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ processed: 200, quarantined: 200, dispatched: 0 });
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ processed: 1, quarantined: 0, dispatched: 1 });
    expect(sendEvent).toHaveBeenCalledTimes(1);
  });
  it('never quarantines or dispatches when invoice verification is unavailable', async () => {
    tables.upo_receipts = [receipt()]; errors.add('invoices');
    await expect(runUpoRetryStale(context)).rejects.toThrow('Nie można sprawdzić faktury');
    expect(writes()).toEqual([]); expect(sendEvent).not.toHaveBeenCalled();
    expect(tables.upo_receipts[0].status).toBe('pending');
  });
  it('does not trust an old cached joined invoice after the database relation changes', async () => {
    const candidate = { ...receipt(), invoices: invoice() };
    tables.upo_receipts = [receipt()]; tables.invoices[0].tenant_id = B;
    await expect(runUpoRetryStale(cachedContext({ 'find-stale-upo': [candidate] }))).resolves.toMatchObject({ dispatched: 0, quarantined: 1 });
    expect(sendEvent).not.toHaveBeenCalled();
  });
  it('leaves a concurrently repaired receipt untouched by the quarantine write', async () => {
    tables.invoices = [invoice({ tenant_id: B }), invoice({ id: OTHER })];
    tables.upo_receipts = [receipt()];
    beforeQuery = (q) => {
      if (q.operation === 'update' && q.patch?.last_error === UPO_IDENTITY_MISMATCH) tables.upo_receipts[0].invoice_id = OTHER;
    };
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ quarantined: 0, dispatched: 0 });
    expect(tables.upo_receipts[0]).toMatchObject({ invoice_id: OTHER, status: 'pending', last_error: null });
    beforeQuery = undefined;
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ dispatched: 1 });
  });
  it('does not act on a cached candidate whose identity has already been repaired', async () => {
    const candidate = { ...receipt(), invoices: invoice({ tenant_id: B }) };
    tables.invoices = [invoice({ id: OTHER })]; tables.upo_receipts = [receipt({ invoice_id: OTHER })];
    await expect(runUpoRetryStale(cachedContext({ 'find-stale-upo': [candidate] }))).resolves.toMatchObject({ quarantined: 0, dispatched: 0 });
    expect(writes()).toEqual([]); expect(sendEvent).not.toHaveBeenCalled();
  });
  it('does not turn a receipt-query outage into a permanent marker', async () => {
    const candidate = { ...receipt(), invoices: invoice({ tenant_id: B }) };
    errors.add('upo_receipts');
    await expect(runUpoRetryStale(cachedContext({ 'find-stale-upo': [candidate] }))).rejects.toThrow('ponownie sprawdzić');
    expect(writes()).toEqual([]); expect(sendEvent).not.toHaveBeenCalled();
  });
});

/**
 * L1a (plan „zero zgubionych faktur”, 08.11.2026): pauza firmy po 429 z KSeF.
 * Do tej zmiany runner UPO pytał KSeF także w pauzie firmy, a odmowę zapisywał
 * jako `failed` z kolejną próbą; cron co godzinę dokładał joby firm w pauzie.
 * Pauza prawdziwa (`rate-limit-pause.ts`, pamięć procesu, czyszczona przed
 * każdym testem w `tests/setup.ts`); atrapy tylko bazy i klienta UPO.
 */
describe('UPO w pauzie firmy po 429 (L1a)', () => {
  const NIP_A = '1234567890';
  const NIP_B = '1234567891';
  const THIRD = '66666666-6666-4666-8666-666666666666';
  const policy = { maxRetries: 5, getDelayMs: () => 30_000 };
  const pauseResult = { success: false, retryable: true, errorCode: 'KSEF_RATE_LIMIT_PAUSE', retryAfterMs: 45_000,
    error: 'KSeF chwilowo ogranicza zapytania tej firmy (429)' };

  it('firma w pauzie: runner nie pyta KSeF, nie zapisuje upo_receipts i czeka do końca pauzy bez zużycia próby', async () => {
    tables.upo_receipts = [receipt({ status: 'failed', download_attempts: 3, last_error: 'test-earlier-failure' })];
    await recordKsefRateLimit('test', NIP_A, 30_000);
    const error = await runDownloadUpo(event, { ...context, attempt: 4 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RetryAfterError);
    const pause = error as RetryAfterError;
    expect(pause.pause).toBe(true);
    expect(pause.retryAfterMs).toBeGreaterThanOrEqual(29_000);
    expect(pause.message).toContain('KSEF_RATE_LIMIT_PAUSE');
    expect(pause.message).not.toContain('KSEF_PAUSED');
    // Ostatnia próba (4 z 5) nie przepada: pauza nie liczy się jak próba.
    expect(decideRetry(error, 4, policy, 0)).toMatchObject({ action: 'retry', nextAttempt: 4, nextWaits: 0 });
    expect(mocks.download).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'failed', download_attempts: 3, last_error: 'test-earlier-failure' });
    expectNoExternalEffects();
  });

  it('wynik KSEF_RATE_LIMIT_PAUSE z klienta UPO: pauza (RetryAfterError) przed mark-failed, wpis bez zmian', async () => {
    tables.upo_receipts = [receipt({ status: 'pending', download_attempts: 2 })];
    mocks.download.mockResolvedValue(pauseResult);
    const error = await runDownloadUpo(event, context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RetryAfterError);
    expect((error as RetryAfterError).pause).toBe(true);
    expect((error as RetryAfterError).retryAfterMs).toBeGreaterThanOrEqual(45_000);
    expect(mocks.download).toHaveBeenCalledTimes(1);
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'pending', download_attempts: 2, last_error: null });
    expect(writes().some((q) => q.patch?.status === 'failed')).toBe(false);
    expect(mocks.xml).not.toHaveBeenCalled(); expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('pauza innej firmy albo innego środowiska nie zatrzymuje UPO tej firmy', async () => {
    await recordKsefRateLimit('test', NIP_B, 30_000);
    await recordKsefRateLimit('production', NIP_A, 30_000);
    await expect(runDownloadUpo(event, context)).resolves.toMatchObject({ success: true });
    expect(mocks.download).toHaveBeenCalledTimes(1);
  });

  it('cron pomija firmy w pauzie (zaległe UPO i brakujące wpisy), wysyła resztę i loguje, ile pominął', async () => {
    tables.invoices = [
      invoice(),
      invoice({ id: OTHER, tenant_id: B, seller_nip: NIP_B, tenants: { id: B, name: 'Test seller B', nip: NIP_B } }),
      oldInvoice({ id: THIRD }),
    ];
    tables.upo_receipts = [receipt(), receipt({ id: OTHER, invoice_id: OTHER, tenant_id: B })];
    await recordKsefRateLimit('test', NIP_A, 600_000);
    const info = vi.fn();
    const ctx = { ...context, logger: { ...context.logger, info } };
    await expect(runUpoRetryStale(ctx)).resolves.toMatchObject({ missing: 1, dispatched: 1, pausedSkipped: 2 });
    expect(sendEvent).toHaveBeenCalledWith('re-request-upo', [{ name: 'invoice/upo.requested', groupId: NIP_B,
      data: { invoiceId: OTHER, tenantId: B, ksefNumber: REF, nip: NIP_B, environment: 'test', attemptsBefore: 0 } }]);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('pauzie'), expect.objectContaining({ count: 2 }));
    // Wpisy firmy w pauzie zostają jak były: cron niczego nie oznacza.
    expect(writes()).toEqual([]);
  });

  it('cron: pauza tej firmy w innym środowisku nie wstrzymuje ponowień', async () => {
    tables.upo_receipts = [receipt()];
    await recordKsefRateLimit('production', NIP_A, 600_000);
    await expect(runUpoRetryStale(context)).resolves.toMatchObject({ dispatched: 1, pausedSkipped: 0 });
  });
});

/**
 * Z-010 (część 1 przeniesienia #1005): limit prób na wpis. Cron, runner
 * i decyzja o ponowieniu są prawdziwe, atrapy tylko dla bazy i klienta UPO.
 */
describe('UPO: limit prób na wpis (Z-010)', () => {
  const HOUR_MS = 60 * 60 * 1000;
  const NOW = new Date('2026-12-20T10:00:00.000Z');
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS).toISOString();
  const nextDay = () => vi.setSystemTime(Date.now() + 24 * HOUR_MS + 1000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });
  const policy = { maxRetries: 5, getDelayMs: () => 30_000 };
  const uuid = (n: number) => '77777777-7777-4777-8777-' + String(n).padStart(12, '0');
  const failure = (errorCode: string | undefined, retryable: boolean) =>
    ({ success: false, error: `test ${errorCode ?? 'bez kodu'}`, errorCode, retryable });
  /** Faktura z wpisem UPO: każda z własnym numerem KSeF. */
  function addReceipt(n: number, patch: Row): string {
    tables.invoices.push(oldInvoice({ id: uuid(n), ksef_number: `${REF}-${n}` }));
    tables.upo_receipts.push(receipt({ id: uuid(5000 + n), invoice_id: uuid(n), ksef_number: `${REF}-${n}`, status: 'failed', ...patch }));
    return uuid(n);
  }
  /** Zlecenia jednego przebiegu crona. */
  async function cronRun(): Promise<Array<typeof event>> {
    sendEvent.mockClear();
    await runUpoRetryStale(context);
    return ((sendEvent.mock.calls[0]?.[1] ?? []) as Array<{ data: typeof event }>).map((sent) => sent.data);
  }
  /** Zadanie pg-boss do końca: wszystkie ponowienia, z tymi samymi danymi. Zwraca liczbę wykonań. */
  async function runJob(data: typeof event): Promise<number> {
    for (let attempt = 0, runs = 1; ; runs++) {
      const error = await runDownloadUpo(data, { ...context, attempt }).then(() => null, (e: unknown) => e);
      if (error === null) return runs;
      const decision = decideRetry(error, attempt, policy);
      if (decision.action === 'exhausted') return runs;
      attempt = decision.nextAttempt;
    }
  }

  it.each([
    { stan: 'po limicie prób', last_error: `${UPO_RETRY_EXHAUSTED}: KSeF zwrócił HTTP 503 kody:-` },
    { stan: 'zamknięte błędem trwałym', last_error: `${UPO_PERMANENT_ERROR} KSEF_NUMBER_INVALID: KSeF zwrócił HTTP 400 kody:21405` },
  ])('50 najstarszych wpisów $stan nie zabiera miejsca 10 świeżym', async ({ last_error }) => {
    tables.invoices = [];
    for (let n = 1; n <= 50; n++) addReceipt(n, { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error, created_at: '2000-01-01' });
    const fresh = Array.from({ length: 10 }, (_, i) => addReceipt(51 + i, { download_attempts: 1, created_at: '2001-01-01' }));

    const sent = (await cronRun()).map((data) => data.invoiceId);

    expect(sent.slice(0, 10).sort()).toEqual(fresh);
    // Po limicie: dopiero po świeżych. Po błędzie trwałym: wcale.
    expect(sent).toHaveLength(last_error.startsWith(UPO_RETRY_EXHAUSTED) ? 60 : 10);
  });

  it('pełny przebieg (50 wpisów przed limitem i 50 faktur bez wpisu): wpis po limicie czeka', async () => {
    tables.invoices = [];
    const old = addReceipt(1, { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, created_at: '2000-01-01' });
    for (let n = 2; n <= 51; n++) addReceipt(n, { download_attempts: 1, created_at: '2001-01-01' });
    for (let n = 101; n <= 150; n++) {
      tables.invoices.push(oldInvoice({ id: uuid(n), ksef_number: `${REF}-${n}`, ksef_accepted_at: n % 2 ? null : '2000-01-01' }));
    }
    const sent = (await cronRun()).map((data) => data.invoiceId);
    expect(sent).toHaveLength(100);
    expect(sent).not.toContain(old);
  });

  it('przed limitem też: 50 starych wpisów z nieudanymi próbami nie zatrzymuje świeżego', async () => {
    tables.invoices = [];
    for (let n = 1; n <= 50; n++) addReceipt(n, { download_attempts: 1, created_at: '2000-01-01' });
    const fresh = addReceipt(51, { status: 'pending', download_attempts: 0, created_at: '2001-01-01' });
    expect((await cronRun()).map((data) => data.invoiceId)[0]).toBe(fresh);
  });

  it('przy tej samej liczbie prób pierwszy jest starszy wpis', async () => {
    tables.invoices = [];
    for (let n = 1; n <= 50; n++) addReceipt(n, { download_attempts: 1, created_at: '2001-01-01' });
    const older = addReceipt(51, { download_attempts: 1, created_at: '2000-01-01' });
    expect((await cronRun()).map((data) => data.invoiceId)[0]).toBe(older);
  });

  it('każdy wpis po limicie doczeka się próby, bez względu na wysokość licznika i liczbę wolnych miejsc', async () => {
    tables.invoices = [];
    for (let n = 1; n <= 120; n++) addReceipt(n, { download_attempts: n === 1 ? 14 : UPO_MAX_DOWNLOAD_ATTEMPTS });
    mocks.download.mockResolvedValue(failure('UPO_NOT_READY', true));
    const tried = new Set<string>();
    for (let run = 1; run <= 20; run++) {
      nextDay(); // Z-011: po limicie najwyżej raz na dobę.
      // Co drugi przebieg 80 faktur bez wpisu zostawia wpisom po limicie 20 miejsc zamiast 50.
      const missing = run % 2 ? [] : Array.from({ length: 80 }, (_, i) => oldInvoice({ id: uuid(9000 + i), ksef_number: `${REF}-m${i}`,
        ksef_accepted_at: i % 2 ? null : '2000-01-01' }));
      tables.invoices.push(...missing);
      const jobs = (await cronRun()).filter((data) => !missing.some((row) => row.id === data.invoiceId));
      expect(jobs).toHaveLength(run % 2 ? 50 : 20);
      for (const data of jobs) {
        tried.add(data.invoiceId);
        await runDownloadUpo(data, context).catch(() => undefined);
      }
      tables.invoices = tables.invoices.filter((row) => !missing.includes(row));
    }
    expect(tried.size).toBe(120);
  });

  it('firma w pauzie po 429 z pełną stroną wpisów nie zatrzymuje innej firmy', async () => {
    const paused = '9999999999';
    tables.invoices = [];
    for (let n = 1; n <= 60; n++) {
      addReceipt(n, { download_attempts: 0, created_at: '2000-01-01' });
      Object.assign(tables.invoices.at(-1)!, { seller_nip: paused, tenants: { id: A, nip: paused } });
    }
    const other = addReceipt(61, { download_attempts: 1, created_at: '1999-01-01' });
    await recordKsefRateLimit('test', paused, 600_000);
    expect((await cronRun()).map((data) => data.invoiceId)).toEqual([other]);
  });

  it('wpisy po limicie nie zabierają miejsc przyjętym fakturom bez wpisu UPO', async () => {
    tables.invoices = [];
    for (let n = 1; n <= 50; n++) addReceipt(n, { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS });
    const missing = Array.from({ length: 60 }, (_, i) => uuid(101 + i));
    missing.forEach((id, i) => tables.invoices.push(oldInvoice({ id, ksef_number: `${REF}-${101 + i}` })));
    const sent = (await cronRun()).map((data) => data.invoiceId);
    expect(sent.slice(0, 60).sort()).toEqual(missing);
    expect(sent).toHaveLength(100);
  });

  it.each([
    { nazwa: '404 (UPO jeszcze niewygenerowane)', errorCode: 'UPO_NOT_READY', retryable: true },
    { nazwa: '401 (wygasły token)', errorCode: 'SESSION_EXPIRED', retryable: true },
    { nazwa: 'NO_SESSION_REFERENCE', errorCode: 'NO_SESSION_REFERENCE', retryable: false },
    { nazwa: 'brak certyfikatu', errorCode: 'NO_CREDENTIALS', retryable: false },
    { nazwa: 'odrzucone logowanie (bez kodu)', errorCode: undefined, retryable: false },
    { nazwa: '403', errorCode: 'HTTP_403', retryable: false },
    { nazwa: '400 bez kodu z listy', errorCode: 'HTTP_400', retryable: false },
  ])('$nazwa: jedna próba, wpis zostaje do ponowienia i następny przebieg go bierze', async ({ errorCode, retryable }) => {
    tables.invoices = [oldInvoice()];
    tables.upo_receipts = [receipt()];
    mocks.download.mockResolvedValue(failure(errorCode, retryable));

    const [data] = await cronRun();
    await runJob(data);

    expect(tables.upo_receipts[0]).toMatchObject({ status: 'failed', download_attempts: 1, last_error: `test ${errorCode ?? 'bez kodu'}` });
    expect(await cronRun()).toEqual([{ ...event, attemptsBefore: 1 }]);
  });

  it.each(UPO_PERMANENT_ERROR_CODES.map((errorCode) => ({ errorCode })))(
    'błąd trwały $errorCode: wpis zamknięty z kodem, cron go nie bierze', async ({ errorCode }) => {
      tables.invoices = [oldInvoice()];
      tables.upo_receipts = [receipt()];
      mocks.download.mockResolvedValue(failure(errorCode, false));

      const [data] = await cronRun();
      expect(await runJob(data)).toBe(1);

      expect(tables.upo_receipts[0]).toMatchObject({ status: 'failed', download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS,
        last_error: `${UPO_PERMANENT_ERROR} ${errorCode}: test ${errorCode}` });
      expect(mocks.sentry).toHaveBeenCalledWith(expect.stringContaining('UPO zamknięte'), expect.objectContaining({ level: 'error' }));
      expect(await cronRun()).toEqual([]);
    });

  it('zamknięcie między skanem a ponownym odczytem: wpis nie dostaje zlecenia', async () => {
    tables.invoices = [oldInvoice()];
    tables.upo_receipts = [receipt()];
    beforeQuery = (q) => {
      if (q.table === 'upo_receipts' && q.filters.some(([key]) => key === 'id')) {
        Object.assign(tables.upo_receipts[0], { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error: `${UPO_PERMANENT_ERROR} KSEF_NUMBER_INVALID: x` });
      }
    };
    expect(await cronRun()).toEqual([]);
  });

  it('awaria KSeF (5xx i timeouty na zmianę): jedna próba na przebieg, a po powrocie KSeF UPO jest pobrane', async () => {
    tables.invoices = [oldInvoice()];
    tables.upo_receipts = [receipt()];
    let call = 0;
    mocks.download.mockImplementation(async () => failure(call++ % 2 ? 'TIMEOUT' : 'HTTP_503', true));

    // Dłużej niż limit: awaria trwa 12 przebiegów, każdy z 6 wykonaniami zadania.
    for (let run = 1; run <= 12; run++) {
      nextDay(); // Z-011: po limicie najwyżej raz na dobę.
      const jobs = await cronRun();
      expect(jobs, `przebieg ${run}`).toHaveLength(1);
      expect(await runJob(jobs[0])).toBe(6);
      expect(tables.upo_receipts[0]).toMatchObject({ status: 'failed', download_attempts: run });
      expect(String(tables.upo_receipts[0].last_error).startsWith(UPO_RETRY_EXHAUSTED)).toBe(run >= UPO_MAX_DOWNLOAD_ATTEMPTS);
    }

    mocks.download.mockResolvedValue({ success: true, upoXml: '<test/>', upoXmlHash: 'hash', acceptanceTimestamp: '2026-01-01' });
    nextDay();
    const [recovered] = await cronRun();
    expect(await runJob(recovered)).toBe(1);
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'downloaded', last_error: null });
  });

  it('KSeF oddaje UPO, ale PDF pada za każdym razem: jedna próba na zlecenie, więc wpis schodzi na koniec kolejki', async () => {
    tables.invoices = [oldInvoice()];
    tables.upo_receipts = [receipt()];
    mocks.render.mockRejectedValue(new Error('test-pdf'));
    const [data] = await cronRun();
    expect(await runJob(data)).toBe(6);
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'pending', download_attempts: 1 });
    expect(await cronRun()).toEqual([{ ...event, attemptsBefore: 1 }]);
    // Po limicie operator widzi kod także przy takim błędzie. Licznik wpisu jak w zleceniu:
    // niższy znaczyłby, że operator go wyzerował (Z-011).
    tables.upo_receipts[0].download_attempts = UPO_MAX_DOWNLOAD_ATTEMPTS - 1;
    await runJob({ ...event, attemptsBefore: UPO_MAX_DOWNLOAD_ATTEMPTS - 1 } as typeof event);
    expect(tables.upo_receipts[0]).toMatchObject({ download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS,
      last_error: expect.stringContaining(UPO_RETRY_EXHAUSTED) });
  });

  it('inne zlecenie pobrało UPO tuż przed zapisem próby: pobrany wpis nie dostaje próby ani kodu po limicie', async () => {
    tables.invoices = [oldInvoice()];
    const attempts = UPO_MAX_DOWNLOAD_ATTEMPTS - 1;
    tables.upo_receipts = [receipt({ download_attempts: attempts })];
    let raced = false;
    beforeQuery = (q) => {
      if (q.table !== 'upo_receipts' || q.operation !== 'update' || !('download_attempts' in (q.patch ?? {}))) return;
      raced = true;
      Object.assign(tables.upo_receipts[0], { status: 'downloaded', last_error: null });
    };
    // To zlecenie pada na PDF, więc nic po nim nie poprawi wpisu.
    mocks.render.mockRejectedValue(new Error('test-pdf'));
    await expect(runDownloadUpo({ ...event, attemptsBefore: attempts } as typeof event, context)).rejects.toThrow('test-pdf');
    expect(raced).toBe(true);
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'downloaded', download_attempts: attempts, last_error: null });
  });

  it('inne zlecenie pobrało UPO tuż przed zapisem porażki: pobrany wpis nie wraca do nieudanych', async () => {
    tables.invoices = [oldInvoice()];
    tables.upo_receipts = [receipt()];
    beforeQuery = (q) => {
      if (q.table === 'upo_receipts' && q.patch?.status === 'failed') Object.assign(tables.upo_receipts[0], { status: 'downloaded' });
    };
    mocks.download.mockResolvedValue(failure('HTTP_503', true));
    await expect(runDownloadUpo(event, context)).rejects.toThrow('Nie można zapisać nieudanego pobrania UPO');
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'downloaded', download_attempts: 0, last_error: null });
  });

  it('zdarzenie po wysyłce (bez licznika) i dwa zlecenia z tym samym licznikiem to po jednej próbie', async () => {
    tables.invoices = [oldInvoice()];
    mocks.download.mockResolvedValue(failure('HTTP_503', true));
    await runJob(event);
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'failed', download_attempts: 1 });
    // Kolejne zlecenie bez licznika też jest próbą, a jego ponowienia już nie.
    await runJob(event);
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'failed', download_attempts: 2 });
    const [first] = await cronRun();
    const [second] = await cronRun();
    await runJob(first);
    await runJob(second);
    expect(tables.upo_receipts[0]).toMatchObject({ status: 'failed', download_attempts: 3 });
  });

  describe('Z-011: po limicie prób najwyżej raz na dobę', () => {
    const exhausted = { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error: `${UPO_RETRY_EXHAUSTED}: KSeF zwrócił HTTP 503 kody:-` };
    const dispatched = async () => (await cronRun()).map((data) => data.invoiceId);

    it('próba sprzed godziny: automat nie bierze; sprzed doby albo bez zapisanego czasu: bierze', async () => {
      tables.invoices = [];
      addReceipt(1, { ...exhausted, last_attempt_at: hoursAgo(1) });
      addReceipt(2, { ...exhausted, last_attempt_at: hoursAgo(23.9) });
      const dayOld = addReceipt(3, { ...exhausted, last_attempt_at: hoursAgo(24.1) });
      const unknown = addReceipt(4, { ...exhausted, last_attempt_at: null });
      expect((await dispatched()).sort()).toEqual([dayOld, unknown]);
    });

    it('przed limitem jak dotąd: próba sprzed godziny nie wstrzymuje', async () => {
      tables.invoices = [];
      const before = addReceipt(1, { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS - 1, last_attempt_at: hoursAgo(1) });
      expect(await dispatched()).toEqual([before]);
    });

    it('wpisy wstrzymane na dobę nie zajmują strony skanu wpisowi, którego kolej przyszła', async () => {
      tables.invoices = [];
      for (let n = 1; n <= 210; n++) addReceipt(n, { ...exhausted, last_attempt_at: hoursAgo(1) });
      const due = addReceipt(211, { ...exhausted, download_attempts: 40, last_attempt_at: hoursAgo(30) });
      expect(await dispatched()).toEqual([due]);
    });

    it('zlecenie czeka w kolejce, a cron rusza co godzinę: drugie wychodzi dopiero po dobie', async () => {
      tables.invoices = [];
      const id = addReceipt(1, { ...exhausted, last_attempt_at: null });
      expect(await dispatched()).toEqual([id]);
      vi.setSystemTime(Date.now() + HOUR_MS);
      expect(await dispatched()).toEqual([]);
      nextDay();
      expect(await dispatched()).toEqual([id]);
    });

    it('próba zapisana między skanem a ponownym odczytem: wpis nie dostaje zlecenia', async () => {
      tables.invoices = [];
      addReceipt(1, { ...exhausted, last_attempt_at: null });
      beforeQuery = (q) => {
        if (q.table === 'upo_receipts' && q.filters.some(([key]) => key === 'id')) tables.upo_receipts[0].last_attempt_at = hoursAgo(0);
      };
      expect(await dispatched()).toEqual([]);
    });

    it('nieudany zapis czasu po zleceniu nie wywraca przebiegu, bo ponowiony cron zleciłby wszystko drugi raz', async () => {
      tables.invoices = [];
      const id = addReceipt(1, { ...exhausted, last_attempt_at: null });
      beforeQuery = (q) => { if (q.table === 'upo_receipts' && q.operation === 'update') errors.add('upo_receipts'); };
      expect(await dispatched()).toEqual([id]);
      expect(mocks.sentry).toHaveBeenCalledWith(expect.stringContaining('czasu próby'), expect.objectContaining({ level: 'warning' }));
    });

    it('każda próba zapisuje swój czas: nieudane pobranie i nieudany zapis pliku', async () => {
      tables.invoices = [oldInvoice()];
      tables.upo_receipts = [receipt()];
      mocks.download.mockResolvedValue(failure('HTTP_503', true));
      await runDownloadUpo(event, context).catch(() => undefined);
      expect(tables.upo_receipts[0]).toMatchObject({ status: 'failed', last_attempt_at: NOW.toISOString() });

      vi.setSystemTime(NOW.getTime() + HOUR_MS);
      mocks.download.mockResolvedValue({ success: true, upoXml: '<test/>', upoXmlHash: 'hash', acceptanceTimestamp: '2026-01-01' });
      mocks.render.mockRejectedValue(new Error('test-pdf'));
      await runDownloadUpo(event, context).catch(() => undefined);
      expect(tables.upo_receipts[0]).toMatchObject({ status: 'pending', last_attempt_at: hoursAgo(0) });
    });

    it.each([
      { nazwa: 'KSeF nie oddaje UPO', arrange: () => mocks.download.mockResolvedValue(failure('HTTP_503', true)) },
      { nazwa: 'KSeF oddaje UPO, a pada PDF', arrange: () => mocks.render.mockRejectedValue(new Error('test-pdf')) },
    ])('stare zlecenie, które ponawia się po wyzerowaniu przez operatora, nie przywraca limitu: $nazwa', async ({ arrange }) => {
      tables.invoices = [oldInvoice()];
      tables.upo_receipts = [receipt({ status: 'failed', ...exhausted, last_attempt_at: null })];
      arrange();
      const [old] = await cronRun();
      expect(old).toMatchObject({ attemptsBefore: UPO_MAX_DOWNLOAD_ATTEMPTS });
      await runDownloadUpo(old, context).catch(() => undefined);
      expect(tables.upo_receipts[0]).toMatchObject({ download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS + 1 });

      Object.assign(tables.upo_receipts[0], { status: 'pending', download_attempts: 0, last_error: null });
      await runDownloadUpo(old, { ...context, attempt: 1 }).catch(() => undefined);
      await runDownloadUpo({ ...event, attemptsBefore: 0 } as typeof event, context).catch(() => undefined);

      expect(tables.upo_receipts[0].download_attempts).toBe(1);
      expect(String(tables.upo_receipts[0].last_error)).not.toContain(UPO_RETRY_EXHAUSTED);
    });

    it('zlecenie operatora idzie od razu, choć ostatnia próba była przed godziną', async () => {
      tables.invoices = [oldInvoice()];
      // Stan po „Pobierz UPO ponownie”: licznik wyzerowany, czas ostatniej próby zostaje.
      tables.upo_receipts = [receipt({ status: 'pending', download_attempts: 0, last_attempt_at: hoursAgo(1) })];
      await expect(runDownloadUpo({ ...event, attemptsBefore: 0 } as typeof event, context)).resolves.toMatchObject({ success: true });
      expect(mocks.download).toHaveBeenCalledTimes(1);
      expect(tables.upo_receipts[0]).toMatchObject({ status: 'downloaded', last_error: null });
    });
  });

  describe('Z-163: faktura bez wpisu UPO', () => {
    const ACCEPTED = Date.parse('2026-12-20T12:10:00.000Z');
    const MINUTE = 60_000;
    /** Lustro bloku I3 z 00286: przyjęta bez wpisu UPO od co najmniej 24 h. */
    const guardAlarms = () => tables.upo_receipts.length === 0 && Date.now() - ACCEPTED > 24 * HOUR_MS;
    /** Automat 5 minut po każdej godzinie, strażnik co 5 minut. Zwraca minuty od przyjęcia. */
    async function twoDays(cronWorks: boolean): Promise<{ receiptAt: number | null; alarms: number[] }> {
      tables.invoices = [oldInvoice({ ksef_accepted_at: new Date(ACCEPTED).toISOString(), submitted_to_ksef_at: new Date(ACCEPTED).toISOString(),
        created_at: new Date(ACCEPTED).toISOString(), updated_at: new Date(ACCEPTED).toISOString() })];
      tables.upo_receipts = [];
      mocks.download.mockResolvedValue(failure('UPO_NOT_READY', true));
      const alarms: number[] = [];
      let receiptAt: number | null = null;
      for (let t = ACCEPTED + 5 * MINUTE; t <= ACCEPTED + 26 * HOUR_MS; t += 5 * MINUTE) {
        vi.setSystemTime(t);
        const minute = (t - ACCEPTED) / MINUTE;
        if (cronWorks && new Date(t).getUTCMinutes() === 5) {
          for (const data of await cronRun()) await runDownloadUpo(data, context).catch(() => undefined);
          if (receiptAt === null && tables.upo_receipts.length) receiptAt = minute;
        }
        if (guardAlarms()) alarms.push(minute);
      }
      return { receiptAt, alarms };
    }

    it('przyjęta o 12:10: automat zakłada wpis przed upływem doby, więc I3 nie alarmuje', async () => {
      const { receiptAt, alarms } = await twoDays(true);
      expect(alarms).toEqual([]);
      // 22 h i 55 minut: pierwszy przebieg po 22 h, jeszcze godzina zapasu do progu I3.
      expect(receiptAt).toBe(22 * 60 + 55);
    });

    it('automat nie działa: I3 alarmuje po dobie, jak dotąd', async () => {
      expect((await twoDays(false)).alarms[0]).toBe(24 * 60 + 5);
    });

    it('przed 22 h i przy istniejącym wpisie przed 24 h automat nic nie zleca', async () => {
      tables.upo_receipts = [];
      tables.invoices = [oldInvoice({ ksef_accepted_at: hoursAgo(21.9) })];
      expect(await cronRun()).toEqual([]);
      tables.invoices = [oldInvoice({ ksef_accepted_at: hoursAgo(23) })];
      tables.upo_receipts = [receipt({ status: 'failed', created_at: hoursAgo(23) })];
      expect(await cronRun()).toEqual([]);
      tables.upo_receipts[0].created_at = hoursAgo(24.1);
      expect(await cronRun()).toHaveLength(1);
    });
  });

  it('Z-163: wpis czekający na certyfikat klienta wraca jak każdy po limicie, raz na dobę', async () => {
    tables.invoices = [];
    const code = `${UPO_RETRY_EXHAUSTED} NO_CREDENTIALS: brak`;
    addReceipt(1, { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error: code, last_attempt_at: hoursAgo(23) });
    const due = addReceipt(2, { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error: code, last_attempt_at: hoursAgo(24.1) });
    expect((await cronRun()).map((data) => data.invoiceId)).toEqual([due]);
  });
});
