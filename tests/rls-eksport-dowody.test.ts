import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00246 na prawdziwym Postgresie i PostgREST: dowody wywozu przy fakturze eksportowej
 * (plan kompletnej aplikacji, krok 2.3, PR3b; RP-EX-01).
 *
 * - członek firmy czyta i zapisuje dowody swojej firmy; obcy ich nie widzi, nie zmienia
 *   i nie dopisuje do cudzej firmy; anon nie ma dostępu;
 * - wyzwalacz jednej firmy: faktura spoza firmy wiersza to błąd 23514 z komunikatem
 *   „invoice_export_proofs: faktura spoza firmy” (także dla service_role);
 * - jeden wiersz na fakturę (23505); rodzaj i data dowodu albo oba, albo żaden (23514);
 *   dowód sprzed dostawy (23514); nieznane rozliczenie VAT (23514);
 * - usunięcie faktury usuwa jej dowody (ON DELETE CASCADE).
 *
 * Czerwień przed 00246: tabeli nie ma (42P01 / PGRST205).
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

const ORG_A = '00246246-0000-4000-8000-00000000000a';
const ORG_B = '00246246-0000-4000-8000-00000000000b';
const EMAILS = {
  member: 'rls-eksport-dowody-member@ksef-saas.test',
  obcy: 'rls-eksport-dowody-obcy@ksef-saas.test',
} as const;
type Kto = keyof typeof EMAILS;
const PASS = 'RlsEksportDowody2026Aa!';
const NIP = '1234567890';

const users: Record<Kto, string> = { member: '', obcy: '' };
const ids = { fakturaA: '', fakturaB: '' };

function anonClient(activeOrg?: string) {
  return createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: activeOrg ? { headers: { 'x-active-org': activeOrg } } : undefined,
  });
}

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

async function signedIn(who: Kto, activeOrg?: string): Promise<SupabaseClient> {
  const c = anonClient(activeOrg);
  const { error } = await c.auth.signInWithPassword({ email: EMAILS[who], password: PASS });
  if (error) throw error;
  return c;
}

const s = {} as { member: SupabaseClient; obcyNaA: SupabaseClient; obcyB: SupabaseClient };

async function cleanup() {
  const proofs = await admin.from('invoice_export_proofs').delete().in('tenant_id', [ORG_A, ORG_B]);
  if (proofs.error) throw new Error(`sprzątanie dowodów: ${proofs.error.message}`);
  const invoices = await admin.from('invoices').delete().in('tenant_id', [ORG_A, ORG_B]);
  if (invoices.error) throw new Error(`sprzątanie faktur: ${invoices.error.message}`);
}

async function faktura(tenant: string, n: number): Promise<string> {
  const id = `00246246-0000-4000-8000-0000000000${n}0`;
  const number = `EKSP/${n}`;
  const { error } = await admin.from('invoices').insert({
    id, tenant_id: tenant, direction: 'outgoing', internal_number: number, invoice_type: 'VAT',
    issue_date: '2026-12-10', seller_nip: '9480000014', buyer_nip: '1234567890',
    gross_total: 100, net_total: 100, vat_total: 0, ksef_status: 'draft',
    fa3_data: { internalNumber: number, type: 'VAT' }, seller_data: { nip: '9480000014' }, buyer_data: { nip: '1234567890' },
  });
  if (error) throw new Error(`insert invoices: ${error.message}`);
  return id;
}

async function seed() {
  ids.fakturaA = await faktura(ORG_A, 1);
  ids.fakturaB = await faktura(ORG_B, 2);
}

const dowod = (extra: Record<string, unknown> = {}) => ({
  tenant_id: ORG_A,
  invoice_id: ids.fakturaA,
  delivery_date: '2026-12-10',
  ...extra,
});

