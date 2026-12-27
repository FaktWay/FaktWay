import net from 'node:net';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { potwierdzKwotyProgramu, zatwierdzMiesiacKlienta } from '@/lib/biuro/kwoty-zapis';
import { czytajMiesiacKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { kwotyDoZapisu, przeszkody } from '@/lib/biuro/zatwierdzenie';
import { kontekstDanych } from '@/lib/demo/tryb-danych';
import type { JobContext } from '@/lib/jobs/registry';
import {
  checkBlockedKsefOfflineQueue, checkKsefHistoryBlocked, checkKsefHistoryRateLimited, checkKsefLifecycleViolations, checkKsefReconciliationAnomalies,
  checkStaleInboxSync, checkStaleKsefHistorySync, checkStaleKsefSendingInvoices,
} from '@/lib/jobs/runners/critical-alerts-monitor';
import { runKsefHistorySync } from '@/lib/jobs/runners/ksef-history-sync';
import { runUpoRetryStale } from '@/lib/jobs/runners/upo-retry-stale';
import { uruchom, usunBiuroDemo } from '@/scripts/demo/biuro-demo';
import { BIURO_ID, FIRMY_DEMO, KONTO_EMAIL, KONTO_ID } from '@/lib/demo/biuro/dane';
import { KWOTA_BIURA_GR, NR_Z_KWOTA_BIURA, numerKsef, stanDocelowy } from '@/lib/demo/biuro/dokumenty';

import { shiftMonth } from '@/lib/expenses/month';
import { terminDla } from '@/lib/ksiegowosc/kalendarz';
import { parametryRoku } from '@/lib/ksiegowosc/parametry';
import { czytajWersjeProfilu } from '@/lib/ksiegowosc/profil';
import { skladkiSpoleczne } from '@/lib/ksiegowosc/zus';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';
import { dokumentyEkranu, klientFirmyZSesji, policzStany, stanyBiura } from './helpers/stany-biura';

/** Z-026 na prawdziwej bazie: dokumenty, pytania i stany miesiąca biura demo. Treść bez bazy: tests/unit/biuro-demo-dokumenty.test.ts. */

vi.mock('server-only', () => ({}));
/** Klient sesji biura z firmą w nagłówku, jak w aplikacji. Logowanie jest jedno, bo stany czytają 60 firm. */
const m = vi.hoisted(() => ({ klient: null as unknown as (firma: string) => Promise<unknown> }));
vi.mock('@/lib/supabase/server', async (oryginal) => ({ ...(await oryginal<object>()), createClientForOrg: (firma: string) => m.klient(firma) }));
// Flaga jest w bazie wyłączona, a bez niej moduł nie pokazuje kwot nikomu.
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => {
  const modul = await oryginal<typeof import('@/lib/feature-flags/global-flags')>();
  return { ...modul, getGlobalFlagForExecution: async (flaga: Parameters<typeof modul.getGlobalFlagForExecution>[0]) => flaga === 'biuroEnabled' || modul.getGlobalFlagForExecution(flaga) };
});
const { alertCritical } = vi.hoisted(() => ({
  alertCritical: vi.fn(async (..._tresc: unknown[]): Promise<void> => { throw new Error('alarm'); }),
}));
vi.mock('@/lib/alerts/slack', async (oryginal) => ({ ...(await oryginal<object>()), alertCritical }));

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim() &&
    process.env.RLS_TEST_DATABASE_URL?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, { auth: { persistSession: false } })
  : (null as unknown as SupabaseClient);

const PASS = 'RlsBiuroDemoDok2026Aa!';
const OBCA_FIRMA = '02602600-0000-4000-8000-000000000001';
const OBCA_FAKTURA = '02602600-0000-4000-8000-0000000000f1';
const OBCY_NIP = '9480260265';
const BEZ_UPO = '02602600-0000-4000-8000-0000000000f3';
const FIRMY = FIRMY_DEMO.map((f) => f.id);
const MIESIAC = '2026-11';

/** Wszystkie wiersze firm, stronami, bo PostgREST ucina odpowiedź do 1000. */
async function wiersze(tabela: string, kolumny: string, firmy: string[], klucz = 'id', firma = 'tenant_id'): Promise<Record<string, unknown>[]> {
  const wynik: Record<string, unknown>[] = [];
  for (let od = 0; ; od += 1000) {
    const { data, error } = await admin.from(tabela).select(kolumny).in(firma, firmy).order(klucz).range(od, od + 999);
    if (error) throw new Error(`${tabela}: ${error.message}`);
    wynik.push(...(data as unknown as Record<string, unknown>[]));
    if (data.length < 1000) return wynik;
  }
}

