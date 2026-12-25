import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-011 (00284) na prawdziwej bazie i PostgREST: dobowy odstęp automatu po limicie prób
 * i „Pobierz UPO ponownie” operatora.
 * Środowisko `demo` oddziela dane od innych plików testów (automat czyta wszystkie firmy).
 */
const m = vi.hoisted(() => ({ admin: null as unknown, send: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.admin }));
vi.mock('@/lib/supabase/server', async (orig) => ({ ...(await orig<object>()), createAdminClient: () => m.admin }));
vi.mock('@/lib/auth/admin-guard', () => ({ requireAdmin: async () => ({ userId: null, email: 'operator@example.test' }) }));
vi.mock('@/lib/jobs/enqueue', () => ({ sendJobEvent: m.send }));
vi.mock('@/lib/ksef/rate-limit-pause', async (orig) => ({ ...(await orig<object>()), ksefPausedUntil: async () => null }));

import { operatorRetryUpoAction } from '@/app/admin/ksef/actions';
import { getInvoiceUpo } from '@/lib/admin/invoice-upo';
import type { JobContext } from '@/lib/jobs/registry';
import { runUpoRetryStale } from '@/lib/jobs/runners/upo-retry-stale';
import { UPO_MAX_DOWNLOAD_ATTEMPTS, UPO_PERMANENT_ERROR, UPO_RETRY_EXHAUSTED } from '@/lib/ksef/upo-limits';

import { getRlsTestEnvironment } from './helpers/rls-environment';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey)
  : (null as unknown as SupabaseClient);
m.admin = admin;

const ORG = '00284284-0000-4000-8000-00000000000a';
const NIP = '9480000014';
const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS).toISOString();
const invoiceId = (n: number) => `00284284-1111-4000-8000-${String(n).padStart(12, '0')}`;
const ksefNumber = (n: number) => `${NIP}-20261001-${String(284000 + n).padStart(12, '0')}-00`;

/** Przyjęta faktura wysłana z FaktWay, z numerem, środowiskiem i plikiem XML. */
async function invoice(n: number, patch: Record<string, unknown> = {}): Promise<string> {
  const number = `FV/284/${n}`;
  const { error } = await admin.from('invoices').insert({
    id: invoiceId(n), tenant_id: ORG, direction: 'outgoing', internal_number: number, invoice_type: 'VAT', invoice_kind: 'regular',
    issue_date: '2026-10-01', seller_nip: NIP, buyer_nip: '1234567890', gross_total: 123, net_total: 100, vat_total: 23,
    currency: 'PLN', fa3_data: { internalNumber: number, type: 'VAT' }, seller_data: { nip: NIP }, buyer_data: { nip: '1234567890' },
    ksef_status: 'accepted', ksef_environment: 'demo', ksef_number: ksefNumber(n), xml_storage_path: `${n}.xml`,
    ksef_accepted_at: hoursAgo(48), ...patch,
  });
  if (error) throw new Error(`faktura ${n}: ${error.message}`);
  return invoiceId(n);
}
async function receipt(n: number, patch: Record<string, unknown> = {}): Promise<void> {
  const { error } = await admin.from('upo_receipts').insert({
    tenant_id: ORG, invoice_id: invoiceId(n), ksef_number: ksefNumber(n), ksef_environment: 'demo', status: 'failed',
    ksef_acceptance_timestamp: hoursAgo(48), created_at: hoursAgo(48), ...patch,
  });
  if (error) throw new Error(`upo ${n}: ${error.message}`);
}
async function readReceipt(id: string) {
  const { data, error } = await admin.from('upo_receipts')
    .select('status, download_attempts, last_error, last_attempt_at').eq('invoice_id', id).single();
  if (error) throw error;
  return data;
}
/** Faktury tej firmy, dla których jeden przebieg automatu zlecił pobranie. */
async function cronRun(): Promise<string[]> {
  const sendEvent = vi.fn();
  const context: JobContext = { attempt: 0, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    step: { run: async (_name, fn) => fn(), sleep: vi.fn(), sendEvent, scheduleAfter: vi.fn() } };
  await runUpoRetryStale(context);
  return ((sendEvent.mock.calls[0]?.[1] ?? []) as Array<{ data: { invoiceId: string; tenantId: string } }>)
    .filter((sent) => sent.data.tenantId === ORG).map((sent) => sent.data.invoiceId).sort();
}
async function cleanup() {
  for (const table of ['upo_receipts', 'invoices']) {
    const { error } = await admin.from(table).delete().eq('tenant_id', ORG);
    if (error) throw new Error(`sprzątanie ${table}: ${error.message}`);
  }
}

