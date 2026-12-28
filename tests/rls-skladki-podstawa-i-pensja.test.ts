import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-111 na prawdziwej bazie (00272): odpowiedzi o podstawę składek wyższą niż najniższa i o najniższą pensję na etacie.
 * Prawa, odmowy i ślad funkcji księgowej z poprzednich pytań sprawdza dalej tests/rls-skladki-zus-ksiegowa.test.ts,
 * który woła ją sześcioma parametrami, czyli tak jak wydanie sprzed 00272.
 * Na końcu Z-150 (00294): inne tytuły do ubezpieczeń i miesiąc ukończenia 55 albo 60 lat, a z 00297 „nie”
 * na szersze pytanie, ze zwolnieniem ze składki na Fundusz Pracy.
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
const PASS = 'RlsSkladkiPodstawa2026Aa!';
const ROLE = { wlasciciel: 'owner', administrator: 'admin', ksiegowa: 'accountant', czlonek: 'member', obca: 'accountant', obcyWlasciciel: 'owner' } as const;
type Osoba = keyof typeof ROLE;
const OSOBY = Object.keys(ROLE) as Osoba[];
const zInnejFirmy = (o: Osoba) => o === 'obca' || o === 'obcyWlasciciel';

const id = {} as Record<Osoba, string>;
const klient = {} as Record<Osoba, SupabaseClient>;

const RYCZALT = { tenant_id: FIRMA, forma: 'ryczalt', stawka_domyslna: 850, zus_inne_osoby: 'nie' };
/** Wiersz sprzed 00272: bez nowych odpowiedzi. */
const STARY = { ...RYCZALT, valid_from: '2026-02-01', zus_etap: 'etat_obok' };
const Z_ODPOWIEDZIA = { ...RYCZALT, valid_from: '2026-06-01', zus_etap: 'etat_obok', zus_najnizsza_pensja: 'nie' };

/** Wywołanie poprzedniego wydania: sześć parametrów z 00255. */
const DAWNE = { p_od: '2026-06-01', p_etap: 'etat_obok', p_etap_od: null, p_chorobowe: false, p_inne_osoby: 'nie', p_wylaczenie_ulg: null };
const PENSJA = { ...DAWNE, p_wyzsza_podstawa: null, p_najnizsza_pensja: 'tak' };
const PODSTAWA = { ...DAWNE, p_etap: 'pelny', p_wyzsza_podstawa: 'tak', p_najnizsza_pensja: null };
const zapisz = (o: Osoba, parametry: Record<string, unknown>) => klient[o].rpc('skladki_zus_zapisz', parametry);

async function wersje(): Promise<Record<string, unknown>[]> {
  const { data, error } = await admin.from('tax_profiles').select('*').eq('tenant_id', FIRMA).order('valid_from');
  if (error) throw error;
  return data;
}
/** [od, etap, podstawa, pensja] każdej wersji. */
const odpowiedzi = async () => (await wersje()).map((w) => [w.valid_from, w.zus_etap, w.zus_wyzsza_podstawa, w.zus_najnizsza_pensja]);
/** Dziennika nie wolno czyścić (00008), więc liczą się tylko ślady po rozpoczęciu przypadku. */
let dawneSlady = 0;
async function wszystkieSlady() {
  const { data, error } = await admin.from('audit_logs').select('metadata').eq('tenant_id', FIRMA).order('created_at');
  if (error) throw error;
  return data;
}
const slady = async () => (await wszystkieSlady()).slice(dawneSlady);

