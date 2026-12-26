import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-100 na prawdziwej bazie: księgowa zapisuje w ustawieniach podatkowych firmy
 * tylko część „Składki ZUS” (`skladki_zus_zapisz`), a resztę wersji funkcja
 * przepisuje z tej, która obowiązuje w podanym dniu.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, { auth: { persistSession: false } })
  : (null as unknown as SupabaseClient);

// Firmy i konta ze śladem w dzienniku nie da się usunąć (00052), więc każdy przebieg ma własne.
const FIRMA = randomUUID();
const INNA = randomUUID();
const BIURO = randomUUID();
const PASS = 'RlsSkladkiKsiegowa2026Aa!';
const OSOBY = ['wlasciciel', 'administrator', 'ksiegowa', 'biuro', 'czlonek', 'zawieszona', 'obca'] as const;
type Osoba = (typeof OSOBY)[number];
const email = (o: Osoba) => `rls-z100-${o}-${FIRMA.slice(0, 8)}@ksef-saas.test`;

const id = {} as Record<Osoba, string>;
const klient = {} as Record<Osoba, SupabaseClient>;

/** Reszta wersji, której księgowa nie zmienia. */
const STYCZEN = { forma: 'ryczalt', stawka_domyslna: 850, najem: true, nrs_zus: '83101010230000261395100000' };
const CZERWIEC = { ...STYCZEN, stawka_domyslna: 1200, najem: false };
const WERSJE = [
  { tenant_id: FIRMA, valid_from: '2026-02-01', ...STYCZEN, zus_etap: 'pelny', chorobowe: false },
  { tenant_id: FIRMA, valid_from: '2026-06-01', ...CZERWIEC, zus_etap: 'pelny', chorobowe: false, zus_inne_osoby: 'nie_wiem' },
];
const SKLADKI = {
  p_od: '2026-04-01',
  p_etap: 'preferencyjny',
  p_etap_od: '2026-03-15',
  p_chorobowe: true,
  p_inne_osoby: 'nie',
  p_wylaczenie_ulg: 'tak',
};
const zapisz = (o: Osoba, zmiana: Record<string, unknown> = {}) => klient[o].rpc('skladki_zus_zapisz', { ...SKLADKI, ...zmiana });

async function wersje(firma = FIRMA): Promise<Record<string, unknown>[]> {
  const { data, error } = await admin.from('tax_profiles').select('*').eq('tenant_id', firma).order('valid_from');
  if (error) throw error;
  return data;
}
/** Dziennika nie wolno czyścić (00008), więc liczą się tylko ślady po rozpoczęciu przypadku. */
let dawneSlady = 0;
async function wszystkieSlady() {
  const { data, error } = await admin
    .from('audit_logs').select('user_id, action, entity_id, metadata').eq('tenant_id', FIRMA).order('created_at');
  if (error) throw error;
  return data;
}
const slady = async () => (await wszystkieSlady()).slice(dawneSlady);

async function sprzataj() {
  await admin.from('biura').delete().eq('id', BIURO);
  for (const firma of [FIRMA, INNA]) {
    await admin.from('tax_profiles').delete().eq('tenant_id', firma);
    await admin.from('memberships').delete().eq('organization_id', firma);
    await admin.from('tenants').delete().eq('id', firma);
  }
}