describe.skipIf(!hasDatabase)('Z-011: ponawianie UPO po limicie prób na prawdziwej bazie', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    vi.stubEnv('KSEF_ENV', 'demo');
    m.send.mockReset();
    await cleanup();
    // Wpisów audytu baza nie pozwala usunąć (00052), a z nimi zostaje też firma: dlatego upsert.
    const { error } = await admin.from('tenants').upsert({ id: ORG, nip: NIP, name: 'Firma 00284' }, { onConflict: 'id' });
    if (error) throw error;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (hasDatabase) await cleanup();
  });

  it('automat po limicie bierze wpis najwyżej raz na dobę, a przed limitem jak dotąd', async () => {
    const limit = { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error: `${UPO_RETRY_EXHAUSTED}: 503` };
    const hourAgo = await invoice(1);
    await receipt(1, { ...limit, last_attempt_at: hoursAgo(1) });
    const dayAgo = await invoice(2);
    await receipt(2, { ...limit, last_attempt_at: hoursAgo(25) });
    const unknown = await invoice(3);
    await receipt(3, limit);
    const beforeLimit = await invoice(4);
    await receipt(4, { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS - 1, last_attempt_at: hoursAgo(1) });

    expect(await cronRun()).toEqual([dayAgo, unknown, beforeLimit].sort());
    // Godzinny cron rusza drugi raz, a zlecenia jeszcze czekają: po limicie nic nowego nie wychodzi.
    expect(await cronRun()).toEqual([beforeLimit]);
    expect(Date.parse((await readReceipt(hourAgo)).last_attempt_at)).toBeLessThan(Date.now() - HOUR_MS / 2);
  });

  it('„Pobierz UPO ponownie” zeruje licznik tylko tej faktury, zapisuje audyt i zleca pobranie', async () => {
    const limit = { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error: `${UPO_PERMANENT_ERROR} KSEF_NUMBER_INVALID: 21405`, last_attempt_at: hoursAgo(1) };
    const chosen = await invoice(1);
    await receipt(1, limit);
    const neighbour = await invoice(2);
    await receipt(2, limit);
    const neighbourBefore = await readReceipt(neighbour);
    const auditRows = async () => (await admin.from('audit_logs').select('id, entity_id')
      .eq('tenant_id', ORG).eq('action', 'invoice.operator_retry_upo')).data ?? [];
    const auditBefore = new Set((await auditRows()).map((row) => row.id));

    await expect(operatorRetryUpoAction(chosen)).resolves.toMatchObject({ success: true });

    expect(await readReceipt(chosen)).toMatchObject({ status: 'pending', download_attempts: 0, last_error: null });
    expect(await readReceipt(neighbour)).toEqual(neighbourBefore);
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(m.send).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ invoiceId: chosen, attemptsBefore: 0 }) }));
    expect((await auditRows()).filter((row) => !auditBefore.has(row.id)).map((row) => row.entity_id)).toEqual([chosen]);
  });

  it('karta operatora: sekcja UPO tylko dla faktury, która ma dostać UPO', async () => {
    const sent = await invoice(1);
    const history = await invoice(2, { origin: 'ksef_import' });
    const notAccepted = await invoice(3, { ksef_status: 'failed', ksef_number: null, ksef_accepted_at: null, last_error_code: 'INFRA' });
    expect(await getInvoiceUpo(sent)).toEqual({ expected: true, receipt: null });
    expect(await getInvoiceUpo(history)).toEqual({ expected: false, receipt: null });
    expect(await getInvoiceUpo(notAccepted)).toEqual({ expected: false, receipt: null });
    await receipt(1, { download_attempts: 3, last_error: '503' });
    expect(await getInvoiceUpo(sent)).toEqual({ expected: true, receipt: { status: 'failed', downloadAttempts: 3, lastAttemptAt: null, lastError: '503' } });
  });
});
