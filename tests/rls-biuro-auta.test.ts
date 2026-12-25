import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { zapiszAutaKlienta } from '@/lib/biuro/auta-dane';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00290 na prawdziwej bazie (Z-137): kto zapisuje i czyta nazwy aut klienta. Drugi krok logowania
 * sprawdza `tests/rls-biuro-drugi-krok.test.ts` (`biuro_zapisz_auta` na liście ZAPISY).
 *
 * `pracownik-b` pracuje w innym biurze i ma w FIRMIE aktywne membership, jak pracownik biura,
 * które już firmy nie prowadzi, a dostępu nikt mu nie odebrał.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const opcje = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey, opcje) : (null as unknown as SupabaseClient);

const uuid = (n: number) => `00290137-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO_A, BIURO_B, FIRMA] = [uuid(901), uuid(902), uuid(1)] as const;
const PASS = 'RlsBiuroAuta2026Aa!';
const RUN = Date.now().toString(36);
const OSOBY = ['pracownik-a', 'pracownik-b', 'klient'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const sesje = {} as Record<Osoba, SupabaseClient>;
const email = (o: Osoba) => `rls-biuro-auta-${o}-${RUN}@ksef-saas.test`;
const ODMOWA = { ok: false, powod: 'brak_dostepu' };

async function zapisz(tabela: string, wiersze: Record<string, unknown>[]) {
  const { error } = await admin.from(tabela).insert(wiersze);
  if (error) throw new Error(`${tabela}: ${error.message}`);
}
/** Firma zostaje: dziennika nie da się kasować (00052), a wpis trzyma firmę. */
async function sprzatnij() {
  await admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]);
  await admin.from('memberships').delete().eq('organization_id', FIRMA);
}
const podepnij = async (biuro_id: string) => {
  expect((await admin.from('biuro_klienci').delete().eq('tenant_id', FIRMA)).error).toBeNull();
  await zapisz('biuro_klienci', [{ biuro_id, tenant_id: FIRMA, rodzaj: 'dzialalnosc' }]);
};
const auta = (osoba: Osoba, nazwy: readonly string[]) => zapiszAutaKlienta(sesje[osoba], FIRMA, nazwy);
const wBazie = async () => (await admin.from('biuro_klienci').select('auta').eq('tenant_id', FIRMA)).data;
const widzi = async (osoba: Osoba) => (await sesje[osoba].from('biuro_klienci').select('auta').eq('tenant_id', FIRMA)).data;
async function wpisy() {
  const { data, error } = await admin.from('audit_logs').select('user_id, metadata').eq('tenant_id', FIRMA).eq('action', 'biuro.vehicles_saved').order('created_at');
  if (error) throw error;
  return data;
}

describe.skipIf(!hasDatabase)('00290: auta klienta na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await sprzatnij();
    for (const o of OSOBY) {
      const { data, error } = await admin.auth.admin.createUser({ email: email(o), password: PASS, email_confirm: true });
      if (error || !data.user) throw error ?? new Error('createUser');
      id[o] = data.user.id;
    }
    const osoby = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (osoby.error) throw osoby.error;
    const firma = await admin.from('tenants').upsert([{ id: FIRMA, nip: '1234567890', name: 'Klient z autami' }]);
    if (firma.error) throw firma.error;
    await zapisz('memberships', OSOBY.map((o) => ({ organization_id: FIRMA, user_id: id[o], role: o === 'klient' ? 'owner' : 'accountant', status: 'active' })));
    await zapisz('biura', [{ id: BIURO_A, nazwa: 'Biuro testowe A' }, { id: BIURO_B, nazwa: 'Biuro testowe B' }]);
    await zapisz('biuro_pracownicy', [
      { biuro_id: BIURO_A, user_id: id['pracownik-a'], rola: 'pracownik' }, { biuro_id: BIURO_B, user_id: id['pracownik-b'], rola: 'pracownik' },
    ]);
    for (const o of OSOBY) {
      sesje[o] = createClient(environment!.url, environment!.anonKey, { ...opcje, global: { headers: { 'x-active-org': FIRMA } } });
      const { error } = await sesje[o].auth.signInWithPassword({ email: email(o), password: PASS });
      if (error) throw error;
    }
  }, 60_000);

  beforeEach(() => podepnij(BIURO_A));
  afterAll(async () => {
    vi.restoreAllMocks();
    if (!hasDatabase) return;
    await sprzatnij();
    for (const o of Object.values(id)) await admin.auth.admin.deleteUser(o);
  });

  it('pracownik biura zapisuje, poprawia i usuwa; ponowienie nic nie dopisuje, a dziennik nie ma nazw', async () => {
    const od = (await wpisy()).length;
    expect(await wBazie()).toEqual([{ auta: [] }]);
    expect(await auta('pracownik-a', ['  Bus   dostawczy ', 'Auto osobowe'])).toEqual({ ok: true });
    expect(await widzi('pracownik-a')).toEqual([{ auta: ['Bus dostawczy', 'Auto osobowe'] }]);
    expect(await auta('pracownik-a', ['Bus dostawczy', 'Auto osobowe'])).toEqual({ ok: true });
    expect(await auta('pracownik-a', [])).toEqual({ ok: true });
    expect(await wBazie()).toEqual([{ auta: [] }]);
    expect((await wpisy()).slice(od)).toEqual([2, 0].map((liczba) => ({ user_id: id['pracownik-a'], metadata: { liczba } })));
  });

  it.each<Osoba>(['klient', 'pracownik-b'])('%s nie zapisze i nie zobaczy nazw, także wprost w tabeli', async (osoba) => {
    await auta('pracownik-a', ['Bus', 'Auto osobowe']);
    expect(await auta(osoba, ['Obce'])).toEqual(ODMOWA);
    expect(await widzi(osoba)).toEqual([]);
    expect((await sesje[osoba].from('biuro_klienci').update({ auta: ['Obce'] }).eq('tenant_id', FIRMA)).error?.code).toBe('42501');
    expect(await wBazie()).toEqual([{ auta: ['Bus', 'Auto osobowe'] }]);
  });

  it('niezalogowany nie woła funkcji, a pracownik biura nie zapisuje z jej pominięciem', async () => {
    const anon = createClient(environment!.url, environment!.anonKey, opcje);
    expect((await anon.rpc('biuro_zapisz_auta', { p_tenant: FIRMA, p_auta: ['Bus'] })).error?.code).toBe('42501');
    expect((await sesje['pracownik-a'].from('biuro_klienci').update({ auta: ['Bus'] }).eq('tenant_id', FIRMA)).error?.code).toBe('42501');
    expect(await wBazie()).toEqual([{ auta: [] }]);
  });

  it.each<[string, unknown]>([
    ['szósta nazwa', ['a', 'b', 'c', 'd', 'e', 'f']],
    ['pusta', ['Bus', '']],
    ['same odstępy', ['Bus', ' \n ']],
    ['powtórzona', ['Bus', 'Bus']],
    ['powtórzona inną wielkością liter i odstępem', ['Żuk stary', ' żuk  STARY ']],
    ['61 znaków', ['ż'.repeat(61)]],
    ['brak nazwy w środku', ['Bus', null]],
    ['brak listy', null],
    ['lista list', [['Bus'], ['Auto']]],
  ])('odmowa, a stare nazwy zostają: %s', async (_opis, p_auta) => {
    await auta('pracownik-a', ['Stare auto']);
    expect((await sesje['pracownik-a'].rpc('biuro_zapisz_auta', { p_tenant: FIRMA, p_auta })).error?.code).toBe('22023');
    expect(await wBazie()).toEqual([{ auta: ['Stare auto'] }]);
  });

  it('pięć nazw po 60 znaków mieści się w granicach', async () => {
    const piec = ['ą', 'b', 'ć', 'd', 'ę'].map((z) => z.repeat(60));
    expect(await auta('pracownik-a', piec)).toEqual({ ok: true });
    expect(await wBazie()).toEqual([{ auta: piec }]);
  });

  it('po odpięciu firmy nazw nie ma, a następne biuro zaczyna od pustej listy i wpisuje swoje', async () => {
    await auta('pracownik-a', ['Bus', 'Auto osobowe']);
    expect((await admin.from('biuro_klienci').delete().eq('tenant_id', FIRMA)).error).toBeNull();
    expect(await wBazie()).toEqual([]);
    expect(await auta('pracownik-a', ['Bus'])).toEqual(ODMOWA);
    await podepnij(BIURO_B);
    expect(await wBazie()).toEqual([{ auta: [] }]);
    expect(await auta('pracownik-a', ['Bus'])).toEqual(ODMOWA);
    expect(await auta('pracownik-b', ['Skoda'])).toEqual({ ok: true });
    expect(await widzi('pracownik-b')).toEqual([{ auta: ['Skoda'] }]);
  });
});