describe.skipIf(!hasDatabase)('Z-111: odpowiedzi o podstawie składek i o pensji na etacie', () => {
  beforeAll(async () => {
    const email = (o: Osoba) => `rls-z111-${o.toLowerCase()}-${FIRMA.slice(0, 8)}@ksef-saas.test`;
    for (const o of OSOBY) {
      const konto = await admin.auth.admin.createUser({ email: email(o), password: PASS, email_confirm: true });
      if (konto.error || !konto.data.user) throw konto.error ?? new Error('createUser');
      id[o] = konto.data.user.id;
    }
    const zapisy = [
      await admin.from('tenants').insert([{ id: FIRMA, nip: '9480001112', name: 'Firma Z-111' }, { id: INNA, nip: '9480001113', name: 'Inna firma Z-111' }]),
      await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' }),
      await admin.from('memberships').insert(
        OSOBY.map((o) => ({ organization_id: zInnejFirmy(o) ? INNA : FIRMA, user_id: id[o], role: ROLE[o], status: 'active' })),
      ),
    ];
    for (const { error } of zapisy) if (error) throw error;
    // Każda osoba, także z innej firmy, podaje w nagłówku firmę FIRMA.
    for (const o of OSOBY) {
      klient[o] = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false }, global: { headers: { 'x-active-org': FIRMA } } });
      const { error } = await klient[o].auth.signInWithPassword({ email: email(o), password: PASS });
      if (error) throw error;
    }
  });

  beforeEach(async () => {
    await admin.from('tax_profiles').delete().eq('tenant_id', FIRMA);
    for (const wiersz of [STARY, Z_ODPOWIEDZIA]) {
      const { error } = await admin.from('tax_profiles').insert(wiersz);
      if (error) throw error;
    }
    dawneSlady = (await wszystkieSlady()).length;
  });

  afterAll(async () => {
    for (const firma of [FIRMA, INNA]) {
      await admin.from('tax_profiles').delete().eq('tenant_id', firma);
      await admin.from('memberships').delete().eq('organization_id', firma);
      await admin.from('tenants').delete().eq('id', firma);
    }
    for (const o of OSOBY) await admin.auth.admin.deleteUser(id[o]);
  });

  it('wiersz bez nowych odpowiedzi zostaje bez nich', async () => {
    expect(await odpowiedzi()).toEqual([
      ['2026-02-01', 'etat_obok', null, null],
      ['2026-06-01', 'etat_obok', null, 'nie'],
    ]);
  });

  it.each(['wlasciciel', 'administrator'] as const)('%s zapisuje obie odpowiedzi zwykłą drogą', async (o) => {
    const { error } = await klient[o].from('tax_profiles').upsert(
      [
        { ...Z_ODPOWIEDZIA, zus_najnizsza_pensja: 'nie_wiem', zus_wyzsza_podstawa: null },
        { ...RYCZALT, valid_from: '2026-09-01', zus_etap: 'pelny', zus_najnizsza_pensja: null, zus_wyzsza_podstawa: 'nie' },
      ],
      { onConflict: 'tenant_id,valid_from' },
    );
    expect(error).toBeNull();
    expect((await odpowiedzi()).slice(1)).toEqual([
      ['2026-06-01', 'etat_obok', null, 'nie_wiem'],
      ['2026-09-01', 'pelny', 'nie', null],
    ]);
  });

  it('zapis właściciela bez nowych pól zostawia odpowiedź księgowej w tej samej wersji', async () => {
    expect((await zapisz('ksiegowa', PENSJA)).error).toBeNull();
    const { zus_najnizsza_pensja: _bez, ...bezOdpowiedzi } = Z_ODPOWIEDZIA;
    const { error } = await klient.wlasciciel.from('tax_profiles').upsert({ ...bezOdpowiedzi, stawka_domyslna: 1200 }, { onConflict: 'tenant_id,valid_from' });
    expect(error).toBeNull();
    expect((await wersje())[1]).toMatchObject({ stawka_domyslna: 1200, zus_najnizsza_pensja: 'tak' });
  });

  it('księgowa zapisuje obie odpowiedzi przez funkcję, ze śladem poprzednich i nowych', async () => {
    expect((await zapisz('ksiegowa', PENSJA)).data).toMatchObject({ status: 'saved', wersja: { zus_najnizsza_pensja: 'tak', zus_wyzsza_podstawa: null } });
    expect((await zapisz('ksiegowa', PENSJA)).data).toMatchObject({ status: 'exists' });
    expect((await zapisz('ksiegowa', { ...PODSTAWA, p_od: '2026-09-01' })).data).toMatchObject({ status: 'saved', wersja: { ...RYCZALT, zus_wyzsza_podstawa: 'tak' } });
    expect((await odpowiedzi()).slice(1)).toEqual([
      ['2026-06-01', 'etat_obok', null, 'tak'],
      ['2026-09-01', 'pelny', 'tak', null],
    ]);
    expect((await slady()).map(({ metadata: m }) => [m.przed.najnizszaPensja, m.po.najnizszaPensja, m.przed.wyzszaPodstawa, m.po.wyzszaPodstawa])).toEqual([
      ['nie', 'tak', null, null],
      ['tak', null, null, 'tak'],
    ]);
  });

  it.each(['czlonek', 'obca', 'obcyWlasciciel'] as const)('%s nie odpowie ani funkcją, ani zwykłym zapisem', async (o) => {
    const przed = await wersje();
    expect((await zapisz(o, PENSJA)).error).toMatchObject({ code: '42501', message: 'insufficient_role' });
    const zmiana = await klient[o].from('tax_profiles').update({ zus_najnizsza_pensja: 'tak', zus_wyzsza_podstawa: 'tak' }).eq('tenant_id', FIRMA).select('id');
    expect(zmiana.data ?? []).toEqual([]);
    expect((await klient[o].from('tax_profiles').insert({ ...STARY, valid_from: '2026-10-01' })).error?.code).toBe('42501');
    if (zInnejFirmy(o)) expect((await klient[o].from('tax_profiles').select('zus_najnizsza_pensja').eq('tenant_id', FIRMA)).data).toEqual([]);
    expect(await wersje()).toEqual(przed);
    expect(await slady()).toEqual([]);
  });

  it('odpowiedź musi pasować do etapu i formy, a wartość przechodzi więzy tabeli', async () => {
    const przed = await wersje();
    for (const parametry of [
      { ...PENSJA, p_najnizsza_pensja: null },
      { ...PENSJA, p_wyzsza_podstawa: 'nie' },
      { ...PODSTAWA, p_wyzsza_podstawa: null },
      { ...PODSTAWA, p_najnizsza_pensja: 'nie' },
      { ...PENSJA, p_etap: 'maly_zus_plus' },
    ]) {
      expect((await zapisz('ksiegowa', parametry)).error, JSON.stringify(parametry)).toMatchObject({ code: '22023', message: 'invalid_value' });
    }
    expect((await zapisz('ksiegowa', { ...PENSJA, p_najnizsza_pensja: 'moze' })).error?.code).toBe('23514');
    expect((await zapisz('ksiegowa', { ...PODSTAWA, p_wyzsza_podstawa: 'moze' })).error?.code).toBe('23514');
    expect(await wersje()).toEqual(przed);

    // Przy skali pytania o pensję nie ma: zwolnienie dotyczy tylko ryczałtu.
    await admin.from('tax_profiles').delete().eq('tenant_id', FIRMA);
    await admin.from('tax_profiles').insert({ ...STARY, forma: 'skala', stawka_domyslna: null });
    expect((await zapisz('ksiegowa', PENSJA)).error).toMatchObject({ code: '22023' });
    expect((await zapisz('ksiegowa', { ...PENSJA, p_najnizsza_pensja: null })).error).toBeNull();
  });

  it('wywołanie z poprzedniego wydania działa: odpowiedź zostaje tylko w tej samej wersji i przy tym samym etapie', async () => {
    expect((await zapisz('ksiegowa', DAWNE)).data).toMatchObject({ status: 'exists' });
    expect((await zapisz('ksiegowa', { ...DAWNE, p_inne_osoby: 'tak' })).data).toMatchObject({ status: 'saved' });
    expect((await odpowiedzi())[1]).toEqual(['2026-06-01', 'etat_obok', null, 'nie']);

    // Nowy rok ma inną płacę minimalną, więc „nie” z 2026 r. na niego nie przechodzi.
    expect((await zapisz('ksiegowa', { ...DAWNE, p_od: '2027-01-01' })).error).toBeNull();
    expect((await odpowiedzi())[2]).toEqual(['2027-01-01', 'etat_obok', null, null]);

    expect((await zapisz('ksiegowa', { ...DAWNE, p_etap: 'pelny' })).error).toBeNull();
    expect((await odpowiedzi())[1]).toEqual(['2026-06-01', 'pelny', null, null]);
  });

  describe('Z-150: inne tytuły i miesiąc wieku', () => {
    const PELNE = { ...DAWNE, p_etap: 'pelny', p_wyzsza_podstawa: 'nie', p_najnizsza_pensja: null, p_inne_tytuly: 'nie', p_miesiac_wieku: '2026-10' };
    /** To samo z poprzedniego wydania: osiem parametrów z 00272. */
    const { p_inne_tytuly: _tytuly, p_miesiac_wieku: _wiek, ...POPRZEDNIE } = PELNE;
    const noweOdpowiedzi = async () => (await wersje()).map((w) => [w.valid_from, w.zus_etap, w.zus_inne_tytuly, w.zus_miesiac_wieku]);
    const WIERSZ = { ...RYCZALT, valid_from: '2026-09-01', zus_etap: 'pelny', zus_wyzsza_podstawa: 'nie', zus_inne_tytuly: 'tak', zus_miesiac_wieku: 'nie_wiem' };

    it.each(['wlasciciel', 'administrator'] as const)('%s zapisuje obie odpowiedzi zwykłą drogą, a dawne wiersze zostają bez nich', async (o) => {
      expect((await klient[o].from('tax_profiles').upsert(WIERSZ, { onConflict: 'tenant_id,valid_from' })).error).toBeNull();
      expect(await noweOdpowiedzi()).toEqual([
        ['2026-02-01', 'etat_obok', null, null],
        ['2026-06-01', 'etat_obok', null, null],
        ['2026-09-01', 'pelny', 'tak', 'nie_wiem'],
      ]);
    });

    it('księgowa zapisuje je funkcją, ze śladem, a drugie kliknięcie nic nie dodaje', async () => {
      expect((await zapisz('ksiegowa', PELNE)).data).toMatchObject({ status: 'saved', wersja: { ...RYCZALT, zus_inne_tytuly: 'nie', zus_miesiac_wieku: '2026-10' } });
      expect((await zapisz('ksiegowa', PELNE)).data).toMatchObject({ status: 'exists' });
      expect((await zapisz('ksiegowa', { ...PELNE, p_inne_tytuly: 'tak' })).data).toMatchObject({ status: 'saved' });
      expect((await slady()).map(({ metadata: m }) => [m.przed.inneTytuly, m.po.inneTytuly, m.przed.miesiacWieku, m.po.miesiacWieku])).toEqual([
        [null, 'nie', null, '2026-10'],
        ['nie', 'tak', '2026-10', '2026-10'],
      ]);
    });

    it('00297: nowa wartość na „nie” wchodzi obiema drogami, dawne „nie” dalej przechodzi, a nieznana wartość nie', async () => {
      const NOWE_NIE = 'bez_tytulow_i_zwolnien';
      expect((await zapisz('ksiegowa', PELNE)).data).toMatchObject({ status: 'saved', wersja: { zus_inne_tytuly: 'nie' } });
      expect((await zapisz('ksiegowa', { ...PELNE, p_inne_tytuly: NOWE_NIE })).data).toMatchObject({ status: 'saved', wersja: { zus_inne_tytuly: NOWE_NIE } });
      const upsert = (zus_inne_tytuly: string) => klient.wlasciciel.from('tax_profiles').upsert({ ...WIERSZ, zus_inne_tytuly }, { onConflict: 'tenant_id,valid_from' });
      for (const wartosc of ['nie', 'tak', 'nie_wiem', NOWE_NIE]) expect((await upsert(wartosc)).error, wartosc).toBeNull();
      for (const zla of ['nie_v2', 'bez_tytulow', '']) expect((await upsert(zla)).error?.code, zla).toBe('23514');
      expect((await noweOdpowiedzi()).map((w) => w[2])).toEqual([null, NOWE_NIE, NOWE_NIE]);
    });

    it.each(['czlonek', 'obca', 'obcyWlasciciel'] as const)('%s nie odpowie ani funkcją, ani zwykłym zapisem', async (o) => {
      const przed = await wersje();
      expect((await zapisz(o, PELNE)).error).toMatchObject({ code: '42501', message: 'insufficient_role' });
      expect((await klient[o].from('tax_profiles').update({ zus_inne_tytuly: 'nie', zus_miesiac_wieku: '2026-10' }).eq('tenant_id', FIRMA).select('id')).data ?? []).toEqual([]);
      expect((await klient[o].from('tax_profiles').insert(WIERSZ)).error?.code).toBe('42501');
      expect(await wersje()).toEqual(przed);
    });

    it('odpowiedź pasuje do etapu, a rok urodzenia i zły miesiąc zatrzymują więzy tabeli', async () => {
      const przed = await wersje();
      const preferencyjne = { ...PELNE, p_etap: 'preferencyjny', p_etap_od: '2026-01-01', p_wylaczenie_ulg: 'nie' };
      for (const parametry of [
        { ...PELNE, p_inne_tytuly: null },
        { ...PELNE, p_miesiac_wieku: null },
        preferencyjne,
        { ...preferencyjne, p_miesiac_wieku: null, p_inne_tytuly: null },
        { ...PENSJA, p_inne_tytuly: 'nie', p_miesiac_wieku: null },
        { ...PENSJA, p_inne_tytuly: null, p_miesiac_wieku: '2026-10' },
      ]) {
        expect((await zapisz('ksiegowa', parametry)).error, JSON.stringify(parametry)).toMatchObject({ code: '22023', message: 'invalid_value' });
      }
      expect((await zapisz('ksiegowa', { ...PELNE, p_inne_tytuly: 'moze' })).error?.code).toBe('23514');
      for (const p_miesiac_wieku of ['1985-03', '2001-05', '2026-13', '10.2026', '']) expect((await zapisz('ksiegowa', { ...PELNE, p_miesiac_wieku })).error?.code, p_miesiac_wieku).toBe('23514');
      expect(await wersje()).toEqual(przed);
      expect((await zapisz('ksiegowa', { ...preferencyjne, p_miesiac_wieku: null })).error).toBeNull();
    });

    it('wywołanie z poprzedniego wydania działa i niczego nie kasuje w tej samej wersji; nowa wersja jest bez odpowiedzi', async () => {
      expect((await zapisz('ksiegowa', PELNE)).error).toBeNull();
      expect((await zapisz('ksiegowa', POPRZEDNIE)).data).toMatchObject({ status: 'exists' });
      expect((await zapisz('ksiegowa', { ...POPRZEDNIE, p_chorobowe: true })).data).toMatchObject({ status: 'saved' });
      const { zus_inne_tytuly: _bez, zus_miesiac_wieku: _tez, ...wierszPoprzedniego } = { ...WIERSZ, valid_from: '2026-06-01' };
      expect((await klient.wlasciciel.from('tax_profiles').upsert(wierszPoprzedniego, { onConflict: 'tenant_id,valid_from' })).error).toBeNull();
      expect((await noweOdpowiedzi())[1]).toEqual(['2026-06-01', 'pelny', 'nie', '2026-10']);

      expect((await zapisz('ksiegowa', { ...POPRZEDNIE, p_od: '2026-09-01' })).error).toBeNull();
      expect((await noweOdpowiedzi())[2]).toEqual(['2026-09-01', 'pelny', null, null]);
    });
  });
});