describe.skipIf(!hasDatabase)('Z-100: księgowa zapisuje składki ZUS firmy', () => {
  beforeAll(async () => {
    for (const o of OSOBY) {
      const konto = await admin.auth.admin.createUser({ email: email(o), password: PASS, email_confirm: true });
      if (konto.error || !konto.data.user) throw konto.error ?? new Error('createUser');
      id[o] = konto.data.user.id;
    }
    const czlonkostwo = (o: Osoba, role: string, status = 'active', firma = FIRMA) => ({ organization_id: firma, user_id: id[o], role, status });
    const zapisy = [
      await admin.from('tenants').insert([{ id: FIRMA, nip: '9480001003', name: 'Firma Z-100' }, { id: INNA, nip: '9480001026', name: 'Inna firma Z-100' }]),
      await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' }),
      await admin.from('memberships').insert([
        czlonkostwo('wlasciciel', 'owner'),
        czlonkostwo('administrator', 'admin'),
        czlonkostwo('ksiegowa', 'accountant'),
        czlonkostwo('biuro', 'accountant'),
        czlonkostwo('czlonek', 'member'),
        czlonkostwo('zawieszona', 'accountant', 'suspended'),
        czlonkostwo('obca', 'accountant', 'active', INNA),
      ]),
      await admin.from('biura').insert({ id: BIURO, nazwa: 'Biuro Z-100' }),
      await admin.from('biuro_pracownicy').insert({ biuro_id: BIURO, user_id: id.biuro, rola: 'pracownik' }),
      await admin.from('biuro_klienci').insert({ biuro_id: BIURO, tenant_id: FIRMA, rodzaj: 'dzialalnosc' }),
    ];
    for (const { error } of zapisy) if (error) throw error;
    // Każda osoba, także obca i zawieszona, podaje w nagłówku firmę FIRMA.
    for (const o of OSOBY) {
      klient[o] = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false }, global: { headers: { 'x-active-org': FIRMA } } });
      const { error } = await klient[o].auth.signInWithPassword({ email: email(o), password: PASS });
      if (error) throw error;
    }
  });

  beforeEach(async () => {
    await admin.from('tax_profiles').delete().eq('tenant_id', FIRMA);
    const { error } = await admin.from('tax_profiles').insert(WERSJE);
    if (error) throw error;
    dawneSlady = (await wszystkieSlady()).length;
  });

  afterAll(async () => {
    await sprzataj();
    for (const o of OSOBY) await admin.auth.admin.deleteUser(id[o]);
  });

  it.each(['ksiegowa', 'biuro'] as const)('%s: nowa wersja ma jej składki, a formę, stawkę, najem i rachunek z wersji obowiązującej w tym dniu', async (o) => {
    const przed = await wersje();
    const { data, error } = await zapisz(o);
    expect(error).toBeNull();
    expect(data).toMatchObject({ status: 'saved', wersja: { valid_from: '2026-04-01', zus_etap: 'preferencyjny' } });

    const po = await wersje();
    expect(po.map((w) => w.valid_from)).toEqual(['2026-02-01', '2026-04-01', '2026-06-01']);
    expect(po[1]).toMatchObject({
      ...STYCZEN,
      zus_etap: 'preferencyjny',
      zus_od: '2026-03-15',
      chorobowe: true,
      zus_inne_osoby: 'nie',
      zus_wylaczenie_ulg: 'tak',
      created_by: id[o],
    });
    expect([po[0], po[2]]).toEqual(przed);
  });

  it('dzień istniejącej wersji: zmieniają się w niej tylko składki', async () => {
    const [luty, czerwiec] = await wersje();
    expect((await zapisz('ksiegowa', { p_od: '2026-06-01', p_etap: 'maly_zus_plus', p_etap_od: null, p_chorobowe: false, p_wylaczenie_ulg: null })).error).toBeNull();
    expect(await wersje()).toEqual([
      luty,
      { ...czerwiec, zus_etap: 'maly_zus_plus', zus_inne_osoby: 'nie', updated_at: expect.any(String) },
    ]);
  });

  it('firma bez ustawień i dzień sprzed pierwszej wersji: odmowa z powodem, bez zapisu i śladu', async () => {
    const przed = await wersje();
    expect((await zapisz('ksiegowa', { p_od: '2026-01-31' })).data).toEqual({ status: 'refused', code: 'before_first', first_from: '2026-02-01' });
    expect(await wersje()).toEqual(przed);

    await admin.from('tax_profiles').delete().eq('tenant_id', FIRMA);
    expect((await zapisz('ksiegowa')).data).toEqual({ status: 'refused', code: 'no_settings' });
    expect(await wersje()).toEqual([]);
    expect(await slady()).toEqual([]);
  });

  // Właściciel i administrator zapisują całe ustawienia, nie tę część (akcja `zapiszProfilPodatkowyAction`).
  it.each(['czlonek', 'obca', 'zawieszona', 'wlasciciel', 'administrator'] as const)('%s: odmowa funkcji, nic się nie zmienia', async (o) => {
    const przed = await wersje();
    expect((await zapisz(o)).error).toMatchObject({ code: '42501', message: 'insufficient_role' });
    expect(await wersje()).toEqual(przed);
    expect(await slady()).toEqual([]);
  });

  it('niezalogowany nie wywoła funkcji', async () => {
    const anon = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false }, global: { headers: { 'x-active-org': FIRMA } } });
    expect((await anon.rpc('skladki_zus_zapisz', SKLADKI)).error?.code).toBe('42501');
  });

  it('zwykły zapis do tabeli jest dla księgowej dalej zamknięty', async () => {
    const przed = await wersje();
    const dodanie = await klient.ksiegowa.from('tax_profiles').insert({ ...WERSJE[0], valid_from: '2026-08-01' });
    expect(dodanie.error?.code).toBe('42501');
    const zmiana = await klient.ksiegowa.from('tax_profiles').update({ zus_etap: 'etat_obok' }).eq('tenant_id', FIRMA).select('id');
    expect(zmiana.data ?? []).toEqual([]);
    expect(await wersje()).toEqual(przed);
  });

  it('odpowiedzi muszą pasować do etapu, a wartości przechodzą więzy tabeli', async () => {
    const przed = await wersje();
    for (const zmiana of [
      { p_od: null },
      { p_chorobowe: null },
      { p_inne_osoby: null },
      { p_wylaczenie_ulg: null },
      { p_etap: 'pelny' },
    ]) {
      expect((await zapisz('ksiegowa', zmiana)).error, JSON.stringify(zmiana)).toMatchObject({ code: '22023', message: 'invalid_value' });
    }
    for (const zmiana of [{ p_etap_od: null }, { p_inne_osoby: 'moze' }, { p_wylaczenie_ulg: 'moze' }, { p_etap: 'maly_zus', p_wylaczenie_ulg: null }]) {
      expect((await zapisz('ksiegowa', zmiana)).error?.code, JSON.stringify(zmiana)).toBe('23514');
    }
    expect(await wersje()).toEqual(przed);
    expect(await slady()).toEqual([]);
  });

  it('zapis ma jeden ślad z osobą, rolą i poprzednimi wartościami składek', async () => {
    const { data } = await zapisz('biuro', { p_od: '2026-07-01' });
    expect(await slady()).toEqual([
      {
        user_id: id.biuro,
        action: 'tax_profile.saved',
        entity_id: (data as { wersja: { id: string } }).wersja.id,
        metadata: {
          role: 'accountant',
          zakres: 'skladki_zus',
          validFrom: '2026-07-01',
          // Poprzednie wartości: wersja, która obowiązywała 1 lipca przed zapisem.
          przed: { validFrom: '2026-06-01', zusEtap: 'pelny', zusOd: null, chorobowe: false, inneOsoby: 'nie_wiem', wylaczenieUlg: null, wyzszaPodstawa: null, najnizszaPensja: null, inneTytuly: null, miesiacWieku: null },
          po: { validFrom: '2026-07-01', zusEtap: 'preferencyjny', zusOd: '2026-03-15', chorobowe: true, inneOsoby: 'nie', wylaczenieUlg: 'tak', wyzszaPodstawa: null, najnizszaPensja: null, inneTytuly: null, miesiacWieku: null },
        },
      },
    ]);
  });

  it('dwa kliknięcia naraz: jedna wersja i jeden ślad', async () => {
    const wyniki = await Promise.all([zapisz('ksiegowa'), zapisz('ksiegowa'), zapisz('ksiegowa')]);
    expect(wyniki.map((w) => w.error)).toEqual([null, null, null]);
    expect(wyniki.map((w) => (w.data as { status: string }).status).sort()).toEqual(['exists', 'exists', 'saved']);
    expect((await wersje()).filter((w) => w.valid_from === '2026-04-01')).toHaveLength(1);
    expect(await slady()).toHaveLength(1);
  });
});
