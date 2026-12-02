
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';
import type { Invoice } from '@/types/invoice';
import { addDaysToIsoDate, todayInWarsaw } from '@/lib/format/warsaw-date';

/**
 * G1-POAKCEPT na prawdziwym runnerze: worker zabity po zapisie akceptacji, a
 * ponowienie trafia na strażnika idempotencji. Ogon (UPO, zdarzenie sukcesu,
 * audyt, wiersz xml_documents) ma zostać dokończony, bez drugiej wysyłki.
 */

const T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID = '11111111-1111-4111-8111-111111111111';
const ATTEMPT = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_KEY = `${T}/2026/10/${ID}/${ATTEMPT}.xml`;
const HASH = 'ab'.repeat(32);

const m = vi.hoisted(() => ({
  upload: vi.fn(),
  submit: vi.fn(),
  downloadKsef: vi.fn(),
  downloadStored: vi.fn(),
  sessionRow: vi.fn(),
  payloads: vi.fn(),
  updateStatus: vi.fn(),
  invoiceUpdate: vi.fn(),
  captureMessage: vi.fn(),
  recordXml: vi.fn(),
  audit: vi.fn(),
  auditRows: [] as Array<{ action: string }>,
  auditInsert: vi.fn(),
  auditInsertError: null as { message: string } | null,
  invoice: {} as Record<string, unknown>,
}));

vi.mock('@/lib/storage/r2-client', () => ({ getR2Config: () => ({ bucketName: 'b' }), getR2Client: () => ({ send: vi.fn() }) }));
vi.mock('@/lib/storage/r2', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/storage/r2')>(),
  uploadInvoiceXml: m.upload,
  downloadInvoiceXml: m.downloadStored,
}));
vi.mock('@/lib/storage/xml-documents', () => ({ recordXmlDocument: m.recordXml }));
vi.mock('@/lib/auth/ksef-verification-guard', () => ({
  requireKsefVerificationForBackgroundJob: vi.fn(async () => undefined),
  KsefNotVerifiedError: class KsefNotVerifiedError extends Error {},
}));
vi.mock('@/lib/ksef/submit', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/ksef/submit')>(),
  submitInvoice: m.submit,
  downloadKsefInvoice: m.downloadKsef,
}));
vi.mock('@/lib/ksef/submission-log', () => ({
  findOpenKsefSubmissionIntents: vi.fn(async () => []),
  promoteKsefSubmissionIntent: vi.fn(async () => false),
  abandonKsefSubmissionIntent: vi.fn(),
  recordKsefSubmissionIntent: vi.fn(),
  findKsefSessionRow: m.sessionRow,
  findSubmissionPayloads: m.payloads,
  findTenantInvoiceByKsefNumber: vi.fn(async () => null),
  closeKsefAttempt: vi.fn(),
  markKsefSubmissionsNumberTaken: vi.fn(),
  recordKsefDuplicateCheck: vi.fn(),
  recordKsefAcceptedSession: vi.fn(),
  markKsefAttemptDuplicatePending: vi.fn(),
  recordKsefSubmissionSent: vi.fn(),
  markKsefSubmission: vi.fn(),
  findOpenKsefSubmission: vi.fn(async () => null),
  findOwnKsefSessionXmlPath: vi.fn(async () => null),
  isOwnKsefSession: vi.fn(async () => true),
  findSessionReferenceForKsefNumber: vi.fn(async () => null),
}));
vi.mock('@/lib/ksef/xml-generated-at', () => ({ claimXmlGeneratedAt: async () => new Date('2026-10-01T10:00:00.000Z') }));
vi.mock('@/lib/xml/validator', () => ({ validateInvoiceXml: async () => ({ valid: true, errors: [] }), InvoiceXmlSchemaError: class extends Error {} }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: async () => false }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: m.audit }));
vi.mock('@/lib/ksef/health-check', () => ({ shouldUseOfflineMode: async () => ({ offline: false }) }));
vi.mock('@/lib/ksef/offline-queue', () => ({ addToOfflineQueue: vi.fn() }));
vi.mock('@/lib/ksef/submit-reference-boundary', () => ({ assertSubmitReferences: async () => 'regular' }));
vi.mock('@/lib/jobs/runners/tenant-boundary', () => ({ requireInvoiceTenant: vi.fn(), assertJobIdentity: vi.fn() }));
vi.mock('@/lib/supabase/admin-queries', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/supabase/admin-queries')>(),
  getTenantKsefCredentials: async () => ({ type: 'token', nip: '1234567890', token: 't' }),
  updateInvoiceStatus: m.updateStatus,
}));
vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: async () => {
    let table = '';
    const q = {
      select: () => q,
      eq: () => q,
      in: () => q,
      or: () => q,
      update: (patch: Record<string, unknown>) => {
        m.invoiceUpdate(patch);
        return q;
      },
      insert: (row: Record<string, unknown>) => {
        m.auditInsert(row);
        return Promise.resolve({ error: m.auditInsertError });
      },
      maybeSingle: async () => ({ data: { ...m.invoice }, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: table === 'audit_logs' ? m.auditRows : null, error: null }).then(resolve),
    };
    return { from: (t: string) => { table = t; return q; }, rpc: async () => ({ data: '2026-10-03T12:00:00.000000+00:00', error: null }) };
  },
}));
vi.mock('@/lib/cache/invalidation', () => ({ invalidateTenantDashboard: vi.fn() }));
vi.mock('@/lib/analytics/server', () => ({ trackServer: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: m.captureMessage, addBreadcrumb: vi.fn() }));

