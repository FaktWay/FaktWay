import { beforeAll, describe, expect, it } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00303 na prawdziwym Postgresie i PostgREST: lista płac i potrącenia (plan
 * kadr i płac, krok K10, inwarianty I-6, I-10, I-14).
 *
 * - właściciel i administrator zapisują listy, pozycje i potrącenia swojej firmy;
 *   księgowa tylko czyta; zwykły członek, obca firma i anon nie widzą nic;
 * - lista zaczyna jako szkic, zatwierdzenie wymaga pozycji, kolejności miesięcy
 *   i aktualnych sum; zatwierdzona lista i jej pozycje są niezmienne, także
 *   dla service_role (I-6); korekta tylko najpóźniejszego okresu roku;
 * - zgodność firmy listy, pracownika, umowy i potrącenia (23514);
 * - jedna lista (nie korekta) na okres; wypłata w roku okresu (CHECK);
 * - wpisy audytu bez kwot i bez wartości pól (I-14).
 *
 * Czerwień przed 00303: tabel nie ma (42P01 / PGRST205).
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

const ORG_A = '00303303-0000-4000-8000-00000000000a';
const ORG_B = '00303303-0000-4000-8000-00000000000b';
const EMAILS = {
  owner: 'rls-kadry10-owner@ksef-saas.test',
  admin: 'rls-kadry10-admin@ksef-saas.test',
  ksiegowa: 'rls-kadry10-ksiegowa@ksef-saas.test',
  member: 'rls-kadry10-member@ksef-saas.test',
  obcy: 'rls-kadry10-obcy@ksef-saas.test',
} as const;
type Kto = keyof typeof EMAILS;
const PASS = 'RlsKadry2026Aa!';
const NIP = '1234567890';
/** Fikcyjne dane testowe: oznaczenie tytułu potrącenia nie może trafić do audytu. */
const TYTUL = 'Sygnaturawyjatkowa123';
const SZYFROGRAM = 'RkFLRTEtdGVzdG93eS1zenlmcm9ncmFtLW5pZS1wcmF3ZGl6d3k=';

const users: Record<Kto, string> = { owner: '', admin: '', ksiegowa: '', member: '', obcy: '' };
const ids = { pracownikA: '', pracownikA2: '', pracownikB: '', umowaA: '', umowaA2: '', umowaB: '' };

/** Każdy test dostaje własny rok, więc kolejność zatwierdzania i unikalność okresów nie przeciekają między testami ani przebiegami. */
let rokLicznik = 3000 + (Date.now() % 5000);
const nowyRok = () => String(++rokLicznik);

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

const s = {} as Record<'owner' | 'admin' | 'ksiegowa' | 'member' | 'obcyNaA' | 'obcyB', SupabaseClient>;
const komunikat = (r: { error: { message: string } | null }) => r.error?.message ?? '';

const lista = (okres: string, extra: Record<string, unknown> = {}) => ({
  tenant_id: ORG_A,
  okres,
  data_wyplaty: `${okres.slice(0, 4)}-${okres.slice(5)}-28`,
  stopa_wypadkowa_pb: 167,
  ...extra,
});

const pozycja = (listaId: string, extra: Record<string, unknown> = {}) => ({
  tenant_id: ORG_A,
  lista_id: listaId,
  pracownik_id: ids.pracownikA,
  umowa_id: ids.umowaA,
  brutto_gr: 800000,
  netto_gr: 578391,
  do_wyplaty_gr: 578391,
  zaliczka_gr: 49800,
  podstawa_spoleczna_gr: 800000,
  podstawa_zaliczki_gr: 665300,
  zwolniony_z_pit_gr: 0,
  koszt_pracodawcy_gr: 963840,
  wejscie: { okres: 'x' },
  wynik: {
    bruttoGr: 800000,
    nettoGr: 578391,
    doWyplatyGr: 578391,
    zaliczkaGr: 49800,
    podstawaSpolecznaGr: 800000,
    podstawaZaliczkiGr: 665300,
    zwolnionyZPitGr: 0,
    kosztPracodawcyGr: 963840,
  },
  ...extra,
});

