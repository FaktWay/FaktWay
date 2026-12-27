import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PgBoss } from 'pg-boss';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import type { KwotyBiuraWyslane } from '@/lib/api/mobile/kontrakt-kwoty-biura';
import { officeAmountPaymentFromMobile, officeAmountsForMobile } from '@/lib/api/mobile/kwoty-biura';
import { kwotyOdBiura } from '@/lib/biuro/kwoty-klienta';
import {
  czyMozeOznaczycZaplate,
  czytajPoprzednioZaplacone,
  czytajWczesniejWyslane,
  czytajWyslaneKlientow,
  czytajWyslaneKwoty,
  czytajWyslaneWersje,
  czytajWyslaneMiesiace,
  czytajZatwierdzoneKwoty,
  oznaczKwoteZaplacona,
  potwierdzKwotyProgramu,
  wyslijKwotyKlientom,
  zatwierdzMiesiacKlienta,
  type BiuroKwotaRow,
  type KwotaDoZatwierdzenia,
} from '@/lib/biuro/kwoty-zapis';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';
import { zatwierdzZSerwera } from './helpers/zatwierdz-z-serwera';

// Flaga biura jest w bazie wyłączona; trasy aplikacji (Z-046) czytają ją klientem serwisowym.
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled' }));

/**
 * 00245 na prawdziwej bazie (Z-025): kwoty zatwierdzone przez biuro.
 *
 * Biuro A ma klientów A1 i A2, biuro B klienta B1. `pracownik-a` ma w A1 rolę
 * admin, żeby było widać, że „zapłacone” nie zależy od samej roli w firmie.
 * `wlasciciel-a2` pracuje w biurze A i ma rolę owner w firmie klienta A2.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const hasDirectDb = hasDatabase && Boolean(process.env.RLS_TEST_DATABASE_URL?.trim());
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey)
  : (null as unknown as SupabaseClient);

const uuid = (n: number) => `00245245-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BIURO_A = uuid(901);
const BIURO_B = uuid(902);
const A1 = uuid(1);
const A2 = uuid(2);
const B1 = uuid(3);
const FIRMY = [A1, A2, B1];
const MIESIAC = '2026-11';
const PASS = 'RlsBiuroKwotyPass2026Aa!';

const OSOBY = ['pracownik-a', 'wlasciciel-a2', 'pracownik-b', 'klient-a1', 'admin-a1', 'czlonek-a1', 'klient-b1'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const sesje = new Map<string, SupabaseClient>();
const email = (o: Osoba) => `rls-biuro-kwoty-${o}@ksef-saas.test`;

const kwoty = (zus: number, zdrowotna = 43_258): KwotaDoZatwierdzenia[] => [
  { rodzaj: 'zus_spoleczne', kwota_gr: zus, termin: '2026-12-21' },
  { rodzaj: 'zdrowotna', kwota_gr: zdrowotna, termin: '2026-12-21' },
];

/** Zalogowany z aktywną firmą `org`; sesja jest jedna na osobę i firmę. */
async function jako(osoba: Osoba, org?: string): Promise<SupabaseClient> {
  const klucz = `${osoba}:${org ?? ''}`;
  const gotowa = sesje.get(klucz);
  if (gotowa) return gotowa;
  const c = createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: org ? { 'x-active-org': org } : {} },
  });
  const { error } = await c.auth.signInWithPassword({ email: email(osoba), password: PASS });
  if (error) throw error;
  sesje.set(klucz, c);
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

async function wyczysc() {
  for (const tabela of ['biuro_kwoty', 'biuro_miesiace']) {
    const { error } = await admin.from(tabela).delete().in('tenant_id', FIRMY);
    if (error) throw new Error(`${tabela}: ${error.message}`);
  }
}

/** Firmy zostają: dziennika nie da się kasować (00052), a wpis trzyma firmę. */
async function sprzatnij() {
  await admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]);
  await wyczysc();
  await admin.from('memberships').delete().in('organization_id', FIRMY);
}

async function zalozBiuroA() {
  await zapisz('biura', [{ id: BIURO_A, nazwa: 'Biuro testowe A' }]);
  await zapisz('biuro_pracownicy', [
    { biuro_id: BIURO_A, user_id: id['pracownik-a'], rola: 'pracownik' },
    { biuro_id: BIURO_A, user_id: id['wlasciciel-a2'], rola: 'wlasciciel' },
  ]);
  await zapisz('biuro_klienci', [
    { biuro_id: BIURO_A, tenant_id: A1, rodzaj: 'dzialalnosc' },
    { biuro_id: BIURO_A, tenant_id: A2, rodzaj: 'dzialalnosc' },
  ]);
}

/** Wszystkie wiersze firmy z pominięciem RLS, od najstarszej wersji. */
async function wBazie(tenant = A1): Promise<BiuroKwotaRow[]> {
  const { data, error } = await admin.from('biuro_kwoty').select('*').eq('tenant_id', tenant).order('wersja').order('rodzaj', { ascending: false });
  if (error) throw error;
  return data as BiuroKwotaRow[];
}

async function miesiacWBazie(tenant = A1) {
  const { data, error } = await admin.from('biuro_miesiace').select('*').eq('tenant_id', tenant).single();
  if (error) throw error;
  return data;
}

async function zatwierdz(k: KwotaDoZatwierdzenia[], tenant = A1, miesiac = MIESIAC): Promise<number> {
  const wynik = await zatwierdzZSerwera(admin, await jako('pracownik-a'), tenant, miesiac, k, { koszty: [], sprzedaz: [] });
  if (!wynik.ok) throw new Error(wynik.powod);
  return wynik.wersja;
}

async function wyslij(tenants = [A1], miesiac = MIESIAC) {
  const wynik = await wyslijKwotyKlientom(await jako('pracownik-a'), tenants, miesiac);
  if (!wynik.ok) throw new Error(wynik.powod);
  return Object.fromEntries(wynik.wyniki);
}

/** Surowy odczyt tabeli przez RLS: co baza w ogóle oddaje tej osobie. */
async function widzi(osoba: Osoba, org?: string) {
  const { data, error } = await (await jako(osoba, org)).from('biuro_kwoty').select('*').order('wersja').order('rodzaj', { ascending: false });
  expect(error).toBeNull();
  return (data as BiuroKwotaRow[]).map((k) => [k.tenant_id, k.wersja, k.rodzaj, k.kwota_gr]);
}

const zaplac = async (osoba: Osoba, org: string, kwotaId: string, zaplacone = true) =>
  oznaczKwoteZaplacona(await jako(osoba, org), kwotaId, zaplacone);

async function ileWpisow(action: string, tenant = A1): Promise<number> {
  const { count, error } = await admin.from('audit_logs').select('*', { count: 'exact', head: true }).eq('action', action).eq('tenant_id', tenant);
  if (error) throw error;
  return count!;
}

