import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Job, PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Z-041 na prawdziwej bazie i prawdziwym pg-boss: zlecenie, przebieg zadania tak jak w workerze
 * (`wrapHandler`), stan dla ekranu i to, co po resecie jest w bazie.
 * Atrapy: sesja serwera (logowanie hasłem zamiast ciasteczka), flagi globalne, wspólne w bazie testowej, i magazyn plików logo.
 */
const m = vi.hoisted(() => ({ admin: null as unknown, klient: null as unknown as (org: string) => Promise<unknown>, magazyn: null as unknown as Magazyn }));
// Runner bierze klienta z `admin`, a ten tylko przekazuje go z `server`. Atrapa w obu, żeby błąd wstawiony niżej na pewno trafił do zadania.
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.admin }));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: (org: string) => m.klient(org), createAdminClient: () => m.admin }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/storage/r2-client', () => ({ getR2Client: () => klientMagazynu(m.magazyn), getR2Config: () => KONFIGURACJA_MAGAZYNU }));
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => ({
  ...(await oryginal<object>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled',
}));

import { zapiszKontroleJpk } from '@/lib/biuro/kontrola-jpk-zapis';
import { wyslijKwotyKlientom } from '@/lib/biuro/kwoty-zapis';
import { BIURO_ID, FIRMY_DEMO, KLIENT_EMAIL, KLIENT_ID, KONTO_EMAIL, KONTO_ID, NR_KLIENTA } from '@/lib/demo/biuro/dane';
import { zalozBiuroDemo } from '@/lib/demo/biuro/zalozenie';
import { approveFloProposal } from '@/lib/flo/approve-proposal';
import { listOpen } from '@/lib/flo/proposals';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { stanResetuDemo, zlecResetDemo } from '@/lib/jobs/biuro-demo-reset';
import { ensureQueue, startBoss, stopBoss } from '@/lib/jobs/boss';
import { withJobsTransaction } from '@/lib/jobs/enqueue';
import '@/lib/jobs/handlers/biuro-demo';
import { getRegisteredJobs } from '@/lib/jobs/registry';
import { wrapHandler } from '@/lib/jobs/run-job';
import { runBiuroDemoReset } from '@/lib/jobs/runners/biuro-demo-reset';
import { kluczLogo, usunBiuroDemo } from '@/scripts/demo/biuro-demo';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';
import { zatwierdzZSerwera } from './helpers/zatwierdz-z-serwera';
import { KONFIGURACJA_MAGAZYNU, bladMagazynu, klientMagazynu, nowyMagazyn, type Magazyn } from './helpers/magazyn-atrapa';
import { klientFirmyZSesji, policzStany, stanyBiura } from './helpers/stany-biura';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim() &&
    process.env.RLS_TEST_DATABASE_URL?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const bezSesji = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey, bezSesji) : (null as unknown as SupabaseClient);
m.admin = admin;
m.magazyn = nowyMagazyn();

const KOLEJKA = 'biuro.demo-reset.requested';
/** Własny schemat: zadanie z `pgboss` na wspólnej lokalnej bazie mógłby wziąć cudzy worker. */
const SCHEMAT = 'pgboss_rls_demo_reset';
const MIESIAC = '2026-11';
const HASLA = { [KONTO_EMAIL]: 'RlsResetBiuro2026Aa!', [KLIENT_EMAIL]: 'RlsResetKlient2026Bb!' };
const FIRMY = FIRMY_DEMO.map((f) => f.id);
const KLIENT = FIRMY_DEMO[NR_KLIENTA]!.id;
const PYTANIA_KLIENTA = ['Przelew 2 300,00 zł. Co to było?', 'Stacja Paliw Kanisterek, 284,60 zł. Do którego auta?'];
const STANY = {
  'dzialalnosc/gotowy': 31, 'dzialalnosc/czeka': 9, 'dzialalnosc/do_decyzji': 5, 'spolka/gotowy': 12, 'spolka/brak_dokumentow': 3,
};
/** Wiersze o stałych identyfikatorach: po każdym pełnym resecie mają być dokładnie te same. */
const STALE = ['invoices', 'expenses', 'payments', 'payment_imports'] as const;