describe.skipIf(!hasDatabase)('00246: dowody wywozu przy fakturze eksportowej na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const who of Object.keys(EMAILS) as Kto[]) users[who] = await userId(EMAILS[who]);
    await cleanup();
    await admin.from('memberships').delete().in('organization_id', [ORG_A, ORG_B]);
    const tenants = await admin.from('tenants').upsert(
      [
        { id: ORG_A, nip: NIP, name: 'Firma A Eksport dowody', address_json: { countryCode: 'PL', addressLine1: 'ul. Przykładowa 1', addressLine2: '00-001 Warszawa' } },
        { id: ORG_B, nip: NIP, name: 'Firma B Eksport dowody', address_json: { countryCode: 'PL', addressLine1: 'ul. Inna 2', addressLine2: '00-002 Warszawa' } },
      ],
      { onConflict: 'id' },
    );
    if (tenants.error) throw tenants.error;
    const profiles = await admin.from('users').upsert(
      (Object.keys(users) as Kto[]).map((who) => ({ id: users[who], name: who })),
      { onConflict: 'id' },
    );
    if (profiles.error) throw profiles.error;
    const memberships = await admin.from('memberships').insert([
      { organization_id: ORG_A, user_id: users.member, role: 'member', status: 'active' },
      { organization_id: ORG_B, user_id: users.obcy, role: 'owner', status: 'active' },
    ]);
    if (memberships.error) throw memberships.error;
    s.member = await signedIn('member', ORG_A);
    s.obcyNaA = await signedIn('obcy', ORG_A);
    s.obcyB = await signedIn('obcy', ORG_B);
  });

  beforeEach(async () => {
    await cleanup();
    await seed();
  });

  afterAll(async () => {
    if (hasDatabase) await cleanup();
  });

  it('członek firmy zapisuje, czyta i zmienia dowód swojej firmy', async () => {
    const ins = await s.member.from('invoice_export_proofs').insert(dowod());
    expect(ins.error).toBeNull();
    const upd = await s.member
      .from('invoice_export_proofs')
      .update({ proof_kind: 'dokument_celny', proof_date: '2026-12-20' })
      .eq('invoice_id', ids.fakturaA)
      .select('proof_kind, proof_date');
    expect(upd.data).toEqual([{ proof_kind: 'dokument_celny', proof_date: '2026-12-20' }]);
    const read = await s.member.from('invoice_export_proofs').select('vat_settlement').eq('invoice_id', ids.fakturaA);
    expect(read.data).toEqual([{ vat_settlement: 'miesieczne' }]);
  });

  it('obcy nie widzi, nie zmienia i nie dopisuje dowodów cudzej firmy', async () => {
    await admin.from('invoice_export_proofs').insert(dowod());
    expect((await s.obcyB.from('invoice_export_proofs').select('id')).data).toEqual([]);
    expect((await s.obcyNaA.from('invoice_export_proofs').select('id')).data ?? []).toEqual([]);
    const upd = await s.obcyB.from('invoice_export_proofs').update({ vat_settlement: 'kwartalne' }).eq('invoice_id', ids.fakturaA).select('id');
    expect(upd.data ?? []).toEqual([]);
    expect((await s.obcyNaA.from('invoice_export_proofs').insert(dowod({ invoice_id: ids.fakturaA }))).error).not.toBeNull();
    expect((await admin.from('invoice_export_proofs').select('vat_settlement')).data).toEqual([{ vat_settlement: 'miesieczne' }]);
  });

  it('anon nie ma dostępu', async () => {
    const r = await anonClient().from('invoice_export_proofs').select('id');
    expect(r.error !== null || (r.data ?? []).length === 0).toBe(true);
  });

  it('faktura spoza firmy wiersza: odmowa z komunikatem', async () => {
    const r = await admin.from('invoice_export_proofs').insert(dowod({ invoice_id: ids.fakturaB }));
    expect(r.error?.code).toBe('23514');
    expect(r.error?.message).toContain('invoice_export_proofs: faktura spoza firmy');
  });

  it('jeden wiersz na fakturę, para rodzaj i data, data dowodu po dostawie, znane rozliczenie', async () => {
    expect((await admin.from('invoice_export_proofs').insert(dowod())).error).toBeNull();
    expect((await admin.from('invoice_export_proofs').insert(dowod())).error?.code).toBe('23505');
    expect((await admin.from('invoice_export_proofs').update({ proof_kind: 'dokument_celny' }).eq('invoice_id', ids.fakturaA)).error?.code).toBe('23514');
    expect(
      (await admin.from('invoice_export_proofs').update({ proof_kind: 'dokument_celny', proof_date: '2026-12-01' }).eq('invoice_id', ids.fakturaA)).error?.code,
    ).toBe('23514');
    expect((await admin.from('invoice_export_proofs').update({ proof_kind: 'inny', proof_date: '2026-12-20' }).eq('invoice_id', ids.fakturaA)).error?.code).toBe('23514');
    expect((await admin.from('invoice_export_proofs').update({ vat_settlement: 'roczne' }).eq('invoice_id', ids.fakturaA)).error?.code).toBe('23514');
  });

  it('usunięcie faktury usuwa jej dowody', async () => {
    await admin.from('invoice_export_proofs').insert(dowod());
    const del = await admin.from('invoices').delete().eq('id', ids.fakturaA);
    expect(del.error).toBeNull();
    expect((await admin.from('invoice_export_proofs').select('id').eq('invoice_id', ids.fakturaA)).data).toEqual([]);
  });
});
