import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Z-038 na prawdziwej bazie: pytania, bank, konto klienta i pliki JPK biura demo.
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

import { czytajFakturyFirmy } from '@/lib/biuro/kontrola-jpk-dane';
import { porownajZJpk } from '@/lib/biuro/kontrola-jpk';
import { kwotyKlienta } from '@/lib/biuro/kwoty-miesiaca';
import { czytajWyslaneKwoty, wyslijKwotyKlientom } from '@/lib/biuro/kwoty-zapis';
import { czytajMiesiacKlienta, type DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { ocenJpk } from '@/lib/biuro/ocena-jpk';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { validateJpkV7m } from '@/lib/exports/jpk-v7m-validator';
import { approveFloProposal } from '@/lib/flo/approve-proposal';
import { czyPytanieDoKlienta, type KosztPytania } from '@/lib/flo/functions/pytanie-klienta';
import { listOpen } from '@/lib/flo/proposals';
import { parseJpkV7mXml } from '@/lib/import/jpk-v7m-parser';
import { PARAMETRY } from '@/lib/ksiegowosc/parametry';
import { uruchom, usunBiuroDemo } from '@/scripts/demo/biuro-demo';
import { BIURO_ID, FIRMY_DEMO, KLIENT_EMAIL, KLIENT_ID, KONTO_EMAIL, KONTO_ID, NR_KLIENTA, NR_SPOLKI_JPK } from '@/lib/demo/biuro/dane';
import { dokumentyBiezace, dokumentyFirmy } from '@/lib/demo/biuro/dokumenty';
import { autaFirmy, PYTANIA_FIRM } from '@/lib/demo/biuro/pytania';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';
import { zatwierdzZSerwera } from './helpers/zatwierdz-z-serwera';
import { klientFirmyZSesji, policzStany, stanyBiura } from './helpers/stany-biura';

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
const TERAZ = new Date('2026-12-23T12:00:00Z');
const ZA_LISTOPAD = ['--miesiac', MIESIAC];
const HASLA = { [KONTO_EMAIL]: 'RlsDemoBiuro2026Aa!', [KLIENT_EMAIL]: 'RlsDemoKlient2026Bb!' };
const FIRMY = FIRMY_DEMO.map((f) => f.id);
const KLIENT = FIRMY_DEMO[NR_KLIENTA]!.id;
const SPOLKA = FIRMY_DEMO[NR_SPOLKI_JPK]!.id;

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

type Karta = { id: string; tenant_id: string; kind: string; status: string; title: string; expires_at: string; approved_at: string | null; payload: Record<string, unknown> };
const otwarte = async (firmy?: string[]) =>
  (await wiersze<Karta>('flo_proposals', 'id, tenant_id, kind, status, title, expires_at, approved_at, payload', firmy)).filter((k) => k.status === 'open');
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
  const konto = await biuro(KLIENT);
  // Jedno logowanie na 60 firm.
  m.klient = await klientFirmyZSesji(konto, environment!);
  try {
    return policzStany(await stanyBiura(konto, MIESIAC, TERAZ));
  } finally {
    m.klient = biuro;
  }
}
const STANY = {
  'dzialalnosc/gotowy': 31, 'dzialalnosc/czeka': 9, 'dzialalnosc/do_decyzji': 5, 'spolka/gotowy': 12, 'spolka/brak_dokumentow': 3,
};

async function miesiacKlienta(): Promise<DaneKlienta> {
  const wynik = await czytajMiesiacKlienta(KLIENT, MIESIAC);
  if (!wynik.ok) throw new Error(wynik.powod);
  return wynik.dane;
}

/** Ta sama droga co trasa kontroli pliku: odczyt sesją biura, porównanie, a ocena po trzech potwierdzeniach. */
async function ocena(firma: string, plik: string) {
  const xml = readFileSync(plik, 'utf8');
  expect(await validateJpkV7m(xml)).toEqual({ valid: true, errors: [] });
  const jpk = parseJpkV7mXml(xml);
  if (!jpk.ok) throw new Error(jpk.komunikat);
  const porownanie = porownajZJpk(await czytajFakturyFirmy(await biuro(firma), firma, MIESIAC, jpk.plik), jpk.plik);
  if (!porownanie.ok) throw new Error(porownanie.komunikat);
  return ocenJpk(porownanie.dopasowanie, { spolka: true, sprzedaz: true, zakupy: true, korekty: true, wyjatki: [] });
}