import { runSubmitInvoice } from '@/lib/jobs/runners/submit-invoice';
import { finalizeInvoice } from '@/lib/xml/invoice-calculator';

// B2a: zwykła faktura wychodzi do KSeF do końca następnego dnia roboczego po dacie
// wystawienia, a bezpiecznik runnera i haka sesji liczy od prawdziwego zegara —
// faktura przechodząca przez wysyłkę ma więc datę „dziś” w Polsce (stała data by się zestarzała).
const TODAY_PL = todayInWarsaw();

const faktura = () => finalizeInvoice({
  internalNumber: 'FV 2026/10/001',
  type: 'VAT',
  issueDate: TODAY_PL,
  saleDate: TODAY_PL,
  seller: { nip: '5260001246', name: 'ACME', address: { countryCode: 'PL', addressLine1: 'ul. A 1', addressLine2: '00-001 Warszawa' } },
  buyer: { nip: '5252241585', name: 'Klient', address: { countryCode: 'PL', addressLine1: 'ul. B 2', addressLine2: '02-001 Warszawa' } },
  lines: [{ ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1, unitPriceNet: 100, vatRate: '23' }],
  payment: { currency: 'PLN', dueDate: addDaysToIsoDate(TODAY_PL, 14)!, method: 'transfer', bankAccount: 'PL61109010140000071219812874' },
});

const ctx: JobContext = {
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_n, fn) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
};
const event = (sendAttemptId: string = ATTEMPT) => ({
  invoiceId: ID,
  tenantId: T,
  nip: '1234567890',
  environment: 'test' as const,
  invoice: faktura() as Invoice,
  sendAttemptId,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.upload.mockReset();
  m.submit.mockReset();
  vi.stubEnv('KSEF_ENV', 'test');
  m.payloads.mockResolvedValue([]);
  m.submit.mockResolvedValue({ ksefNumber: 'K-1', acquisitionTimestamp: '2026-10-01T10:00:00Z', sessionReferenceNumber: 'S-1', invoiceReferenceNumber: 'R-1' });
  m.invoice = { id: ID, direction: 'outgoing', ksef_status: 'queued', ksef_number: null, ksef_environment: 'test', invoice_type: 'VAT', invoice_kind: 'regular', fa3_data: {} };
});
afterEach(() => vi.unstubAllEnvs());

const events = () => (ctx.step.sendEvent as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[1] as { name: string }).name);

