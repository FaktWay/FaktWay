import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Z-011 (00286) na prawdziwej bazie: strażnik cyklu życia I3 / I3W / I3X.
 */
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

const ORG = '00286286-0000-4000-8000-00000000000a';
const NIP = '9480000014';
const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS).toISOString();
const invoiceId = (n: number) => `00286286-1111-4000-8000-${String(n).padStart(12, '0')}`;
const ksefNumber = (n: number) => `${NIP}-20261001-${String(286000 + n).padStart(12, '0')}-00`;

/** Przyjęta faktura wysłana z FaktWay, z numerem, środowiskiem i plikiem XML. */
async function invoice(n: number, patch: Record<string, unknown> = {}): Promise<string> {
  const number = `FV/286/${n}`;
  const { error } = await admin.from('invoices').insert({
    id: invoiceId(n), tenant_id: ORG, direction: 'outgoing', internal_number: number, invoice_type: 'VAT', invoice_kind: 'regular',
    issue_date: '2026-10-01', seller_nip: NIP, buyer_nip: '1234567890', gross_total: 123, net_total: 100, vat_total: 23,
    currency: 'PLN', fa3_data: { internalNumber: number, type: 'VAT' }, seller_data: { nip: NIP }, buyer_data: { nip: '1234567890' },
    ksef_status: 'accepted', ksef_environment: 'test', ksef_number: ksefNumber(n), xml_storage_path: `${n}.xml`,
    ksef_accepted_at: hoursAgo(48), ...patch,
  });
  if (error) throw new Error(`faktura ${n}: ${error.message}`);
  return invoiceId(n);
}
async function receipt(n: number, patch: Record<string, unknown> = {}): Promise<void> {
  const { error } = await admin.from('upo_receipts').insert({
    tenant_id: ORG, invoice_id: invoiceId(n), ksef_number: ksefNumber(n), ksef_environment: 'test', status: 'failed',
    ksef_acceptance_timestamp: hoursAgo(48), created_at: hoursAgo(48), ...patch,
  });
  if (error) throw new Error(`upo ${n}: ${error.message}`);
}
async function violations(): Promise<Record<string, string[]>> {
  const { data, error } = await admin.rpc('ksef_lifecycle_violations');
  if (error) throw error;
  const out: Record<string, string[]> = {};
  for (const v of (data ?? []) as Array<{ invariant: string; invoice_id: string; tenant_id: string }>) {
    if (v.tenant_id === ORG) (out[v.invoice_id] ??= []).push(v.invariant);
  }
  return out;
}
async function cleanup() {
  // Faktury z datą wysyłki baza nie pozwala usunąć (00224), więc najpierw znika data.
  const steps = [
    admin.from('invoices').update({ submitted_to_ksef_at: null }).eq('tenant_id', ORG).not('submitted_to_ksef_at', 'is', null),
    admin.from('upo_receipts').delete().eq('tenant_id', ORG),
    admin.from('ksef_submissions').delete().eq('tenant_id', ORG),
    admin.from('invoices').delete().eq('tenant_id', ORG),
    admin.from('tenants').delete().eq('id', ORG),
  ];
  for (const step of steps) {
    const { error } = await step;
    if (error) throw new Error(`sprzątanie: ${error.message}`);
  }
}

describe.skipIf(!hasDatabase)('Z-011: UPO po limicie prób na prawdziwej bazie', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await cleanup();
    const { error } = await admin.from('tenants').insert({ id: ORG, nip: NIP, name: 'Firma 00286' });
    if (error) throw error;
  });
  afterAll(async () => { if (hasDatabase) await cleanup(); });

  it('I3X: wpis po limicie (failed i pending, także błąd trwały) jest naruszeniem, a przed limitem i pobrany nie', async () => {
    const exhausted = await invoice(1);
    await receipt(1, { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error: `${UPO_RETRY_EXHAUSTED}: 503` });
    const inProgress = await invoice(2);
    await receipt(2, { status: 'pending', download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS });
    const permanent = await invoice(3);
    await receipt(3, { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error: `${UPO_PERMANENT_ERROR} KSEF_NUMBER_INVALID: 21405` });
    await invoice(4);
    await receipt(4, { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS - 1, last_error: '503' });
    await invoice(5);
    await receipt(5, { status: 'downloaded', download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS + 2 });

    expect(await violations()).toEqual({ [exhausted]: ['I3X'], [inProgress]: ['I3X'], [permanent]: ['I3X'] });
  });

  it('I3X mówi, czy ponowienie ma sens: środowisko faktury i brak sesji KSeF', async () => {
    const limit = { download_attempts: UPO_MAX_DOWNLOAD_ATTEMPTS, last_error: `${UPO_RETRY_EXHAUSTED}: 503` };
    const withSession = await invoice(1);
    await receipt(1, limit);
    const { error: submissionError } = await admin.from('ksef_submissions').insert({
      tenant_id: ORG, invoice_id: withSession, submission_type: 'online', status: 'accepted',
      session_reference_number: 'SES-00286', invoice_reference_number: 'REF-00286', response_ksef_number: ksefNumber(1),
    });
    expect(submissionError).toBeNull();
    const withoutSession = await invoice(2);
    await receipt(2, limit);

    const { data, error } = await admin.rpc('ksef_lifecycle_violations');
    expect(error).toBeNull();
    const rows = (data ?? []) as Array<{ invariant: string; invoice_id: string; detail: Record<string, unknown> }>;
    const detail = (id: string) => rows.find((v) => v.invariant === 'I3X' && v.invoice_id === id)?.detail;
    expect(detail(withSession)).toMatchObject({ no_session: false, ksef_environment: 'test', upo_status: 'failed', last_error: limit.last_error });
    expect(detail(withoutSession)).toMatchObject({ no_session: true, ksef_environment: 'test' });
  });

  it('brak wiersza UPO: do 24 h po przyjęciu I3W, potem I3, a brak pliku XML to I3 od razu', async () => {
    const fresh = await invoice(1, { ksef_accepted_at: hoursAgo(23) });
    const old = await invoice(2, { ksef_accepted_at: hoursAgo(25) });
    const freshNoXml = await invoice(3, { ksef_accepted_at: hoursAgo(1), xml_storage_path: null });
    // Bez daty nadania liczy się data wysyłki, choć wiersz zmienił się dziś (np. wpłata).
    const paidToday = await invoice(4, { ksef_accepted_at: null, submitted_to_ksef_at: hoursAgo(30), updated_at: hoursAgo(0) });

    expect(await violations()).toEqual({ [fresh]: ['I3W'], [old]: ['I3'], [freshNoXml]: ['I3'], [paidToday]: ['I3'] });
  });
});
