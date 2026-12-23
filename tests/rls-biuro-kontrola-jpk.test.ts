import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { czytajFakturyFirmy } from '@/lib/biuro/kontrola-jpk-dane';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/** Z-024 na prawdziwym PostgREST: odczyt faktur firmy klientem z sesji (kolumny, filtry i RLS). */
const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey) : (null as unknown as SupabaseClient);

const uuid = (n: number) => `00240240-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FIRMA = uuid(1);
const OBCA = uuid(2);
const PASS = 'RlsKontrolaJpkPass2026Aa!';
const EMAIL = 'rls-kontrola-jpk@ksef-saas.test';

async function userId(): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === EMAIL);
    if (hit) return hit.id;
    if (data.users.length < 1000) break;
  }
  const { data, error } = await admin.auth.admin.createUser({ email: EMAIL, password: PASS, email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

async function sprzatnij() {
  await admin.from('invoices').delete().in('tenant_id', [FIRMA, OBCA]);
  await admin.from('memberships').delete().in('organization_id', [FIRMA, OBCA]);
}

const faktura = (n: number, o: Record<string, unknown> = {}) => ({
  id: uuid(100 + n), tenant_id: FIRMA, direction: 'outgoing', origin: 'app', internal_number: `JPK/${n}`, invoice_kind: 'regular', invoice_type: 'VAT',
  issue_date: '2026-11-10', sale_date: '2026-11-10', net_total: 100.1, vat_total: 23.02, gross_total: 123.12, currency: 'PLN',
  ksef_status: 'accepted', ksef_environment: 'test', ksef_number: `1234567890-20261110-0240240000${String(n).padStart(2, '0')}-01`,
  fa3_data: {}, seller_data: { nip: '1234567890', name: 'Sprzedawca' }, buyer_data: { nip: '1234567890', name: 'Nabywca' },
  seller_nip: '1234567890', buyer_nip: '1234567890', ...o,
});

describe.skipIf(!hasDatabase)('Z-024: faktury firmy do kontroli JPK', () => {
  let sesja: SupabaseClient;

  beforeAll(async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    const user = await userId();
    await sprzatnij();
    const kroki = [
      await admin.from('tenants').upsert([{ id: FIRMA, nip: '1234567890', name: 'Kontrola JPK' }, { id: OBCA, nip: '1234567890', name: 'Obca JPK' }], { onConflict: 'id' }),
      await admin.from('users').upsert([{ id: user, name: 'Kontrola JPK' }], { onConflict: 'id' }),
      await admin.from('memberships').insert([{ organization_id: FIRMA, user_id: user, role: 'member', status: 'active' }]),
    ];
    for (const { error } of kroki) if (error) throw error;
    // Osobno: w jednym wstawieniu brakujące klucze dostałyby NULL zamiast wartości domyślnej.
    for (const wiersz of [
      faktura(1, { issue_date: '2026-10-01', sale_date: '2026-10-01' }),
      faktura(2, { direction: 'incoming', origin: 'ksef_inbox', seller_data: null, buyer_data: null, fa3_data: { seller: { name: 'Sprzedawca', nip: '1234567890' } } }),
      faktura(3, { fa3_data: { annotations: { marginScheme: 'P_PMarzy_2' } } }),
      faktura(4, { currency: 'EUR', fa3_data: { exchangeRate: { rate: 4.25 }, lines: [{ vatRate: '23', netAmount: 100.1, vatAmount: 23.02 }] } }),
      faktura(7, { origin: 'ksef_import', net_total: 0, vat_total: 0, gross_total: 123, fa3_data: { lineAmountTotalsUnknown: true } }),
      faktura(5, { issue_date: '2026-09-30', sale_date: '2026-09-30' }),
      faktura(6, { tenant_id: OBCA }),
    ]) {
      const { error } = await admin.from('invoices').insert(wiersz);
      if (error) throw new Error(`invoices ${wiersz.internal_number}: ${error.message}`);
    }
    sesja = createClient(environment!.url, environment!.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { 'x-active-org': FIRMA } },
    });
    const { error } = await sesja.auth.signInWithPassword({ email: EMAIL, password: PASS });
    if (error) throw error;
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await sprzatnij();
  });

  it('czyta oba kierunki z dwóch miesięcy, z nazwą kontrahenta i kwotami w groszach', async () => {
    const wynik = await czytajFakturyFirmy(sesja, FIRMA, '2026-11');
    expect(wynik.nip).toBe('1234567890');
    expect(wynik.faktury.map((f) => [f.numerDokumentu, f.kierunek, f.kontrahent, f.dataWystawienia, f.nettoGr, f.vatGr])).toEqual([
      ['JPK/1', 'sprzedaz', 'Nabywca', '2026-10-01', 10_010, 2_302],
      ['JPK/2', 'zakupy', 'Sprzedawca', '2026-11-10', 10_010, 2_302],
      ['JPK/3', 'sprzedaz', 'Nabywca', '2026-11-10', null, null],
      ['JPK/4', 'sprzedaz', 'Nabywca', '2026-11-10', 42_543, 9_784],
      ['JPK/7', 'sprzedaz', 'Nabywca', '2026-11-10', null, null],
    ]);
  });

  it('cudza firma to odmowa, a nie pusta lista', async () => {
    await expect(czytajFakturyFirmy(sesja, OBCA, '2026-11')).rejects.toThrow('brak dostępu');
  });
});
