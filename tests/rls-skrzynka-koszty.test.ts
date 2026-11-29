import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00238 na prawdziwym Postgresie i PostgREST: skrzynka mailowa na koszty
 * (plan kompletnej aplikacji, krok 3.8, część 2).
 *
 * - członek firmy czyta skrzynkę i dziennik swojej firmy, ale ich nie zapisuje
 *   (zapisy robi tylko serwer); obcy nie widzi cudzych;
 * - lista dozwolonych nadawców: członek dopisuje i usuwa w swojej firmie, obcy
 *   nie dopisuje do cudzej; adres musi być małymi literami i poprawny (23514);
 *   jeden adres raz (23505); najwyżej 50 na firmę (23514);
 * - token skrzynki ma 20 znaków z alfabetu bez znaków mylących (23514).
 *
 * Czerwień przed 00238: tabel nie ma (42P01 / PGRST205).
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

const ORG_A = '00238238-0000-4000-8000-00000000000a';
const ORG_B = '00238238-0000-4000-8000-00000000000b';
const EMAILS = {
  member: 'rls-skrzynka-koszty-member@ksef-saas.test',
  obcy: 'rls-skrzynka-koszty-obcy@ksef-saas.test',
} as const;
type Kto = keyof typeof EMAILS;
const PASS = 'RlsSkrzynkaKoszty2026Aa!';
const NIP = '1234567890';
const TOKEN_A = 'abcdefghjkmnpqrstuvw';
const TOKEN_B = 'wvutsrqpnmkjhgfedcba';

const users: Record<Kto, string> = { member: '', obcy: '' };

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
  for (const table of ['expense_inbox_messages', 'expense_inbox_allowed_senders', 'expense_inbox_mailboxes']) {
    const r = await admin.from(table).delete().in('tenant_id', [ORG_A, ORG_B]);
    if (r.error) throw new Error(`sprzątanie ${table}: ${r.error.message}`);
  }
}

async function seed() {
  const boxes = await admin.from('expense_inbox_mailboxes').insert([
    { tenant_id: ORG_A, token: TOKEN_A, owner_id: users.member },
    { tenant_id: ORG_B, token: TOKEN_B, owner_id: users.obcy },
  ]);
  if (boxes.error) throw new Error(`skrzynki: ${boxes.error.message}`);
  const msgs = await admin.from('expense_inbox_messages').insert([
    { tenant_id: ORG_A, message_id: '<a@x>', sender: 's@a.pl', status: 'refused', reason: 'sender_not_allowed' },
    { tenant_id: ORG_B, message_id: '<b@x>', sender: 's@b.pl', status: 'done' },
  ]);
  if (msgs.error) throw new Error(`dziennik: ${msgs.error.message}`);
}

describe.skipIf(!hasDatabase)('00238: skrzynka mailowa na koszty na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const who of Object.keys(EMAILS) as Kto[]) users[who] = await userId(EMAILS[who]);
    await cleanup();
    await admin.from('memberships').delete().in('organization_id', [ORG_A, ORG_B]);
    const tenants = await admin.from('tenants').upsert(
      [
        { id: ORG_A, nip: NIP, name: 'Firma A Skrzynka', address_json: { countryCode: 'PL', addressLine1: 'ul. Przykładowa 1', addressLine2: '00-001 Warszawa' } },
        { id: ORG_B, nip: NIP, name: 'Firma B Skrzynka', address_json: { countryCode: 'PL', addressLine1: 'ul. Inna 2', addressLine2: '00-002 Warszawa' } },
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

  it('członek czyta skrzynkę i dziennik swojej firmy, obcy ich nie widzi', async () => {
    const box = await s.member.from('expense_inbox_mailboxes').select('token');
    expect(box.data).toEqual([{ token: TOKEN_A }]);
    const log = await s.member.from('expense_inbox_messages').select('reason');
    expect(log.data).toEqual([{ reason: 'sender_not_allowed' }]);
    const obcyBox = await s.obcyNaA.from('expense_inbox_mailboxes').select('token');
    expect(obcyBox.data ?? []).toEqual([]);
    const obcyLog = await s.obcyNaA.from('expense_inbox_messages').select('id');
    expect(obcyLog.data ?? []).toEqual([]);
  });

  it('członek nie zapisuje skrzynki ani dziennika (to robi tylko serwer)', async () => {
    const box = await s.member.from('expense_inbox_mailboxes').update({ enabled: false }).eq('tenant_id', ORG_A).select('tenant_id');
    expect(box.error !== null || (box.data ?? []).length === 0).toBe(true);
    const ins = await s.member
      .from('expense_inbox_messages')
      .insert({ tenant_id: ORG_A, message_id: '<z@x>', status: 'done' });
    expect(ins.error).not.toBeNull();
    const still = await admin.from('expense_inbox_mailboxes').select('enabled').eq('tenant_id', ORG_A);
    expect(still.data).toEqual([{ enabled: true }]);
  });

  it('lista nadawców: członek dopisuje i usuwa, obcy nie dopisuje do cudzej firmy', async () => {
    const ins = await s.member.from('expense_inbox_allowed_senders').insert({ tenant_id: ORG_A, email: 'faktury@dostawca.pl' });
    expect(ins.error).toBeNull();
    const dup = await s.member.from('expense_inbox_allowed_senders').insert({ tenant_id: ORG_A, email: 'faktury@dostawca.pl' });
    expect(dup.error?.code).toBe('23505');
    const obcy = await s.obcyNaA.from('expense_inbox_allowed_senders').insert({ tenant_id: ORG_A, email: 'obcy@x.pl' });
    expect(obcy.error).not.toBeNull();
    const widziObcy = await s.obcyB.from('expense_inbox_allowed_senders').select('id');
    expect(widziObcy.data ?? []).toEqual([]);
    const del = await s.member.from('expense_inbox_allowed_senders').delete().eq('email', 'faktury@dostawca.pl').select('id');
    expect(del.data).toHaveLength(1);
  });

  it('adres nadawcy: wielkie litery i śmieci to 23514', async () => {
    for (const email of ['Faktury@Dostawca.pl', 'bez-malpy', 'a b@x.pl']) {
      const r = await admin.from('expense_inbox_allowed_senders').insert({ tenant_id: ORG_A, email });
      expect(r.error?.code, email).toBe('23514');
    }
  });

  it('najwyżej 50 nadawców na firmę', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ tenant_id: ORG_A, email: `n${i}@dostawca.pl` }));
    expect((await admin.from('expense_inbox_allowed_senders').insert(rows)).error).toBeNull();
    const over = await admin.from('expense_inbox_allowed_senders').insert({ tenant_id: ORG_A, email: 'n50@dostawca.pl' });
    expect(over.error?.code).toBe('23514');
    expect(over.error?.message).toContain('najwyżej 50 nadawców na firmę');
  });

  it('token skrzynki: zły format to 23514', async () => {
    for (const token of ['krotki', 'ABCDEFGHJKMNPQRSTUVW', 'abcdefghijklmnopqrst']) {
      const r = await admin.from('expense_inbox_mailboxes').update({ token }).eq('tenant_id', ORG_A);
      expect(r.error?.code, token).toBe('23514');
    }
  });
});
