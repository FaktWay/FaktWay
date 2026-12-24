import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Z-038 na prawdziwej bazie: pytania i konto klienta biura demo.
 * Atrapy: sesja serwera (logowanie hasłem zamiast ciasteczka), flagi globalne, wspólne w bazie
 * testowej dla wszystkich plików, i podpisy sekcji składek w parametrach roku.
 */
const m = vi.hoisted(() => ({ admin: null as unknown, klient: null as unknown as (org: string) => Promise<unknown> }));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: (org: string) => m.klient(org), createAdminClient: () => m.admin }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => ({
  ...(await oryginal<object>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled',
}));

import { kwotyKlienta } from '@/lib/biuro/kwoty-miesiaca';
import { czytajWyslaneKwoty, wyslijKwotyKlientom, zatwierdzMiesiacKlienta } from '@/lib/biuro/kwoty-zapis';
import { czytajMiesiacKlienta, type DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { stanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { approveFloProposal } from '@/lib/flo/approve-proposal';
import { czyPytanieDoKlienta, type KosztPytania } from '@/lib/flo/functions/pytanie-klienta';
import { listOpen } from '@/lib/flo/proposals';
import { PARAMETRY } from '@/lib/ksiegowosc/parametry';
import { uruchom, usunBiuroDemo } from '@/scripts/demo/biuro-demo';
import { BIURO_ID, FIRMY_DEMO, KLIENT_EMAIL, KLIENT_ID, KONTO_EMAIL, KONTO_ID, NR_KLIENTA } from '@/scripts/demo/biuro-demo-dane';
import { PYTANIA_FIRM } from '@/scripts/demo/biuro-demo-pytania';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim() &&
    process.env.RLS_TEST_DATABASE_URL?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const bezSesji = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, bezSesji)
  : (null as unknown as SupabaseClient);
m.admin = admin;

const MIESIAC = '2026-11';
const HASLA = { [KONTO_EMAIL]: 'RlsDemoBiuro2026Aa!', [KLIENT_EMAIL]: 'RlsDemoKlient2026Bb!' };
const FIRMY = FIRMY_DEMO.map((f) => f.id);
const KLIENT = FIRMY_DEMO[NR_KLIENTA]!.id;

async function sesja(email: keyof typeof HASLA, firma: string): Promise<SupabaseClient> {
  const c = createClient(environment!.url, environment!.anonKey, { ...bezSesji, global: { headers: { 'x-active-org': firma } } });
  const { error } = await c.auth.signInWithPassword({ email, password: HASLA[email]! });
  if (error) throw error;
  return c;
}
const biuro = (firma: string) => sesja(KONTO_EMAIL, firma);
m.klient = biuro;

async function wiersze<T = Record<string, unknown>>(tabela: string, kolumny: string, firmy: string[] = FIRMY): Promise<T[]> {
  const { data, error } = await admin.from(tabela).select(kolumny).in('tenant_id', firmy);
  if (error) throw new Error(`${tabela}: ${error.message}`);
  return data as T[];
}

type Karta = { id: string; tenant_id: string; kind: string; status: string; title: string; expires_at: string; payload: Record<string, unknown> };
const otwarte = async (firmy?: string[]) =>
  (await wiersze<Karta>('flo_proposals', 'id, tenant_id, kind, status, title, expires_at, payload', firmy)).filter((k) => k.status === 'open');
const tytuly = async () => (await otwarte([KLIENT])).map((k) => k.title).sort();
const PYTANIA_KLIENTA = ['Przelew 2 300,00 zł. Co to było?', 'Stacja Paliw Kanisterek, 284,60 zł. Do którego auta?'];

type Osoba = Parameters<typeof approveFloProposal>[0];

/** Konto klienta tak, jak widzi je aplikacja: osoba z tokenu, rola i otwarte pytania z jego sesji (RLS). */
async function kontoKlienta(): Promise<{ osoba: Osoba; widoczne: string[] }> {
  const klient = await sesja(KLIENT_EMAIL, KLIENT);
  const { data: { user } } = await klient.auth.getUser();
  const rola = await klient.from('memberships').select('role').eq('organization_id', KLIENT).eq('user_id', user!.id).eq('status', 'active').single();
  const karty = await klient.from('flo_proposals').select('id').eq('status', 'open');
  if (rola.error ?? karty.error) throw rola.error ?? karty.error;
  return { osoba: { tenantId: KLIENT, userId: user!.id, role: rola.data!.role }, widoczne: karty.data!.map((k) => k.id as string).sort() };
}

/** Odpowiada na każde otwarte pytanie firmy pierwszą odpowiedzią z karty. */
async function odpowiedz(osoba: Osoba): Promise<number> {
  const karty = await listOpen(osoba.tenantId);
  for (const k of karty) {
    const wynik = await approveFloProposal(osoba, k.id, k.approvalVersion!, { value: k.odpowiedzi?.[0]?.id });
    expect(wynik, k.title).toEqual({ ok: true });
  }
  return karty.length;
}

/** Klient odpowiada ze swojego konta; pracownik biura w tej samej firmie dostaje odmowę. */
async function klientOdpowiada(): Promise<number> {
  const { osoba, widoczne } = await kontoKlienta();
  const karty = await listOpen(KLIENT);
  expect(widoczne).toEqual(karty.map((k) => k.id).sort());
  const [k] = karty;
  const pracownik = { tenantId: KLIENT, userId: KONTO_ID, role: 'accountant' } as const;
  expect(await approveFloProposal(pracownik, k!.id, k!.approvalVersion!, { value: k!.odpowiedzi![0]!.id })).toMatchObject({ ok: false, reason: 'blocked' });
  return odpowiedz(osoba);
}

async function stany(): Promise<Record<string, number>> {
  const { data, error } = await (await biuro(KLIENT)).rpc('biuro_stan_miesiaca', { p_miesiac: `${MIESIAC}-01`, p_ksef_environment: 'test' });
  if (error) throw error;
  const ile: Record<string, number> = {};
  for (const w of data as BiuroStanMiesiacaRow[]) {
    // `false`: miesiąc demo jest zawsze zakończony.
    const klucz = `${w.rodzaj}/${stanKlienta(w, false)}`;
    ile[klucz] = (ile[klucz] ?? 0) + 1;
  }
  return ile;
}
const STANY = {
  'dzialalnosc/gotowy': 31, 'dzialalnosc/czeka': 9, 'dzialalnosc/do_decyzji': 5, 'spolka/gotowy': 12, 'spolka/brak_dokumentow': 3,
};

async function miesiacKlienta(): Promise<DaneKlienta> {
  const wynik = await czytajMiesiacKlienta(KLIENT, MIESIAC);
  if (!wynik.ok) throw new Error(wynik.powod);
  return wynik.dane;
}

describe.skipIf(!hasDatabase)('pytania i konto klienta biura demo', { timeout: 60_000 }, () => {
  const wypisane: unknown[] = [];

  beforeAll(async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', environment!.url);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', environment!.serviceRoleKey);
    vi.stubEnv('DATABASE_URL', getRlsTestDatabaseUrl());
    vi.stubEnv('KSEF_ENV', 'test');
    vi.stubEnv('BIURO_DEMO_HASLO', HASLA[KONTO_EMAIL]!);
    vi.stubEnv('BIURO_DEMO_HASLO_KLIENTA', HASLA[KLIENT_EMAIL]!);
    for (const metoda of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, metoda).mockImplementation((...a) => void wypisane.push(...a));
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
  }, 60_000);

  afterAll(async () => {
    if (!hasDatabase) return;
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }, 60_000);

  it.each(['BIURO_DEMO_HASLO', 'BIURO_DEMO_HASLO_KLIENTA'])('bez %s odmawia, zanim powstanie biuro albo konto', async (zmienna) => {
    const haslo = process.env[zmienna]!;
    vi.stubEnv(zmienna, '');
    try {
      await expect(uruchom([])).rejects.toThrow(`Brakuje zmiennej ${zmienna} `);
    } finally {
      vi.stubEnv(zmienna, haslo);
    }
    expect((await admin.from('biura').select('id').eq('id', BIURO_ID)).data).toEqual([]);
    for (const id of [KONTO_ID, KLIENT_ID]) expect((await admin.auth.admin.getUserById(id)).data.user).toBeNull();
  });

  it('po uruchomieniu: dwa pytania u klienta, jedna karta „Zawsze tak?”, stany firm bez zmian, a na wyjściu nie ma haseł', async () => {
    wypisane.push(await uruchom([]));
    expect(await tytuly()).toEqual(PYTANIA_KLIENTA);
    expect((await otwarte()).filter((k) => k.kind === 'expense.rule')).toHaveLength(1);
    expect(await stany()).toEqual(STANY);
    const wyjscie = JSON.stringify(wypisane);
    expect(wyjscie).toContain(KLIENT_EMAIL);
    for (const haslo of Object.values(HASLA)) expect(wyjscie).not.toContain(haslo);
  });

  it('konto klienta jest właścicielem tylko tej jednej firmy', async () => {
    const { data } = await admin.from('memberships').select('organization_id, role, status').eq('user_id', KLIENT_ID);
    expect(data).toEqual([{ organization_id: KLIENT, role: 'owner', status: 'active' }]);
  });

  it('powiadomienie o pytaniach ma tylko firma z kontem klienta', async () => {
    const wpisy = await wiersze<{ tenant_id: string; user_id: string; kind: string; title: string }>('app_notifications', 'tenant_id, user_id, kind, title');
    expect(new Set(wpisy.map((w) => w.tenant_id))).toEqual(new Set([KLIENT]));
    expect(wpisy.find((w) => w.user_id === KLIENT_ID)).toMatchObject({ kind: 'biuro_pytania', title: 'Biuro Demo: 2 krótkie pytania' });
  });

  it('po dwóch odpowiedziach zostają dwa wyjątki, a po ich sprawdzeniu miesiąc da się zatwierdzić, wysłać i klient widzi kwoty', async () => {
    const parametry = PARAMETRY[2026]!;
    const podpisy = [parametry.zus.sprawdzila, parametry.zdrowotna.sprawdzila];
    parametry.zus.sprawdzila = parametry.zdrowotna.sprawdzila = { kto: 'test', data: '2026-12-01' };
    try {
      expect(await klientOdpowiada()).toBe(2);
      const dane = await miesiacKlienta();
      expect(dane.pytania).toEqual({ ok: true, dane: [] });
      expect(dane.koszty.ok && dane.koszty.dane.miesiac.every((k) => k.opisany)).toBe(true);
      const { otwarte: doObejrzenia, bledy } = wyjatki(dane);
      expect(bledy).toEqual([]);
      expect(doObejrzenia.map((w) => w.tytul.split(':')[0])).toEqual(['Nowy dostawca', 'Nietypowa kwota']);
      const pracownik = await biuro(KLIENT);
      for (const w of doObejrzenia) {
        const { error } = await pracownik.rpc('biuro_sprawdz_wyjatek', { p_tenant: KLIENT, p_miesiac: `${MIESIAC}-01`, p_klucz: w.klucz });
        expect(error).toBeNull();
      }
      const poSprawdzeniu = await miesiacKlienta();
      expect(wyjatki(poSprawdzeniu)).toEqual({ otwarte: [], bledy: [] });

      if (!poSprawdzeniu.wyliczenie.ok || !poSprawdzeniu.wyliczenie.dane) throw new Error('brak wyliczenia');
      const kwoty = kwotyKlienta(poSprawdzeniu.wyliczenie.dane).flatMap((k) =>
        k.stan === 'kwota' ? [{ rodzaj: k.rodzaj, kwota_gr: k.kwotaGr, termin: k.termin }] : [],
      );
      // Składki preferencyjne bez chorobowego i zdrowotna z ryczałtu przy przychodzie do 60 000 zł, za listopad 2026 r.
      expect(kwoty).toEqual([
        { rodzaj: 'zus_spoleczne', kwota_gr: 42_086, termin: '2026-12-21' },
        { rodzaj: 'zdrowotna', kwota_gr: 49_835, termin: '2026-12-21' },
      ]);
      expect(await zatwierdzMiesiacKlienta(pracownik, KLIENT, MIESIAC, kwoty)).toEqual({ ok: true, wersja: 1 });
      expect(await wyslijKwotyKlientom(pracownik, [KLIENT], MIESIAC)).toEqual({ ok: true, wyniki: new Map([[KLIENT, 'wyslano']]) });
      expect(await czytajWyslaneKwoty(await sesja(KLIENT_EMAIL, KLIENT), KLIENT, MIESIAC)).toMatchObject({ ok: true, kwoty });
    } finally {
      [parametry.zus.sprawdzila, parametry.zdrowotna.sprawdzila] = podpisy as [typeof parametry.zus.sprawdzila, typeof parametry.zdrowotna.sprawdzila];
    }
  });

  it('każde otwarte pytanie jest pytaniem do klienta, jest ważne prawie rok i da się na nie odpowiedzieć', async () => {
    await uruchom([]);
    const karty = await otwarte();
    expect(karty).toHaveLength(Object.values(PYTANIA_FIRM).flat().length);
    const koszty = new Map((await wiersze<Omit<KosztPytania, 'polaczonaKopia'>>('expenses', 'id, source, ksef_invoice_id', karty.map((k) => k.tenant_id))).map((k) => [k.id, k]));
    for (const k of karty) {
      const koszt = koszty.get(String(k.payload.expenseId));
      const zaTrzystaDni = new Date(Date.now() + 300 * 86_400_000);
      expect(czyPytanieDoKlienta({ ...k, kind: k.kind as Parameters<typeof czyPytanieDoKlienta>[0]['kind'], status: 'open' }, koszt ? { ...koszt, polaczonaKopia: false } : null, zaTrzystaDni), k.title).toBe(true);
    }
    let odpowiedzi = 0;
    // Konto klienta ma tylko jedna firma. W pozostałych sprawdzamy, że sama karta przyjmuje odpowiedź właściciela, a nie dostęp osoby.
    for (const tenantId of new Set(karty.map((k) => k.tenant_id))) {
      odpowiedzi += tenantId === KLIENT ? await klientOdpowiada() : await odpowiedz({ tenantId, userId: KLIENT_ID, role: 'owner' });
    }
    expect(odpowiedzi).toBe(karty.length);
    // Zgoda na „Zawsze tak?” zostawia regułę, która zmieniłaby następny pokaz.
    expect(await wiersze('categorization_rules', 'id')).not.toEqual([]);
  });

  it('ponowne uruchomienie i --reset przywracają oba pytania po udzielonych odpowiedziach', async () => {
    expect(await tytuly()).toEqual([]);
    // Właściciel firmy może na pokazie odebrać dostęp księgowej: wiersz zostaje ze statusem `revoked`.
    const odebrany = await admin.from('memberships').update({ status: 'revoked' }).eq('organization_id', KLIENT).eq('user_id', KONTO_ID);
    expect(odebrany.error).toBeNull();
    await uruchom([]);
    expect(await stany()).toEqual(STANY);
    expect(await tytuly()).toEqual(PYTANIA_KLIENTA);
    expect(await wiersze('categorization_rules', 'id')).toEqual([]);

    expect(await klientOdpowiada()).toBe(2);
    expect(await uruchom(['--reset'])).toContain('firmy (60)');
    for (const id of [KONTO_ID, KLIENT_ID]) expect((await admin.auth.admin.getUserById(id)).data.user).toBeNull();
    await uruchom([]);
    expect(await tytuly()).toEqual(PYTANIA_KLIENTA);
    expect(await stany()).toEqual(STANY);
  });
});
