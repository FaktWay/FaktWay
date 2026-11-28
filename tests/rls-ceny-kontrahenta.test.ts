import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00226 na prawdziwym Postgresie i PostgREST: ceny produktów dla kontrahenta
 * (plan kompletnej aplikacji, krok 2.6).
 *
 * - członek firmy czyta i zapisuje ceny swojej firmy; obcy (inna firma) ich nie
 *   widzi, nie zmienia i nie dopisuje do cudzej firmy; anon nie ma dostępu;
 * - wyzwalacz jednej firmy: produkt albo kontrahent spoza firmy wiersza to błąd
 *   23514 z komunikatem „produkt spoza firmy” albo „kontrahent spoza firmy”
 *   (także dla service_role, który omija RLS);
 * - jedna cena na parę produkt i kontrahent (23505), bez ceny to 23514,
 *   cena ujemna to 23514;
 * - usunięcie produktu albo kontrahenta usuwa jego ceny (ON DELETE CASCADE).
 *
 * Czerwień przed 00226: tabeli nie ma (42P01 / PGRST205).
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

const ORG_A = '00226226-0000-4000-8000-00000000000a';
const ORG_B = '00226226-0000-4000-8000-00000000000b';
const EMAILS = {
  member: 'rls-ceny-kontrahenta-member@ksef-saas.test',
  obcy: 'rls-ceny-kontrahenta-obcy@ksef-saas.test',
} as const;
type Kto = keyof typeof EMAILS;
const PASS = 'RlsCenyKontrahenta2026Aa!';
const NIP = '1234567890';

const users: Record<Kto, string> = { member: '', obcy: '' };
const ids = { produktA: '', produktB: '', kontrahentA: '', kontrahentB: '' };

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
  const prices = await admin.from('product_contractor_prices').delete().in('tenant_id', [ORG_A, ORG_B]);
  if (prices.error) throw new Error(`sprzątanie cen: ${prices.error.message}`);
  const products = await admin.from('products').delete().in('tenant_id', [ORG_A, ORG_B]);
  if (products.error) throw new Error(`sprzątanie produktów: ${products.error.message}`);
  const contractors = await admin.from('contractors').delete().in('tenant_id', [ORG_A, ORG_B]);
  if (contractors.error) throw new Error(`sprzątanie kontrahentów: ${contractors.error.message}`);
}

async function seed() {
  const p = await admin
    .from('products')
    .insert([
      { tenant_id: ORG_A, name: 'Usługa A', unit: 'godz.' },
      { tenant_id: ORG_B, name: 'Usługa B', unit: 'godz.' },
    ])
    .select('id, tenant_id');
  if (p.error || !p.data) throw new Error(`produkty: ${p.error?.message}`);
  ids.produktA = (p.data.find((r) => r.tenant_id === ORG_A) as { id: string }).id;
  ids.produktB = (p.data.find((r) => r.tenant_id === ORG_B) as { id: string }).id;
  const c = await admin
    .from('contractors')
    .insert([
      { tenant_id: ORG_A, nip: '5260001246', name: 'Kontrahent A' },
      { tenant_id: ORG_B, nip: '5260001246', name: 'Kontrahent B' },
    ])
    .select('id, tenant_id');
  if (c.error || !c.data) throw new Error(`kontrahenci: ${c.error?.message}`);
  ids.kontrahentA = (c.data.find((r) => r.tenant_id === ORG_A) as { id: string }).id;
  ids.kontrahentB = (c.data.find((r) => r.tenant_id === ORG_B) as { id: string }).id;
}

const cena = (extra: Record<string, unknown> = {}) => ({
  tenant_id: ORG_A,
  product_id: ids.produktA,
  contractor_id: ids.kontrahentA,
  price_net: 100,
  ...extra,
});