async function dokumenty() {
  return {
    faktury: await wiersze('invoices', 'id, direction, issue_date, ksef_number, internal_number, net_total, vat_total, gross_total, paid_amount, xml_storage_path, fa3_data, invoice_line_items(name, quantity, net_amount, vat_amount, gross_amount)', FIRMY),
    koszty: await wiersze('expenses', 'id, issue_date, source, ksef_invoice_id, seller_nip, document_number, gross_amount, is_reviewed', FIRMY),
    karty: (await wiersze('flo_proposals', 'topic_key, tenant_id, kind, status, title, body, payload', FIRMY, 'topic_key')),
    profile: await wiersze('tax_profiles', 'tenant_id, valid_from, forma, stawka_domyslna, zus_etap, zus_od, zus_inne_osoby, zus_wylaczenie_ulg', FIRMY, 'tenant_id'),
    funkcje: await wiersze('tenant_feature_flags', 'tenant_id, ksiegowosc_enabled, exports_enabled', FIRMY, 'tenant_id'),
    logowanie: await wiersze('tenants', 'id, ksef_credentials_encrypted', FIRMY, 'id', 'id'),
    rodzaje: await wiersze('flo_kind_flags', 'tenant_id, kind, enabled', FIRMY, 'tenant_id').then((w) => w.map((x) => JSON.stringify(x)).sort()),
    wplaty: await wiersze('payments', 'id, invoice_id, amount, payment_date, bank_import_id', FIRMY),
    operacje: await wiersze('payment_imports', 'id, transaction_id, booking_date, amount, matched_payment_id, is_matched', FIRMY),
    komplety: await wiersze('biuro_miesiace', 'tenant_id, miesiac, dokumenty_komplet_o', FIRMY, 'tenant_id'),
    // Firma ma do dwóch kwot, a tabela nie ma stałego identyfikatora, więc kolejność ustala treść.
    kwotyBiura: (await wiersze('biuro_kwoty_wpisane', 'tenant_id, miesiac, rodzaj, kwota_gr, wpisal, wpisano_o, wycofano_o', FIRMY, 'tenant_id'))
      .sort((a, b) => `${a.tenant_id}${a.rodzaj}`.localeCompare(`${b.tenant_id}${b.rodzaj}`)),
  };
}

async function sesjaKonta(firma?: string): Promise<SupabaseClient> {
  const sesja = createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false },
    global: firma ? { headers: { 'x-active-org': firma } } : undefined,
  });
  const { error } = await sesja.auth.signInWithPassword({ email: KONTO_EMAIL, password: PASS });
  if (error) throw error;
  return sesja;
}

async function stanMiesiaca(miesiac: string): Promise<BiuroStanMiesiacaRow[]> {
  const { data, error } = await (await sesjaKonta()).rpc('biuro_stan_miesiaca', {
    p_miesiac: `${miesiac}-01`, p_ksef_environment: 'test',
  });
  if (error) throw error;
  return data as BiuroStanMiesiacaRow[];
}

/** Stany, które widać na „Dziś” i na tablicy: z danych każdej firmy, a nie z liczników bazy (Z-117). */
async function policz(miesiac: string): Promise<Record<string, number>> {
  const sesja = await sesjaKonta();
  m.klient = await klientFirmyZSesji(sesja, environment!);
  return policzStany(await stanyBiura(sesja, miesiac, TERAZ));
}
/** `MIESIAC` jest tu stały, a skrypt uruchamiamy 23. dnia następnego miesiąca. Z tego miesiąca klient demo ma kilka dokumentów (Z-172). */
const TERAZ = new Date(`${shiftMonth(MIESIAC, 1)}-23T12:00:00Z`);
const ZA_LISTOPAD = ['--miesiac', MIESIAC];
const TERMIN = terminDla({ rodzaj: 'zus', rok: 2026, miesiac: 11 })!.faktyczny;
const STANY = {
  'dzialalnosc/gotowy': 31, 'dzialalnosc/czeka': 9, 'dzialalnosc/do_decyzji': 5, 'spolka/gotowy': 12, 'spolka/brak_dokumentow': 3,
};

async function sql(tekst: string): Promise<Record<string, unknown>[]> {
  const pula = new PgBoss({ connectionString: getRlsTestDatabaseUrl() }).getDb() as unknown as {
    open(): Promise<void>; close(): Promise<void>; executeSql(t: string): Promise<{ rows: Record<string, unknown>[] }>;
  };
  await pula.open();
  try {
    return (await pula.executeSql(tekst)).rows;
  } finally {
    await pula.close();
  }
}
const zadaniaKolejki = async () => Number((await sql('SELECT count(*) AS ile FROM pgboss.job'))[0]!.ile);

