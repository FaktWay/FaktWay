import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00257 na prawdziwej bazie (Z-080): ilu klientów swojego biura pracownik nie widzi.
 *
 * Biuro A ma pięciu klientów. Pracownik A ma dostęp do A1, A2 i A3. A4 jest bez
 * dostępu, a A5 też, ale firma jest usunięta, więc zostaje 1. Biuro B ma B1 (dostęp),
 * B2 i B3 (bez dostępu), czyli 2.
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

const uuid = (n: number) => `00257257-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BIURO_A = uuid(901);
const BIURO_B = uuid(902);
const [A1, A2, A3, A4, A5, B1, B2, B3] = [1, 2, 3, 4, 5, 6, 7, 8].map(uuid) as [
  string, string, string, string, string, string, string, string,
];
const NIPY: Readonly<Record<string, string>> = {
  [A1]: '9480001003', [A2]: '9480001026', [A3]: '9480001032', [A4]: '9480001049',
  [A5]: '9480001055', [B1]: '9480001061', [B2]: '9480001078', [B3]: '9480001084',
};
const FIRMY = Object.keys(NIPY);
const PASS = 'RlsBiuroPominieciPass2026Aa!';

const OSOBY = ['pracownik-a', 'pracownik-b', 'klient-a4', 'bez-biura'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const email = (o: Osoba) => `rls-biuro-pominieci-${o}@ksef-saas.test`;

function klient(org?: string): SupabaseClient {
  return createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: org ? { 'x-active-org': org } : {} },
  });
}

async function zaloguj(osoba: Osoba, org?: string): Promise<SupabaseClient> {
  const c = klient(org);
  const { error } = await c.auth.signInWithPassword({ email: email(osoba), password: PASS });
  if (error) throw error;
  return c;
}

async function userId(adres: string): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === adres);
    if (hit) return hit.id;
    if (data.users.length < 1000) break;
  }
  const { data, error } = await admin.auth.admin.createUser({ email: adres, password: PASS, email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

async function zapisz(tabela: string, wiersze: Record<string, unknown>[]) {
  const { error } = await admin.from(tabela).insert(wiersze);
  if (error) throw new Error(`${tabela}: ${error.message}`);
}

async function sprzatnij() {
  await admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]);
  await admin.from('memberships').delete().in('organization_id', FIRMY);
  // Firmy zostają: wpis dziennika trzyma firmę (00052). Zakłada je upsert.
}

async function bezDostepu(osoba: Osoba, org?: string): Promise<unknown> {
  const { data, error } = await (await zaloguj(osoba, org)).rpc('biuro_klienci_bez_dostepu');
  expect(error).toBeNull();
  return data;
}

const czlonek = (firma: string, osoba: Osoba, role = 'accountant') => ({
  organization_id: firma, user_id: id[osoba], role, status: 'active',
});

describe.skipIf(!hasDatabase)('00257: klienci biura bez dostępu na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await userId(email(o));
    await sprzatnij();
    const osoby = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (osoby.error) throw osoby.error;
    const firmy = await admin.from('tenants').upsert(
      FIRMY.map((f) => ({ id: f, nip: NIPY[f], name: `Klient ${NIPY[f]}`, deleted_at: f === A5 ? '2026-12-01T10:00:00Z' : null })),
    );
    if (firmy.error) throw firmy.error;
    await zapisz('memberships', [
      ...[A1, A2, A3].map((f) => czlonek(f, 'pracownik-a')),
      czlonek(B1, 'pracownik-b'),
      czlonek(A4, 'klient-a4', 'owner'),
      czlonek(A1, 'bez-biura'),
    ]);
    await zapisz('biura', [
      { id: BIURO_A, nazwa: 'Biuro testowe A' },
      { id: BIURO_B, nazwa: 'Biuro testowe B' },
    ]);
    await zapisz('biuro_pracownicy', [
      { biuro_id: BIURO_A, user_id: id['pracownik-a'], rola: 'pracownik' },
      { biuro_id: BIURO_B, user_id: id['pracownik-b'], rola: 'pracownik' },
    ]);
    await zapisz('biuro_klienci', [
      ...[A1, A2, A3, A4, A5].map((f) => ({ biuro_id: BIURO_A, tenant_id: f, rodzaj: 'dzialalnosc' })),
      ...[B1, B2, B3].map((f) => ({ biuro_id: BIURO_B, tenant_id: f, rodzaj: 'spolka' })),
    ]);
  }, 60_000);

  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it('pięciu klientów, dostęp do trzech, jedna z pozostałych firm usunięta: 1, bez względu na aktywną firmę', async () => {
    for (const org of [undefined, A1, A4]) expect(await bezDostepu('pracownik-a', org)).toBe(1);
  });

  it('pracownik innego biura dostaje liczbę tylko ze swojego', async () => {
    expect(await bezDostepu('pracownik-b')).toBe(2);
  });

  it.each(['klient-a4', 'bez-biura'] as const)('%s nie pracuje w biurze: 0', async (osoba) => {
    expect(await bezDostepu(osoba, osoba === 'klient-a4' ? A4 : A1)).toBe(0);
  });

  it.each(['suspended', 'revoked'])('membership w stanie %s to brak dostępu', async (status) => {
    const ustaw = (s: string) =>
      admin.from('memberships').update({ status: s }).eq('organization_id', A3).eq('user_id', id['pracownik-a']);
    expect((await ustaw(status)).error).toBeNull();
    try {
      expect(await bezDostepu('pracownik-a')).toBe(2);
    } finally {
      expect((await ustaw('active')).error).toBeNull();
    }
  });

  it('niezalogowany nie ma prawa wywołania', async () => {
    expect((await klient(A1).rpc('biuro_klienci_bez_dostepu')).error?.code).toBe('42501');
  });
});