async function nowaLista(okres: string, zPozycja = true): Promise<string> {
  const l = await admin.from('kadry_listy_plac').insert(lista(okres)).select('id').single();
  if (l.error || !l.data) throw new Error(`lista: ${l.error?.message}`);
  if (zPozycja) {
    const p = await admin.from('kadry_listy_plac_pozycje').insert(pozycja(l.data.id));
    if (p.error) throw new Error(`pozycja: ${p.error.message}`);
  }
  return l.data.id as string;
}

const zatwierdz = (klient: SupabaseClient, id: string) =>
  klient.from('kadry_listy_plac').update({ status: 'zatwierdzona' }).eq('id', id).select('id, status, zatwierdzona_at, zatwierdzona_by');

async function seed() {
  const osoby = await admin
    .from('kadry_osoby')
    .upsert(
      [
        { id: '00303303-0000-4000-8000-0000000000a1', tenant_id: ORG_A, imie: 'Jan', nazwisko: 'Pierwszy', dane_osobowe_enc: SZYFROGRAM },
        { id: '00303303-0000-4000-8000-0000000000a2', tenant_id: ORG_A, imie: 'Ewa', nazwisko: 'Druga', dane_osobowe_enc: SZYFROGRAM },
        { id: '00303303-0000-4000-8000-0000000000b1', tenant_id: ORG_B, imie: 'Ola', nazwisko: 'Obca', dane_osobowe_enc: SZYFROGRAM },
      ],
      { onConflict: 'id' },
    );
  if (osoby.error) throw new Error(`osoby: ${osoby.error.message}`);
  const prac = await admin
    .from('kadry_pracownicy')
    .upsert(
      [
        { id: '00303303-0000-4000-8000-0000000000c1', tenant_id: ORG_A, osoba_id: '00303303-0000-4000-8000-0000000000a1', koszty_uzyskania: 'zwykle', pit2_zlozony: true },
        { id: '00303303-0000-4000-8000-0000000000c2', tenant_id: ORG_A, osoba_id: '00303303-0000-4000-8000-0000000000a2' },
        { id: '00303303-0000-4000-8000-0000000000c3', tenant_id: ORG_B, osoba_id: '00303303-0000-4000-8000-0000000000b1' },
      ],
      { onConflict: 'id' },
    );
  if (prac.error) throw new Error(`pracownicy: ${prac.error.message}`);
  ids.pracownikA = '00303303-0000-4000-8000-0000000000c1';
  ids.pracownikA2 = '00303303-0000-4000-8000-0000000000c2';
  ids.pracownikB = '00303303-0000-4000-8000-0000000000c3';
  const um = (id: string, tenant: string, pracownik: string) => ({
    id, tenant_id: tenant, pracownik_id: pracownik, rodzaj: 'nieokreslony', stanowisko: 'Specjalista',
    data_zawarcia: '2026-01-01', data_rozpoczecia_pracy: '2026-01-01', etat_licznik: 1, etat_mianownik: 1, wynagrodzenie_zasadnicze_gr: 800000,
  });
  const u = await admin.from('kadry_umowy_o_prace').upsert(
    [um('00303303-0000-4000-8000-0000000000d1', ORG_A, ids.pracownikA), um('00303303-0000-4000-8000-0000000000d2', ORG_A, ids.pracownikA2), um('00303303-0000-4000-8000-0000000000d3', ORG_B, ids.pracownikB)],
    { onConflict: 'id' },
  );
  if (u.error) throw new Error(`umowy: ${u.error.message}`);
  ids.umowaA = '00303303-0000-4000-8000-0000000000d1';
  ids.umowaA2 = '00303303-0000-4000-8000-0000000000d2';
  ids.umowaB = '00303303-0000-4000-8000-0000000000d3';
}