/** Prawdziwy runner z krokami wykonanymi od razu. Oddaje zdarzenia oraz ostrzeżenia i błędy z dziennika. */
async function zdarzenia(runner: (ctx: JobContext) => Promise<unknown>): Promise<string> {
  const wyslane: unknown[] = [];
  const step = {
    run: async (_: string, praca: () => unknown) => praca(),
    sendEvent: async (_: string, e: unknown) => { wyslane.push(e); },
    sleep: async () => {},
  };
  const zapisz = (...tresc: unknown[]) => { wyslane.push(tresc); };
  const logger = { info() {}, warn: zapisz, error: zapisz, debug() {} };
  await runner({ step, logger, attempt: 0 } as unknown as JobContext);
  return JSON.stringify(wyslane);
}

/**
 * Alarmy KSeF z treścią. Inne testy zostawiają w tej bazie faktury, o których strażnik
 * alarmuje. Atrapa odmawia wysyłki, więc alarm nie trafia do pamięci „już wysłany”
 * i drugi przebieg da się porównać z pierwszym.
 */
async function alarmy(): Promise<Record<string, unknown>> {
  const wynik: Record<string, unknown> = {};
  for (const sprawdzenie of [
    checkKsefLifecycleViolations, checkKsefReconciliationAnomalies, checkStaleInboxSync, checkStaleKsefHistorySync, checkStaleKsefSendingInvoices,
    checkBlockedKsefOfflineQueue, checkKsefHistoryBlocked, checkKsefHistoryRateLimited,
  ]) {
    alertCritical.mockClear();
    // Tylko odmowa atrapy to wynik; każdy inny błąd znaczy, że alarm niczego nie sprawdził.
    const odpowiedz = await sprawdzenie().catch((e: Error) => { if (e.message !== 'alarm') throw e; return 'alarm'; });
    wynik[sprawdzenie.name] = { odpowiedz, wyslane: alertCritical.mock.calls };
  }
  return structuredClone(wynik);
}

async function usunObca() {
  await admin.from('tenants').delete().eq('id', OBCA_FIRMA);
}
async function obca() {
  return {
    firma: await admin.from('tenants').select('name, ksef_verified_at').eq('id', OBCA_FIRMA).single().then((r) => r.data),
    faktury: await wiersze('invoices', 'id, internal_number', [OBCA_FIRMA]),
    koszty: await wiersze('expenses', 'seller_name', [OBCA_FIRMA]),
    karty: await wiersze('flo_proposals', 'topic_key', [OBCA_FIRMA], 'topic_key'),
    profile: await wiersze('tax_profiles', 'zus_etap', [OBCA_FIRMA]),
    rodzaje: await wiersze('flo_kind_flags', 'kind', [OBCA_FIRMA], 'kind'),
  };
}

