import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * O3 na prawdziwej bazie (00238, 00239; żelazny filtr, obszar `retencja`, R1):
 *  - D41: wyzwalacz kopiuje wzór do cyklu przy INSERT; usunięcie faktury-wzoru zostawia
 *    cykl z kopią (ON DELETE SET NULL, nie CASCADE z 00154); cykl bez kopii blokuje
 *    usunięcie wzoru (CHECK), a `recurring_snapshot_backfill` dopisuje kopię i odblokowuje;
 *  - D40: `retention_notices` ma jedno uprzedzenie na fakturę, znika z fakturą (kaskada),
 *    klient widzi tylko swoje wpisy i nie może ich zapisać.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : (null as unknown as SupabaseClient);

const ORG_A = '00238239-0000-4000-8000-00000000000a';
const ORG_B = '00238239-0000-4000-8000-00000000000b';
const EMAIL_A = 'rls-o3-a@ksef-saas.test';
const EMAIL_B = 'rls-o3-b@ksef-saas.test';
const PASS = 'RlsO3Retencja2026Aa!';

let counter = 0;
const nextId = () => `00238239-1111-4000-8000-${String(++counter + 100).padStart(12, '0')}`;

async function userId(email: string): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === email);
    if (hit) return hit.id;
    if (data.users.length < 1000) break;
  }
  const { data, error } = await admin.auth.admin.createUser({ email, password: PASS, email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

/** Szkic faktury firmy (kluczem serwisowym), z jedną pozycją. */
async function faktura(org: string, number: string): Promise<string> {
  const id = nextId();
  const { error } = await admin.from('invoices').insert({
    id, tenant_id: org, direction: 'outgoing', internal_number: number, invoice_type: 'VAT',
    invoice_kind: 'regular', issue_date: '2016-01-15', seller_nip: '9480000014', buyer_nip: '1234567890',
    gross_total: 1230, net_total: 1000, vat_total: 230, currency: 'PLN', ksef_status: 'draft',
    fa3_data: { internalNumber: number, type: 'VAT' }, seller_data: { nip: '9480000014' }, buyer_data: { nip: '1234567890', name: 'Klient O3' },
  });
  if (error) throw new Error(`faktura ${number}: ${error.message}`);
  const { error: lineError } = await admin.from('invoice_line_items').insert({
    invoice_id: id, ordinal: 1, name: 'Usługa O3', quantity: 1, unit_price_net: 1000, vat_rate: '23',
    net_amount: 1000, vat_amount: 230, gross_amount: 1230,
  });
  if (lineError) throw new Error(`pozycja ${number}: ${lineError.message}`);
  return id;
}

async function cykl(org: string, wzor: string): Promise<string> {
  const { data, error } = await admin
    .from('recurring_invoices')
    .insert({ tenant_id: org, template_invoice_id: wzor, name: 'Cykl O3', frequency: 'monthly', day_of_month: 10, next_run_date: '2026-12-10' })
    .select('id')
    .single();
  if (error || !data) throw new Error(`cykl: ${error?.message}`);
  return data.id as string;
}

async function cleanup() {
  for (const org of [ORG_A, ORG_B]) {
    await admin.from('recurring_invoices').delete().eq('tenant_id', org);
    await admin.from('invoices').delete().eq('tenant_id', org);
  }
}

describe.skipIf(!hasDatabase)('00238 i 00239: retencja D40 i D41 na prawdziwej bazie', () => {
  let clientA: SupabaseClient;

  beforeAll(async () => {
    const userA = await userId(EMAIL_A);
    const userB = await userId(EMAIL_B);
    await cleanup();
    for (const org of [ORG_A, ORG_B]) {
      await admin.from('memberships').delete().eq('organization_id', org);
      await admin.from('tenants').delete().eq('id', org);
    }
    const { error: tErr } = await admin.from('tenants').insert([
      { id: ORG_A, nip: '9480000014', name: 'Firma A O3' },
      { id: ORG_B, nip: '9480000021', name: 'Firma B O3' },
    ]);
    if (tErr) throw tErr;
    await admin.from('users').upsert([{ id: userA, name: 'A' }, { id: userB, name: 'B' }], { onConflict: 'id' });
    const { error: mErr } = await admin.from('memberships').insert([
      { organization_id: ORG_A, user_id: userA, role: 'owner', status: 'active' },
      { organization_id: ORG_B, user_id: userB, role: 'owner', status: 'active' },
    ]);
    if (mErr) throw mErr;
    clientA = createClient(environment!.url, environment!.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { 'x-active-org': ORG_A } },
    });
    const { error } = await clientA.auth.signInWithPassword({ email: EMAIL_A, password: PASS });
    if (error) throw error;
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    await cleanup();
    for (const org of [ORG_A, ORG_B]) {
      await admin.from('memberships').delete().eq('organization_id', org);
      await admin.from('tenants').delete().eq('id', org);
    }
  });

  describe('D41: cykl trzyma kopię wzoru', () => {
    it('INSERT cyklu kopiuje numer, nabywcę i pozycje wzoru', async () => {
      const wzor = await faktura(ORG_A, 'FV/O3/1');
      const id = await cykl(ORG_A, wzor);
      const { data, error } = await admin.from('recurring_invoices').select('template_snapshot').eq('id', id).single();
      expect(error).toBeNull();
      const snap = data!.template_snapshot as { source_number: string; buyer_data: { name: string }; lines: Array<{ name: string; vat_rate: string }> };
      expect(snap.source_number).toBe('FV/O3/1');
      expect(snap.buyer_data.name).toBe('Klient O3');
      expect(snap.lines).toMatchObject([{ name: 'Usługa O3', vat_rate: '23' }]);
    });

    it('usunięcie faktury-wzoru zostawia cykl z kopią (bez kaskady z 00154)', async () => {
      const wzor = await faktura(ORG_A, 'FV/O3/2');
      const id = await cykl(ORG_A, wzor);
      const del = await admin.from('invoices').delete().eq('id', wzor);
      expect(del.error).toBeNull();
      const { data } = await admin.from('recurring_invoices').select('template_invoice_id, template_snapshot').eq('id', id).single();
      expect(data!.template_invoice_id).toBeNull();
      expect((data!.template_snapshot as { source_number: string }).source_number).toBe('FV/O3/2');
    });

    it('cykl bez kopii blokuje usunięcie wzoru, a funkcja uzupełniająca kopię je odblokowuje', async () => {
      const wzor = await faktura(ORG_A, 'FV/O3/3');
      const id = await cykl(ORG_A, wzor);
      // Stan z 00154: pozycja bez kopii.
      const { error: nullError } = await admin.from('recurring_invoices').update({ template_snapshot: null }).eq('id', id);
      expect(nullError).toBeNull();
      const zablokowane = await admin.from('invoices').delete().eq('id', wzor);
      expect(zablokowane.error?.code).toBe('23514');
      expect((await admin.from('invoices').select('id').eq('id', wzor)).data).toHaveLength(1);

      const rpc = await admin.rpc('recurring_snapshot_backfill', { p_template_invoice_ids: [wzor] });
      expect(rpc.error).toBeNull();
      expect(rpc.data).toBe(1);
      const odblokowane = await admin.from('invoices').delete().eq('id', wzor);
      expect(odblokowane.error).toBeNull();
    });

    it('pozycja bez wzoru i bez kopii jest odrzucona', async () => {
      const { error } = await admin
        .from('recurring_invoices')
        .insert({ tenant_id: ORG_A, template_invoice_id: null, name: 'Pusty', frequency: 'monthly', day_of_month: 1, next_run_date: '2026-12-01' });
      expect(error?.code).toBe('23514');
    });

    it('funkcja uzupełniająca nie jest dostępna dla klienta', async () => {
      const { error } = await clientA.rpc('recurring_snapshot_backfill', { p_template_invoice_ids: [] });
      expect(error).not.toBeNull();
    });
  });

  describe('D40: ślad uprzedzenia', () => {
    it('jedno uprzedzenie na fakturę, znika razem z fakturą', async () => {
      const f = await faktura(ORG_A, 'FV/O3/4');
      const wiersz = { tenant_id: ORG_A, invoice_id: f, deletion_at: '2035-01-01T00:00:00Z', batch_key: 'k' };
      expect((await admin.from('retention_notices').insert(wiersz)).error).toBeNull();
      expect((await admin.from('retention_notices').insert(wiersz)).error?.code).toBe('23505');
      expect((await admin.from('invoices').delete().eq('id', f)).error).toBeNull();
      expect((await admin.from('retention_notices').select('id').eq('invoice_id', f)).data).toEqual([]);
    });

    it('klient widzi tylko uprzedzenia swojej firmy i nie może ich zapisać', async () => {
      const fa = await faktura(ORG_A, 'FV/O3/5');
      const fb = await faktura(ORG_B, 'FV/O3/6');
      await admin.from('retention_notices').insert([
        { tenant_id: ORG_A, invoice_id: fa, deletion_at: '2035-01-01T00:00:00Z', batch_key: 'a' },
        { tenant_id: ORG_B, invoice_id: fb, deletion_at: '2035-01-01T00:00:00Z', batch_key: 'b' },
      ]);
      const widziane = await clientA.from('retention_notices').select('invoice_id');
      expect(widziane.error).toBeNull();
      expect(widziane.data?.map((r) => r.invoice_id)).toEqual([fa]);
      const zapis = await clientA.from('retention_notices').insert({ tenant_id: ORG_A, invoice_id: fa, deletion_at: '2035-01-01T00:00:00Z', batch_key: 'x' });
      expect(zapis.error).not.toBeNull();
    });
  });
});
