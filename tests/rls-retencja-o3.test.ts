import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * O3 na prawdziwej bazie (migracja 00240):
 *  - D42: service_role usuwa fakturę wysłaną do KSeF dopiero po terminie
 *    `scheduled_deletion_at`, a faktury w kolejce, w trybie offline i w wysyłce
 *    nie usuwa nigdy (strażnik 00132); klient dalej nie usuwa niczego, co przeszło
 *    przez KSeF;
 *  - D60: `retention_delete_outside_ksef_documents` jest za wyłącznikiem
 *    `retentionOutsideKsefDocsEnabled`, tylko dla service_role, i usuwa
 *    dokumenty spoza KSeF po końcu dziesiątego roku po roku wystawienia.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const opcje = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey, opcje) : (null as unknown as SupabaseClient);
const anon: SupabaseClient = environment ? createClient(environment.url, environment.anonKey, opcje) : (null as unknown as SupabaseClient);

const ORG = '00500600-0000-4000-8000-000000000006';
const PO_TERMINIE = '2020-01-01T00:00:00.000Z';
const PRZED_TERMINEM = '2099-01-01T00:00:00.000Z';
const FLAGA_DOKUMENTY = 'retentionOutsideKsefDocsEnabled';

let counter = 0;
const nextId = () => `00500600-0000-4000-8000-${String(++counter + 100).padStart(12, '0')}`;

async function faktura(fields: Record<string, unknown> = {}): Promise<string> {
  const id = nextId();
  const number = `FV/O3/${counter}`;
  const { error } = await admin.from('invoices').insert({
    id, tenant_id: ORG, direction: 'outgoing', internal_number: number, invoice_type: 'VAT',
    invoice_kind: 'regular', issue_date: '2016-01-15', seller_nip: '9480000014', buyer_nip: '1234567890',
    gross_total: 1230, net_total: 1000, vat_total: 230, ksef_status: 'draft',
    fa3_data: { internalNumber: number, type: 'VAT' }, seller_data: { nip: '9480000014' }, buyer_data: { nip: '1234567890' },
    scheduled_deletion_at: PO_TERMINIE,
    ...fields,
  });
  if (error) throw new Error(`insert ${number}: ${error.message}`);
  return id;
}

const wyslana = (): Record<string, unknown> => ({
  ksef_status: 'accepted', ksef_environment: 'test', xml_storage_path: 'x.xml', submitted_to_ksef_at: '2016-01-15T10:00:00.000Z',
  ksef_number: `9480000014-20160115-${String(counter + 1).padStart(12, '0')}-00`,
});

async function usun(id: string) {
  return admin.from('invoices').delete().eq('id', id).select('id');
}