describe.skipIf(!hasDatabase)('dokumenty biura demo na prawdziwej bazie', { timeout: 120_000 }, () => {
  let etapPrzed: { stage: number; stage_since: string | null } | null = null;
  let alarmyPrzed: Awaited<ReturnType<typeof alarmy>>;
  let obcaPrzed: Awaited<ReturnType<typeof obca>>;
  let kolejkaPrzed = 0;
  let czasMs = 0;
  const polaczenia = new Set<string>();
  const tylkoBaza = () => {
    const baza = new URL(environment!.url).host;
    expect([...polaczenia]).toContain(baza);
    expect([baza, new URL(getRlsTestDatabaseUrl()).host]).toEqual(expect.arrayContaining([...polaczenia]));
  };

  beforeAll(async () => {
    // Od pierwszego żądania, żeby żadne połączenie użyte ponownie nie uszło uwadze.
    const connect = net.Socket.prototype.connect;
    vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...a: unknown[]) {
      const [cel, host] = (Array.isArray(a[0]) ? a[0] : a) as [{ host?: string; port?: number | string } | number, string?];
      polaczenia.add(typeof cel === 'object' ? `${cel.host}:${cel.port}` : `${host}:${cel}`);
      return (connect as (...x: unknown[]) => net.Socket).apply(this, a);
    });
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', environment!.url);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', environment!.serviceRoleKey);
    vi.stubEnv('DATABASE_URL', getRlsTestDatabaseUrl());
    vi.stubEnv('KSEF_ENV', 'test');
    vi.stubEnv('BIURO_DEMO_HASLO', PASS);
    vi.stubEnv('BIURO_DEMO_HASLO_KLIENTA', PASS);
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    await usunObca();
    const zapisy = [
      await admin.from('tenants').insert({ id: OBCA_FIRMA, nip: OBCY_NIP, name: 'Firma spoza demo' }),
      await admin.from('invoices').insert({
        id: OBCA_FAKTURA, tenant_id: OBCA_FIRMA, direction: 'outgoing', internal_number: 'FV/OBCA/1', invoice_type: 'VAT', ksef_status: 'draft',
        issue_date: '2026-11-05', net_total: 100, vat_total: 23, gross_total: 123, fa3_data: {}, seller_data: {}, buyer_data: {},
      }),
      await admin.from('expenses').insert({ tenant_id: OBCA_FIRMA, source: 'manual', seller_name: 'Obcy sprzedawca', issue_date: '2026-11-06', net_amount: 10, gross_amount: 12.3 }),
      await admin.from('flo_proposals').insert({
        tenant_id: OBCA_FIRMA, kind: 'expense.rule', topic_key: 'expense.rule:obca', title: 'x', body: 'x', fingerprint: 'x', expires_at: '2030-01-01T00:00:00Z',
      }),
      await admin.from('tax_profiles').insert({ tenant_id: OBCA_FIRMA, valid_from: '2026-01-01', forma: 'liniowy', zus_etap: 'pelny' }),
    ];
    for (const { error } of zapisy) if (error) throw error;
    etapPrzed = (await admin.from('flo_rollout').select('stage, stage_since').eq('kind', 'expense.review').maybeSingle()).data;
    const etap = await admin.from('flo_rollout').upsert({ kind: 'expense.review', stage: 0, stage_since: null }, { onConflict: 'kind' });
    if (etap.error) throw etap.error;

    alarmyPrzed = await alarmy();
    obcaPrzed = await obca();
    kolejkaPrzed = await zadaniaKolejki();

    const start = Date.now();
    await uruchom(ZA_LISTOPAD, TERAZ);
    czasMs = Date.now() - start;
  }, 120_000);

  afterAll(async () => {
    if (!hasDatabase) return;
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    await usunObca();
    if (etapPrzed) await admin.from('flo_rollout').update(etapPrzed).eq('kind', 'expense.review');
    else await admin.from('flo_rollout').delete().eq('kind', 'expense.review');
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }, 60_000);

  it('biuro widzi 31, 9 i 5 działalności oraz 12 i 3 spółki, a KSeF jest podłączony wszędzie', async () => {
    const stany = await stanMiesiaca(MIESIAC);
    expect(stany).toHaveLength(60);
    expect(await policz(MIESIAC)).toEqual(STANY);
    expect(stany.every((w) => w.ksef_podlaczony)).toBe(true);
    for (const w of stany) expect(w.dokumenty, w.nazwa).toBeGreaterThanOrEqual(w.rodzaj === 'spolka' ? 10 : 8);
  });

  it('trwa mniej niż 60 s, nie dodaje zadań do kolejki i łączy się tylko z bazą', async () => {
    console.info(`[Z-026] cały skrypt: ${(czasMs / 1000).toFixed(1)} s`);
    expect(czasMs).toBeLessThan(60_000);
    expect(await zadaniaKolejki()).toBe(kolejkaPrzed);
    tylkoBaza();
  });

  it('działalności mają włączoną księgowość i składki preferencyjne, a spółki nie mają profilu', async () => {
    const dzialalnosci = FIRMY_DEMO.filter((f) => f.rodzaj === 'dzialalnosc').map((f) => f.id);
    const profile = await wiersze('tax_profiles', 'tenant_id, zus_etap, zus_od', FIRMY);
    expect(profile.map((p) => p.tenant_id).sort()).toEqual([...dzialalnosci].sort());
    expect(profile.every((p) => p.zus_etap === 'preferencyjny' && p.zus_od === '2026-01-01')).toBe(true);
    const flagi = await wiersze('tenant_feature_flags', 'tenant_id, ksiegowosc_enabled', FIRMY, 'tenant_id');
    expect(flagi.filter((f) => f.ksiegowosc_enabled).map((f) => f.tenant_id).sort()).toEqual([...dzialalnosci].sort());
  });

  // Z-099: bez odpowiedzi „nie” te firmy miałyby „brak” zamiast kwoty.
  it('działalności mają odpowiedzi „nie”, więc składki społeczne to dalej 420,86 zł', async () => {
    for (const f of FIRMY_DEMO.filter((x) => x.rodzaj === 'dzialalnosc')) {
      const [wersja, ...reszta] = await czytajWersjeProfilu(admin, f.id);
      expect(reszta).toEqual([]);
      expect(wersja, f.nazwa).toMatchObject({ inneOsoby: 'nie', wylaczenieUlg: 'nie' });
      expect(skladkiSpoleczne(MIESIAC, wersja!, parametryRoku(2026)!.zus.liczby), f.nazwa).toMatchObject({ ok: true, skladki: { razemGr: 42_086, funduszPracyGr: 0 } });
    }
  });

  it('jedna gotowa działalność na skali ma zdrowotną z programu biura (Z-103)', async () => {
    const firma = FIRMY_DEMO[NR_Z_KWOTA_BIURA]!;
    expect(firma).toMatchObject({ rodzaj: 'dzialalnosc', forma: 'skala' });
    expect((await dokumenty()).kwotyBiura.filter((k) => k.tenant_id === firma.id && k.rodzaj === 'zdrowotna')).toMatchObject([
      { tenant_id: firma.id, miesiac: `${MIESIAC}-01`, rodzaj: 'zdrowotna', kwota_gr: KWOTA_BIURA_GR, wpisal: KONTO_ID, wycofano_o: null },
    ]);
    expect(stanDocelowy(NR_Z_KWOTA_BIURA)).toBe('gotowy');
  });

  it('każda firma ma prawdziwe dane, a nie przykładowe', async () => {
    const sesja = await sesjaKonta();
    for (const f of FIRMY_DEMO) {
      const ctx = { supabase: sesja, tenantId: f.id, user: { id: KONTO_ID } } as unknown as Parameters<typeof kontekstDanych>[0];
      const { tryb, stan, demo } = await kontekstDanych(ctx, new Date());
      expect({ tryb, stan, demo }, f.nazwa).toEqual({ tryb: 'prawdziwe', stan: 'C', demo: false });
    }
  });

  it('karty powstają przy etapie 0, a każda karta kosztu ze zdjęcia jest o nieopisanym koszcie spoza KSeF w złotych', async () => {
    const wszystkie = await wiersze('flo_proposals', 'tenant_id, kind, status, payload, body', FIRMY, 'topic_key');
    const karty = wszystkie.filter((k) => k.kind === 'expense.review');
    const koszty = new Map((await wiersze('expenses', 'id, tenant_id, source, ksef_invoice_id, is_reviewed', FIRMY)).map((k) => [k.id, k]));
    expect(new Set(wszystkie.map((k) => k.tenant_id)).size).toBe(9);
    // Pozostałe siedem firm „czeka” ma od Z-038 tylko pytania nowych rodzajów.
    expect(karty).toHaveLength(2);
    for (const k of karty) {
      expect(k).toMatchObject({ kind: 'expense.review', status: 'open' });
      const payload = k.payload as { expenseId: string; issues: string[] };
      expect(koszty.get(payload.expenseId)).toMatchObject({ tenant_id: k.tenant_id, source: 'ocr_photo', ksef_invoice_id: null, is_reviewed: false });
      expect(payload.issues.length).toBeGreaterThan(0);
      expect(payload.issues).not.toContain('missing_rate');
    }
    expect((await admin.from('flo_rollout').select('stage').eq('kind', 'expense.review').single()).data).toEqual({ stage: 0 });
    const rodzaje = await wiersze('flo_kind_flags', 'tenant_id, kind, enabled, reason', FIRMY, 'tenant_id');
    expect(rodzaje.filter((r) => r.kind === 'expense.missing' && r.enabled === false)).toHaveLength(60);
    for (const kind of ['expense.review', 'expense.rule', 'expense.vehicle', 'payment.unknown']) {
      expect(rodzaje.filter((r) => r.kind === kind && r.enabled === true), kind).toHaveLength(60);
    }
    expect(rodzaje).toHaveLength(5 * 60);
  });

  it('zadania i alarmy KSeF nie widzą żadnej firmy ani faktury demo', async () => {
    const { data, error } = await admin.rpc('ksef_lifecycle_violations');
    expect(error).toBeNull();
    expect((data as { tenant_id: string }[]).filter((n) => FIRMY.includes(n.tenant_id))).toEqual([]);

    const wyslane = `${await zdarzenia(runKsefHistorySync)}${await zdarzenia(runUpoRetryStale)}`;
    for (const { id, nip } of FIRMY_DEMO) {
      expect(wyslane).not.toContain(id);
      expect(wyslane).not.toContain(nip);
    }
    for (const tabela of ['ksef_history_sync', 'ksef_inbox_schedule', 'ksef_offline_queue', 'upo_receipts']) {
      expect(await wiersze(tabela, 'tenant_id', FIRMY, 'tenant_id'), tabela).toEqual([]);
    }
    expect(await alarmy()).toEqual(alarmyPrzed);
    // Próba kontrolna: firma z danymi logowania trafia do tego samego zadania.
    expect((await admin.from('tenants').update({ ksef_credentials_encrypted: 'x', ksef_verified_at: '2026-01-02T08:00:00Z', ksef_verified_environment: 'test' }).eq('id', OBCA_FIRMA)).error).toBeNull();
    // To samo z przyjętą fakturą wysłaną z FaktWay, bez XML i UPO.
    expect((await admin.from('invoices').insert({
      id: BEZ_UPO, tenant_id: OBCA_FIRMA, direction: 'outgoing', internal_number: 'FV/OBCA/2', invoice_type: 'VAT', ksef_status: 'accepted',
      ksef_number: numerKsef(OBCY_NIP, '2026-11-05', '0A0000000001'), ksef_environment: 'test', ksef_accepted_at: '2026-11-05T10:00:00Z', seller_nip: OBCY_NIP,
      issue_date: '2026-11-05', net_total: 100, vat_total: 23, gross_total: 123, fa3_data: {}, seller_data: { nip: OBCY_NIP }, buyer_data: {},
    })).error).toBeNull();
    try {
      const zObca = await alarmy();
      for (const alarm of ['checkKsefLifecycleViolations', 'checkStaleKsefHistorySync']) {
        expect(zObca[alarm], alarm).not.toEqual(alarmyPrzed[alarm]);
      }
      expect(await zdarzenia(runKsefHistorySync)).toContain(OBCA_FIRMA);
      expect(await zdarzenia(runUpoRetryStale)).toContain(BEZ_UPO);
      const naruszenia = (await admin.rpc('ksef_lifecycle_violations')).data as { tenant_id: string; invoice_id: string }[];
      expect(naruszenia).toContainEqual(expect.objectContaining({ tenant_id: OBCA_FIRMA, invoice_id: BEZ_UPO }));
      tylkoBaza();
    } finally {
      await sql(`SET session_replication_role = replica; DELETE FROM public.invoices WHERE id = '${BEZ_UPO}'; SET session_replication_role = DEFAULT`);
      // Potwierdzenia KSeF nie wycofa żadna rola aplikacji (00117), więc sprząta właściciel bazy.
      await sql(`UPDATE public.tenants SET ksef_credentials_encrypted = NULL, ksef_verified_at = NULL, ksef_verified_environment = NULL WHERE id = '${OBCA_FIRMA}'`);
      await sql(`DELETE FROM public.ksef_inbox_schedule WHERE tenant_id = '${OBCA_FIRMA}'`);
    }
  });

  it('drugie uruchomienie daje te same dokumenty, także po zmianach z pokazu', async () => {
    const przed = await dokumenty();
    expect(przed.faktury.length).toBeGreaterThan(500);
    const [karta] = przed.karty;
    const firmaZKwota = FIRMY[NR_Z_KWOTA_BIURA]!;
    const zatwierdz = async (kwoty: unknown) => (await sesjaKonta()).rpc('biuro_zatwierdz_miesiac', { p_tenant: firmaZKwota, p_miesiac: `${MIESIAC}-01`, p_kwoty: kwoty });
    // Składki ZUS 2026 mają podpis, więc podaje je program, a zdrowotną przy skali biuro.
    m.klient = await klientFirmyZSesji(await sesjaKonta(), environment!);
    const odczytany = await czytajMiesiacKlienta(firmaZKwota, MIESIAC, TERAZ);
    if (!odczytany.ok) throw new Error(odczytany.powod);
    const kwoty = kwotyDoZapisu(odczytany.dane);
    expect(kwoty).toHaveLength(2);
    expect(kwoty).toEqual(expect.arrayContaining([
      { rodzaj: 'zus_spoleczne', kwota_gr: 42_086, zrodlo: 'program', termin: TERMIN }, { rodzaj: 'zdrowotna', kwota_gr: KWOTA_BIURA_GR, zrodlo: 'biuro', termin: TERMIN },
    ]));
    // Źródło niezgodne z wpisami biura baza odrzuca, w obie strony.
    for (const zrodlo of ['program', 'biuro']) expect((await zatwierdz(kwoty.map((k) => ({ ...k, zrodlo })))).error?.message, zrodlo).toBe('amounts_changed');
    // Kwotę programu zapisuje najpierw serwer (Z-178), a baza porównuje z nią zatwierdzaną: 1 gr zamiast policzonej kwoty nie przejdzie.
    const potwierdzone = async () => {
      const policzone = await potwierdzKwotyProgramu(admin, { userId: KONTO_ID, tenantId: firmaZKwota, miesiac: MIESIAC }, kwoty);
      if (!policzone.ok) throw new Error(policzone.powod);
      return policzone.kwoty;
    };
    const podmienione = (await potwierdzone()).map((k) => (k.rodzaj === 'zus_spoleczne' ? { ...k, kwota_gr: 1 } : k));
    expect((await zatwierdz(podmienione)).error?.message).toBe('amounts_changed');
    const zmiany = [
      await admin.from('flo_proposals').update({ status: 'dismissed' }).eq('topic_key', karta!.topic_key as string),
      await admin.from('flo_decisions').insert({ tenant_id: karta!.tenant_id, kind: karta!.topic_key, dismissed: 2, muted_until: '2030-01-01T00:00:00Z' }),
      await admin.from('expenses').delete().eq('id', przed.koszty[0]!.id as string),
      await admin.from('expenses').insert({ tenant_id: FIRMY[0], source: 'manual', seller_name: 'Dodany na pokazie', issue_date: '2026-11-30', net_amount: 10, gross_amount: 12.3 }),
      await admin.from('tax_profiles').insert({ tenant_id: FIRMY[0], valid_from: '2026-10-01', forma: FIRMY_DEMO[0]!.forma, stawka_domyslna: FIRMY_DEMO[0]!.stawka, zus_etap: 'pelny' }),
      await admin.from('tenant_feature_flags').upsert({ tenant_id: FIRMY[59], ksiegowosc_enabled: true }, { onConflict: 'tenant_id' }),
      await admin.from('tenants').update({ ksef_credentials_encrypted: 'z-pokazu' }).eq('id', FIRMY[59]!),
      await admin.from('biuro_miesiace').insert({ biuro_id: BIURO_ID, tenant_id: FIRMY[0], miesiac: '2026-10-01', dokumenty_komplet_o: '2026-10-28T15:00:00Z', dokumenty_komplet_kto: KONTO_ID }),
      // Miesiąc z kwotą z programu biura da się zatwierdzić, a ponowne uruchomienie cofa też to.
      await zatwierdz(await potwierdzone()),
      // ZUS wpisany przez biuro, jak przed podpisem: baza przyjmuje jego kwotę.
      await admin.from('biuro_kwoty_wpisane').insert({
        biuro_id: BIURO_ID, tenant_id: firmaZKwota, miesiac: `${MIESIAC}-01`, rodzaj: 'zus_spoleczne', kwota_gr: 40_000, wpisal: KONTO_ID, wpisano_o: `${MIESIAC}-28T15:00:00Z`,
      }),
      await zatwierdz(kwoty.map((k) => (k.rodzaj === 'zus_spoleczne' ? { ...k, kwota_gr: 40_000, zrodlo: 'biuro' } : k))),
      await admin.from('biuro_kwoty_wpisane').update({ kwota_gr: 1 }).eq('tenant_id', FIRMY[NR_Z_KWOTA_BIURA]!),
      await admin.from('flo_kind_flags').upsert({ tenant_id: FIRMY[0], kind: 'expense.rule', enabled: false, reason: 'Z pokazu' }, { onConflict: 'tenant_id,kind' }),
    ];
    for (const { error } of zmiany) expect(error).toBeNull();
    expect(await policz(MIESIAC)).not.toEqual(STANY);

    await uruchom(ZA_LISTOPAD, TERAZ);
    expect(await dokumenty()).toEqual(przed);
    expect(await policz(MIESIAC)).toEqual(STANY);
  });

  it('samo --nazwa zostawia dokumenty bez zmian', async () => {
    const zmiana = await admin.from('expenses').update({ is_reviewed: false }).eq('tenant_id', FIRMY[0]!).eq('issue_date', '2026-11-01');
    expect(zmiana.error).toBeNull();
    const przed = await dokumenty();
    expect(await uruchom(['--nazwa', 'Biuro Pokazowe'])).toContain('Dokumentów nie zmieniałem');
    expect(await dokumenty()).toEqual(przed);
  });

  it('inny --miesiac przesuwa daty i zostawia te same stany', async () => {
    const przed = await dokumenty();
    await uruchom(['--miesiac', '2026-09'], TERAZ);
    expect(await policz('2026-09')).toEqual(STANY);
    const po = await dokumenty();
    expect(po.koszty.map((k) => k.id)).toEqual(przed.koszty.map((k) => k.id));
    expect(po.faktury.map((f) => f.id)).toEqual(przed.faktury.map((f) => f.id));
    const miesiace = new Set([...po.koszty, ...po.faktury].map((d) => (d.issue_date as string).slice(0, 7)));
    expect([...miesiace].sort()).toEqual(['2026-06', '2026-07', '2026-08', '2026-09', '2026-12']);
    expect(new Set(po.komplety.map((k) => k.miesiac))).toEqual(new Set(['2026-09-01']));
  });

  it('faktura w kolejce do KSeF zatrzymuje skrypt, zanim cokolwiek zniknie', async () => {
    const id = '02602600-0000-4000-8000-0000000000f2';
    expect((await admin.from('invoices').insert({
      id, tenant_id: FIRMY[0], direction: 'outgoing', internal_number: 'FV/KOLEJKA/1', invoice_type: 'VAT', ksef_status: 'draft',
      issue_date: '2026-11-05', net_total: 100, vat_total: 23, gross_total: 123, fa3_data: {}, seller_data: {}, buyer_data: {},
    })).error).toBeNull();
    expect((await admin.from('invoices').update({ ksef_status: 'queued' }).eq('id', id)).error).toBeNull();
    try {
      const przed = await dokumenty();
      await expect(uruchom(ZA_LISTOPAD, TERAZ)).rejects.toThrow('Firma „Kawiarnia Morelin” ma fakturę FV/KOLEJKA/1');
      expect(await dokumenty()).toEqual(przed);
    } finally {
      await admin.from('invoices').update({ ksef_status: 'draft' }).eq('id', id);
      await admin.from('invoices').delete().eq('id', id);
    }
  });

  it('włączony killFloAgent zatrzymuje skrypt, zanim cokolwiek zniknie', async () => {
    const flaga = () => admin.from('global_feature_flags').select('enabled').eq('flag', 'killFloAgent').maybeSingle();
    const przedFlaga = (await flaga()).data;
    expect((await admin.from('global_feature_flags').upsert({ flag: 'killFloAgent', enabled: true }, { onConflict: 'flag' })).error).toBeNull();
    try {
      const przed = await dokumenty();
      await expect(uruchom(ZA_LISTOPAD, TERAZ)).rejects.toThrow('killFloAgent');
      expect(await dokumenty()).toEqual(przed);
    } finally {
      if (przedFlaga) await admin.from('global_feature_flags').update(przedFlaga).eq('flag', 'killFloAgent');
      else await admin.from('global_feature_flags').delete().eq('flag', 'killFloAgent');
    }
  });

  it.each([
    { argumenty: ['--miesiac', '2030-01'], srodowisko: 'test', blad: '--miesiac' },
    { argumenty: ['--miesiac', MIESIAC], srodowisko: '', blad: 'KSEF_ENV' },
    { argumenty: ['--miesiac', MIESIAC], srodowisko: 'production', blad: 'produkcja' },
  ])('$argumenty przy KSEF_ENV „$srodowisko”: odmowa bez zapisu', async ({ argumenty, srodowisko, blad }) => {
    const przed = await dokumenty();
    vi.stubEnv('KSEF_ENV', srodowisko);
    try {
      await expect(uruchom(argumenty)).rejects.toThrow(blad);
    } finally {
      vi.stubEnv('KSEF_ENV', 'test');
    }
    expect(await dokumenty()).toEqual(przed);
  });

  it('każda „gotowa” działalność ma pustą listę przeszkód i da się ją zatwierdzić (Z-117)', async () => {
    await uruchom(ZA_LISTOPAD, TERAZ);
    expect(await policz(MIESIAC)).toEqual(STANY);
    const gotowe = FIRMY_DEMO.filter((f, nr) => f.rodzaj === 'dzialalnosc' && stanDocelowy(nr) === 'gotowy');
    expect(gotowe).toHaveLength(31);
    try {
      for (const f of gotowe) {
        const wynik = await czytajMiesiacKlienta(f.id, MIESIAC, TERAZ);
        if (!wynik.ok) throw new Error(`${f.nazwa}: ${wynik.powod}`);
        expect(przeszkody(wynik.dane, TERAZ), f.nazwa).toEqual([]);
        expect(await zatwierdzMiesiacKlienta((await m.klient(f.id)) as SupabaseClient, f.id, MIESIAC, kwotyDoZapisu(wynik.dane), dokumentyEkranu(wynik.dane)), f.nazwa).toEqual({ ok: true, wersja: 1 });
      }
      expect(await policz(MIESIAC)).toEqual({ 'dzialalnosc/do_wyslania': 31, 'dzialalnosc/czeka': 9, 'dzialalnosc/do_decyzji': 5, 'spolka/gotowy': 12, 'spolka/brak_dokumentow': 3 });
    } finally {
      await uruchom(ZA_LISTOPAD, TERAZ);
    }
  });

  it('--reset usuwa dokumenty, koszty, karty i profile firm demo, a firma spoza demo zostaje nietknięta', async () => {
    expect(obcaPrzed.faktury).toHaveLength(1);
    expect(await obca()).toEqual(obcaPrzed);
    for (const wiersze of Object.values(await dokumenty())) expect(wiersze).not.toEqual([]);
    expect(await uruchom(['--reset'])).toContain('firmy (60)');
    for (const tabela of ['invoices', 'expenses', 'flo_proposals', 'tax_profiles', 'biuro_miesiace', 'biuro_kwoty_wpisane', 'flo_kind_flags', 'tenant_feature_flags', 'payments', 'payment_imports']) {
      expect(await wiersze(tabela, 'tenant_id', FIRMY, 'tenant_id'), tabela).toEqual([]);
    }
    expect(await obca()).toEqual(obcaPrzed);
  });
});
