import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PgBoss } from 'pg-boss';

import { czytajWpisaneKwoty, wpiszKwoteBiura, wycofajKwoteBiura } from '@/lib/biuro/kwota-biura';
import { potwierdzKwotyProgramu, wyslijKwotyKlientom, zatwierdzMiesiacKlienta, type KwotaDoZatwierdzenia, type RodzajKwoty } from '@/lib/biuro/kwoty-zapis';
import { biezacyMiesiac } from '@/lib/biuro/stan-miesiaca';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';
import { zatwierdzZSerwera } from './helpers/zatwierdz-z-serwera';

/**
 * 00271 na prawdziwej bazie (Z-103): kwoty składek wpisane z programu biura i odmowy
 * `biuro_zatwierdz_miesiac` wywołanego wprost, z pominięciem akcji. Na końcu 00296 i krok 2 (Z-178): kwoty programu potwierdzone przez serwer.
 *
 * FIRMA (działalność) i SPOLKA to klienci biura A. `pracownik-b` pracuje w biurze B i ma w FIRMIE
 * aktywne membership, tak jak pracownik poprzedniego biura, któremu nikt go jeszcze nie odebrał.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const hasDirectDb = hasDatabase && Boolean(process.env.RLS_TEST_DATABASE_URL?.trim());
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const opcje = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey, opcje) : (null as unknown as SupabaseClient);

const uuid = (n: number) => `00271271-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO_A, BIURO_B, FIRMA, SPOLKA] = [uuid(901), uuid(902), uuid(1), uuid(2)] as const;
const FIRMY = [FIRMA, SPOLKA];
const MIESIAC = '2026-11';
const PASS = 'RlsBiuroWpisane2026Aa!';
const OSOBY = ['pracownik-a', 'drugi-a', 'pracownik-b', 'klient'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const sesje = {} as Record<Osoba, SupabaseClient>;
const email = (o: Osoba) => `rls-biuro-wpisane-${o}@ksef-saas.test`;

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
  for (const tabela of ['biuro_kwoty_wpisane', 'biuro_kwoty', 'biuro_miesiace', 'biuro_kwoty_policzone']) {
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

const gdzie = (rodzaj: RodzajKwoty = 'zdrowotna', tenantId: string = FIRMA) => ({ tenantId, miesiac: MIESIAC, rodzaj });
const wpisz = (osoba: Osoba, gr: number, rodzaj?: RodzajKwoty) => wpiszKwoteBiura(sesje[osoba], gdzie(rodzaj), gr);
const obowiazuja = async (osoba: Osoba, biuro: string = BIURO_A) => (await czytajWpisaneKwoty(sesje[osoba], FIRMA, MIESIAC, biuro)).map((w) => [w.rodzaj, w.kwota_gr, w.wpisal]);
async function wBazie() {
  const { data, error } = await admin.from('biuro_kwoty_wpisane').select('*').eq('tenant_id', FIRMA).order('wpisano_o');
  if (error) throw error;
  return data as Record<string, unknown>[];
}
/** Wpisy firmy o kwotach biura, od `od`-tego: dziennika nie da się czyścić między testami. */
async function wpisy(od = 0) {
  const { data, error } = await admin.from('audit_logs').select('user_id, action, metadata').eq('tenant_id', FIRMA).like('action', 'biuro.amount_%').order('created_at');
  if (error) throw error;
  return data.slice(od);
}

const kwoty = (zus: number, zdrowotna: number): KwotaDoZatwierdzenia[] => [
  { rodzaj: 'zus_spoleczne', kwota_gr: zus, termin: '2026-12-21' },
  { rodzaj: 'zdrowotna', kwota_gr: zdrowotna, termin: '2026-12-21' },
];
/** Z numerami zapisu serwera, więc odmowa dotyczy tego, co sprawdza test, a nie braku potwierdzenia (Z-178). */
const zatwierdzWprost = async (lista: KwotaDoZatwierdzenia[], tenant: string = FIRMA, miesiac = MIESIAC) => {
  const policzone = await potwierdzKwotyProgramu(admin, { userId: id['pracownik-a'], tenantId: tenant, miesiac }, lista);
  if (!policzone.ok) throw new Error(policzone.powod);
  return sesje['pracownik-a'].rpc('biuro_zatwierdz_miesiac', { p_tenant: tenant, p_miesiac: `${miesiac}-01`, p_kwoty: policzone.kwoty });
};
async function zatwierdzone() {
  const { data, error } = await admin.from('biuro_kwoty').select('wersja, rodzaj, kwota_gr, zrodlo').eq('tenant_id', FIRMA).order('wersja').order('rodzaj');
  if (error) throw error;
  return data.map((k) => [k.wersja, k.rodzaj, k.kwota_gr, k.zrodlo]);
}

