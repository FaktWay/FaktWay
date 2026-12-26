import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Z-172 na prawdziwej bazie: co aplikacja klienta demo pokazuje w dniu pokazu, od grudnia 2026 do lutego 2027.
 * Bieżący miesiąc ma liczby i nie zadaje pytań.
 * Atrapy: sesja serwera (logowanie hasłem zamiast ciasteczka) i flagi globalne, wspólne w bazie testowej.
 */
const m = vi.hoisted(() => ({ admin: null as unknown, klient: null as unknown as (org: string) => Promise<unknown> }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: (org: string) => m.klient(org), createAdminClient: () => m.admin }));
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => ({
  ...(await oryginal<object>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled' || flaga === 'pytaniaKlientaEnabled',
}));

import type { MobileCaller } from '@/lib/api/mobile/auth';
import { createMobileDbClient } from '@/lib/api/mobile/db';
import type { PulpitOdpowiedz } from '@/lib/api/mobile/kontrakt-pulpit';
import { pulpitForMobile } from '@/lib/api/mobile/pulpit';
import { czytajMiesiacKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { domyslnyMiesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { kwotyKlienta } from '@/lib/biuro/kwoty-miesiaca';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { FIRMY_DEMO, KLIENT_EMAIL, KLIENT_ID, KONTO_EMAIL, NR_KLIENTA } from '@/lib/demo/biuro/dane';
import { productionTickSources, runFloTick } from '@/lib/flo/tick';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { PARAMETRY } from '@/lib/ksiegowosc/parametry';
import { uruchom, usunBiuroDemo } from '@/scripts/demo/biuro-demo';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';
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

const HASLA = { [KONTO_EMAIL]: 'RlsBiezacyBiuro2026Aa!', [KLIENT_EMAIL]: 'RlsBiezacyKlient2026Bb!' };
const KLIENT = FIRMY_DEMO[NR_KLIENTA]!.id;
const PYTANIA_KLIENTA = ['Przelew 2 300,00 zł. Co to było?', 'Stacja Paliw Kanisterek, 284,60 zł. Do którego auta?'];
const STANY = {
  'dzialalnosc/gotowy': 31, 'dzialalnosc/czeka': 9, 'dzialalnosc/do_decyzji': 5, 'spolka/gotowy': 12, 'spolka/brak_dokumentow': 3,
};

async function zaloguj(email: keyof typeof HASLA): Promise<SupabaseClient> {
  const c = createClient(environment!.url, environment!.anonKey, bezSesji);
  const { error } = await c.auth.signInWithPassword({ email, password: HASLA[email]! });
  if (error) throw error;
  return c;
}

/** Konto klienta tak, jak widzi je trasa po bramce: token telefonu i firma z nagłówka (RLS). */
async function telefon(): Promise<MobileCaller> {
  const token = (await (await zaloguj(KLIENT_EMAIL)).auth.getSession()).data.session!.access_token;
  return {
    requestId: 'rls-z172', headers: {}, user: { id: KLIENT_ID, email: KLIENT_EMAIL, providers: ['email'] }, mfaEnabled: false, accessToken: token, totpFactorId: null,
    session: { sessionId: null, aal: 'aal1', metoda: 'password', potwierdzonoO: null }, org: { tenantId: KLIENT, role: 'owner' },
    db: createMobileDbClient(token, { activeOrg: KLIENT, target: { url: environment!.url, anonKey: environment!.anonKey } }),
  } as unknown as MobileCaller;
}

type Dokument = { id: string; tenant_id: string; issue_date: string; ksef_accepted_at?: string | null; paid_at?: string | null };
/** Dokumenty wszystkich firm demo z datą od pierwszego dnia bieżącego miesiąca. */
async function biezace(teraz: Date): Promise<{ faktury: Dokument[]; koszty: Dokument[] }> {
  const od = `${todayInWarsaw(teraz).slice(0, 7)}-01`;
  const czytaj = async (tabela: string, kolumny: string) => {
    const { data, error } = await admin.from(tabela).select(kolumny).in('tenant_id', FIRMY_DEMO.map((f) => f.id)).gte('issue_date', od).order('id');
    if (error) throw error;
    return data as unknown as Dokument[];
  };
  return { faktury: await czytaj('invoices', 'id, tenant_id, issue_date, ksef_accepted_at, paid_at'), koszty: await czytaj('expenses', 'id, tenant_id, issue_date') };
}

const otwarteKarty = async () => {
  const { data, error } = await admin.from('flo_proposals').select('title').eq('tenant_id', KLIENT).eq('status', 'open');
  if (error) throw error;
  return data.map((k) => k.title as string).sort();
};
/** Poranny przebieg ze wszystkimi regułami, tylko dla firmy klienta: baza testowa jest wspólna. */
const poranek = (teraz: Date) => runFloTick(undefined, teraz, undefined, { ...productionTickSources(), listTenantIds: async () => [KLIENT] });

describe.skipIf(!hasDatabase)('aplikacja klienta demo w dniu pokazu', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    for (const [k, v] of Object.entries({
      NEXT_PUBLIC_SUPABASE_URL: environment!.url, NEXT_PUBLIC_SUPABASE_ANON_KEY: environment!.anonKey, SUPABASE_SERVICE_ROLE_KEY: environment!.serviceRoleKey,
      DATABASE_URL: getRlsTestDatabaseUrl(), KSEF_ENV: 'test', BIURO_DEMO_HASLO: HASLA[KONTO_EMAIL]!, BIURO_DEMO_HASLO_KLIENTA: HASLA[KLIENT_EMAIL]!,
    })) vi.stubEnv(k, v);
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
  }, 60_000);

  afterAll(async () => {
    if (!hasDatabase) return;
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    vi.unstubAllEnvs();
  }, 60_000);

  // Kwadrans po północy 1 stycznia w Polsce to jeszcze 31 grudnia w UTC.
  it.each([
    ['2026-12-23T12:00:00Z', '2026-11', '2026-12'],
    ['2026-12-31T12:00:00Z', '2026-11', '2026-12'],
    ['2026-12-31T23:15:00Z', '2026-12', '2027-01'],
    ['2027-01-15T12:00:00Z', '2026-12', '2027-01'],
    ['2027-02-01T08:00:00Z', '2027-01', '2027-02'],
  ])('pokaz %s: miesiąc demo %s, a Pulpit ma liczby za %s i żadnego nowego pytania', async (dzien, demo, biezacy) => {
    const teraz = new Date(dzien);
    expect(domyslnyMiesiacBiura(teraz)).toBe(demo);
    expect(await uruchom([], teraz)).toContain(`Miesiąc ${demo}:`);

    const pulpit = (await (await pulpitForMobile(await telefon(), teraz)).json()) as PulpitOdpowiedz;
    expect(pulpit).toMatchObject({ tryb: 'prawdziwe', miesiac: biezacy, fakturyWKsef: { ok: true, dane: { liczba: 2 } } });
    // Sprzedaż 4 200 i 3 650 zł, koszty 620, 187 i 89 zł netto: te same w każdym miesiącu.
    expect(pulpit.wynik).toEqual({ ok: true, dane: { przychodGr: 785_000, kosztyGr: 89_600, wynikGr: 695_400 } });

    const { faktury, koszty } = await biezace(teraz);
    expect([...faktury, ...koszty].map((d) => d.tenant_id)).toEqual(Array(8).fill(KLIENT));
    for (const d of [...faktury, ...koszty]) expect(d.issue_date <= todayInWarsaw(teraz), d.issue_date).toBe(true);
    for (const chwila of faktury.flatMap((f) => [f.ksef_accepted_at, f.paid_at])) if (chwila) expect(Date.parse(chwila)).toBeLessThanOrEqual(teraz.getTime());

    const biuro = await zaloguj(KONTO_EMAIL);
    m.klient = await klientFirmyZSesji(biuro, environment!);
    expect(policzStany(await stanyBiura(biuro, demo, teraz))).toEqual(STANY);

    expect(await otwarteKarty()).toEqual(PYTANIA_KLIENTA);
    expect((await poranek(teraz)).failedTenants).toBe(0);
    expect(await otwarteKarty()).toEqual(PYTANIA_KLIENTA);
    const miesiac = await czytajMiesiacKlienta(KLIENT, biezacy, teraz);
    if (!miesiac.ok) throw new Error(miesiac.powod);
    expect(miesiac.dane.koszty.ok && miesiac.dane.koszty.dane.miesiac.map((k) => k.opisany)).toEqual([true, true, true]);
    expect(miesiac.dane.pytania).toEqual({ ok: true, dane: [] });
    expect(wyjatki(miesiac.dane)).toEqual({ otwarte: [], bledy: [] });
  });

  it('kwoty z tabeli w instrukcji: za grudzień 2026 r. 420,86 i 498,35 zł z terminem 20 stycznia', async () => {
    const teraz = new Date('2027-01-15T12:00:00Z');
    await uruchom([], teraz);
    const { zus, zdrowotna } = PARAMETRY[2026]!;
    const podpisy = [zus.sprawdzila, zdrowotna.sprawdzila] as const;
    zus.sprawdzila = zdrowotna.sprawdzila = { kto: 'test', data: '2026-12-01' };
    try {
      const wynik = await czytajMiesiacKlienta(KLIENT, '2026-12', teraz);
      if (!wynik.ok || !wynik.dane.wyliczenie.ok || !wynik.dane.wyliczenie.dane) throw new Error('brak wyliczenia');
      const kwoty = kwotyKlienta(wynik.dane.wyliczenie.dane).flatMap((k) => (k.stan === 'kwota' ? [[k.rodzaj, k.kwotaGr, k.termin]] : []));
      expect(kwoty).toEqual([['zus_spoleczne', 42_086, '2027-01-20'], ['zdrowotna', 49_835, '2027-01-20']]);
    } finally {
      [zus.sprawdzila, zdrowotna.sprawdzila] = podpisy;
    }
  });

  it('w maju 2027 r. bez --miesiac bierze marzec i mówi, że panel otworzy się na innym miesiącu', async () => {
    const wyjscie = await uruchom([], new Date('2027-05-10T12:00:00Z'));
    expect(wyjscie).toContain('Miesiąc 2027-03:');
    expect(wyjscie).toContain('panel otworzy się na innym (kwiecień 2027): wybierz w nim marzec 2027.');
  });

  it('próba kontrolna: paliwo w bieżącym miesiącu dałoby pytanie w porannym przebiegu', async () => {
    const teraz = new Date('2027-01-15T12:00:00Z');
    await uruchom([], teraz);
    const { error } = await admin.from('expenses').insert({
      tenant_id: KLIENT, source: 'manual', seller_name: 'Stacja z pokazu', issue_date: '2027-01-10', net_amount: 100, vat_amount: 23, gross_amount: 123, category_label: 'Paliwo', is_reviewed: true,
    });
    expect(error).toBeNull();
    await poranek(teraz);
    expect(await otwarteKarty()).toHaveLength(3);
  });

  it('drugie uruchomienie i starszy miesiąc zostawiają te same dokumenty bieżącego miesiąca, a --reset usuwa wszystkie', async () => {
    const teraz = new Date('2027-01-15T12:00:00Z');
    await uruchom([], teraz);
    const przed = await biezace(teraz);
    expect([przed.faktury.length, przed.koszty.length]).toEqual([5, 3]);
    await uruchom([], teraz);
    expect(await biezace(teraz)).toEqual(przed);
    await uruchom(['--miesiac', '2026-09'], teraz);
    expect(await biezace(teraz)).toEqual(przed);

    expect(await uruchom(['--reset'])).toContain('firmy (60)');
    expect(await biezace(teraz)).toEqual({ faktury: [], koszty: [] });
    await uruchom([], teraz);
    expect(await biezace(teraz)).toEqual(przed);
  });
});