describe.skipIf(!hasDatabase)('00245: kwoty zatwierdzone przez biuro na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    for (const o of OSOBY) id[o] = await userId(email(o));
    await sprzatnij();
    const { error } = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (error) throw error;
    const firmy = await admin.from('tenants').upsert([
      { id: A1, nip: '9450000059', name: 'Klient A1' },
      { id: A2, nip: '9450000065', name: 'Klient A2' },
      { id: B1, nip: '9450000071', name: 'Klient B1' },
    ]);
    if (firmy.error) throw firmy.error;
    const czlonek = (organization_id: string, osoba: Osoba, role: string) => ({ organization_id, user_id: id[osoba], role, status: 'active' });
    await zapisz('memberships', [
      czlonek(A1, 'klient-a1', 'owner'),
      czlonek(A1, 'admin-a1', 'admin'),
      czlonek(A1, 'czlonek-a1', 'member'),
      czlonek(A1, 'pracownik-a', 'admin'),
      czlonek(A2, 'pracownik-a', 'accountant'),
      czlonek(A2, 'wlasciciel-a2', 'owner'),
      czlonek(B1, 'klient-b1', 'owner'),
      czlonek(B1, 'pracownik-b', 'accountant'),
    ]);
    await zalozBiuroA();
    await zapisz('biura', [{ id: BIURO_B, nazwa: 'Biuro testowe B' }]);
    await zapisz('biuro_pracownicy', [{ biuro_id: BIURO_B, user_id: id['pracownik-b'], rola: 'wlasciciel' }]);
    await zapisz('biuro_klienci', [{ biuro_id: BIURO_B, tenant_id: B1, rodzaj: 'dzialalnosc' }]);
  }, 60_000);

  beforeEach(wyczysc);
  afterAll(async () => {
    if (hasDatabase) await sprzatnij();
  });

  it('klient nie widzi kwot zatwierdzonych i niewysłanych, widzi wysłane swojej firmy, cudzych nigdy', async () => {
    expect(await zatwierdz(kwoty(120_000))).toBe(1);
    expect(await widzi('klient-a1', A1)).toEqual([]);
    expect(await czytajWyslaneKwoty(await jako('klient-a1', A1), A1, MIESIAC)).toEqual({ ok: true, kwoty: [] });
    // Biuro widzi swoją niewysłaną wersję, ale jako wysłanej jej nie dostaje.
    expect(await czytajZatwierdzoneKwoty(await jako('pracownik-a'), A1, MIESIAC)).toMatchObject({
      ok: true, kwoty: [{ rodzaj: 'zus_spoleczne', kwota_gr: 120_000, wyslano_o: null }, { rodzaj: 'zdrowotna', kwota_gr: 43_258 }],
    });
    expect(await czytajWyslaneKwoty(await jako('pracownik-a'), A1)).toEqual({ ok: true, kwoty: [] });

    expect(await wyslij()).toEqual({ [A1]: 'wyslano' });
    const v1 = [[A1, 1, 'zus_spoleczne', 120_000], [A1, 1, 'zdrowotna', 43_258]];
    for (const osoba of ['klient-a1', 'admin-a1', 'czlonek-a1'] as const) expect(await widzi(osoba, A1)).toEqual(v1);
    expect(await widzi('klient-b1', B1)).toEqual([]);
    expect(await widzi('klient-b1', A1)).toEqual([]);
    expect(await widzi('pracownik-b')).toEqual([]);
    // Bez miesiąca: ostatni miesiąc z wysłanymi kwotami.
    expect(await czytajWyslaneKwoty(await jako('klient-a1', A1), A1)).toMatchObject({
      ok: true, kwoty: [{ rodzaj: 'zus_spoleczne', termin: '2026-12-21', miesiac: '2026-11-01' }, { rodzaj: 'zdrowotna' }],
    });
  });

  it.each([
    ['pracownik-b', B1], ['klient-a1', A1], ['admin-a1', A1], ['klient-b1', B1],
  ] as const)('%s nie zatwierdzi ani nie wyśle kwot A1', async (osoba, org) => {
    await zatwierdz(kwoty(1));
    const c = await jako(osoba, org);
    expect(await zatwierdzZSerwera(admin, c, A1, MIESIAC, kwoty(5), { koszty: [], sprzedaz: [] })).toEqual({ ok: false, powod: 'brak_dostepu' });
    const wynik = await wyslijKwotyKlientom(c, [A1], MIESIAC);
    expect(wynik.ok && Object.fromEntries(wynik.wyniki)).toEqual({ [A1]: 'brak_dostepu' });
    expect((await wBazie()).map((k) => [k.wersja, k.wyslano_o])).toEqual([[1, null], [1, null]]);
  });

  it('„zapłacone” oznacza i cofa owner i admin firmy; ponowienie nie zmienia daty', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    const [zus] = await wBazie();
    const przed = await ileWpisow('biuro.amount_paid_marked');
    expect(await zaplac('klient-a1', A1, zus.id)).toEqual({ ok: true });
    const [po, zdrowotna] = await wBazie();
    expect([po.zaplacil, zdrowotna.zaplacono_o]).toEqual([id['klient-a1'], null]);
    expect(po.zaplacono_o).not.toBeNull();
    expect(await zaplac('admin-a1', A1, zus.id)).toEqual({ ok: true });
    expect((await wBazie())[0]).toEqual(po);
    expect(await ileWpisow('biuro.amount_paid_marked')).toBe(przed + 1);
    expect(await zaplac('admin-a1', A1, zus.id, false)).toEqual({ ok: true });
    expect((await wBazie())[0]).toEqual({ ...po, zaplacono_o: null, zaplacil: null });
    expect(await ileWpisow('biuro.amount_paid_marked')).toBe(przed + 2);
  });

  it('pracownik biura nie oznaczy „zapłacone” za klienta, także z rolą admin albo owner w firmie', async () => {
    await zatwierdz(kwoty(100));
    await zatwierdz(kwoty(200), A2);
    await wyslij([A1, A2]);
    const odmowa = { ok: false, powod: 'brak_dostepu' };
    const [a1] = await wBazie(A1);
    const [a2] = await wBazie(A2);
    expect(await zaplac('pracownik-a', A1, a1.id)).toEqual(odmowa);
    expect(await zaplac('pracownik-a', A2, a2.id)).toEqual(odmowa);
    for (const [osoba, org] of [['czlonek-a1', A1], ['klient-b1', B1], ['pracownik-b', B1]] as const) {
      expect(await zaplac(osoba, org, a1.id), osoba).toEqual(odmowa);
    }
    expect(await zaplac('klient-a1', A1, uuid(777))).toEqual(odmowa);
    expect(await zaplac('wlasciciel-a2', A2, a2.id)).toEqual(odmowa);
    // Biuro założyło klientowi firmę i zostało w niej jako owner.
    const rola = (role: string) => admin.from('memberships').update({ role }).eq('organization_id', A1).eq('user_id', id['pracownik-a']);
    expect((await rola('owner')).error).toBeNull();
    try {
      expect(await zaplac('pracownik-a', A1, a1.id)).toEqual(odmowa);
    } finally {
      expect((await rola('admin')).error).toBeNull();
    }
    expect([...(await wBazie(A1)), ...(await wBazie(A2))].every((k) => k.zaplacono_o === null)).toBe(true);
  });

  it('tablica biura: wysłanie i zapłata tylko swoich klientów, a po cofnięciu zapłaty znów bez niej (Z-126)', async () => {
    const tablica = async (osoba: Osoba) => {
      const wynik = await czytajWyslaneKlientow(await jako(osoba), MIESIAC);
      if (!wynik.ok) throw new Error(wynik.powod);
      return Object.fromEntries([...wynik.firmy].map(([tenant, k]) => [tenant, k.map((w) => [w.wersja, w.kwota_gr, w.zaplacono_o !== null]).sort((x, y) => Number(x[1]) - Number(y[1]))]));
    };
    await zatwierdz(kwoty(100));
    await zatwierdz(kwoty(200), A2);
    const biuroB = await jako('pracownik-b');
    expect(await zatwierdzZSerwera(admin, biuroB, B1, MIESIAC, kwoty(700), { koszty: [], sprzedaz: [] })).toMatchObject({ ok: true });
    expect(await wyslijKwotyKlientom(biuroB, [B1], MIESIAC)).toMatchObject({ ok: true });
    expect(await tablica('pracownik-a')).toEqual({});
    await wyslij([A1]);
    const [zus] = await wBazie();
    expect(await zaplac('klient-a1', A1, zus.id)).toEqual({ ok: true });
    expect(await tablica('pracownik-a')).toEqual({ [A1]: [[1, 100, true], [1, 43_258, false]] });
    expect(await tablica('pracownik-b')).toEqual({ [B1]: [[1, 700, false], [1, 43_258, false]] });
    // Z-167: wersji z jedną składką baza nie przyjmie (00271), więc jedna składka to zawsze niepełny odczyt.
    expect(await zatwierdzZSerwera(admin, await jako('pracownik-a'), A1, MIESIAC, kwoty(100).slice(1), { koszty: [], sprzedaz: [] })).toMatchObject({ ok: false });
    // Strona z jedną składką z dwóch, jak po poprawce wysłanej w trakcie odczytu. Doczytanie tej firmy idzie do bazy tą samą sesją biura.
    const sesja = await jako('pracownik-a');
    let pierwsze = true;
    const zPolowa = new Proxy(sesja, {
      get: (cel, pole) => {
        if (pole !== 'from' || !pierwsze) return Reflect.get(cel, pole);
        pierwsze = false;
        return (tabela: string) => {
          const q = cel.from(tabela);
          return { select: (kolumny: string) => q.select(kolumny).neq('id', zus.id) };
        };
      },
    });
    const doczytane = await czytajWyslaneKlientow(zPolowa, MIESIAC);
    expect(doczytane.ok && doczytane.firmy.get(A1)?.map((k) => k.kwota_gr).sort((x, y) => x - y)).toEqual([100, 43_258]);

    // Biuro nie cofnie ani nie oznaczy zapłaty klienta.
    for (const zaplacone of [false, true]) expect(await zaplac('pracownik-a', A1, zus.id, zaplacone)).toEqual({ ok: false, powod: 'brak_dostepu' });
    // Nowsza wersja czeka na wysłanie, więc klient i tablica mają dalej pierwszą.
    await zatwierdz(kwoty(300));
    expect(await tablica('pracownik-a')).toEqual({ [A1]: [[1, 100, true], [1, 43_258, false]] });
    expect(await zaplac('klient-a1', A1, zus.id, false)).toEqual({ ok: true });
    expect(await tablica('pracownik-a')).toEqual({ [A1]: [[1, 100, false], [1, 43_258, false]] });
    await wyslij([A1]);
    expect(await tablica('pracownik-a')).toEqual({ [A1]: [[2, 300, false], [2, 43_258, false]] });
  });

  it('drugie zatwierdzenie to wersja 2: pierwsza bez zmian, klient widzi ją do wysłania drugiej', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    const v1 = await wBazie();
    expect((await miesiacWBazie()).kwoty_wyslano_o).not.toBeNull();

    expect(await zatwierdz(kwoty(300))).toBe(2);
    expect((await wBazie()).filter((k) => k.wersja === 1)).toEqual(v1);
    expect(await widzi('klient-a1', A1)).toEqual([[A1, 1, 'zus_spoleczne', 100], [A1, 1, 'zdrowotna', 43_258]]);
    expect(await miesiacWBazie()).toMatchObject({ zatwierdzil: id['pracownik-a'], biuro_id: BIURO_A, kwoty_wyslano_o: null });
    const v2 = (await wBazie()).find((k) => k.wersja === 2)!;
    expect(await zaplac('klient-a1', A1, v2.id)).toEqual({ ok: false, powod: 'brak_dostepu' });

    expect(await wyslij()).toEqual({ [A1]: 'wyslano' });
    expect(await widzi('klient-a1', A1)).toEqual([[A1, 2, 'zus_spoleczne', 300], [A1, 2, 'zdrowotna', 43_258]]);
    expect((await wBazie()).filter((k) => k.wersja === 1)).toEqual(v1);
    expect(await zaplac('klient-a1', A1, v1[0].id)).toEqual({ ok: false, powod: 'nowsza_wersja' });
  });

  it('zapłacona i niezmieniona kwota zostaje zapłacona w nowej wersji, zmieniona nie', async () => {
    await zatwierdz(kwoty(100, 50));
    await wyslij();
    const v1 = await wBazie();
    for (const k of v1) expect(await zaplac('klient-a1', A1, k.id)).toEqual({ ok: true });
    const zaplacone = async (wersja: number) => (await wBazie()).filter((k) => k.wersja === wersja).map((k) => [k.zaplacono_o, k.zaplacil]);
    const stan1 = await zaplacone(1);

    await zatwierdz(kwoty(300, 50));
    await wyslij();
    expect(await zaplacone(2)).toEqual([[null, null], stan1[1]]);

    // Klient cofa zdrowotną w wersji 2, a biuro wraca do pierwszej kwoty społecznych.
    const v2 = (await wBazie()).filter((k) => k.wersja === 2);
    expect(await zaplac('klient-a1', A1, v2[1].id, false)).toEqual({ ok: true });
    await zatwierdz(kwoty(100, 50));
    await wyslij();
    expect(await zaplacone(3)).toEqual([stan1[0], [null, null]]);
  });

  const zus = { rodzaj: 'zus_spoleczne', kwota_gr: 1, termin: '2026-12-21' };
  // Druga składka jest dobra, więc każdą z tych list odrzuca to, co w nazwie, a nie brak składki (00271).
  const zdr = { ...zus, rodzaj: 'zdrowotna' };
  it.each<[string, unknown]>([
    ['rodzaj vat', [{ ...zus, rodzaj: 'vat' }, zdr]],
    ['rodzaj ryczalt', [{ ...zus, rodzaj: 'ryczalt' }, zdr]],
    ['rodzaj pit', [zus, { ...zus, rodzaj: 'pit' }]],
    ['kwota ujemna', [{ ...zus, kwota_gr: -1 }, zdr]],
    ['ułamek grosza', [{ ...zus, kwota_gr: 1.5 }, zdr]],
    ['kwota tekstem', [{ ...zus, kwota_gr: '1' }, zdr]],
    ['brak kwoty', [zus, { rodzaj: 'zdrowotna', termin: '2026-12-21' }]],
    ['kwota ponad dokładność JSON', [{ ...zus, kwota_gr: 9_007_199_254_740_992 }, zdr]],
    ['ten sam rodzaj dwa razy', [zus, zus]],
    ['brak terminu', [{ ...zus, termin: null }, zdr]],
    ['termin, którego nie ma', [{ ...zus, termin: '2026-12-32' }, zdr]],
    ['termin infinity', [{ ...zus, termin: 'infinity' }, zdr]],
    ['termin przed miesiącem', [{ ...zus, termin: '2026-10-20' }, zdr]],
    ['pusta lista', []],
    ['obiekt zamiast listy', zus],
    ['null', null],
  ])('odrzuca: %s, i nic nie zapisuje', async (opis, p_kwoty) => {
    const c = await jako('pracownik-a');
    // Z numerami zapisu serwera, żeby odmowa dotyczyła tego, co w nazwie. Dwóch kwot spoza zakresu serwer nie zapisze, więc odpadają bez potwierdzenia (Z-178).
    const policzone = Array.isArray(p_kwoty) ? await potwierdzKwotyProgramu(admin, { userId: id['pracownik-a'], tenantId: A1, miesiac: MIESIAC }, p_kwoty) : null;
    const { error } = await c.rpc('biuro_zatwierdz_miesiac', { p_tenant: A1, p_miesiac: '2026-11-01', p_kwoty: policzone?.ok ? policzone.kwoty : p_kwoty });
    expect(error?.code).toMatch(['kwota ujemna', 'kwota ponad dokładność JSON'].includes(opis) ? /^P0001$/ : /^(22023|22008|23505|23514)$/);
    expect(await wBazie()).toEqual([]);
    expect((await admin.from('biuro_miesiace').select('id').eq('tenant_id', A1)).data).toEqual([]);
  });

  it.each(['vat', 'ryczalt', 'pit'])('więz tabeli odrzuca %s i kwotę ujemną także przy zapisie wprost', async (rodzaj) => {
    const wiersz = { tenant_id: A1, miesiac: '2026-11-01', wersja: 1, kwota_gr: 1, termin: '2026-12-21' };
    expect((await admin.from('biuro_kwoty').insert({ ...wiersz, rodzaj })).error?.code).toBe('23514');
    expect((await admin.from('biuro_kwoty').insert({ ...wiersz, rodzaj: 'zdrowotna', kwota_gr: -1 })).error?.code).toBe('23514');
  });

  it('zły miesiąc i zła lista firm to błąd, a nie częściowy zapis', async () => {
    const c = await jako('pracownik-a');
    for (const p_miesiac of ['2026-11-02', 'infinity', null]) {
      expect((await c.rpc('biuro_zatwierdz_miesiac', { p_tenant: A1, p_miesiac, p_kwoty: kwoty(1) })).error?.code).toBe('22023');
      expect((await c.rpc('biuro_wyslij_kwoty', { p_tenants: [A1], p_miesiac })).error?.code).toBe('22023');
    }
    for (const p_tenants of [null, [A1, null], Array.from({ length: 1001 }, () => A1)]) {
      expect((await c.rpc('biuro_wyslij_kwoty', { p_tenants, p_miesiac: '2026-11-01' })).error?.code).toBe('22023');
    }
  });

  it('wysłanie z firmą niezatwierdzoną i cudzą wysyła pozostałe i mówi o każdej', async () => {
    await zatwierdz(kwoty(100));
    expect(await wyslij([A2, B1, A1, A1, uuid(777)])).toEqual({
      [A1]: 'wyslano', [A2]: 'niezatwierdzony', [B1]: 'brak_dostepu', [uuid(777)]: 'brak_dostepu',
    });
    expect((await wBazie()).every((k) => k.wyslano_o !== null)).toBe(true);

    // Drugie kliknięcie: ten sam wynik, ta sama data, bez nowego wpisu.
    const [przed, miesiac, wpisy] = [await wBazie(), await miesiacWBazie(), await ileWpisow('biuro.amounts_sent')];
    expect(await wyslij()).toEqual({ [A1]: 'wyslano' });
    expect([await wBazie(), await miesiacWBazie(), await ileWpisow('biuro.amounts_sent')]).toEqual([przed, miesiac, wpisy]);
  });

  describe('sprawdzona pozycja cofnięta przed zapisem zatwierdzenia (00292)', () => {
    const PRZYCHOD = `przychod-od-stycznia:2026:2026-10:${BIURO_A}`;
    const BEZ = { koszty: [], sprzedaz: [] };
    const sprawdzony = async (c: SupabaseClient, klucz: string, miesiac: string) =>
      expect((await c.rpc('biuro_sprawdz_wyjatek', { p_tenant: A1, p_miesiac: `${miesiac}-01`, p_klucz: klucz })).error).toBeNull();
    const cofnij = async (c: SupabaseClient, klucz: string, miesiac: string) =>
      (await c.rpc('biuro_cofnij_wyjatek', { p_tenant: A1, p_miesiac: `${miesiac}-01`, p_klucze: [klucz] })).error?.message ?? null;
    const stanMiesiecy = async () => {
      const { data } = await admin.from('biuro_miesiace').select('miesiac, sprawdzone_wyjatki, zatwierdzono_o').eq('tenant_id', A1).order('miesiac');
      return data!.map((w) => [w.miesiac, w.sprawdzone_wyjatki, w.zatwierdzono_o !== null]);
    };

    it('zatwierdzenie z odczytu sprzed cofnięcia odmawia i niczego nie zapisuje, a z aktualną listą przechodzi', async () => {
      const c = await jako('pracownik-a');
      await sprawdzony(c, PRZYCHOD, '2026-10');
      for (const k of ['koszt:1', 'koszt:2']) await sprawdzony(c, k, MIESIAC);
      expect(await cofnij(c, 'koszt:1', MIESIAC)).toBeNull();
      // Klucz zapisany w innym miesiącu liczy się tylko przy przychodzie od stycznia.
      await sprawdzony(c, 'koszt:1', '2026-10');
      expect(await zatwierdzZSerwera(admin, c, A1, MIESIAC, kwoty(100), BEZ, ['koszt:2', PRZYCHOD, 'koszt:1'])).toEqual({ ok: false, powod: 'zmienione' });
      expect(await wBazie()).toEqual([]);
      expect(await stanMiesiecy()).toEqual([['2026-10-01', [PRZYCHOD, 'koszt:1'], false], ['2026-11-01', ['koszt:2'], false]]);
      expect(await zatwierdzZSerwera(admin, c, A1, MIESIAC, kwoty(100), BEZ, ['koszt:2', PRZYCHOD])).toEqual({ ok: true, wersja: 1 });
      expect(await cofnij(c, PRZYCHOD, '2026-10')).toBe('month_approved');
    });

    it.each([['przychód od stycznia potwierdzony w innym miesiącu', PRZYCHOD, '2026-10'], ['koszt tego samego miesiąca', 'koszt:1', MIESIAC]])(
      'zatwierdzenie i „Cofnij” naraz: udaje się dokładnie jedno: %s', async (_opis, klucz, gdzie) => {
        const c = await jako('pracownik-a');
        for (let raz = 0; raz < 6; raz++) {
          await wyczysc();
          await sprawdzony(c, klucz, gdzie);
          // Zapis serwera przed startem, żeby naraz ruszyły dwa pojedyncze wywołania, a nie „Cofnij” i dopiero po nim zatwierdzenie.
          const policzone = await potwierdzKwotyProgramu(admin, { userId: id['pracownik-a'], tenantId: A1, miesiac: MIESIAC }, kwoty(100));
          if (!policzone.ok) throw new Error(policzone.powod);
          const [zatwierdzenie, cofniecie] = await Promise.all([zatwierdzMiesiacKlienta(c, A1, MIESIAC, policzone.kwoty, BEZ, [klucz]), cofnij(c, klucz, gdzie)]);
          const zapisany = (await stanMiesiecy()).find(([m]) => m === `${gdzie}-01`)![1];
          if (zatwierdzenie.ok) expect([cofniecie, zapisany]).toEqual(['month_approved', [klucz]]);
          else expect([zatwierdzenie.powod, cofniecie, zapisany, await wBazie()]).toEqual(['zmienione', null, [], []]);
        }
      });
  });

  it('te same kwoty jeszcze raz: ta sama wersja, wysłanie zostaje; także przy dwóch kliknięciach naraz', async () => {
    const c = await jako('pracownik-a');
    const naraz = await Promise.all([1, 2, 3].map(() => zatwierdzZSerwera(admin, c, A1, MIESIAC, kwoty(100), { koszty: [], sprzedaz: [] })));
    expect(naraz).toEqual([1, 2, 3].map(() => ({ ok: true, wersja: 1 })));
    await wyslij();
    const [przed, miesiac] = [await wBazie(), await miesiacWBazie()];
    expect(przed).toHaveLength(2);
    // Kolejność na liście nie ma znaczenia.
    expect(await zatwierdz(kwoty(100).reverse())).toBe(1);
    const po = await miesiacWBazie();
    expect(await wBazie()).toEqual(przed);
    expect(po.kwoty_wyslano_o).toBe(miesiac.kwoty_wyslano_o);
    expect(Date.parse(po.zatwierdzono_o)).toBeGreaterThan(Date.parse(miesiac.zatwierdzono_o));

    // Inny termin i powrót do poprzedniego to za każdym razem inne kwoty. Jednej składki bez drugiej baza nie przyjmie (00271).
    const [zus, zdrowotna] = kwoty(100);
    expect(await zatwierdz([zus, { ...zdrowotna, termin: '2026-12-22' }])).toBe(2);
    expect(await zatwierdzZSerwera(admin, c, A1, MIESIAC, [zus], { koszty: [], sprzedaz: [] })).toEqual({ ok: false, powod: 'odrzucone' });
    expect(await zatwierdz([zus, zdrowotna])).toBe(3);
    // Powtórzony rodzaj nie udaje wersji z dwiema pozycjami.
    expect(await zatwierdzZSerwera(admin, c, A1, MIESIAC, [zus, zus], { koszty: [], sprzedaz: [] })).toEqual({ ok: false, powod: 'odrzucone' });
  });

  it.skipIf(!hasDirectDb)('„zapłacone” kliknięte w trakcie wysyłania nowej wersji nie trafia do starej', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    await zatwierdz(kwoty(300));
    const [stara] = await wBazie();
    const boss = new PgBoss({ connectionString: getRlsTestDatabaseUrl(), schema: 'pgboss', schedule: false, supervise: false });
    await boss.start();
    try {
      const db = boss.getDb() as unknown as { executeSql(text: string): Promise<unknown> };
      // Wysłanie, które trzyma miesiąc przez półtorej sekundy przed zapisem.
      const wysylka = db.executeSql(`BEGIN;
        SELECT 1 FROM public.biuro_miesiace WHERE tenant_id = '${A1}' FOR UPDATE;
        SELECT pg_sleep(1.5);
        UPDATE public.biuro_kwoty SET wyslano_o = now() WHERE tenant_id = '${A1}' AND wersja = 2;
        COMMIT;`);
      await new Promise((r) => setTimeout(r, 500));
      expect(await zaplac('klient-a1', A1, stara.id)).toEqual({ ok: false, powod: 'nowsza_wersja' });
      await wysylka;
    } finally {
      await boss.stop({ graceful: false, close: true });
    }
    expect((await wBazie()).every((k) => k.zaplacono_o === null)).toBe(true);
  });

  it('po zmianie biura nowe nie wyśle kwot poprzedniego, dopóki samo ich nie zatwierdzi', async () => {
    await zatwierdz(kwoty(100));
    const przenies = (biuro_id: string) => admin.from('biuro_klienci').update({ biuro_id }).eq('tenant_id', A1);
    expect((await przenies(BIURO_B)).error).toBeNull();
    await zapisz('memberships', [{ organization_id: A1, user_id: id['pracownik-b'], role: 'accountant', status: 'active' }]);
    try {
      const b = await jako('pracownik-b');
      const wyslijB = async () => {
        const w = await wyslijKwotyKlientom(b, [A1], MIESIAC);
        return w.ok && w.wyniki.get(A1);
      };
      expect(await wyslijB()).toBe('niezatwierdzony');
      expect((await wBazie()).every((k) => k.wyslano_o === null)).toBe(true);
      // Te same kwoty, ale odpowiada za nie inne biuro: nowa wersja.
      expect(await zatwierdzZSerwera(admin, b, A1, MIESIAC, kwoty(100), { koszty: [], sprzedaz: [] })).toEqual({ ok: true, wersja: 2 });
      expect(await wyslijB()).toBe('wyslano');
      expect((await wBazie()).map((k) => [k.wersja, k.biuro_id])).toEqual([[1, BIURO_A], [1, BIURO_A], [2, BIURO_B], [2, BIURO_B]]);
    } finally {
      expect((await przenies(BIURO_A)).error).toBeNull();
      await admin.from('memberships').delete().eq('organization_id', A1).eq('user_id', id['pracownik-b']);
    }
  });

  it('dziennik firmy nie zdradza kwot ani numeru niewysłanej wersji', async () => {
    await zatwierdz(kwoty(100));
    await zatwierdz(kwoty(300));
    const { data, error } = await admin.from('audit_logs').select('metadata').eq('action', 'biuro.month_approved')
      .eq('tenant_id', A1).order('created_at', { ascending: false }).limit(2);
    expect(error).toBeNull();
    expect(data).toEqual([{ metadata: { miesiac: '2026-11-01' } }, { metadata: { miesiac: '2026-11-01' } }]);
  });

  it('równoległe zatwierdzenia dostają kolejne wersje, a równoległe wysłania jeden wpis', async () => {
    const c = await jako('pracownik-a');
    const wyniki = await Promise.all([10, 20, 30, 40].map((k) => zatwierdzZSerwera(admin, c, A1, MIESIAC, kwoty(k), { koszty: [], sprzedaz: [] })));
    expect(wyniki.map((w) => w.ok && w.wersja).sort()).toEqual([1, 2, 3, 4]);
    const wpisy = await ileWpisow('biuro.amounts_sent');
    await Promise.all([1, 2, 3].map(() => wyslij()));
    expect(await ileWpisow('biuro.amounts_sent')).toBe(wpisy + 1);
    expect((await wBazie()).filter((k) => k.wyslano_o !== null).map((k) => k.wersja)).toEqual([4, 4]);
  });

  it('po zatwierdzeniu oznaczenie dokumentów i wyjątku działa i nie rusza zatwierdzenia ani kwot', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    const [przed, miesiac] = [await wBazie(), await miesiacWBazie()];
    const c = await jako('pracownik-a');
    const gdzie = { p_tenant: A1, p_miesiac: '2026-11-01' };
    expect((await c.rpc('biuro_oznacz_dokumenty', { ...gdzie, p_komplet: true })).error).toBeNull();
    expect((await c.rpc('biuro_sprawdz_wyjatek', { ...gdzie, p_klucz: 'koszt:1' })).error).toBeNull();
    const po = await miesiacWBazie();
    expect([po.sprawdzone_wyjatki, po.dokumenty_komplet_kto]).toEqual([['koszt:1'], id['pracownik-a']]);
    const zatwierdzenie = ({ zatwierdzono_o, zatwierdzil, kwoty_wyslano_o }: Record<string, unknown>) => ({ zatwierdzono_o, zatwierdzil, kwoty_wyslano_o });
    expect(zatwierdzenie(po)).toEqual(zatwierdzenie(miesiac));
    expect(await wBazie()).toEqual(przed);
  });

  it('usunięcie biura zostawia kwoty firmy z pustym biuro_id, a klient dalej je widzi i oznacza', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    const przed = await wBazie();
    try {
      expect((await admin.from('biura').delete().eq('id', BIURO_A)).error).toBeNull();
      expect(await wBazie()).toEqual(przed.map((k) => ({ ...k, biuro_id: null })));
      expect(await widzi('klient-a1', A1)).toHaveLength(2);
      expect(await widzi('pracownik-a')).toEqual([]);
      expect(await zaplac('klient-a1', A1, przed[0].id)).toEqual({ ok: true });
    } finally {
      await zalozBiuroA();
    }
  });

  it.each([
    ['biuro usunęło konto', () => admin.from('biura').delete().eq('id', BIURO_A)],
    ['firmę odpięto od biura', () => admin.from('biuro_klienci').delete().eq('tenant_id', A1)],
  ])('%s: aplikacja dalej pokazuje wysłane kwoty z terminem i dniem zapłaty, ale zapłaty nie zmieni (Z-119)', async (_n, koniec) => {
    const trasa = async (osoba: Osoba, org: string, zapytanie = '') => {
      const caller = { db: await jako(osoba, org), headers: {}, requestId: 'r', org: { tenantId: org, role: 'owner' } } as unknown as MobileCaller;
      return {
        odczyt: async () => (await officeAmountsForMobile(caller, new Request(`https://app.example.test/api/mobile/v1/biuro/kwoty${zapytanie}`))).json(),
        zaplata: async (kwotaId: string, zaplacone: boolean) =>
          (await officeAmountPaymentFromMobile(caller, kwotaId, new Request('https://app.example.test/', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ zaplacone }),
          }))).status,
      };
    };
    await zatwierdz(kwoty(100, 50));
    await wyslij();
    const [zus, zdrowotna] = await wBazie();
    expect(await zaplac('klient-a1', A1, zus.id)).toEqual({ ok: true });
    // Poprawka, której biuro przed odejściem nie wysłało.
    await zatwierdz(kwoty(777, 888));
    const przed = await wBazie();
    try {
      expect((await koniec()).error).toBeNull();
      const wyslane = {
        miesiac: MIESIAC, zatwierdzonoO: zus.zatwierdzono_o,
        pozycje: [
          { id: zus.id, kwotaGr: 100, termin: '2026-12-21', zaplaconoO: przed.find((k) => k.id === zus.id)!.zaplacono_o, poprzednia: null },
          { id: zdrowotna.id, kwotaGr: 50, termin: '2026-12-21', zaplaconoO: null, poprzednia: null },
        ],
      };
      expect(wyslane.pozycje[0].zaplaconoO).not.toBeNull();
      for (const zapytanie of ['', `?miesiac=${MIESIAC}`]) {
        expect(await (await trasa('klient-a1', A1, zapytanie)).odczyt()).toMatchObject({ biuro: null, wyslane });
      }
      expect(await (await trasa('klient-a1', A1, '?miesiac=2026-10')).odczyt()).toEqual({ biuro: null });
      // Inna firma: ani swoją sesją, ani z cudzą firmą w nagłówku.
      for (const org of [B1, A1]) expect(JSON.stringify(await (await trasa('klient-b1', org)).odczyt())).not.toContain('kwotaGr');

      const klient = await trasa('klient-a1', A1);
      expect([await klient.zaplata(zdrowotna.id, true), await klient.zaplata(zus.id, false)]).toEqual([404, 404]);
      expect((await wBazie()).map((k) => [k.id, k.zaplacono_o])).toEqual(przed.map((k) => [k.id, k.zaplacono_o]));
    } finally {
      await admin.from('biura').delete().eq('id', BIURO_A);
      await zalozBiuroA();
    }
  });

  it('strona „Ten miesiąc” ma te same kwoty co aplikacja, a niewysłanej nie pokazuje klientowi ani pracownikowi biura (Z-166)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', environment!.url);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', environment!.serviceRoleKey);
    try {
      const strona = async (osoba: Osoba, org = A1) => kwotyOdBiura(await jako(osoba, org), org, MIESIAC);
      const aplikacja = async (osoba: Osoba) => {
        const caller = { db: await jako(osoba, A1), headers: {}, requestId: 'r', org: { tenantId: A1, role: 'owner' } } as unknown as MobileCaller;
        return (await officeAmountsForMobile(caller, new Request(`https://app.example.test/api/mobile/v1/biuro/kwoty?miesiac=${MIESIAC}`))).json();
      };
      // Miesiąc prowadzi biuro, które przyszło w grudniu: samo zatwierdzenie to jeszcze nie wysłanie.
      expect((await admin.from('biuro_klienci').update({ created_at: '2026-12-02T10:00:00Z' }).eq('tenant_id', A1)).error).toBeNull();
      await zatwierdz(kwoty(100, 50));
      expect((await widzi('pracownik-a', A1)).length).toBeGreaterThan(0);
      for (const osoba of ['klient-a1', 'pracownik-a'] as const) expect(await strona(osoba), osoba).toEqual({ stan: 'czeka' });

      await wyslij();
      expect(await zaplac('klient-a1', A1, (await wBazie())[0].id)).toEqual({ ok: true });
      await zatwierdz(kwoty(130, 50));
      await wyslij();
      await zatwierdz(kwoty(777, 888));
      for (const osoba of ['klient-a1', 'pracownik-a'] as const) {
        const naStronie = await strona(osoba);
        const zAplikacji = (await aplikacja(osoba)).pozycje.filter((p: { stan: string }) => p.stan === 'kwota').map(({ stan: _s, przelew: _p, ...skladka }: Record<string, unknown>) => skladka);
        expect(naStronie, osoba).toMatchObject({ stan: 'wyslane', dawne: false, kto: 'Biuro testowe A', skladki: [{ kwotaGr: 130, zaplaconoO: null, poprzednia: { kwotaGr: 100 } }, { kwotaGr: 50 }] });
        expect(naStronie, osoba).toMatchObject({ skladki: zAplikacji });
      }
      // Firma w nagłówku, do której ta osoba nie należy.
      expect(JSON.stringify(await strona('klient-b1'))).not.toContain('kwotaGr');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // ─── Aplikacja klienta (Z-046, 00250) ───────────────────────────

  /** Zapłata pierwszej kwoty (społeczne) z ostatniej wersji; oddaje datę zapisaną w bazie. */
  async function zaplacSpoleczne(): Promise<string> {
    const zus = (await wBazie()).filter((k) => k.rodzaj === 'zus_spoleczne').at(-1)!;
    expect(await zaplac('klient-a1', A1, zus.id)).toEqual({ ok: true });
    return (await wBazie()).find((k) => k.id === zus.id)!.zaplacono_o!;
  }
  const poprzednie = async (wersja: number, osoba: Osoba = 'klient-a1', org = A1) =>
    czytajPoprzednioZaplacone(await jako(osoba, org), MIESIAC, wersja);

  it.each([['wyższą', 300], ['niższą', 60]])('po zapłacie biuro wysyła kwotę %s: nowa jest niezapłacona, a poprzednia ma datę zapłaty', async (_, nowa) => {
    await zatwierdz(kwoty(100));
    await wyslij();
    const zaplacono_o = await zaplacSpoleczne();
    // Zmiana zatwierdzona i niewysłana: klient widzi dalej swoją zapłaconą kwotę i nic więcej.
    await zatwierdz(kwoty(nowa));
    expect(await poprzednie(1)).toEqual({ ok: true, zaplaty: [] });
    expect(await poprzednie(2)).toEqual({ ok: true, zaplaty: [] });

    await wyslij();
    const wyslane = await czytajWyslaneKwoty(await jako('klient-a1', A1), A1, MIESIAC);
    expect(wyslane).toMatchObject({ ok: true, kwoty: [{ wersja: 2, rodzaj: 'zus_spoleczne', kwota_gr: nowa, zaplacono_o: null }, { rodzaj: 'zdrowotna' }] });
    // Zdrowotna się nie zmieniła i nie była zapłacona, więc jej tu nie ma.
    const oczekiwane = { ok: true, zaplaty: [{ rodzaj: 'zus_spoleczne', kwota_gr: 100, zaplacono_o }] };
    expect(await poprzednie(2)).toEqual(oczekiwane);

    // To samo całą drogą trasy, także bez podanego miesiąca.
    const caller = { db: await jako('klient-a1', A1), headers: {}, requestId: 'r', org: { tenantId: A1, role: 'owner' } } as unknown as MobileCaller;
    for (const zapytanie of ['', `?miesiac=${MIESIAC}`]) {
      const r = await officeAmountsForMobile(caller, new Request(`https://app.example.test/api/mobile/v1/biuro/kwoty${zapytanie}`));
      expect(((await r.json()) as KwotyBiuraWyslane).pozycje).toMatchObject([
        { rodzaj: 'zus_spoleczne', kwotaGr: nowa, zaplaconoO: null, poprzednia: { kwotaGr: 100, zaplaconoO: zaplacono_o } },
        { rodzaj: 'zdrowotna', poprzednia: null }, {}, {},
      ]);
    }

    // Kolejna wersja bez zapłaty pomiędzy: dalej ta sama zapłacona kwota.
    await zatwierdz(kwoty(nowa + 1));
    await wyslij();
    expect(await poprzednie(3)).toEqual(oczekiwane);
  });

  it('zadanie w tle czyta kluczem serwisowym te same wersje co klient i te wcześniejsze, bez niewysłanej i bez innych firm (Z-161)', async () => {
    expect(await czytajWyslaneWersje(admin, A1, MIESIAC)).toEqual({ ok: true, kwoty: [], wczesniejsze: [] });
    await zatwierdz(kwoty(100, 50));
    await wyslij();
    const zaplacono_o = await zaplacSpoleczne();
    await zatwierdz(kwoty(300, 50));
    await wyslij();
    await zatwierdz(kwoty(400, 50));
    const wersje = await czytajWyslaneWersje(admin, A1, MIESIAC);
    expect(wersje).toMatchObject({
      ok: true,
      kwoty: [{ wersja: 2, rodzaj: 'zus_spoleczne', kwota_gr: 300, zaplacono_o: null }, { wersja: 2, rodzaj: 'zdrowotna' }],
      wczesniejsze: [{ wersja: 1, rodzaj: 'zus_spoleczne', kwota_gr: 100, zaplacono_o }, { wersja: 1, rodzaj: 'zdrowotna' }],
    });
    expect(await czytajWyslaneKwoty(await jako('klient-a1', A1), A1, MIESIAC)).toEqual({ ok: true, kwoty: wersje.ok && wersje.kwoty });
    expect(await czytajWyslaneWersje(admin, A1, '2020-01')).toEqual({ ok: true, kwoty: [], wczesniejsze: [] });
  });

  it('poprzedniej kwoty nie ma, gdy się nie zmieniła albo klient jej nie zapłacił', async () => {
    await zatwierdz(kwoty(100, 50));
    await wyslij();
    const zaplacono_o = await zaplacSpoleczne();
    // Społeczne bez zmian (zmienia się zdrowotna, niezapłacona).
    await zatwierdz(kwoty(100, 70));
    await wyslij();
    expect(await poprzednie(2)).toEqual({ ok: true, zaplaty: [] });
    // Zmiana i powrót do zapłaconej kwoty: jest zapłacona, więc poprzedniej nie ma.
    await zatwierdz(kwoty(200, 70));
    await wyslij();
    await zatwierdz(kwoty(100, 70));
    await wyslij();
    expect(await poprzednie(4)).toEqual({ ok: true, zaplaty: [] });
    const v4 = (await wBazie()).find((k) => k.wersja === 4 && k.rodzaj === 'zus_spoleczne')!;
    expect(v4).toMatchObject({ kwota_gr: 100, zaplacono_o });
    // Następna zmiana: zapłacone 100 nie ginie, choć między wersjami z tą kwotą była inna, niezapłacona.
    await zatwierdz(kwoty(300, 70));
    await wyslij();
    expect(await poprzednie(5)).toEqual({ ok: true, zaplaty: [{ rodzaj: 'zus_spoleczne', kwota_gr: 100, zaplacono_o }] });
  });

  it('oznaczenie przeniesione do nowej wersji i tam cofnięte nie wraca jako poprzednia zapłata', async () => {
    await zatwierdz(kwoty(100, 50));
    await wyslij();
    await zaplacSpoleczne();
    await zatwierdz(kwoty(100, 70));
    await wyslij();
    const v2 = (await wBazie()).find((k) => k.wersja === 2 && k.rodzaj === 'zus_spoleczne')!;
    expect(v2.zaplacono_o).not.toBeNull();
    expect(await zaplac('klient-a1', A1, v2.id, false)).toEqual({ ok: true });
    await zatwierdz(kwoty(300, 70));
    await wyslij();
    expect(await poprzednie(3)).toEqual({ ok: true, zaplaty: [] });
  });

  it('cofnięcie zapłaty w bieżącej wersji odsłania wcześniejszą zapłaconą kwotę', async () => {
    await zatwierdz(kwoty(100, 50));
    await wyslij();
    const zaplacono_o = await zaplacSpoleczne();
    await zatwierdz(kwoty(200, 50));
    await wyslij();
    await zaplacSpoleczne();
    await zatwierdz(kwoty(200, 70));
    await wyslij();
    expect(await poprzednie(3)).toEqual({ ok: true, zaplaty: [] });
    const v3 = (await wBazie()).find((k) => k.wersja === 3 && k.rodzaj === 'zus_spoleczne')!;
    expect(await zaplac('klient-a1', A1, v3.id, false)).toEqual({ ok: true });
    expect(await poprzednie(3)).toEqual({ ok: true, zaplaty: [{ rodzaj: 'zus_spoleczne', kwota_gr: 100, zaplacono_o }] });
  });

  it('klient zapłacił dwie różne kwoty: poprzednia to ostatnia z nich', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    await zaplacSpoleczne();
    await zatwierdz(kwoty(200));
    await wyslij();
    const zaplacono_o = await zaplacSpoleczne();
    await zatwierdz(kwoty(300));
    await wyslij();
    expect(await poprzednie(3)).toEqual({ ok: true, zaplaty: [{ rodzaj: 'zus_spoleczne', kwota_gr: 200, zaplacono_o }] });
  });

  it('poprzednią kwotę dostaje tylko członek firmy z aktywną firmą; inna firma nic, bez sesji odmowa', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    await zaplacSpoleczne();
    await zatwierdz(kwoty(300));
    await wyslij();
    expect(await poprzednie(2, 'czlonek-a1')).toMatchObject({ ok: true, zaplaty: [{ kwota_gr: 100 }] });
    for (const [osoba, org] of [['klient-b1', B1], ['klient-b1', A1], ['pracownik-b', A1], ['wlasciciel-a2', A2]] as const) {
      expect(await poprzednie(2, osoba, org), `${osoba} ${org}`).toEqual({ ok: true, zaplaty: [] });
    }
    const anon = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    expect(await czytajPoprzednioZaplacone(anon, MIESIAC, 2)).toEqual({ ok: false, powod: 'brak_dostepu' });
  });

  // ─── Wcześniej wysłana kwota i wcześniejsze miesiące (Z-139, 00288) ───

  const wczesniejsze = async (wersja: number, osoba: Osoba = 'klient-a1', org = A1) =>
    czytajWczesniejWyslane(await jako(osoba, org), MIESIAC, wersja);

  it('poprawiona kwota bez oznaczonej zapłaty: klient dostaje wcześniej wysłaną z dniem wysłania, a niewysłanej nigdy', async () => {
    await zatwierdz(kwoty(112_274, 50));
    await wyslij();
    // Pierwsza wysłana wersja niczego nie dodaje, a zatwierdzonej i niewysłanej nie widać z żadnej strony.
    await zatwierdz(kwoty(777, 50));
    for (const wersja of [1, 2, 3]) for (const osoba of ['klient-a1', 'pracownik-a'] as const) expect(await wczesniejsze(wersja, osoba)).toEqual({ ok: true, kwoty: [] });

    await zatwierdz(kwoty(122_274, 50));
    await wyslij();
    const v1 = (await wBazie()).find((k) => k.wersja === 1 && k.rodzaj === 'zus_spoleczne')!;
    // Wersja 2 (777) nie wyszła, więc jej tu nie ma; zdrowotna się nie zmieniła.
    const oczekiwane = { ok: true, kwoty: [{ rodzaj: 'zus_spoleczne', kwota_gr: 112_274, wyslano_o: v1.wyslano_o, zaplacono_o: null }] };
    for (const osoba of ['klient-a1', 'admin-a1', 'czlonek-a1', 'pracownik-a'] as const) expect(await wczesniejsze(3, osoba), osoba).toEqual(oczekiwane);

    // Ta sama społeczna wysłana drugi raz (zmienia się zdrowotna): dalej ostatnia inna kwota.
    await zatwierdz(kwoty(122_274, 70));
    await wyslij();
    expect(await wczesniejsze(4)).toMatchObject({ ok: true, kwoty: expect.arrayContaining([{ ...oczekiwane.kwoty[0] }, expect.objectContaining({ rodzaj: 'zdrowotna', kwota_gr: 50 })]) });

    // Całą drogą trasy.
    const caller = { db: await jako('klient-a1', A1), headers: {}, requestId: 'r', org: { tenantId: A1, role: 'owner' } } as unknown as MobileCaller;
    const r = await officeAmountsForMobile(caller, new Request(`https://app.example.test/api/mobile/v1/biuro/kwoty?miesiac=${MIESIAC}`));
    expect(((await r.json()) as KwotyBiuraWyslane).pozycje[0]).toMatchObject({ kwotaGr: 122_274, poprzednia: null, wczesniejsza: { kwotaGr: 112_274, wyslanoO: v1.wyslano_o, zaplaconoO: null } });
  });

  it('wcześniejsza kwota oznaczona jako zapłacona ma dzień zapłaty', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    const zaplacono_o = await zaplacSpoleczne();
    await zatwierdz(kwoty(300));
    await wyslij();
    expect(await wczesniejsze(2)).toMatchObject({ ok: true, kwoty: [{ rodzaj: 'zus_spoleczne', kwota_gr: 100, zaplacono_o }] });
  });

  it('wcześniejszych kwot innej firmy nie widzi nikt, bez sesji odmowa', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    await zatwierdz(kwoty(300));
    await wyslij();
    for (const [osoba, org] of [['klient-b1', B1], ['klient-b1', A1], ['pracownik-b', A1], ['wlasciciel-a2', A2]] as const) {
      expect(await wczesniejsze(2, osoba, org), `${osoba} ${org}`).toEqual({ ok: true, kwoty: [] });
    }
    const anon = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    expect(await czytajWczesniejWyslane(anon, MIESIAC, 2)).toEqual({ ok: false, powod: 'brak_dostepu' });
  });

  it('wcześniejsze miesiące: ostatnia wysłana wersja od najstarszego, bez niewysłanych także dla pracownika biura, bez cudzych', async () => {
    const zTerminem = (zus: number, termin: string) => kwoty(zus).map((k) => ({ ...k, termin }));
    const zatwierdzIWyslij = async (zus: number, miesiac: string, termin: string) => {
      await zatwierdz(zTerminem(zus, termin), A1, miesiac);
      await wyslij([A1], miesiac);
    };
    await zatwierdzIWyslij(1, MIESIAC, '2026-12-21');
    await zatwierdzIWyslij(100, '2026-10', '2026-11-20');
    await zatwierdzIWyslij(200, '2026-10', '2026-11-20');
    await zatwierdz(zTerminem(777, '2026-11-20'), A1, '2026-10');
    await zatwierdzIWyslij(300, '2026-09', '2026-10-20');
    await zatwierdz(zTerminem(888, '2026-09-21'), A1, '2026-08');
    await zatwierdzIWyslij(400, '2026-07', '2026-08-20');

    const miesiace = async (osoba: Osoba, org: string) => {
      const w = await czytajWyslaneMiesiace(await jako(osoba, org), A1, '2026-08', MIESIAC);
      return w.ok && w.miesiace.map((m) => [m[0].miesiac, m[0].wersja, m.map((k) => k.kwota_gr).sort((a, b) => a - b)]);
    };
    const swoje = [['2026-09-01', 1, [300, 43_258]], ['2026-10-01', 2, [200, 43_258]]];
    expect(await miesiace('klient-a1', A1)).toEqual(swoje);
    expect(await miesiace('pracownik-a', A1)).toEqual(swoje);
    for (const [osoba, org] of [['klient-b1', B1], ['klient-b1', A1], ['pracownik-b', B1]] as const) expect(await miesiace(osoba, org), osoba).toEqual([]);
  });

  it('trasa: październik poprawiony bez oznaczonej zapłaty jest na liście ze znacznikiem, a po oznaczonej z innym', async () => {
    await zatwierdz(kwoty(1));
    await wyslij();
    const pazdziernik = async (zus: number) => {
      await zatwierdz(kwoty(zus, 0).map((k) => ({ ...k, termin: '2026-11-20' })), A1, '2026-10');
      await wyslij([A1], '2026-10');
    };
    const c = await jako('klient-a1', A1);
    const caller = { db: c, headers: {}, requestId: 'r', org: { tenantId: A1, role: 'owner' } } as unknown as MobileCaller;
    const lista = async () => ((await (await officeAmountsForMobile(caller, new Request('https://app.example.test/api/mobile/v1/biuro/kwoty'))).json()) as KwotyBiuraWyslane).wczesniejsze;
    // Lista ma 12 ostatnich miesięcy, więc dzień jest stały.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-29T10:00:00Z') });
    try {
      const wpis = { miesiac: '2026-10', termin: '2026-11-20' };
      await pazdziernik(43_258);
      expect(await lista()).toEqual([{ ...wpis, doZaplatyGr: 43_258, zmiana: null }]);
      await pazdziernik(90_000);
      expect(await lista()).toEqual([{ ...wpis, doZaplatyGr: 90_000, zmiana: 'bez_oznaczenia' }]);
      const v2 = (await wBazie()).find((k) => k.miesiac === '2026-10-01' && k.wersja === 2 && k.rodzaj === 'zus_spoleczne')!;
      expect(await oznaczKwoteZaplacona(c, v2.id, true)).toEqual({ ok: true });
      expect(await lista()).toBeUndefined();
      await pazdziernik(95_000);
      expect(await lista()).toEqual([{ ...wpis, doZaplatyGr: 95_000, zmiana: 'po_zaplacie' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['klient-a1', A1, 'owner', true],
    ['admin-a1', A1, 'admin', true],
    ['czlonek-a1', A1, 'member', false],
    ['pracownik-a', A1, 'admin', false],
    ['wlasciciel-a2', A2, 'owner', false],
  ] as const)('%s: prawo do „zapłacone” w odpowiedzi i w zapisie jest takie samo', async (osoba, org, rola, moze) => {
    await zatwierdz(kwoty(100), org);
    await wyslij([org]);
    const client = await jako(osoba, org);
    expect(await czyMozeOznaczycZaplate(client, org, rola)).toEqual({ ok: true, moze });

    const caller = { db: client, headers: {}, requestId: 'r', org: { tenantId: org, role: rola } } as unknown as MobileCaller;
    const adres = 'https://app.example.test/api/mobile/v1/biuro/kwoty';
    const odczyt = await officeAmountsForMobile(caller, new Request(`${adres}?miesiac=${MIESIAC}`));
    const tresc = (await odczyt.json()) as KwotyBiuraWyslane;
    expect(tresc).toMatchObject({
      biuro: { nazwa: 'Biuro testowe A' }, miesiac: MIESIAC, stan: 'wyslane', mozeOznaczycZaplate: moze,
      pozycje: [{ rodzaj: 'zus_spoleczne', kwotaGr: 100, termin: '2026-12-21', zaplaconoO: null, poprzednia: null }, { rodzaj: 'zdrowotna', kwotaGr: 43_258 }, {}, {}],
    });

    const [zus] = await wBazie(org);
    const wyslijZaplate = async (zaplacone: boolean, kwotaId = zus.id) =>
      (await officeAmountPaymentFromMobile(caller, kwotaId, new Request(`${adres}/${kwotaId}/zaplata`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ zaplacone }),
      }))).status;
    const data = async () => (await wBazie(org))[0].zaplacono_o;
    expect(await wyslijZaplate(true)).toBe(moze ? 200 : 403);
    const pierwszaData = await data();
    expect(pierwszaData !== null).toBe(moze);
    expect(await wyslijZaplate(true)).toBe(moze ? 200 : 403);
    expect(await data()).toBe(pierwszaData);
    expect(await wyslijZaplate(false)).toBe(moze ? 200 : 403);
    expect(await data()).toBeNull();
    expect(await wyslijZaplate(true, uuid(777))).toBe(404);
  });

  it('kwota cudzej firmy i zastąpiona nowszą wysłaną wersją to 404 bez zapisu', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    const [v1] = await wBazie();
    await zatwierdz(kwoty(300));
    await wyslij();
    const przed = await wBazie();
    for (const [osoba, org] of [['klient-a1', A1], ['klient-b1', B1]] as const) {
      const caller = { db: await jako(osoba, org), headers: {}, requestId: 'r', org: { tenantId: org, role: 'owner' } } as unknown as MobileCaller;
      const r = await officeAmountPaymentFromMobile(caller, v1.id, new Request('https://app.example.test/', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ zaplacone: true }),
      }));
      expect(r.status, osoba).toBe(404);
    }
    expect(await wBazie()).toEqual(przed);
  });

  it('zapis wprost zawsze odrzucony, bez sesji nie ma nic', async () => {
    await zatwierdz(kwoty(100));
    await wyslij();
    const [k] = await wBazie();
    for (const c of [await jako('pracownik-a', A1), await jako('klient-a1', A1)]) {
      const t = () => c.from('biuro_kwoty');
      const { id: _id, ...bezId } = k;
      expect((await t().insert({ ...bezId, wersja: 9 })).error?.code).toBe('42501');
      expect((await t().update({ kwota_gr: 0 }).eq('id', k.id)).error?.code).toBe('42501');
      expect((await t().delete().eq('id', k.id)).error?.code).toBe('42501');
    }
    const anon = createClient(environment!.url, environment!.anonKey, { global: { headers: { 'x-active-org': A1 } } });
    expect((await anon.from('biuro_kwoty').select('id')).error?.code).toBe('42501');
    expect((await anon.rpc('klient_oznacz_zaplacone', { p_id: k.id, p_zaplacone: true })).error?.code).toBe('42501');
    expect((await anon.rpc('moje_wyslane_kwoty')).error?.code).toBe('42501');
  });
});