let boss: PgBoss;
let sesjaBiura: SupabaseClient;

async function sesja(email: keyof typeof HASLA): Promise<SupabaseClient> {
  const c = createClient(environment!.url, environment!.anonKey, { ...bezSesji, global: { headers: { 'x-active-org': KLIENT } } });
  const { error } = await c.auth.signInWithPassword({ email, password: HASLA[email]! });
  if (error) throw error;
  return c;
}

async function wiersze<T = Record<string, unknown>>(tabela: string, kolumny = 'id', kolejnosc = 'id'): Promise<T[]> {
  const wynik: T[] = [];
  // PostgREST oddaje najwyżej 1000 wierszy naraz, a faktur demo jest więcej.
  for (let od = 0; ; od += 1000) {
    const { data, error } = await admin.from(tabela).select(kolumny).in('tenant_id', FIRMY).order(kolejnosc).range(od, od + 999);
    if (error) throw new Error(`${tabela}: ${error.message}`);
    wynik.push(...(data as T[]));
    if (data.length < 1000) return wynik;
  }
}

const pytaniaKlienta = async () => (await listOpen(KLIENT)).map((k) => k.title).sort();
const stany = async () => policzStany(await stanyBiura(sesjaBiura, MIESIAC, new Date('2026-12-23T12:00:00Z')));

/** Wszystko, co reset ma odtworzyć, w postaci do porównania. */
async function zestaw() {
  const stale = {} as Record<(typeof STALE)[number], string[]>;
  for (const tabela of STALE) stale[tabela] = (await wiersze<{ id: string }>(tabela)).map((w) => w.id);
  return {
    ...stale,
    pytania: (await wiersze<{ id: string; status: string }>('flo_proposals', 'id, status')).filter((p) => p.status === 'open').length,
    odpowiedzi: (await wiersze('flo_decisions', 'tenant_id, kind', 'tenant_id')).length,
    kwotyWpisane: (await wiersze('biuro_kwoty_wpisane')).length,
    kompletne: (await wiersze('biuro_miesiace')).length,
  };
}

async function pobierz(): Promise<Job<object>> {
  const [zadanie] = await boss.fetch<object>(KOLEJKA);
  if (!zadanie) throw new Error('Kolejka jest pusta.');
  return zadanie;
}

/** Przebieg pobranego zadania tą samą drogą co w workerze. */
async function wykonaj(zadanie: Job<object>): Promise<void> {
  const def = getRegisteredJobs().find((d) => d.queue === KOLEJKA)!;
  expect(await wrapHandler(def)([zadanie])).toEqual([{ id: zadanie.id, status: 'completed' }]);
  await boss.complete(KOLEJKA, zadanie.id);
}

async function reset(): Promise<void> {
  expect(await zlecResetDemo(MIESIAC)).toBe('zlecony');
  await wykonaj(await pobierz());
}

