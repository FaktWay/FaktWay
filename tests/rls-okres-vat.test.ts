import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getSalesSeries } from '@/lib/dashboard/monthly-figures';
import { pulpitSalesSeries } from '@/lib/dashboard/sales-history';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-072 na prawdziwym PostgREST: wybór sprzedaży po okresie VAT ma dwa `or()`
 * ze ścieżką JSON (`fa3_data->saleDates->>unclear`), a kontrola środowiska KSeF
 * dokłada trzeci. Testy jednostkowe liczą na bazie w pamięci; tu PostgREST
 * naprawdę je parsuje i łączy przez AND.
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

const ORG = 'f072f072-0000-4000-8000-0000000000c1';
let counter = 0;

async function insert(numer: string, issue: string, sale: string | null, fields: Record<string, unknown> = {}): Promise<void> {
  counter += 1;
  const { error } = await admin.from('invoices').insert({
    id: `f072c1c1-0000-4000-8000-${String(counter).padStart(12, '0')}`, tenant_id: ORG, direction: 'outgoing', internal_number: numer,
    invoice_type: 'VAT', invoice_kind: 'regular', issue_date: issue, sale_date: sale, seller_nip: '9480000014', buyer_nip: '1234567890',
    gross_total: 1230, net_total: 1000, vat_total: 230, ksef_status: 'accepted', ksef_environment: 'test', xml_storage_path: 'x.xml',
    ksef_number: `9480000014-20270203-${String(counter).padStart(12, '0')}-00`, fa3_data: { internalNumber: numer, type: 'VAT' },
    seller_data: { nip: '9480000014' }, buyer_data: { nip: '1234567890', name: 'Nabywca' }, ...fields,
  });
  if (error) throw new Error(`insert ${numer}: ${error.message}`);
}

const niejasna = { origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { unclear: true, lines: [{ ordinal: 1, date: '2027-01-30' }, { ordinal: 2, date: '2027-02-05' }] } } };

async function numery(periodStart: string, periodEnd: string): Promise<string[]> {
  const dane = await fetchInvoicesForExport(
    { tenantId: ORG, periodStart, periodEnd, direction: 'issued', okresVat: true },
    admin as unknown as Parameters<typeof fetchInvoicesForExport>[1],
  );
  return dane.issuedInvoices.map((i) => i.invoiceNumber).sort();
}
const grudzien = () => numery('2026-12-01', '2026-12-31');
const styczen = () => numery('2027-01-01', '2027-01-31');
const luty = () => numery('2027-02-01', '2027-02-28');

async function cleanup() {
  await admin.from('invoices').delete().eq('tenant_id', ORG);
  await admin.from('audit_logs').delete().eq('tenant_id', ORG);
}

describe.skipIf(!hasDatabase)('Z-072: sprzedaż po okresie VAT na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    await cleanup();
    await admin.from('tenants').delete().eq('id', ORG);
    const { error } = await admin.from('tenants').insert({ id: ORG, nip: '9480000014', name: 'Firma Z-072' });
    if (error) throw error;
  });
  beforeEach(async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    await cleanup();
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await cleanup();
    await admin.from('tenants').delete().eq('id', ORG);
  });

  it('miesiąc sprzedaży, a niejasna data w każdym miesiącu, z którego może być sprzedaż', async () => {
    await insert('A-LUTY', '2027-02-10', '2027-02-10');
    await insert('B-ZA-STYCZEN', '2027-02-03', '2027-01-30');
    await insert('C-NIEJASNA', '2027-02-10', null, niejasna);
    expect([await grudzien(), await styczen(), await luty()]).toEqual([[], ['B-ZA-STYCZEN', 'C-NIEJASNA'], ['A-LUTY', 'C-NIEJASNA']]);
  });

  it('Z-131: dostawy z kilku dni miesiąca wystawienia dają kwotę temu miesiącowi, a nieczytelna data ją zabiera', async () => {
    const zDniami = (...dni: string[]) => ({ annotations: {}, parsed: { ksefAnnotations: { p16: 2 } }, saleDates: { unclear: true, lines: dni.map((date, i) => ({ ordinal: i + 1, date })) } });
    await insert('K-KILKA-DNI', '2027-01-31', null, { origin: 'ksef_import', fa3_data: zDniami('2027-01-04', '2027-01-11') });
    await insert('L-NIECZYTELNA', '2026-12-31', null, {
      origin: 'ksef_import', fa3_data: { ...zDniami('2026-12-04', '2026-12-11'), parsed: { ksefAnnotations: { p16: 2 }, saleDateProblems: ['P_6A „31.12”'] } },
    });
    expect([await grudzien(), await styczen(), await luty()]).toEqual([['L-NIECZYTELNA'], ['K-KILKA-DNI'], []]);
    const seria = await pulpitSalesSeries(admin as unknown as Parameters<typeof pulpitSalesSeries>[0], ORG, '2027-02-15T10:00:00.000Z', 3, false);
    expect(seria.vatSeries).toEqual([null, 230, 0]);
    expect(seria.vatBezMiesiaca).toEqual({ '2026-12': ['L-NIECZYTELNA'] });
  });

  it('Pulpit (Z-089): te same miesiące bez kwoty, ze wspólnego odczytu i z osobnych odczytów', async () => {
    await insert('A-LUTY', '2027-02-10', '2027-02-10');
    await insert('B-ZA-STYCZEN', '2027-02-03', '2027-01-30');
    // Sprzed okna: ze sprzedażą w oknie, z niejasną datą i bez daty sprzedaży.
    await insert('F-PRZED-DOSTAWA', '2024-11-10', '2026-10-05');
    await insert('G-NIEJASNA', '2024-11-11', '2024-11-12', {
      ...niejasna, fa3_data: { annotations: {}, saleDates: { unclear: true, lines: [{ ordinal: 1, date: '2026-12-04' }] } },
    });
    await insert('H-STARA', '2024-11-12', null);
    const now = new Date('2027-02-15T10:00:00Z');
    const client = admin as unknown as Parameters<typeof getSalesSeries>[0];
    const wspolny = await pulpitSalesSeries(client, ORG, now.toISOString(), 6, false);
    const osobny = await getSalesSeries(client, ORG, now, { months: 6, withPrevYear: false });
    for (const seria of [wspolny, osobny]) {
      expect(seria.months.map((m) => m.key)).toEqual(['2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02']);
      expect(seria.vatSeries).toEqual([0, null, 0, null, 230, 230]);
      expect(seria.vatBezMiesiaca).toEqual({ '2026-10': ['F-PRZED-DOSTAWA'], '2026-12': ['G-NIEJASNA'] });
      expect(seria.netSeries).toEqual([0, 0, 0, 0, 0, 2000]);
    }
  });

  it('kontrola środowiska KSeF: faktura z innego środowiska zatrzymuje tylko swoje miesiące', async () => {
    await insert('D-PRODUKCJA', '2027-02-03', '2027-01-30', { ksef_environment: 'production' });
    await expect(styczen()).rejects.toThrow('reconciliation');
    expect(await luty()).toEqual([]);
    await cleanup();
    await insert('E-PRODUKCJA', '2027-02-10', null, { ...niejasna, ksef_environment: 'production' });
    await expect(styczen()).rejects.toThrow('reconciliation');
    await expect(luty()).rejects.toThrow('reconciliation');
    expect(await grudzien()).toEqual([]);
  });
});