describe('G1-POAKCEPT: śmierć workera po zapisie akceptacji', () => {
  beforeEach(() => {
    m.auditRows = [{ action: 'invoice.submit_requested' }];
    m.auditInsertError = null;
    m.invoice = {
      id: ID, direction: 'outgoing', ksef_status: 'accepted', ksef_number: 'K-1', ksef_environment: 'test',
      xml_storage_path: ATTEMPT_KEY, invoice_type: 'VAT', invoice_kind: 'regular', fa3_data: {},
    };
    m.payloads.mockResolvedValue([{ hash: HASH, xmlStoragePath: ATTEMPT_KEY }]);
  });

  it('ponowienie dokańcza ogon: UPO, zdarzenie sukcesu, audyt, wiersz xml_documents; bez drugiej wysyłki', async () => {
    const result = await runSubmitInvoice(event(), ctx);

    expect(result).toMatchObject({ alreadyAccepted: true, ksefNumber: 'K-1' });
    expect(events()).toEqual(['invoice/upo.requested', 'invoice/submit.succeeded']);
    expect(m.auditInsert).toHaveBeenCalledWith(expect.objectContaining({ action: 'invoice.submit_succeeded', entity_id: ID }));
    expect(m.recordXml).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: ID, storagePath: ATTEMPT_KEY, sha256Hash: HASH, verifyStoredBytes: true }));
    expect(m.submit).not.toHaveBeenCalled();
  });

  it('audyt sukcesu jest znacznikiem ukończenia: idzie po zdarzeniach, nie przed nimi', async () => {
    await runSubmitInvoice(event(), ctx);

    const lastEvent = Math.max(...(ctx.step.sendEvent as ReturnType<typeof vi.fn>).mock.invocationCallOrder);
    expect(m.auditInsert.mock.invocationCallOrder[0]).toBeGreaterThan(lastEvent);
  });

  it('ogon już ukończony (jest audyt sukcesu): powtórka zdarzenia nie wysyła nic drugi raz', async () => {
    m.auditRows = [{ action: 'invoice.submit_requested' }, { action: 'invoice.submit_succeeded' }];

    await runSubmitInvoice(event(), ctx);

    expect(events()).toEqual([]);
    expect(m.auditInsert).not.toHaveBeenCalled();
    expect(m.recordXml).not.toHaveBeenCalled();
  });

  it('ponowienie nie niesie danych kolejki offline (kolejkę uzgodniono wcześniej)', async () => {
    await runSubmitInvoice(event(), ctx);

    const sent = (ctx.step.sendEvent as ReturnType<typeof vi.fn>).mock.calls.find((c) => (c[1] as { name: string }).name === 'invoice/submit.succeeded');
    expect((sent?.[1] as { data: Record<string, unknown> }).data.fromOfflineQueue).toBeUndefined();
  });

  it('znacznik, którego zapis się nie udał, nie ginie po cichu: job rzuca i ponowi ogon', async () => {
    m.auditInsertError = { message: 'db down' };

    await expect(runSubmitInvoice(event(), ctx)).rejects.toThrow();
  });

  it('faktura przyjęta inną drogą (brak naszego wpisu wysyłki): zlecenie niczego nie emituje', async () => {
    m.auditRows = [];

    const result = await runSubmitInvoice(event(), ctx);

    expect(result).toMatchObject({ alreadyAccepted: true });
    expect(events()).toEqual([]);
    expect(m.auditInsert).not.toHaveBeenCalled();
    expect(m.recordXml).not.toHaveBeenCalled();
  });

  it('brak dowodu pliku w historii: ogon idzie dalej, wiersza nie zgadujemy, alarm ostrzegawczy', async () => {
    m.payloads.mockResolvedValue([]);

    await runSubmitInvoice(event(), ctx);

    expect(m.recordXml).not.toHaveBeenCalled();
    expect(events()).toEqual(['invoice/upo.requested', 'invoice/submit.succeeded']);
    expect(m.captureMessage).toHaveBeenCalledWith(expect.stringContaining('bez dowodu pliku'), expect.anything());
  });
});
