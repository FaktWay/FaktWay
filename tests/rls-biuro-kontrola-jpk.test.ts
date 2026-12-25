import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { porownajZJpk } from '@/lib/biuro/kontrola-jpk';
import { czytajFakturyFirmy } from '@/lib/biuro/kontrola-jpk-dane';
import { ocenJpk } from '@/lib/biuro/ocena-jpk';
import type { PlikJpkV7m, WierszZakupuJpkV7m } from '@/lib/import/jpk-v7m-parser';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/** Z-024 i Z-088 na prawdziwym PostgREST: odczyt faktur firmy klientem z sesji (kolumny, filtry i RLS). */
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
const BIURO = uuid(3);
const DZIS = '2026-12-20';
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
  for (const { error } of [
    await admin.from('invoices').delete().in('tenant_id', [FIRMA, OBCA]),
    await admin.from('memberships').delete().in('organization_id', [FIRMA, OBCA]),
    await admin.from('biuro_klienci').delete().eq('biuro_id', BIURO),
    await admin.from('biuro_pracownicy').delete().eq('biuro_id', BIURO),
    await admin.from('biura').delete().eq('id', BIURO),
  ]) if (error) throw error;
}

const faktura = (n: number, o: Record<string, unknown> = {}) => ({
  id: uuid(100 + n), tenant_id: FIRMA, direction: 'outgoing', origin: 'app', internal_number: `JPK/${n}`, invoice_kind: 'regular', invoice_type: 'VAT',
  issue_date: '2026-11-10', sale_date: '2026-11-10', net_total: 100.1, vat_total: 23.02, gross_total: 123.12, currency: 'PLN',
  ksef_status: 'accepted', ksef_environment: 'test', ksef_number: `1234567890-20261110-0240240000${String(n).padStart(2, '0')}-01`,
  fa3_data: {}, seller_data: { nip: '1234567890', name: 'Sprzedawca', address: { countryCode: 'PL' } }, buyer_data: { nip: '1234567890', name: 'Nabywca', address: { countryCode: 'PL' } },
  seller_nip: '1234567890', buyer_nip: '1234567890', ...o,
});
const numer = (n: number, dzien: string) => `1234567890-${dzien}-0240240000${String(n).padStart(2, '0')}-01`;
/** Zakup z września z drugim zapisem numeru w bazie (z kreską) i zakup spoza pliku. */
const DAWNY = numer(8, '20260910');
const wierszZakupu = (n: string): WierszZakupuJpkV7m => ({
  lp: 1, numerDokumentu: 'JPK/8', nipKontrahenta: '1234567890', numerKontrahenta: '1234567890', krajKontrahenta: null, dataWystawienia: '2026-09-10',
  oznaczenie: { rodzaj: 'numer', numer: n }, nettoGr: 10_010, vatGr: 2_302, marzaBruttoGr: 0, typDokumentu: null, dataWplywu: null,
});
const PLIK: PlikJpkV7m = { naglowek: { kodSystemowy: 'JPK_V7M (3)', nip: '1234567890', rok: 2026, miesiac: 11, cel: 'zlozenie' }, sprzedaz: [], zakupy: [wierszZakupu(DAWNY)] };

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
      await admin.from('biura').insert([{ id: BIURO, nazwa: 'Biuro testowe JPK' }]),
      await admin.from('biuro_pracownicy').insert([{ biuro_id: BIURO, user_id: user, rola: 'pracownik' }]),
      await admin.from('biuro_klienci').insert([{ biuro_id: BIURO, tenant_id: FIRMA, rodzaj: 'spolka' }]),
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
      faktura(15, { issue_date: '2026-03-01', sale_date: '2026-03-01', ksef_number: numer(15, '20260301'), ksef_environment: 'production' }),
      faktura(8, { direction: 'incoming', origin: 'ksef_inbox', issue_date: '2026-09-10', ksef_number: DAWNY.replace('-024024000008-', '-024024-000008-') }),
      faktura(9, { direction: 'incoming', origin: 'ksef_inbox', issue_date: '2026-10-05', ksef_number: numer(9, '20261005') }),
      faktura(10, { issue_date: '2026-12-15', sale_date: '2026-11-30', fa3_data: { lines: [{ vatRate: '23' }] } }),
      faktura(11, { issue_date: '2026-12-16', sale_date: '2026-11-30' }),
      faktura(12, { direction: 'incoming', origin: 'ksef_inbox', issue_date: '2026-12-18', ksef_number: numer(12, '20261218'), fa3_data: { invoiceType: 'KorZal' } }),
      faktura(13, { origin: 'ksef_import', invoice_type: 'KOR', issue_date: '2026-12-19', fa3_data: { parsed: { invoiceTypeCode: 'KOR' } } }),
      // Rodzaj KOR tylko w pliku: znajduje ją sam warunek na `invoiceTypeCode`.
      faktura(16, { origin: 'ksef_import', issue_date: '2026-12-19', fa3_data: { parsed: { invoiceTypeCode: 'KOR_ZAL' } } }),
      faktura(14, { origin: 'ksef_import', fa3_data: { parsed: { invoiceTypeCode: 'VAT', lines: [{ vatRate: '8' }] }, annotations: { cashMethod: 2 }, saleDates: { unclear: true } } }),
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

  it('czyta sprzedaż, zakupy po numerze, dawną fakturę z pliku i korekty, z nazwą kontrahenta i kwotami w groszach', async () => {
    const wynik = await czytajFakturyFirmy(sesja, FIRMA, '2026-11', PLIK, DZIS);
    expect(wynik).toMatchObject({ nip: '1234567890', rodzaj: 'spolka' });
    expect(wynik.faktury.map((f) => [f.numerDokumentu, f.kierunek, f.kontrahent, f.dataWystawienia, f.nettoGr, f.vatGr])).toEqual([
      ['JPK/1', 'sprzedaz', 'Nabywca', '2026-10-01', 10_010, 2_302],
      ['JPK/2', 'zakupy', 'Sprzedawca', '2026-11-10', 10_010, 2_302],
      ['JPK/3', 'sprzedaz', 'Nabywca', '2026-11-10', null, null],
      ['JPK/4', 'sprzedaz', 'Nabywca', '2026-11-10', 42_543, 9_784],
      ['JPK/7', 'sprzedaz', 'Nabywca', '2026-11-10', null, null],
      ['JPK/8', 'zakupy', 'Sprzedawca', '2026-09-10', 10_010, 2_302],
      ['JPK/10', 'sprzedaz', 'Nabywca', '2026-12-15', 10_010, 2_302],
      ['JPK/12', 'zakupy', 'Sprzedawca', '2026-12-18', 10_010, 2_302],
      ['JPK/13', 'sprzedaz', 'Nabywca', '2026-12-19', 10_010, 2_302],
      ['JPK/14', 'sprzedaz', 'Nabywca', '2026-11-10', 10_010, 2_302],
      ['JPK/16', 'sprzedaz', 'Nabywca', '2026-12-19', 10_010, 2_302],
    ]);
    const jedna = (n: number) => wynik.faktury.find((f) => f.numerDokumentu === `JPK/${n}`);
    expect(wynik.faktury.filter((f) => f.korekta).map((f) => f.numerDokumentu)).toEqual(['JPK/12', 'JPK/13', 'JPK/16']);
    expect(jedna(2)?.tresc).toBeNull();
    expect(jedna(10)?.tresc).toMatchObject({ rodzaj: 'VAT', dostawa: { dzien: '2026-11-30' }, stawki: ['23'], polskieFirmy: true });
    expect(jedna(14)?.tresc).toMatchObject({ rodzaj: 'VAT', dostawa: 'niejasna', stawki: ['8'], metodaKasowa: false });

    // Odczyt, dopasowanie i ocena razem: dawny zakup znaleziony po numerze z pliku, a nie „numer, którego firma nie ma”.
    const porownanie = porownajZJpk(wynik, PLIK);
    if (!porownanie.ok) throw new Error(porownanie.komunikat);
    const ocena = ocenJpk(porownanie.dopasowanie, { spolka: true, sprzedaz: true, zakupy: true, korekty: true, wyjatki: [] });
    expect(ocena).toMatchObject({ tryb: 'ocena', wierszePliku: [] });
    expect(ocena.faktury.find((f) => f.numerDokumentu === 'JPK/8')).toMatchObject({ wynik: 'do_sprawdzenia', wiersze: [{ rejestr: 'zakupy', lp: 1 }] });
    expect(ocena.faktury.find((f) => f.numerDokumentu === 'JPK/10')).toMatchObject({ kod: 'brak_w_pliku' });
  });

  it('dawna faktura z pliku z innego środowiska KSeF zatrzymuje odczyt, a bez jej numeru w pliku nie', async () => {
    const zInnego = { ...PLIK, zakupy: [...PLIK.zakupy, wierszZakupu(numer(15, '20260301'))] };
    await expect(czytajFakturyFirmy(sesja, FIRMA, '2026-11', zInnego, DZIS)).rejects.toMatchObject({ name: 'AcceptedInvoiceEnvironmentIncompleteError' });
  });

  it('cudza firma to odmowa, a nie pusta lista', async () => {
    await expect(czytajFakturyFirmy(sesja, OBCA, '2026-11', PLIK, DZIS)).rejects.toThrow('brak dostępu');
  });
});