const POZYCJE = [{ name: 'Usługa', unit: 'szt.', quantity: 1, unitPriceNet: 100, vatRate: '23', netAmount: 100, vatAmount: 23, grossAmount: 123 }];
const STRONA = { name: 'Kontrahent O3', nip: '1234567890', countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa', email: 'o3@kontrahent.test' };
const oferta = (issue_date: string, valid_until: string) => ({
  tenant_id: ORG, kind: 'offer', issue_date, valid_until, items: POZYCJE, net_total: 100, vat_total: 23, gross_total: 123,
  currency: 'PLN', contractor_id: null, counterparty: STRONA, payment_method: null, payment_due_date: null, bank_account: null, notes: null,
});

describe.skipIf(!hasDatabase)('O3: retencja faktur wysłanych do KSeF (D42) i dokumentów spoza KSeF (D60)', () => {
  beforeAll(async () => {
    await admin.from('sales_quotes').delete().eq('tenant_id', ORG);
    await admin.from('tenants').delete().eq('id', ORG);
    const { error } = await admin.from('tenants').insert({ id: ORG, nip: '9480000014', name: 'Firma O3' });
    if (error) throw error;
    await admin.from('global_feature_flags').upsert({ flag: FLAGA_DOKUMENTY, enabled: false, note: 'test O3' }, { onConflict: 'flag' });
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    await admin.from('global_feature_flags').upsert({ flag: FLAGA_DOKUMENTY, enabled: false, note: 'test O3' }, { onConflict: 'flag' });
    await admin.from('sales_quotes').delete().eq('tenant_id', ORG);
    // Wiersze z kolejki i wysyłki nie dają się usunąć, więc najpierw zdejmujemy stan (service_role może zmienić stan dostawy).
    await admin.from('invoices').update({ ksef_status: 'failed' }).eq('tenant_id', ORG).in('ksef_status', ['queued', 'offline_queued', 'sending']);
    await admin.from('invoices').update({ scheduled_deletion_at: PO_TERMINIE }).eq('tenant_id', ORG);
    await admin.from('invoices').delete().eq('tenant_id', ORG);
    await admin.from('tenants').delete().eq('id', ORG);
  });

  it('D42: service_role usuwa po terminie fakturę wysłaną do KSeF, razem z pozycjami', async () => {
    // Pozycje wchodzą przed wysyłką: po submitted_to_ksef_at wyzwalacz 00119 zamraża pozycje (42501).
    const id = await faktura();
    const { error } = await admin.from('invoice_line_items').insert({
      invoice_id: id, ordinal: 1, name: 'Usługa', quantity: 1, unit: 'szt.', unit_price_net: 1000, vat_rate: '23', net_amount: 1000, vat_amount: 230, gross_amount: 1230,
    });
    if (error) throw new Error(`insert pozycji: ${error.message}`);
    const { error: errWysylka } = await admin.from('invoices').update(wyslana()).eq('id', id);
    if (errWysylka) throw new Error(`oznaczenie jako wysłana: ${errWysylka.message}`);
    const wynik = await usun(id);
    expect(wynik.error).toBeNull();
    expect(wynik.data).toHaveLength(1);
    expect((await admin.from('invoice_line_items').select('id').eq('invoice_id', id)).data).toEqual([]);
  });

  it('D42: przed terminem strażnik dalej odmawia fakturze wysłanej do KSeF, także service_role', async () => {
    const id = await faktura({ ...wyslana(), scheduled_deletion_at: PRZED_TERMINEM });
    const wynik = await usun(id);
    expect(wynik.error?.message).toMatch(/cannot be deleted/);
    const bezTerminu = await faktura({ ...wyslana(), scheduled_deletion_at: null });
    expect((await usun(bezTerminu)).error?.message).toMatch(/cannot be deleted/);
  });

  it('D42: faktura w wysyłce albo w kolejce zostaje także po terminie', async () => {
    for (const ksef_status of ['sending', 'queued']) {
      const id = await faktura({ ksef_status });
      expect((await usun(id)).error?.message).toMatch(/cannot be deleted/);
      expect((await admin.from('invoices').select('id').eq('id', id)).data).toHaveLength(1);
    }
  });

  it('D60: funkcja usuwająca dokumenty spoza KSeF nie jest dostępna dla klienta ani gościa', async () => {
    const wynik = await anon.rpc('retention_delete_outside_ksef_documents', { p_limit: 10 });
    expect(wynik.error).not.toBeNull();
  });

  it('D60: przy wyłączonym wyłączniku nic nie usuwa', async () => {
    const stary = await admin.from('sales_quotes').insert(oferta('2010-03-01', '2010-04-01')).select('id').single();
    if (stary.error) throw new Error(`insert oferty: ${stary.error.message}`);
    const { data, error } = await admin.rpc('retention_delete_outside_ksef_documents', { p_limit: 100 });
    expect(error).toBeNull();
    expect(data).toMatchObject({ status: 'disabled' });
    expect((await admin.from('sales_quotes').select('id').eq('id', (stary.data as { id: string }).id)).data).toHaveLength(1);
  });

  it('D60: po włączeniu usuwa dokument po końcu dziesiątego roku i zostawia nowszy, z wpisem w audycie', async () => {
    const rok = new Date().getUTCFullYear();
    const stary = (await admin.from('sales_quotes').select('id').eq('tenant_id', ORG).eq('issue_date', '2010-03-01').single()).data as { id: string };
    // Wystawiony w roku `rok - 10` ma jeszcze rok przechowywania (koniec terminu: 31 grudnia roku `rok`).
    const graniczny = await admin.from('sales_quotes').insert(oferta(`${rok - 10}-01-05`, `${rok - 10}-02-05`)).select('id').single();
    if (graniczny.error) throw new Error(`insert oferty granicznej: ${graniczny.error.message}`);
    const wTerminie = await admin.from('sales_quotes').insert(oferta(`${rok - 11}-12-31`, `${rok - 10}-01-31`)).select('id').single();
    if (wTerminie.error) throw new Error(`insert oferty z końca roku: ${wTerminie.error.message}`);

    await admin.from('global_feature_flags').upsert({ flag: FLAGA_DOKUMENTY, enabled: true, note: 'test O3' }, { onConflict: 'flag' });
    const { data, error } = await admin.rpc('retention_delete_outside_ksef_documents', { p_limit: 100 });
    expect(error).toBeNull();
    expect(data).toMatchObject({ status: 'ok' });
    expect((data as { deleted: Record<string, number> }).deleted.sales_quotes).toBeGreaterThanOrEqual(2);

    const zostaly = (await admin.from('sales_quotes').select('id').eq('tenant_id', ORG)).data?.map((r) => r.id as string) ?? [];
    // Wystawiony 05.01 roku `rok - 10` zostaje do końca roku `rok`; z końca roku `rok - 11` jest już po terminie.
    expect(zostaly).toEqual([(graniczny.data as { id: string }).id]);
    const audyt = await admin.from('audit_logs').select('entity_id, action').eq('tenant_id', ORG).eq('action', 'retention.document_deleted');
    expect((audyt.data ?? []).map((r) => r.entity_id)).toEqual(expect.arrayContaining([stary.id, (wTerminie.data as { id: string }).id]));
  });
});