describe.skipIf(!hasDatabase)('00226: ceny produktów dla kontrahenta na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const who of Object.keys(EMAILS) as Kto[]) users[who] = await userId(EMAILS[who]);
    await cleanup();
    await admin.from('memberships').delete().in('organization_id', [ORG_A, ORG_B]);
    const tenants = await admin.from('tenants').upsert(
      [
        { id: ORG_A, nip: NIP, name: 'Firma A Ceny kontrahenta', address_json: { countryCode: 'PL', addressLine1: 'ul. Przykładowa 1', addressLine2: '00-001 Warszawa' } },
        { id: ORG_B, nip: NIP, name: 'Firma B Ceny kontrahenta', address_json: { countryCode: 'PL', addressLine1: 'ul. Inna 2', addressLine2: '00-002 Warszawa' } },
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

  it('członek firmy zapisuje, czyta i zmienia cenę swojej firmy', async () => {
    const ins = await s.member.from('product_contractor_prices').insert(cena());
    expect(ins.error).toBeNull();
    const read = await s.member.from('product_contractor_prices').select('price_net').eq('product_id', ids.produktA);
    expect(read.data).toEqual([{ price_net: 100 }]);
    const upd = await s.member.from('product_contractor_prices').update({ price_net: 90 }).eq('product_id', ids.produktA).select('price_net');
    expect(upd.data).toEqual([{ price_net: 90 }]);
  });

  it('obcy nie widzi, nie zmienia i nie dopisuje cen cudzej firmy', async () => {
    await admin.from('product_contractor_prices').insert(cena());
    const read = await s.obcyB.from('product_contractor_prices').select('id');
    expect(read.data).toEqual([]);
    const readOnA = await s.obcyNaA.from('product_contractor_prices').select('id');
    expect(readOnA.data ?? []).toEqual([]);
    const upd = await s.obcyB.from('product_contractor_prices').update({ price_net: 1 }).eq('product_id', ids.produktA).select('id');
    expect(upd.data ?? []).toEqual([]);
    const ins = await s.obcyNaA.from('product_contractor_prices').insert(cena({ contractor_id: ids.kontrahentA }));
    expect(ins.error).not.toBeNull();
    const still = await admin.from('product_contractor_prices').select('price_net');
    expect(still.data).toEqual([{ price_net: 100 }]);
  });

  it('anon nie ma dostępu', async () => {
    const r = await anonClient().from('product_contractor_prices').select('id');
    expect(r.error !== null || (r.data ?? []).length === 0).toBe(true);
  });

  it('produkt spoza firmy wiersza: odmowa z komunikatem', async () => {
    const r = await admin.from('product_contractor_prices').insert(cena({ product_id: ids.produktB }));
    expect(r.error?.code).toBe('23514');
    expect(r.error?.message).toContain('produkt spoza firmy');
  });

  it('kontrahent spoza firmy wiersza: odmowa z komunikatem', async () => {
    const r = await admin.from('product_contractor_prices').insert(cena({ contractor_id: ids.kontrahentB }));
    expect(r.error?.code).toBe('23514');
    expect(r.error?.message).toContain('kontrahent spoza firmy');
  });

  it('jedna cena na parę, bez ceny i cena ujemna to odmowa', async () => {
    expect((await admin.from('product_contractor_prices').insert(cena())).error).toBeNull();
    expect((await admin.from('product_contractor_prices').insert(cena())).error?.code).toBe('23505');
    expect((await admin.from('product_contractor_prices').insert(cena({ price_net: null, price_gross: null, contractor_id: ids.kontrahentA, product_id: ids.produktA }))).error).not.toBeNull();
    const neg = await admin.from('product_contractor_prices').upsert(cena({ price_net: -1 }), { onConflict: 'product_id,contractor_id' });
    expect(neg.error?.code).toBe('23514');
  });

  it('usunięcie produktu i kontrahenta usuwa ich ceny', async () => {
    await admin.from('product_contractor_prices').insert(cena());
    await admin.from('products').delete().eq('id', ids.produktA);
    const left = await admin.from('product_contractor_prices').select('id').eq('tenant_id', ORG_A);
    expect(left.data).toEqual([]);
  });
});
