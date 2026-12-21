import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ocrAmountsAwaitingPln } from '@/lib/expenses/ocr-currency-review';
import type { Json } from '@/types/database';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * FZ-042 (RP-WAL-01): zapytanie operatora
 * `scripts/ops/koszt-waluta-bez-zlotych.sql` na prawdziwej bazie wskazuje te
 * same koszty co odczyty aplikacji (`ocrAmountsAwaitingPln` dla kosztów spoza
 * KSeF z „Uwzględnij w KPiR”) i nic nie zapisuje (`BEGIN READ ONLY`).
 *
 * psql: `RLS_TEST_PSQL` (domyślnie `psql`).
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim() &&
    process.env.RLS_TEST_DATABASE_URL?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const databaseUrl = hasDatabase ? getRlsTestDatabaseUrl() : '';
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : (null as unknown as SupabaseClient);

// Jak `.sh`: bez CR (checkout z Windowsa).
const SQL = readFileSync(join(process.cwd(), 'scripts/ops/koszt-waluta-bez-zlotych.sql'), 'utf8').split('\r').join('');
const PSQL = (process.env.RLS_TEST_PSQL?.trim() || 'psql').split(/\s+/);

const ORG = '00422042-0000-4000-8000-00000000000a';
const EMAIL = 'rls-koszt-waluta@ksef-saas.test';

type Przypadek = { numer: string; trace: Json; source?: string; is_deductible?: boolean; vat?: number };

const PRZYPADKI: Przypadek[] = [
  { numer: 'EUR', trace: { currency: 'EUR' }, vat: 5 },
  { numer: 'eur-spacje', trace: { currency: ' eur ' } },
  { numer: 'null-fx', trace: { currency: 'USD', fx: null } },
  { numer: 'potwierdzony', trace: { currency: 'EUR', pln_confirmation: { confirmed_by: 'u' } } },
  { numer: 'potwierdzony-vat', trace: { currency: 'EUR', pln_confirmation: { confirmed_by: 'u' } }, vat: 5 },
  { numer: 'z-kursem', trace: { currency: 'EUR', fx: { mid: 4.3 } } },
  { numer: 'zlote', trace: { currency: 'PLN' } },
  { numer: 'dziwny-kod', trace: { currency: 'EURO' } },
  { numer: 'slad-ksef', trace: { currency: 'EUR', source: 'ksef_inbox' } },
  { numer: 'bez-sladu', trace: null, source: 'manual' },
  { numer: 'poza-kpir', trace: { currency: 'EUR' }, is_deductible: false },
];

async function userId(): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === EMAIL);
    if (hit) return hit.id;
    if (data.users.length < 1000) break;
  }
  const { data, error } = await admin.auth.admin.createUser({ email: EMAIL, password: 'RlsKosztWaluta2026Aa!', email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

async function sprzataj(): Promise<void> {
  const { error } = await admin.from('expenses').delete().eq('tenant_id', ORG);
  if (error) throw error;
}

function uruchom(): { status: number | null; out: string } {
  const [cmd, ...prefix] = PSQL;
  const r = spawnSync(
    cmd!,
    [...prefix, '-X', '-q', '-A', '-F', '|', '-P', 'footer=off', '-v', 'ON_ERROR_STOP=1', '-v', `firma=${ORG}`, '-v', 'lista=1', '-v', 'szczegoly=1', '-f', '-', databaseUrl],
    { input: SQL, encoding: 'utf8', env: { ...process.env, PGOPTIONS: '-c default_transaction_read_only=on' } },
  );
  if (r.error) throw r.error;
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe.skipIf(!hasDatabase)('FZ-042: zapytanie operatora koszt-waluta-bez-zlotych.sql na prawdziwej bazie', () => {
  beforeAll(async () => {
    const user = await userId();
    await sprzataj();
    const tenant = await admin.from('tenants').upsert({ id: ORG, nip: '1234567890', name: 'Firma FZ-042' });
    if (tenant.error) throw tenant.error;
    for (const p of PRZYPADKI) {
      const { error } = await admin.from('expenses').insert({
        tenant_id: ORG, created_by: user, source: p.source ?? 'ocr_photo', seller_name: 'Dostawca', document_number: p.numer,
        document_type: 'invoice', issue_date: '2026-10-12', net_amount: 100, vat_amount: p.vat ?? 0, gross_amount: 100 + (p.vat ?? 0),
        vat_deductible_amount: p.vat ?? 0, kpir_column: 'col_13', is_deductible: p.is_deductible ?? true, ocr_extracted_data: p.trace,
      });
      if (error) throw new Error(`${p.numer}: ${error.message}`);
    }
  }, 120_000);

  afterAll(async () => {
    await sprzataj();
  });

  it('wskazuje te same koszty co aplikacja i osobno potwierdzone z VAT do odliczenia', () => {
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    const linie = r.out.split('\n');
    const szczegoly = linie.slice(linie.findIndex((l) => l.startsWith('=== Koszty firmy')) + 2).filter((l) => l.includes('|'));
    const zSql = (potwierdzone: 't' | 'f') =>
      szczegoly.map((l) => l.split('|')).filter((p) => p[6] === potwierdzone).map((p) => p[2]).sort();
    const zAplikacji = PRZYPADKI.filter(
      (p) => (p.is_deductible ?? true) && ocrAmountsAwaitingPln(p.trace) !== null,
    ).map((p) => p.numer).sort();

    expect(zSql('f')).toEqual(zAplikacji);
    expect(zSql('t')).toEqual(['potwierdzony-vat']);
    expect(r.out).toContain(`koszty w KPiR bez potwierdzonych złotych|${zAplikacji.length}`);
  });
});