/** Pokaz: klient odpowiada na oba pytania, biuro zatwierdza miesiąc, wysyła kwoty i zapisuje kontrolę JPK. */
async function pokaz(): Promise<void> {
  const karty = await listOpen(KLIENT);
  expect(karty).toHaveLength(2);
  for (const k of karty) {
    expect(await approveFloProposal({ tenantId: KLIENT, userId: KLIENT_ID, role: 'owner' }, k.id, k.approvalVersion!, { value: k.odpowiedzi![0]!.id })).toEqual({ ok: true });
  }
  const { error } = await admin.from('odpowiedzi_ksiegowe').insert({ tenant_id: KLIENT, rodzaj: 'noclegi', dotyczy: 'firma', dotyczy_id: KLIENT, odpowiedz: { doby: 'tak' } });
  expect(error).toBeNull();
  // Baza przyjmuje tylko obie składki naraz (00271).
  const kwoty = [
    { rodzaj: 'zus_spoleczne', kwota_gr: 42_086, termin: '2026-12-21' },
    { rodzaj: 'zdrowotna', kwota_gr: 49_835, termin: '2026-12-21' },
  ] as const;
  expect(await zatwierdzZSerwera(admin, sesjaBiura, KLIENT, MIESIAC, kwoty, { koszty: [], sprzedaz: [] })).toEqual({ ok: true, wersja: 1 });
  expect(await wyslijKwotyKlientom(sesjaBiura, [KLIENT], MIESIAC)).toEqual({ ok: true, wyniki: new Map([[KLIENT, 'wyslano']]) });
  expect(await zapiszKontroleJpk(sesjaBiura, KLIENT, MIESIAC, {
    ocena: {
      tryb: 'dopasowanie',
      liczby: { razem: 9, zgodne: 9, brakWPliku: 0, zlyMiesiac: 0, zaWczesnie: 0, niezgodneKwoty: 0, informacje: 0, doSprawdzenia: 0, wierszeDoSprawdzenia: 0 },
    },
    fakturMiesiaca: 9, plikSha256: 'ab'.repeat(32),
  } as Parameters<typeof zapiszKontroleJpk>[3])).toBe('zapisano');
}