describe.skipIf(!hasDatabase)('pytania, bank, konto klienta i JPK biura demo', { timeout: 60_000 }, () => {
  const katalog = mkdtempSync(path.join(tmpdir(), 'biuro-demo-'));
  const [plikSpolki, plikKlienta] = [path.join(katalog, 'spolka.xml'), path.join(katalog, 'klient.xml')];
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
    rmSync(katalog, { recursive: true, force: true });
    if (!hasDatabase) return;
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }, 60_000);

  it.each(['BIURO_DEMO_HASLO', 'BIURO_DEMO_HASLO_KLIENTA'])('bez %s odmawia, zanim powstanie biuro, konto albo plik', async (zmienna) => {
    const haslo = process.env[zmienna]!;
    vi.stubEnv(zmienna, '');
    try {
      await expect(uruchom([...ZA_LISTOPAD, '--plik-jpk', plikSpolki])).rejects.toThrow(`Brakuje zmiennej ${zmienna} `);
    } finally {
      vi.stubEnv(zmienna, haslo);
    }
    expect((await admin.from('biura').select('id').eq('id', BIURO_ID)).data).toEqual([]);
    for (const id of [KONTO_ID, KLIENT_ID]) expect((await admin.auth.admin.getUserById(id)).data.user).toBeNull();
    expect(existsSync(plikSpolki)).toBe(false);
  });

  it('po uruchomieniu: dwa pytania u klienta, jedna karta „Zawsze tak?”, stany firm bez zmian, a na wyjściu nie ma haseł', async () => {
    wypisane.push(await uruchom([...ZA_LISTOPAD, '--plik-jpk', plikSpolki, '--plik-jpk-klient', plikKlienta], TERAZ));
    expect(await tytuly()).toEqual(PYTANIA_KLIENTA);
    expect((await otwarte()).filter((k) => k.kind === 'expense.rule')).toHaveLength(1);
    expect(await stany()).toEqual(STANY);
    const wyjscie = JSON.stringify(wypisane);
    expect(wyjscie).toContain(KLIENT_EMAIL);
    for (const haslo of Object.values(HASLA)) expect(wyjscie).not.toContain(haslo);
  });

  it('cztery firmy mają wpisane auta (Z-137), a zmienione na pokazie wracają po ponownym uruchomieniu', async () => {
    const auta = async () => new Map((await wiersze<{ tenant_id: string; auta: string[] }>('biuro_klienci', 'tenant_id, auta')).map((w) => [w.tenant_id, w.auta]));
    const wpisane = new Map(FIRMY.map((f, nr) => [f, autaFirmy(nr)]));
    expect([...wpisane.values()].filter((a) => a.length > 1)).toHaveLength(4);
    expect(await auta()).toEqual(wpisane);
    for (const tenant_id of [KLIENT, SPOLKA]) expect((await admin.from('biuro_klienci').update({ auta: ['Inne'] }).eq('tenant_id', tenant_id)).error).toBeNull();
    await uruchom(ZA_LISTOPAD, TERAZ);
    expect(await auta()).toEqual(wpisane);
    expect(await stany()).toEqual(STANY);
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

  it('wpłaty zostawiają na fakturach klienta tę samą kwotę i dzień zapłaty, z którymi je wpisano', async () => {
    const zapisane = await wiersze<{ id: string; paid_amount: number; paid_at: string | null }>('invoices', 'id, paid_amount, paid_at', [KLIENT]);
    const oczekiwane = dokumentyFirmy(NR_KLIENTA, MIESIAC, 'test').faktury;
    const stan = (lista: typeof zapisane) => lista.map((f) => [f.id, Number(f.paid_amount), f.paid_at && Date.parse(f.paid_at)]).sort();
    // Sprzedaż z bieżącego miesiąca jest zapłacona bez wpłaty z wyciągu (Z-172).
    expect(stan(zapisane)).toEqual(stan([...oczekiwane, ...dokumentyBiezace(MIESIAC, 'test', TERAZ).faktury]));
    expect(oczekiwane.filter((f) => f.paid_amount > 0)).toHaveLength((await wiersze('payments', 'id', [KLIENT])).length);
  });

  it('ocena JPK: spółka ma 86 z 87 zgodnych i jeden błąd, a działalność ma w pliku każdą fakturę z tą samą kwotą', async () => {
    const spolka = await ocena(SPOLKA, plikSpolki);
    expect(spolka.liczby).toMatchObject({ razem: 87, zgodne: 86, brakWPliku: 1, doSprawdzenia: 0, informacje: 0, niezgodneKwoty: 0, wierszeDoSprawdzenia: 0 });
    expect(spolka.faktury[0]).toMatchObject({ wynik: 'blad', kod: 'brak_w_pliku', rejestr: 'sprzedaz' });
    expect(spolka.podsumowanie).toBe('86 z 87 zgodne; jednej faktury z KSeF nie ma w pliku');

    const klient = await ocena(KLIENT, plikKlienta);
    expect(klient.tryb).toBe('dopasowanie');
    expect(klient.liczby.razem).toBeGreaterThan(8);
    expect(klient.liczby).toMatchObject({ tejSamejKwoty: klient.liczby.razem, doSprawdzenia: 0, wierszeDoSprawdzenia: 0 });
  });

  it('po dwóch odpowiedziach zostają dwa wyjątki i rachunek, którego klient nie dodał (Z-165), a po ich sprawdzeniu miesiąc da się zatwierdzić, wysłać i klient widzi kwoty', async () => {
    const parametry = PARAMETRY[2026]!;
    const podpisy = [parametry.zus.sprawdzila, parametry.zdrowotna.sprawdzila];
    parametry.zus.sprawdzila = parametry.zdrowotna.sprawdzila = { kto: 'test', data: '2026-12-01' };
    try {
      expect(await klientOdpowiada()).toBe(2);
      const dane = await miesiacKlienta();
      expect(dane.pytania).toEqual({ ok: true, dane: [] });
      expect(dane.koszty.ok && dane.koszty.dane.miesiac.every((k) => k.opisany)).toBe(true);
      const zaplacone = (await wiersze<{ booking_date: string }>('payment_imports', 'booking_date', [KLIENT])).filter((o) => o.booking_date.startsWith(MIESIAC));
      expect(zaplacone.length).toBeGreaterThan(0);
      expect(dane.bank).toEqual({ ok: true, dane: { czekaja: 0, rozliczone: zaplacone.length, czekajaKomplet: true, rozliczoneKomplet: true } });

      const { otwarte: doObejrzenia, bledy } = wyjatki(dane);
      expect(bledy).toEqual([]);
      expect(doObejrzenia.map((w) => w.tytul.split(':')[0])).toEqual(['Nowy dostawca', 'Nietypowa kwota', 'Klient ma rachunek na 2 300,00 zł, jeszcze go nie dodał']);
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
      expect(await zatwierdzZSerwera(admin, pracownik, KLIENT, MIESIAC, kwoty, { koszty: [], sprzedaz: [] })).toEqual({ ok: true, wersja: 1 });
      expect(await wyslijKwotyKlientom(pracownik, [KLIENT], MIESIAC)).toEqual({ ok: true, wyniki: new Map([[KLIENT, 'wyslano']]) });
      expect(await czytajWyslaneKwoty(await sesja(KLIENT_EMAIL, KLIENT), KLIENT, MIESIAC)).toMatchObject({ ok: true, kwoty });
    } finally {
      [parametry.zus.sprawdzila, parametry.zdrowotna.sprawdzila] = podpisy as [typeof parametry.zus.sprawdzila, typeof parametry.zdrowotna.sprawdzila];
    }
  });

  it('każde otwarte pytanie jest pytaniem do klienta, jest ważne prawie rok i da się na nie odpowiedzieć', async () => {
    await uruchom(ZA_LISTOPAD, TERAZ);
    const karty = await otwarte();
    expect(karty).toHaveLength(Object.values(PYTANIA_FIRM).flat().length);
    const koszty = new Map((await wiersze<Omit<KosztPytania, 'polaczonaKopia'>>('expenses', 'id, source, ksef_invoice_id, is_reviewed', karty.map((k) => k.tenant_id))).map((k) => [k.id, k]));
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
    await uruchom(ZA_LISTOPAD, TERAZ);
    expect(await stany()).toEqual(STANY);
    expect(await tytuly()).toEqual(PYTANIA_KLIENTA);
    expect(await wiersze('categorization_rules', 'id')).toEqual([]);

    expect(await klientOdpowiada()).toBe(2);
    expect(await uruchom(['--reset'])).toContain('firmy (60)');
    for (const id of [KONTO_ID, KLIENT_ID]) expect((await admin.auth.admin.getUserById(id)).data.user).toBeNull();
    await uruchom(ZA_LISTOPAD, TERAZ);
    expect(await tytuly()).toEqual(PYTANIA_KLIENTA);
    expect(await stany()).toEqual(STANY);
  });
});
