import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { czytajZakupyZZagranicy } from '@/lib/expenses/zakup-z-zagranicy';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-101 na prawdziwym PostgREST: zakupy z zagranicy wybiera data wystawienia albo dzień usługi
 * z odczytu (`ocr_extracted_data->>service_date`). Testy jednostkowe liczą na atrapie; tu filtr
 * po polu JSON naprawdę parsuje PostgREST. Odpowiedź i dzień wpisane przy koszcie: rls-zakup-z-zagranicy-zapis.test.ts.
 */
const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } })
  : (null as unknown as SupabaseClient);

const FIRMA = '01010101-0000-4000-8000-000000000001';
const INNA = '01010101-0000-4000-8000-000000000002';

const koszt = async (numer: string, data: string, pola: Record<string, unknown> = {}) => {
  const { error } = await admin.from('expenses').insert({
    id: randomUUID(), tenant_id: FIRMA, source: 'ocr_photo', seller_name: 'Ads Ireland Ltd', document_number: numer, issue_date: data,
    net_amount: 850, vat_amount: 0, gross_amount: 850, vat_rate: 'np', ocr_extracted_data: { currency: 'EUR', seller_country: 'IE' }, ...pola,
  });
  if (error) throw new Error(`${numer}: ${error.message}`);
};
const numery = async (od: string, doDnia: string) => (await czytajZakupyZZagranicy(admin, FIRMA, od, doDnia)).map((z) => z.dokument);
const sprzataj = async () => {
  await admin.from('expenses').delete().in('tenant_id', [FIRMA, INNA]);
  await admin.from('audit_logs').delete().in('tenant_id', [FIRMA, INNA]);
  await admin.from('tenants').delete().in('id', [FIRMA, INNA]);
};

describe.skipIf(!hasDatabase)('Z-101: zakupy z zagranicy na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    await sprzataj();
    const { error } = await admin.from('tenants').insert([{ id: FIRMA, nip: '1010101010', name: 'Firma Z-101' }, { id: INNA, nip: '1010101026', name: 'Inna Z-101' }]);
    if (error) throw error;
    await koszt('IE-STYCZEN', '2027-01-12');
    await koszt('IE-GRUDZIEN', '2027-01-03', { ocr_extracted_data: { currency: 'EUR', seller_country: 'IE', service_date: '2026-12-31' } });
    // Z-122: obie daty poza styczniem, po dwóch jego stronach; oba warunki `or` go przepuszczają, a miesiące zakupu nie.
    await koszt('IE-OBOK', '2026-01-05', { ocr_extracted_data: { currency: 'EUR', seller_country: 'IE', service_date: '2027-03-01' } });
    await koszt('HOTEL', '2027-01-15', { vat_amount: 80, gross_amount: 930 });
    await koszt('ZWYKLY', '2027-01-16', { source: 'manual', vat_rate: null, ocr_extracted_data: null });
    await koszt('CUDZY', '2027-01-12', { tenant_id: INNA });
  });
  afterAll(sprzataj);

  it('styczeń ma zakupy po dacie wystawienia, grudzień po dniu usługi, luty nic', async () => {
    expect(await numery('2027-01-01', '2027-01-31')).toEqual(['IE-GRUDZIEN', 'IE-STYCZEN']);
    expect(await numery('2026-12-01', '2026-12-31')).toEqual(['IE-GRUDZIEN']);
    expect(await numery('2027-02-01', '2027-02-28')).toEqual([]);
  });

  it('okno 12 miesięcy Pulpitu jednym odczytem: te same zakupy (Z-122)', async () => {
    expect(await numery('2026-02-01', '2027-01-31')).toEqual(['IE-GRUDZIEN', 'IE-STYCZEN']);
    expect(await numery('2026-01-01', '2026-01-31')).toEqual(['IE-OBOK']);
    expect(await numery('2027-03-01', '2027-03-31')).toEqual(['IE-OBOK']);
  });
});