describe.skipIf(!hasDatabase)('reset danych biura demo w tle', { timeout: 60_000 }, () => {
  let pelny: Awaited<ReturnType<typeof zestaw>>;

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', getRlsTestDatabaseUrl());
    vi.stubEnv('JOBS_PGBOSS_SCHEMA', SCHEMAT);
    vi.stubEnv('KSEF_ENV', 'test');
    vi.stubEnv('BIURO_DEMO_HASLO', HASLA[KONTO_EMAIL]!);
    vi.stubEnv('BIURO_DEMO_HASLO_KLIENTA', HASLA[KLIENT_EMAIL]!);
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    boss = await startBoss();
    await boss.getDb().executeSql(`DELETE FROM ${SCHEMAT}.job`);
    await ensureQueue(KOLEJKA);
    await zalozBiuroDemo(admin);
    // Worker nie zna haseł kont demo, a reset ma się bez nich obejść.
    vi.stubEnv('BIURO_DEMO_HASLO', '');
    vi.stubEnv('BIURO_DEMO_HASLO_KLIENTA', '');
    sesjaBiura = await sesja(KONTO_EMAIL);
    m.klient = await klientFirmyZSesji(sesjaBiura, environment!);
  }, 120_000);

  afterAll(async () => {
    if (!hasDatabase) return;
    m.admin = admin;
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    // Tylko wpisy tego testu: nikt inny nie używa tej kolejki.
    await admin.from('inngest_run_log').delete().eq('event_name', KOLEJKA);
    await boss.getDb().executeSql(`DROP SCHEMA IF EXISTS ${SCHEMAT} CASCADE`);
    await stopBoss().catch(() => undefined);
    vi.unstubAllEnvs();
  }, 60_000);

  it('na biurze bez dokumentów daje pełny zestaw: dwa pytania klienta i stany 31, 9 i 5', async () => {
    expect(await stanResetuDemo()).toEqual({ stan: 'brak' });
    const przedResetem = todayInWarsaw();
    await reset();
    expect(await stanResetuDemo()).toMatchObject({ stan: 'gotowe' });
    expect(await pytaniaKlienta()).toEqual(PYTANIA_KLIENTA);
    expect(await stany()).toEqual(STANY);
    // Klient demo ma też dokumenty z bieżącego miesiąca (Z-172), żaden z przyszłości. `zestaw` niżej pilnuje, że po każdym resecie są te same.
    const biezace = (await wiersze<{ tenant_id: string; issue_date: string }>('invoices', 'id, tenant_id, issue_date')).filter((f) => f.issue_date >= przedResetem.slice(0, 7));
    expect(biezace.map((f) => f.tenant_id)).toEqual(Array(5).fill(KLIENT));
    expect(biezace.every((f) => f.issue_date <= todayInWarsaw())).toBe(true);
    pelny = await zestaw();
    expect(pelny.invoices.length).toBeGreaterThan(1000);
  });

  it('po pokazie przywraca pytania i stany, a zatwierdzenia, kwoty, wynik kontroli i odpowiedzi znikają', async () => {
    await pokaz();
    expect(await pytaniaKlienta()).toEqual([]);
    expect([(await wiersze('biuro_kwoty')).length, (await wiersze('biuro_kontrole_jpk')).length, (await wiersze('odpowiedzi_ksiegowe')).length]).toEqual([2, 1, 1]);
    expect((await zestaw()).odpowiedzi).toBeGreaterThan(pelny.odpowiedzi);

    await reset();
    expect(await pytaniaKlienta()).toEqual(PYTANIA_KLIENTA);
    expect(await stany()).toEqual(STANY);
    expect(await wiersze('biuro_kwoty')).toEqual([]);
    expect(await wiersze('biuro_kontrole_jpk')).toEqual([]);
    expect(await wiersze('odpowiedzi_ksiegowe')).toEqual([]);
    expect((await wiersze<{ zatwierdzono_o: string | null }>('biuro_miesiace', 'zatwierdzono_o')).filter((w) => w.zatwierdzono_o !== null)).toEqual([]);
    expect(await zestaw()).toEqual(pelny);
  });

  it('nazwa i logo biura oraz konta zostają, a zalogowana osoba dalej pracuje na tej samej sesji', async () => {
    const wlasne = { nazwa: 'Biuro na pokaz', logo_storage_key: kluczLogo({ data: Buffer.from('logo'), format: 'png' }) };
    const { error } = await admin.from('biura').update(wlasne).eq('id', BIURO_ID);
    expect(error).toBeNull();
    const konta = async () =>
      Promise.all([KONTO_ID, KLIENT_ID].map(async (id) => {
        const { data: { user } } = await admin.auth.admin.getUserById(id);
        return { id: user!.id, email: user!.email, zalozone: user!.created_at, zmienione: user!.updated_at };
      }));
    const przed = await konta();

    await reset();

    expect((await admin.from('biura').select('nazwa, logo_storage_key, demo').eq('id', BIURO_ID).single()).data).toEqual({ ...wlasne, demo: true });
    expect(await konta()).toEqual(przed);
    expect((await sesjaBiura.auth.getUser()).data.user?.id).toBe(KONTO_ID);
    expect(await stany()).toEqual(STANY);
  });

  it('z magazynu znika dawne logo biura demo, a bieżące i cudze zostaje; awaria magazynu nie psuje resetu (Z-055)', async () => {
    const plik = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f.png';
    const biezace = kluczLogo({ data: Buffer.from('bieżące'), format: 'png' });
    const dawne = `biura/${BIURO_ID}/logo/${plik}`;
    const cudze = [`biura/${KLIENT}/logo/${plik}`, `tenants/${KLIENT}/logo/${plik}`];
    for (const klucz of [biezace, dawne, ...cudze]) m.magazyn.obiekty.set(klucz, { body: Buffer.from('plik'), lastModified: new Date() });
    expect((await admin.from('biura').update({ logo_storage_key: biezace }).eq('id', BIURO_ID)).error).toBeNull();

    m.magazyn.awarie.set('LIST', bladMagazynu());
    await reset();
    expect(await stanResetuDemo()).toMatchObject({ stan: 'gotowe' });
    expect(await zestaw()).toEqual(pelny);
    expect(m.magazyn.obiekty.size).toBe(4);

    m.magazyn.awarie.clear();
    await reset();
    expect([...m.magazyn.obiekty.keys()].sort()).toEqual([biezace, ...cudze].sort());
    expect(await zestaw()).toEqual(pelny);
  });

  it('drugi reset nie startuje: ani zlecony dwa razy naraz, ani w trakcie pierwszego', async () => {
    const naraz = await Promise.all([zlecResetDemo(MIESIAC), zlecResetDemo(MIESIAC), zlecResetDemo(MIESIAC)]);
    expect(naraz.sort()).toEqual(['trwa', 'trwa', 'zlecony']);
    expect(await stanResetuDemo()).toMatchObject({ stan: 'trwa' });

    const zadanie = await pobierz();
    expect(await zlecResetDemo(MIESIAC)).toBe('trwa');
    expect(await stanResetuDemo()).toMatchObject({ stan: 'trwa' });
    expect(await boss.fetch(KOLEJKA)).toEqual([]);

    // To samo zadanie oddane drugi raz, gdy pierwszy przebieg jeszcze trzyma blokadę.
    await withJobsTransaction(async (tx) => {
      await tx.executeSql("SELECT pg_advisory_xact_lock(hashtext('biuro-demo-reset:przebieg'))");
      await expect(runBiuroDemoReset({ miesiac: MIESIAC })).rejects.toThrow('jeszcze trwa');
    });
    expect(await zestaw()).toEqual(pelny);

    await wykonaj(zadanie);
    expect(await stanResetuDemo()).toMatchObject({ stan: 'gotowe' });
    expect(await zlecResetDemo(MIESIAC)).toBe('zlecony');
    await wykonaj(await pobierz());
  });

  it('przerwany w połowie ma stan „błąd”, a uruchomiony ponownie daje pełny zestaw bez duplikatów', async () => {
    // Wpłaty są po fakturach i kosztach, a przed pytaniami: w bazie zostaje połowa zestawu.
    m.admin = new Proxy(admin, {
      get(cel, pole) {
        const wartosc: unknown = Reflect.get(cel, pole, cel);
        if (pole !== 'from') return typeof wartosc === 'function' ? wartosc.bind(cel) : wartosc;
        return (tabela: string) => {
          const zapytanie = cel.from(tabela);
          return tabela === 'payments' ? Object.assign(zapytanie, { insert: async () => ({ error: { message: 'przerwane w teście' } }) }) : zapytanie;
        };
      },
    });
    try {
      await reset();
    } finally {
      m.admin = admin;
    }
    expect(await stanResetuDemo()).toMatchObject({ stan: 'blad', powod: 'Zapis do payments: przerwane w teście' });
    const polowa = await zestaw();
    expect(polowa.invoices).toEqual(pelny.invoices);
    expect([polowa.payments, polowa.pytania]).toEqual([[], 0]);

    await reset();
    expect(await stanResetuDemo()).toMatchObject({ stan: 'gotowe' });
    expect(await zestaw()).toEqual(pelny);
    expect(await pytaniaKlienta()).toEqual(PYTANIA_KLIENTA);
    expect(await stany()).toEqual(STANY);
  });

  it('biuro z demo = false i produkcja: odmowa, a w bazie nie ubywa żadnego wiersza', async () => {
    const wylaczone = await admin.from('biura').update({ demo: false }).eq('id', BIURO_ID);
    expect(wylaczone.error).toBeNull();
    try {
      await reset();
      expect(await stanResetuDemo()).toMatchObject({ stan: 'blad', powod: expect.stringContaining('nie ma ono znacznika demo') });
      expect(await zestaw()).toEqual(pelny);
    } finally {
      await admin.from('biura').update({ demo: true }).eq('id', BIURO_ID);
    }

    vi.stubEnv('APP_ENV', 'production');
    try {
      await expect(runBiuroDemoReset({ miesiac: MIESIAC })).rejects.toThrow('nie działa na produkcji');
    } finally {
      vi.stubEnv('APP_ENV', 'test');
    }
    expect(await zestaw()).toEqual(pelny);
  });
});