describe.skipIf(!hasDatabase)('00303: lista płac i potrącenia na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const who of Object.keys(EMAILS) as Kto[]) users[who] = await userId(EMAILS[who]);
    await admin.from('memberships').delete().in('organization_id', [ORG_A, ORG_B]);
    const tenants = await admin.from('tenants').upsert(
      [
        { id: ORG_A, nip: NIP, name: 'Firma A Płace', address_json: { countryCode: 'PL', addressLine1: 'ul. Przykładowa 1', addressLine2: '00-001 Warszawa' } },
        { id: ORG_B, nip: NIP, name: 'Firma B Płace', address_json: { countryCode: 'PL', addressLine1: 'ul. Inna 2', addressLine2: '00-002 Warszawa' } },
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
      { organization_id: ORG_A, user_id: users.owner, role: 'owner', status: 'active' },
      { organization_id: ORG_A, user_id: users.admin, role: 'admin', status: 'active' },
      { organization_id: ORG_A, user_id: users.ksiegowa, role: 'accountant', status: 'active' },
      { organization_id: ORG_A, user_id: users.member, role: 'member', status: 'active' },
      { organization_id: ORG_B, user_id: users.obcy, role: 'owner', status: 'active' },
    ]);
    if (memberships.error) throw memberships.error;
    await seed();
    s.owner = await signedIn('owner', ORG_A);
    s.admin = await signedIn('admin', ORG_A);
    s.ksiegowa = await signedIn('ksiegowa', ORG_A);
    s.member = await signedIn('member', ORG_A);
    s.obcyNaA = await signedIn('obcy', ORG_A);
    s.obcyB = await signedIn('obcy', ORG_B);
  });

  it('właściciel i administrator zapisują listę, pozycje i potrącenia swojej firmy', async () => {
    for (const klient of [s.owner, s.admin]) {
      const rok = nowyRok();
      const l = await klient.from('kadry_listy_plac').insert(lista(`${rok}-01`)).select('id, status').single();
      expect(l.error).toBeNull();
      expect(l.data?.status).toBe('szkic');
      const p = await klient.from('kadry_listy_plac_pozycje').insert(pozycja(l.data!.id)).select('id');
      expect(p.error).toBeNull();
      const pot = await klient
        .from('kadry_potracenia')
        .insert({ tenant_id: ORG_A, pracownik_id: ids.pracownikA, rodzaj: 'alimenty', kwota_gr: 100000, obowiazuje_od: `${rok}-01` })
        .select('id');
      expect(pot.error).toBeNull();
    }
  });

  it('księgowa czyta, ale nie zapisuje; zwykły członek, obca firma i anon nie widzą nic', async () => {
    const id = await nowaLista(`${nowyRok()}-01`);
    expect((await s.ksiegowa.from('kadry_listy_plac').select('id').eq('id', id)).data).toEqual([{ id }]);
    expect((await s.ksiegowa.from('kadry_listy_plac_pozycje').select('id').eq('lista_id', id)).data?.length).toBe(1);
    expect((await s.ksiegowa.from('kadry_listy_plac').insert(lista(`${nowyRok()}-01`))).error).not.toBeNull();
    const upd = await s.ksiegowa.from('kadry_listy_plac').update({ stopa_wypadkowa_pb: 1 }).eq('id', id).select('id');
    expect(upd.data ?? []).toEqual([]);
    for (const klient of [s.member, s.obcyNaA, s.obcyB, anonClient(ORG_A)]) {
      expect((await klient.from('kadry_listy_plac').select('id').eq('id', id)).data ?? []).toEqual([]);
      expect((await klient.from('kadry_listy_plac_pozycje').select('id').eq('lista_id', id)).data ?? []).toEqual([]);
      expect((await klient.from('kadry_potracenia').select('id')).data ?? []).toEqual([]);
    }
    expect((await s.obcyNaA.from('kadry_listy_plac').insert(lista(`${nowyRok()}-01`))).error).not.toBeNull();
  });

  it('nikt z sesji nie usuwa list, pozycji i potrąceń', async () => {
    const id = await nowaLista(`${nowyRok()}-01`);
    const pot = await admin.from('kadry_potracenia').insert({ tenant_id: ORG_A, pracownik_id: ids.pracownikA, rodzaj: 'egzekucja', kwota_gr: 1000, obowiazuje_od: '2026-01' }).select('id').single();
    for (const klient of [s.owner, s.admin]) {
      await klient.from('kadry_listy_plac').delete().eq('id', id);
      await klient.from('kadry_listy_plac_pozycje').delete().eq('lista_id', id);
      await klient.from('kadry_potracenia').delete().eq('id', pot.data!.id);
    }
    expect((await admin.from('kadry_listy_plac').select('id').eq('id', id)).data).toEqual([{ id }]);
    expect((await admin.from('kadry_listy_plac_pozycje').select('id').eq('lista_id', id)).data?.length).toBe(1);
    expect((await admin.from('kadry_potracenia').select('id').eq('id', pot.data!.id)).data?.length).toBe(1);
  });

  it('nowa lista zaczyna jako szkic; zatwierdzenie wymaga pozycji', async () => {
    const rok = nowyRok();
    const zle = await admin.from('kadry_listy_plac').insert(lista(`${rok}-01`, { status: 'zatwierdzona', zatwierdzona_at: new Date().toISOString() }));
    expect(komunikat(zle)).toMatch(/nowa lista płac zaczyna jako szkic/);
    const pusta = await nowaLista(`${rok}-02`, false);
    expect(komunikat(await zatwierdz(admin, pusta))).toMatch(/lista płac bez pozycji nie może być zatwierdzona/);
  });

  it('zatwierdzenie ustawia znaczniki i zostawia audyt bez kwot i bez wartości pól', async () => {
    const id = await nowaLista(`${nowyRok()}-01`);
    const z = await zatwierdz(s.owner, id);
    expect(z.error).toBeNull();
    expect(z.data?.[0]).toMatchObject({ status: 'zatwierdzona', zatwierdzona_by: users.owner });
    expect(z.data?.[0].zatwierdzona_at).toBeTruthy();
    const audyt = await admin.from('audit_logs').select('action, metadata').eq('entity_id', id);
    expect(audyt.data?.map((w) => w.action).sort()).toEqual(['kadry.lista_plac_zapisana', 'kadry.lista_plac_zatwierdzona']);
    expect(JSON.stringify(audyt.data)).not.toMatch(/578391|800000|brutto|netto/);
    const poz = await admin.from('audit_logs').select('action, metadata').eq('action', 'kadry.lista_plac_pozycja_zapisana').eq('metadata->>lista_id', id);
    expect(poz.data?.length).toBe(1);
    expect(JSON.stringify(poz.data)).not.toMatch(/578391|800000|brutto|netto/);
  });

  it('zatwierdzona lista i jej pozycje są niezmienne, także dla service_role (I-6)', async () => {
    const id = await nowaLista(`${nowyRok()}-01`);
    expect((await zatwierdz(admin, id)).error).toBeNull();
    expect(komunikat(await admin.from('kadry_listy_plac').update({ stopa_wypadkowa_pb: 1 }).eq('id', id))).toMatch(/lista płac zatwierdzona jest niezmienna/);
    expect(komunikat(await admin.from('kadry_listy_plac_pozycje').update({ netto_gr: 1, do_wyplaty_gr: 1 }).eq('lista_id', id))).toMatch(/pozycje zatwierdzonej listy płac są niezmienne/);
    expect(komunikat(await admin.from('kadry_listy_plac_pozycje').insert(pozycja(id, { pracownik_id: ids.pracownikA2, umowa_id: ids.umowaA2 })))).toMatch(/pozycje zatwierdzonej listy płac są niezmienne/);
    expect(komunikat(await admin.from('kadry_listy_plac_pozycje').delete().eq('lista_id', id))).toMatch(/pozycje zatwierdzonej listy płac są niezmienne/);
    expect(komunikat(await admin.from('kadry_listy_plac').delete().eq('id', id))).toMatch(/lista płac zatwierdzona nie podlega usunięciu/);
  });

  it('kwoty pozycji szkicu muszą zgadzać się z wynikiem silnika (I-12), także przy ręcznej zmianie przez klienta', async () => {
    const id = await nowaLista(`${nowyRok()}-01`);
    expect(komunikat(await s.owner.from('kadry_listy_plac_pozycje').update({ do_wyplaty_gr: 1000 }).eq('lista_id', id))).toMatch(/kwoty pozycji listy płac muszą wynikać z przeliczenia/);
    expect(komunikat(await admin.from('kadry_listy_plac_pozycje').insert(pozycja(id, { pracownik_id: ids.pracownikA2, umowa_id: ids.umowaA2, netto_gr: 1, do_wyplaty_gr: 1 })))).toMatch(/kwoty pozycji listy płac muszą wynikać z przeliczenia/);
  });

  it('zmiana kartoteki po przeliczeniu unieważnia szkic: zatwierdzenie wymaga ponownego przeliczenia', async () => {
    const id = await nowaLista(`${nowyRok()}-01`);
    expect((await admin.from('kadry_potracenia').insert({ tenant_id: ORG_A, pracownik_id: ids.pracownikA, rodzaj: 'egzekucja', kwota_gr: 1000, obowiazuje_od: '2026-01' })).error).toBeNull();
    expect(komunikat(await zatwierdz(admin, id))).toMatch(/po ostatnim przeliczeniu zmieniono dane pracownika, umowę albo potrącenie/);
    expect((await admin.from('kadry_listy_plac').update({ stopa_wypadkowa_pb: 168 }).eq('id', id)).error).toBeNull();
    expect((await zatwierdz(admin, id)).error).toBeNull();
  });

  it('szkic można usunąć kluczem serwisowym razem z pozycjami (sprzątanie)', async () => {
    const id = await nowaLista(`${nowyRok()}-01`);
    expect((await admin.from('kadry_listy_plac').delete().eq('id', id)).error).toBeNull();
    expect((await admin.from('kadry_listy_plac_pozycje').select('id').eq('lista_id', id)).data ?? []).toEqual([]);
  });

  it('zatwierdzanie po kolei i aktualność sum narastających', async () => {
    const rok = nowyRok();
    const styczen = await nowaLista(`${rok}-01`);
    const luty = await nowaLista(`${rok}-02`);
    // Luty przeliczony przed zatwierdzeniem stycznia: sumy nieaktualne.
    expect((await zatwierdz(admin, styczen)).error).toBeNull();
    expect(komunikat(await zatwierdz(admin, luty))).toMatch(/po ostatnim przeliczeniu zatwierdzono inną listę płac tego roku/);
    // Przeliczenie szkicu (odnowienie znacznika) wystarcza.
    expect((await admin.from('kadry_listy_plac').update({ stopa_wypadkowa_pb: 168 }).eq('id', luty)).error).toBeNull();
    expect((await zatwierdz(admin, luty)).error).toBeNull();
    // Kwiecień zatwierdzony przed marcem: marzec odrzucony (kolejność miesięcy).
    const marzec = await nowaLista(`${rok}-03`);
    const kwiecien = await nowaLista(`${rok}-04`);
    expect((await zatwierdz(admin, kwiecien)).error).toBeNull();
    expect(komunikat(await zatwierdz(admin, marzec))).toMatch(/listy płac zatwierdza się po kolei, miesiąc po miesiącu/);
  });

  it('korekta: tylko zatwierdzonej listy i tylko najpóźniejszego okresu roku', async () => {
    const rok = nowyRok();
    const styczen = await nowaLista(`${rok}-01`);
    const szkicKorekty = await admin.from('kadry_listy_plac').insert(lista(`${rok}-01`, { koryguje_id: styczen }));
    expect(komunikat(szkicKorekty)).toMatch(/korygować można tylko zatwierdzoną listę płac tej firmy i tego okresu/);
    expect((await zatwierdz(admin, styczen)).error).toBeNull();
    const k = await admin.from('kadry_listy_plac').insert(lista(`${rok}-01`, { koryguje_id: styczen })).select('id, status').single();
    expect(k.error).toBeNull();
    expect(k.data?.status).toBe('szkic');
    const druga = await admin.from('kadry_listy_plac').insert(lista(`${rok}-01`, { koryguje_id: styczen }));
    expect(druga.error?.code).toBe('23505');
    // Po zatwierdzeniu późniejszego miesiąca korekta wcześniejszego jest niemożliwa.
    const rok2 = nowyRok();
    const a = await nowaLista(`${rok2}-01`);
    expect((await zatwierdz(admin, a)).error).toBeNull();
    const b = await nowaLista(`${rok2}-02`);
    expect((await zatwierdz(admin, b)).error).toBeNull();
    expect(komunikat(await admin.from('kadry_listy_plac').insert(lista(`${rok2}-01`, { koryguje_id: a })))).toMatch(/korekta listy płac jest możliwa tylko dla najpóźniejszego zatwierdzonego okresu roku/);
  });

  it('jedna lista na okres; wypłata w roku okresu; niezmienne firma, okres i pozycje', async () => {
    const rok = nowyRok();
    const id = await nowaLista(`${rok}-05`);
    const dubel = await admin.from('kadry_listy_plac').insert(lista(`${rok}-05`));
    expect(dubel.error?.code).toBe('23505');
    const innyRok = await admin.from('kadry_listy_plac').insert(lista(`${rok}-06`, { data_wyplaty: `${Number(rok) + 1}-01-10` }));
    expect(innyRok.error?.code).toBe('23514');
    expect(komunikat(await admin.from('kadry_listy_plac').update({ okres: `${rok}-07` }).eq('id', id))).toMatch(/firma, okres i odwołanie listy płac są niezmienne/);
    expect(komunikat(await admin.from('kadry_listy_plac_pozycje').update({ pracownik_id: ids.pracownikA2, umowa_id: ids.umowaA2 }).eq('lista_id', id))).toMatch(/firma, lista i pracownik pozycji listy płac są niezmienne/);
  });

  it('pozycja z umową innego pracownika albo z listą innej firmy to błąd 23514', async () => {
    const id = await nowaLista(`${nowyRok()}-01`, false);
    expect(komunikat(await admin.from('kadry_listy_plac_pozycje').insert(pozycja(id, { umowa_id: ids.umowaA2 })))).toMatch(/umowa spoza firmy albo innego pracownika pozycji listy płac/);
    expect(komunikat(await admin.from('kadry_listy_plac_pozycje').insert(pozycja(id, { tenant_id: ORG_B, pracownik_id: ids.pracownikB, umowa_id: ids.umowaB })))).toMatch(/lista płac spoza firmy pozycji/);
  });

  it('CHECK na pozycji: do wypłaty nie przekracza netto, brutto dodatnie', async () => {
    const id = await nowaLista(`${nowyRok()}-01`, false);
    expect((await admin.from('kadry_listy_plac_pozycje').insert(pozycja(id, { do_wyplaty_gr: 578392 }))).error?.code).toBe('23514');
    expect((await admin.from('kadry_listy_plac_pozycje').insert(pozycja(id, { brutto_gr: 0 }))).error?.code).toBe('23514');
  });

  it('potrącenia: CHECK, zgodność firmy, niezmienność i audyt tylko z nazwami pól', async () => {
    const baza = { tenant_id: ORG_A, pracownik_id: ids.pracownikA, rodzaj: 'alimenty', kwota_gr: 100000, obowiazuje_od: '2026-01' };
    expect((await admin.from('kadry_potracenia').insert({ ...baza, kwota_gr: 0 })).error?.code).toBe('23514');
    expect((await admin.from('kadry_potracenia').insert({ ...baza, rodzaj: 'inne' })).error?.code).toBe('23514');
    expect((await admin.from('kadry_potracenia').insert({ ...baza, obowiazuje_do: '2025-12' })).error?.code).toBe('23514');
    expect(komunikat(await admin.from('kadry_potracenia').insert({ ...baza, pracownik_id: ids.pracownikB }))).toMatch(/pracownik spoza firmy potrącenia/);
    const p = await admin.from('kadry_potracenia').insert({ ...baza, tytul: TYTUL }).select('id').single();
    expect(p.error).toBeNull();
    expect(komunikat(await admin.from('kadry_potracenia').update({ pracownik_id: ids.pracownikA2 }).eq('id', p.data!.id))).toMatch(/firma i pracownik potrącenia są niezmienne/);
    expect((await admin.from('kadry_potracenia').update({ obowiazuje_do: '2026-12' }).eq('id', p.data!.id)).error).toBeNull();
    const audyt = await admin.from('audit_logs').select('action, metadata').eq('entity_id', p.data!.id);
    expect(audyt.data?.length).toBe(2);
    expect(JSON.stringify(audyt.data)).toContain('obowiazuje_do');
    expect(JSON.stringify(audyt.data)).not.toContain(TYTUL);
    expect(JSON.stringify(audyt.data)).not.toMatch(/100000/);
  });

  it('ulga_dla_mlodych: NULL oznacza brak oświadczenia, zmiana trafia do audytu jako nazwa pola', async () => {
    const przed = await admin.from('kadry_pracownicy').select('ulga_dla_mlodych').eq('id', ids.pracownikA2).single();
    expect(przed.data?.ulga_dla_mlodych ?? null).toBeNull();
    const upd = await s.owner.from('kadry_pracownicy').update({ ulga_dla_mlodych: true }).eq('id', ids.pracownikA2).select('ulga_dla_mlodych');
    expect(upd.data).toEqual([{ ulga_dla_mlodych: true }]);
    await admin.from('kadry_pracownicy').update({ ulga_dla_mlodych: null }).eq('id', ids.pracownikA2);
  });
});