describe.skipIf(!hasDatabase)('00271: kwota z programu biura na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const o of OSOBY) id[o] = await userId(email(o));
    await sprzatnij();
    const osoby = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' });
    if (osoby.error) throw osoby.error;
    const firmy = await admin.from('tenants').upsert([{ id: FIRMA, nip: '9450000088', name: 'Klient' }, { id: SPOLKA, nip: '9450000094', name: 'Spółka' }]);
    if (firmy.error) throw firmy.error;
    const czlonek = (organization_id: string, osoba: Osoba, role: string) => ({ organization_id, user_id: id[osoba], role, status: 'active' });
    await zapisz('memberships', [
      czlonek(FIRMA, 'klient', 'owner'), czlonek(FIRMA, 'pracownik-a', 'accountant'), czlonek(FIRMA, 'drugi-a', 'accountant'),
      czlonek(FIRMA, 'pracownik-b', 'accountant'), czlonek(SPOLKA, 'pracownik-a', 'accountant'),
    ]);
    await zapisz('biura', [{ id: BIURO_A, nazwa: 'Biuro testowe A' }, { id: BIURO_B, nazwa: 'Biuro testowe B' }]);
    await zapisz('biuro_pracownicy', [
      { biuro_id: BIURO_A, user_id: id['pracownik-a'], rola: 'pracownik' }, { biuro_id: BIURO_A, user_id: id['drugi-a'], rola: 'pracownik' },
      { biuro_id: BIURO_B, user_id: id['pracownik-b'], rola: 'pracownik' },
    ]);
    await zapisz('biuro_klienci', [{ biuro_id: BIURO_A, tenant_id: FIRMA, rodzaj: 'dzialalnosc' }, { biuro_id: BIURO_A, tenant_id: SPOLKA, rodzaj: 'spolka' }]);
    for (const o of OSOBY) {
      sesje[o] = createClient(environment!.url, environment!.anonKey, { ...opcje, global: { headers: { 'x-active-org': FIRMA } } });
      const { error } = await sesje[o].auth.signInWithPassword({ email: email(o), password: PASS });
      if (error) throw error;
    }
  }, 60_000);

  beforeEach(wyczysc);
  afterAll(async () => {
    vi.restoreAllMocks();
    if (hasDatabase) await sprzatnij();
  });

  describe('zatwierdzenie wywołane wprost', () => {
    it.each<[string, () => ReturnType<typeof zatwierdzWprost>]>([
      ['spółka', () => zatwierdzWprost(kwoty(1, 1), SPOLKA)],
      ['miesiąc, który trwa', () => zatwierdzWprost(kwoty(1, 1).map((k) => ({ ...k, termin: '2099-01-20' })), FIRMA, biezacyMiesiac())],
      ['sam ZUS', () => zatwierdzWprost(kwoty(1, 1).slice(0, 1))],
      ['sama zdrowotna', () => zatwierdzWprost(kwoty(1, 1).slice(1))],
      ['nieznane źródło', () => zatwierdzWprost(kwoty(1, 1).map((k) => ({ ...k, zrodlo: 'inne' as 'program' })))],
      ['ta sama składka dwa razy', () => zatwierdzWprost([kwoty(1, 1)[0]!, kwoty(1, 1)[0]!])],
    ])('odmowa: %s', async (_opis, wywolaj) => {
      expect((await wywolaj()).error?.code).toBe('22023');
      const { data } = await admin.from('biuro_miesiace').select('id').in('tenant_id', FIRMY);
      expect(data).toEqual([]);
      expect(await zatwierdzone()).toEqual([]);
    });

    it('przy każdej kwocie jest zapisane, skąd jest; decyduje baza, a nie żądanie', async () => {
      await wpisz('pracownik-a', 85_894);
      expect((await zatwierdzWprost(kwoty(42_086, 85_894))).error).toBeNull();
      expect(await zatwierdzone()).toEqual([[1, 'zdrowotna', 85_894, 'biuro'], [1, 'zus_spoleczne', 42_086, 'program']]);
      // Te same kwoty jeszcze raz to ta sama wersja, ale źródło jest z chwili zatwierdzenia.
      await wycofajKwoteBiura(sesje['pracownik-a'], gdzie());
      await wpisz('pracownik-a', 42_086, 'zus_spoleczne');
      expect((await zatwierdzWprost(kwoty(42_086, 85_894))).error).toBeNull();
      expect(await zatwierdzone()).toEqual([[1, 'zdrowotna', 85_894, 'program'], [1, 'zus_spoleczne', 42_086, 'biuro']]);
    });

    it.skipIf(!hasDirectDb)('zatwierdzenie czeka na trwającą zmianę kwoty i widzi ją po niej', async () => {
      await wpisz('pracownik-a', 100);
      const boss = new PgBoss({ connectionString: getRlsTestDatabaseUrl(), schema: 'pgboss', schedule: false, supervise: false });
      await boss.start();
      try {
        const db = boss.getDb() as unknown as { executeSql(text: string): Promise<unknown> };
        // Zmiana kwoty, która trzyma miesiąc przez sekundę przed końcem transakcji.
        const zmiana = db.executeSql(`BEGIN;
          SELECT pg_advisory_xact_lock(hashtextextended('biuro_kwoty:${FIRMA}:2026-11-01', 0));
          UPDATE public.biuro_kwoty_wpisane SET kwota_gr = 200 WHERE tenant_id = '${FIRMA}';
          SELECT pg_sleep(1);
          COMMIT;`);
        await new Promise((r) => setTimeout(r, 400));
        expect(await zatwierdzZSerwera(admin, sesje['pracownik-a'], FIRMA, MIESIAC, kwoty(42_086, 100), { koszty: [], sprzedaz: [] })).toEqual({ ok: false, powod: 'zmienione' });
        await zmiana;
      } finally {
        await boss.stop({ graceful: false, close: true });
      }
    });

    it('klient, który płaci samą zdrowotną (ulga na start, etat obok): składki społeczne 0 gr przechodzą', async () => {
      expect((await zatwierdzWprost(kwoty(0, 49_835))).error).toBeNull();
      expect(await zatwierdzone()).toEqual([[1, 'zdrowotna', 49_835, 'program'], [1, 'zus_spoleczne', 0, 'program']]);
    });

    it.each<[string, KwotaDoZatwierdzenia[]]>([
      ['inna kwota niż wpisana', kwoty(42_086, 49_835)],
      ['wpisana podana jako kwota programu', kwoty(42_086, 85_894).map((k) => ({ ...k, zrodlo: 'program' }))],
    ])('kwota zmieniona między odczytem a zapisem, %s: odmowa bez śladu', async (_opis, lista) => {
      await wpisz('pracownik-a', 85_894);
      expect(await zatwierdzZSerwera(admin, sesje['pracownik-a'], FIRMA, MIESIAC, lista, { koszty: [], sprzedaz: [] })).toEqual({ ok: false, powod: 'zmienione' });
      expect(await zatwierdzone()).toEqual([]);
    });

    it('kwota programu podana jako wpisana: odmowa bez śladu, także z zapisem serwera', async () => {
      await wpisz('pracownik-a', 85_894);
      const policzone = await potwierdzKwotyProgramu(admin, { userId: id['pracownik-a'], tenantId: FIRMA, miesiac: MIESIAC }, kwoty(42_086, 85_894));
      if (!policzone.ok) throw new Error(policzone.powod);
      const lista = policzone.kwoty.map((k) => ({ ...k, zrodlo: 'biuro' as const }));
      expect(await zatwierdzMiesiacKlienta(sesje['pracownik-a'], FIRMA, MIESIAC, lista, { koszty: [], sprzedaz: [] })).toEqual({ ok: false, powod: 'zmienione' });
      expect(await zatwierdzone()).toEqual([]);
    });
  });

  it('kwota zmieniona po zatwierdzeniu wstrzymuje wysłanie do ponownego zatwierdzenia; wysłana wersja się nie zmienia', async () => {
    const zatwierdz = async (zdrowotna: number) => expect((await zatwierdzWprost(kwoty(42_086, zdrowotna))).error).toBeNull();
    const wyslij = async () => {
      const w = await wyslijKwotyKlientom(sesje['pracownik-a'], [FIRMA], MIESIAC);
      return w.ok && w.wyniki.get(FIRMA);
    };
    const klientWidzi = async () => (await sesje.klient.from('biuro_kwoty').select('kwota_gr').eq('rodzaj', 'zdrowotna')).data;

    await zatwierdz(49_835);
    await wpisz('pracownik-a', 85_894);
    expect([await wyslij(), await klientWidzi()]).toEqual(['niezatwierdzony', []]);
    await zatwierdz(85_894);
    await wycofajKwoteBiura(sesje['pracownik-a'], gdzie());
    expect([await wyslij(), await klientWidzi()]).toEqual(['niezatwierdzony', []]);
    await wpisz('pracownik-a', 85_894);
    expect([await wyslij(), await klientWidzi()]).toEqual(['wyslano', [{ kwota_gr: 85_894 }]]);
    // Drugie kliknięcie po wysłaniu działa dalej, a nowa kwota czeka na zatwierdzenie.
    expect(await wyslij()).toBe('wyslano');
    await wpisz('pracownik-a', 90_000);
    expect([await wyslij(), await klientWidzi()]).toEqual(['niezatwierdzony', [{ kwota_gr: 85_894 }]]);
    // Ta sama kwota zatwierdzona jako kwota programu nie zmienia źródła w wersji, którą klient już ma.
    await wycofajKwoteBiura(sesje['pracownik-a'], gdzie());
    await zatwierdz(85_894);
    expect(await zatwierdzone()).toContainEqual([2, 'zdrowotna', 85_894, 'biuro']);
  });

  it('poprawka i wycofanie zostawiają ślad, ponowienie nic nie zmienia, a dziennik nie ma kwoty', async () => {
    const od = (await wpisy()).length;
    expect(await wpisz('pracownik-a', 85_894)).toEqual({ ok: true });
    expect(await wpisz('drugi-a', 85_894)).toEqual({ ok: true });
    expect(await obowiazuja('drugi-a')).toEqual([['zdrowotna', 85_894, id['pracownik-a']]]);
    expect(await wpisz('drugi-a', 0)).toEqual({ ok: true });
    expect(await obowiazuja('pracownik-a')).toEqual([['zdrowotna', 0, id['drugi-a']]]);
    expect(await wycofajKwoteBiura(sesje['pracownik-a'], gdzie())).toEqual({ ok: true });
    expect(await wycofajKwoteBiura(sesje['pracownik-a'], gdzie())).toEqual({ ok: true });
    expect(await obowiazuja('pracownik-a')).toEqual([]);
    expect(await wBazie()).toMatchObject([
      { kwota_gr: 85_894, wpisal: id['pracownik-a'], wycofal: id['drugi-a'], wycofano_o: expect.any(String) },
      { kwota_gr: 0, wpisal: id['drugi-a'], wycofal: id['pracownik-a'], wycofano_o: expect.any(String) },
    ]);
    const wpis = (action: string, osoba: Osoba) => ({ user_id: id[osoba], action: `biuro.amount_${action}`, metadata: { miesiac: '2026-11-01', rodzaj: 'zdrowotna' } });
    expect(await wpisy(od)).toEqual([wpis('entered', 'pracownik-a'), wpis('entered', 'drugi-a'), wpis('withdrawn', 'pracownik-a')]);
  });

  it('dwa zapisy naraz: obowiązuje jedna kwota, a ślad jest po obu', async () => {
    const od = (await wpisy()).length;
    expect(await Promise.all([wpisz('pracownik-a', 100), wpisz('drugi-a', 200)])).toEqual([{ ok: true }, { ok: true }]);
    const wiersze = await wBazie();
    expect(wiersze.map((w) => w.kwota_gr).sort()).toEqual([100, 200]);
    expect(wiersze.filter((w) => w.wycofano_o === null)).toHaveLength(1);
    expect(await wpisy(od)).toHaveLength(2);
  });

  it.each<Osoba>(['klient', 'pracownik-b'])('%s nie wpisze, nie wycofa i nie zobaczy kwoty', async (osoba) => {
    await wpisz('pracownik-a', 85_894);
    const przed = await wBazie();
    const odmowa = { ok: false, powod: 'brak_dostepu' };
    expect(await wpisz(osoba, 1)).toEqual(odmowa);
    expect(await wycofajKwoteBiura(sesje[osoba], gdzie())).toEqual(odmowa);
    expect((await sesje[osoba].from('biuro_kwoty_wpisane').select('*')).data).toEqual([]);
    // Dziennik klient widzi, ale kwoty w nim nie ma.
    const dziennik = await sesje[osoba].from('audit_logs').select('action, metadata').eq('tenant_id', FIRMA).like('action', 'biuro.%');
    expect(JSON.stringify(dziennik.data ?? [])).not.toMatch(/85\D?894/);
    expect(await wBazie()).toEqual(przed);
  });

  it('po zmianie biura kwota poprzedniego nie obowiązuje, a poprzednie już jej nie zmieni', async () => {
    await wpisz('pracownik-a', 85_894);
    const przenies = async (biuro_id: string) => expect((await admin.from('biuro_klienci').update({ biuro_id }).eq('tenant_id', FIRMA)).error).toBeNull();
    await przenies(BIURO_B);
    try {
      const odmowa = { ok: false, powod: 'brak_dostepu' };
      expect([await wpisz('pracownik-a', 1), await wycofajKwoteBiura(sesje['pracownik-a'], gdzie())]).toEqual([odmowa, odmowa]);
      expect((await sesje['pracownik-a'].from('biuro_kwoty_wpisane').select('*')).data).toEqual([]);
      expect((await sesje['pracownik-b'].from('biuro_kwoty_wpisane').select('*')).data).toEqual([]);
      // Nowe biuro zatwierdza kwotę programu, choć poprzednie wpisało inną.
      const zProgramu = kwoty(42_086, 49_835).map((k) => ({ ...k, zrodlo: 'program' as const }));
      expect(await zatwierdzZSerwera(admin, sesje['pracownik-b'], FIRMA, MIESIAC, zProgramu, { koszty: [], sprzedaz: [] })).toEqual({ ok: true, wersja: 1 });
      expect(await wycofajKwoteBiura(sesje['pracownik-b'], gdzie())).toEqual({ ok: true });
      expect((await wBazie())[0]).toMatchObject({ wycofano_o: null });
      expect(await wpisz('pracownik-b', 90_000)).toEqual({ ok: true });
      expect(await obowiazuja('pracownik-b', BIURO_B)).toEqual([['zdrowotna', 90_000, id['pracownik-b']]]);
      expect(await wBazie()).toHaveLength(2);
    } finally {
      await przenies(BIURO_A);
    }
  });

  it('zła kwota, rodzaj, miesiąc i spółka: odmowa; zapis do tabeli wprost też', async () => {
    const c = sesje['pracownik-a'];
    const dobre = { p_tenant: FIRMA, p_miesiac: '2026-11-01', p_rodzaj: 'zdrowotna', p_kwota_gr: 1 };
    for (const zle of [{ p_kwota_gr: -1 }, { p_kwota_gr: 1.5 }, { p_kwota_gr: null }, { p_rodzaj: 'vat' }, { p_miesiac: '2026-11-02' }, { p_tenant: SPOLKA }]) {
      expect((await c.rpc('biuro_wpisz_kwote', { ...dobre, ...zle })).error?.code, JSON.stringify(zle)).toMatch(/^(22023|22P02|23514)$/);
    }
    expect((await c.from('biuro_kwoty_wpisane').insert({ tenant_id: FIRMA, miesiac: '2026-11-01', rodzaj: 'zdrowotna', kwota_gr: 1 })).error?.code).toBe('42501');
    const anon = createClient(environment!.url, environment!.anonKey, opcje);
    expect((await anon.rpc('biuro_wpisz_kwote', dobre)).error?.code).toBe('42501');
    expect(await wBazie()).toEqual([]);
  });

  describe('kwota programu potwierdzona przez serwer (00296 i krok 2, Z-178)', () => {
    type Gdzie = { osoba?: Osoba; tenantId?: string; miesiac?: string };
    const BEZ = { koszty: [], sprzedaz: [] };
    const DWIE = [['zus_spoleczne', 42_086], ['zdrowotna', 49_835]] as const;
    type Zrodlo = 'program' | 'biuro';
    const zeZrodlem = (zus: Zrodlo, zdrowotna: Zrodlo) => kwoty(42_086, 49_835).map((k, i) => ({ ...k, zrodlo: [zus, zdrowotna][i]! }));
    const Z_PROGRAMU = zeZrodlem('program', 'program');
    /** Droga serwera: te same dwa kroki co w `zatwierdzMiesiacAction`. */
    const potwierdz = async (lista: KwotaDoZatwierdzenia[], { osoba = 'pracownik-a', tenantId = FIRMA, miesiac = MIESIAC }: Gdzie = {}) => {
      const wynik = await potwierdzKwotyProgramu(admin, { userId: id[osoba], tenantId, miesiac }, lista);
      if (!wynik.ok) throw new Error(wynik.powod);
      return wynik.kwoty;
    };
    const zatwierdz = (lista: KwotaDoZatwierdzenia[], osoba: Osoba = 'pracownik-a') => zatwierdzMiesiacKlienta(sesje[osoba], FIRMA, MIESIAC, lista, BEZ);
    const potwierdzenia = async () => (await admin.from('biuro_kwoty_policzone').select('rodzaj').eq('tenant_id', FIRMA)).data;
    const ZMIENIONE = { ok: false, powod: 'zmienione' };

    it.each<[Zrodlo, Zrodlo]>([['program', 'program'], ['biuro', 'biuro'], ['program', 'biuro'], ['biuro', 'program']])(
      'społeczne: %s, zdrowotna: %s: zatwierdza, a te same kwoty nie tworzą wersji i nie cofają wysłania',
      async (zus, zdrowotna) => {
        const zrodla = { zus_spoleczne: zus, zdrowotna };
        for (const [rodzaj, gr] of DWIE) if (zrodla[rodzaj] === 'biuro') expect(await wpisz('pracownik-a', gr, rodzaj)).toEqual({ ok: true });
        const lista = zeZrodlem(zus, zdrowotna);
        const zapisane = [[1, 'zdrowotna', 49_835, zdrowotna], [1, 'zus_spoleczne', 42_086, zus]];

        expect(await zatwierdz(await potwierdz(lista))).toEqual({ ok: true, wersja: 1 });
        expect(await zatwierdzone()).toEqual(zapisane);
        await wyslijKwotyKlientom(sesje['pracownik-a'], [FIRMA], MIESIAC);
        const wyslano = async () => (await admin.from('biuro_kwoty').select('rodzaj, wyslano_o').eq('tenant_id', FIRMA).order('rodzaj')).data;
        const przed = await wyslano();
        expect(przed!.every((k) => k.wyslano_o !== null)).toBe(true);

        expect(await zatwierdz(await potwierdz(lista))).toEqual({ ok: true, wersja: 1 });
        expect(await zatwierdzone()).toEqual(zapisane);
        expect(await wyslano()).toEqual(przed);
        expect(await potwierdzenia()).toEqual([]);
      },
    );

    // Jedna składka ma numer zapisu z inną kwotą albo innej składki, a druga swój własny, poprawny.
    const zCudzymNumerem = async (rodzaj: RodzajKwoty, inne: KwotaDoZatwierdzenia[]) =>
      (await potwierdz(Z_PROGRAMU)).map((k, i) => (k.rodzaj === rodzaj ? { ...k, potwierdzenie: inne[i]!.potwierdzenie } : k));
    const inneKwoty = kwoty(42_087, 49_836).map((k) => ({ ...k, zrodlo: 'program' as const }));
    const ODMOWY: [string, () => Promise<KwotaDoZatwierdzenia[]>][] = [
      ['inna kwota społecznych', async () => zCudzymNumerem('zus_spoleczne', await potwierdz(inneKwoty))],
      ['inna kwota zdrowotnej', async () => zCudzymNumerem('zdrowotna', await potwierdz(inneKwoty))],
      ['inna osoba', async () => potwierdz(Z_PROGRAMU, { osoba: 'drugi-a' })],
      ['inna firma tej samej osoby', async () => potwierdz(Z_PROGRAMU, { tenantId: SPOLKA })],
      ['inny miesiąc', async () => potwierdz(Z_PROGRAMU, { miesiac: '2026-10' })],
      ['numer drugiej składki', async () => zCudzymNumerem('zus_spoleczne', (await potwierdz(kwoty(42_086, 42_086))).reverse())],
      ['nieistniejący numer', async () => Z_PROGRAMU.map((k) => ({ ...k, potwierdzenie: uuid(999) }))],
      ['sprzed 6 minut', async () => {
        const wiersze = DWIE.map(([rodzaj, kwota_gr], i) => ({
          id: uuid(700 + i), user_id: id['pracownik-a'], tenant_id: FIRMA, miesiac: `${MIESIAC}-01`, rodzaj, kwota_gr, policzono_o: new Date(Date.now() - 6 * 60_000).toISOString(),
        }));
        await zapisz('biuro_kwoty_policzone', wiersze);
        return Z_PROGRAMU.map((k, i) => ({ ...k, potwierdzenie: wiersze[i]!.id }));
      }],
    ];
    it.each(ODMOWY)('%s: odmowa przy pierwszym i ponownym zatwierdzeniu, nic się nie zapisuje', async (_opis, lista) => {
      expect(await zatwierdz(await lista())).toEqual(ZMIENIONE);
      expect(await zatwierdzone()).toEqual([]);
      await wyczysc();
      // Ponowne zatwierdzenie tych samych kwot.
      expect(await zatwierdz(await potwierdz(Z_PROGRAMU))).toEqual({ ok: true, wersja: 1 });
      const przed = (await admin.from('biuro_miesiace').select('*').eq('tenant_id', FIRMA)).data;
      expect(await zatwierdz(await lista())).toEqual(ZMIENIONE);
      expect((await admin.from('biuro_miesiace').select('*').eq('tenant_id', FIRMA)).data).toEqual(przed);
    });

    it('potwierdzenie działa raz, także przy tych samych kwotach, a dwa osobne naraz nie przeszkadzają sobie', async () => {
      const lista = await potwierdz(Z_PROGRAMU);
      expect(await zatwierdz(lista)).toEqual({ ok: true, wersja: 1 });
      expect(await zatwierdz(lista)).toEqual(ZMIENIONE);
      const [a, b] = [await potwierdz(Z_PROGRAMU), await potwierdz(Z_PROGRAMU)];
      expect(await Promise.all([zatwierdz(a), zatwierdz(b)])).toEqual([{ ok: true, wersja: 1 }, { ok: true, wersja: 1 }]);
      const jedna = await potwierdz(Z_PROGRAMU);
      const naraz = await Promise.all([zatwierdz(jedna), zatwierdz(jedna)]);
      expect(naraz.filter((w) => w.ok)).toHaveLength(1);
    });

    it('przeterminowane potwierdzenia, także innych osób, znikają przy następnym zatwierdzeniu, a ważne cudze zostaje', async () => {
      const dawno = new Date(Date.now() - 6 * 60_000).toISOString();
      const wiersz = { tenant_id: FIRMA, miesiac: '2026-10-01', rodzaj: 'zdrowotna', kwota_gr: 1, policzono_o: dawno };
      await zapisz('biuro_kwoty_policzone', [{ ...wiersz, user_id: id['pracownik-a'] }, { ...wiersz, user_id: id['drugi-a'] }]);
      await potwierdz(Z_PROGRAMU.slice(0, 1), { osoba: 'drugi-a' });
      expect(await zatwierdz(await potwierdz(Z_PROGRAMU))).toMatchObject({ ok: true });
      expect((await admin.from('biuro_kwoty_policzone').select('user_id, kwota_gr').eq('tenant_id', FIRMA)).data).toEqual([{ user_id: id['drugi-a'], kwota_gr: 42_086 }]);
    });

    it('kwota wpisana albo wycofana po policzeniu: ta sama odmowa co dotąd', async () => {
      const zProgramu = await potwierdz(Z_PROGRAMU);
      await wpisz('pracownik-a', 49_835);
      expect(await zatwierdz(zProgramu)).toEqual(ZMIENIONE);
      const zBiurem = await potwierdz(zeZrodlem('program', 'biuro'));
      expect(await wycofajKwoteBiura(sesje['pracownik-a'], gdzie())).toEqual({ ok: true });
      expect(await zatwierdz(zBiurem)).toEqual(ZMIENIONE);
      expect(await zatwierdzone()).toEqual([]);
    });

    it.each<Osoba>(['klient', 'pracownik-b'])('%s: odmowa także z potwierdzeniem na swoje nazwisko', async (osoba) => {
      expect(await zatwierdz(await potwierdz(Z_PROGRAMU, { osoba }), osoba)).toEqual({ ok: false, powod: 'brak_dostepu' });
      expect(await zatwierdzone()).toEqual([]);
    });

    it('w dzienniku stoi pracownik i miesiąc, bez kwoty i numeru potwierdzenia', async () => {
      const wpisyZatwierdzenia = async () => {
        const { data, error } = await admin.from('audit_logs').select('user_id, metadata').eq('tenant_id', FIRMA).eq('action', 'biuro.month_approved').order('created_at');
        if (error) throw error;
        return data;
      };
      const od = (await wpisyZatwierdzenia()).length;
      expect(await zatwierdz(await potwierdz(Z_PROGRAMU, { osoba: 'drugi-a' }), 'drugi-a')).toMatchObject({ ok: true });
      expect((await wpisyZatwierdzenia()).slice(od)).toEqual([{ user_id: id['drugi-a'], metadata: { miesiac: '2026-11-01' } }]);
    });

    it.each<Osoba>(['pracownik-a', 'klient'])('%s nie czyta, nie zapisuje i nie kasuje potwierdzeń ani nie woła funkcji sprawdzającej', async (osoba) => {
      await potwierdz(Z_PROGRAMU, { osoba });
      const tabela = () => sesje[osoba].from('biuro_kwoty_policzone');
      const wiersz = { user_id: id[osoba], tenant_id: FIRMA, miesiac: '2026-11-01', rodzaj: 'zdrowotna', kwota_gr: 1 };
      expect((await tabela().select('id')).error?.code).toBe('42501');
      expect((await tabela().insert(wiersz)).error?.code).toBe('42501');
      expect((await tabela().update({ kwota_gr: 1 }).eq('tenant_id', FIRMA)).error?.code).toBe('42501');
      expect((await tabela().delete().eq('tenant_id', FIRMA)).error?.code).toBe('42501');
      const wprost = { p_user: id[osoba], p_biuro: BIURO_A, p_tenant: FIRMA, p_miesiac: '2026-11-01', p_kwoty: Z_PROGRAMU };
      expect((await sesje[osoba].rpc('biuro_sprawdz_policzone', wprost)).error?.code).toBe('42501');
      expect(await potwierdzenia()).toHaveLength(2);
    });

    describe.each<[string, Record<string, unknown>]>([
      ['biuro_zatwierdz_miesiac', {}],
      ['biuro_zatwierdz_miesiac_z_dokumentami', { p_dokumenty: BEZ }],
      ['biuro_zatwierdz_miesiac_sprawdzony', { p_dokumenty: BEZ, p_sprawdzone: [] }],
    ])('%s bez potwierdzenia, tak jak woła poprzednie wydanie (krok 2)', (funkcja, reszta) => {
      const wprost = (p_kwoty: unknown) => sesje['pracownik-a'].rpc(funkcja, { p_tenant: FIRMA, p_miesiac: `${MIESIAC}-01`, p_kwoty, ...reszta });
      const wpiszBiura = async (zus: Zrodlo, zdrowotna: Zrodlo) => {
        if (zus === 'biuro') expect(await wpisz('pracownik-a', 42_086, 'zus_spoleczne')).toEqual({ ok: true });
        if (zdrowotna === 'biuro') expect(await wpisz('pracownik-a', 49_835)).toEqual({ ok: true });
      };
      const stan = async () => ({ kwoty: await zatwierdzone(), miesiace: (await admin.from('biuro_miesiace').select('*').eq('tenant_id', FIRMA)).data });

      it.each<[string, Zrodlo, Zrodlo]>([
        ['społeczne z programu', 'program', 'biuro'],
        ['zdrowotna z programu', 'biuro', 'program'],
        ['obie z programu', 'program', 'program'],
      ])('%s: odmowa przy pierwszym i ponownym zatwierdzeniu tych samych kwot, nic się nie zapisuje', async (_opis, zus, zdrowotna) => {
        await wpiszBiura(zus, zdrowotna);
        const lista = zeZrodlem(zus, zdrowotna);
        const bezZrodla = lista.map(({ zrodlo: _zrodlo, ...k }) => k);
        for (const p_kwoty of [lista, bezZrodla]) expect((await wprost(p_kwoty)).error?.message).toBe('amounts_changed');
        expect(await stan()).toEqual({ kwoty: [], miesiace: [] });

        expect(await zatwierdz(await potwierdz(lista))).toEqual({ ok: true, wersja: 1 });
        const przed = await stan();
        for (const p_kwoty of [lista, bezZrodla]) expect((await wprost(p_kwoty)).error?.message).toBe('amounts_changed');
        expect(await stan()).toEqual(przed);
      });

      it('obie kwoty z programu biura: zatwierdza jak dotąd, a niezgodne z wpisanymi odrzuca', async () => {
        await wpiszBiura('biuro', 'biuro');
        const lista = zeZrodlem('biuro', 'biuro');
        for (const nr of [0, 1]) {
          expect((await wprost(lista.map((k, i) => (i === nr ? { ...k, kwota_gr: k.kwota_gr + 1 } : k)))).error?.message).toBe('amounts_changed');
        }
        expect(await zatwierdzone()).toEqual([]);
        for (let i = 0; i < 2; i++) expect(await wprost(lista)).toMatchObject({ data: 1, error: null });
        expect(await zatwierdzone()).toEqual([[1, 'zdrowotna', 49_835, 'biuro'], [1, 'zus_spoleczne', 42_086, 'biuro']]);
      });
    });
  });
});
