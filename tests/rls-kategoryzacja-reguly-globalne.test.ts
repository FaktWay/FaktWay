import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00242 na prawdziwej bazie (ustalenie 738u1 z obchodu M9 aplikacji mobilnej):
 * koszt, którego sprzedawca pasuje do reguły globalnej (`kpir_global_rules`
 * z 00034: Stacja, Orlen, Hotel, Allegro... albo NIP z listy), zapisuje się
 * w `expenses` po jednym odczycie.
 *
 * Runner `runProcessOcr` idzie przez prawdziwy PostgREST kluczem serwisowym:
 * zadanie OCR, członkostwo autora, kategoryzacja (reguły firmy i reguły
 * globalne z bazy), zapis kosztu, oznaczenie zadania, karta FLO. Atrapy tylko
 * dla wyjść poza bazę: odczyt modelu (Anthropic), pobranie zdjęcia (S3),
 * budżet AI (Redis) i push.
 *
 * Czerwień przed 00242 wynika z bazy: enum `categorization_method` z 00034 nie
 * zna `rule_global_keyword` ani `rule_global_nip`, więc INSERT kosztu pada
 * 22P02, a job ponawia się i kończy błędem bez kosztu.
 *
 * Drugi blok (Z-082): migracja `sprzedawcy_po_nip` usuwa 18 sprzedawców po NIP
 * z 00034, a runner skrzynki KSeF `runAutoCategorizeInbox` klasyfikuje koszt
 * po nazwie. Atrapa dodatkowa: pobranie XML z KSeF. Treść migracji drugi raz
 * wykonuje `psql` (`RLS_TEST_DATABASE_URL`).
 */

const m = vi.hoisted(() => ({ client: null as unknown, doc: null as unknown, ocrCalls: 0 }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/ocr/engine', () => ({
  extractInvoiceFromImage: async () => {
    m.ocrCalls += 1;
    return { success: true, data: m.doc, inputTokens: 1200, outputTokens: 300, processingTimeMs: 5, modelUsed: 'atrapa' };
  },
}));
vi.mock('@/lib/storage/expenses', () => ({
  downloadExpensePhoto: async () => ({ buffer: Buffer.from('jpg'), mimeType: 'image/jpeg' }),
}));
vi.mock('@/lib/ai/tenant-ai-budget', () => ({
  checkTenantAiBudget: async () => ({ allowed: true }),
  recordTenantAiUsage: async () => undefined,
}));
vi.mock('@/lib/ksef/inbox-xml', () => ({ archiveInboxInvoiceXml: async () => ({ archived: false, reason: 'not-applicable' }) }));
vi.mock('@/lib/push/sender', () => ({ sendPushToUser: vi.fn(async () => undefined) }));

import { CATEGORIZATION_METHODS } from '@/lib/categorization/methods';
import { runAutoCategorizeInbox } from '@/lib/jobs/runners/auto-categorize-inbox';
import { runProcessOcr } from '@/lib/jobs/runners/process-ocr';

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
m.client = admin;

const ORG = '00205205-0000-4000-8000-000000000001';
const OTHER_ORG = '00205205-0000-4000-8000-000000000002';
const EMAIL = 'rls-kategoryzacja-globalna-owner@ksef-saas.test';
const OTHER_EMAIL = 'rls-kategoryzacja-globalna-obcy@ksef-saas.test';
const PASS = 'RlsKategoryzacjaGlobalna2026Aa!';
/** Fikcyjny NIP z AGENTS.md; reguła globalna z nim istnieje tylko w czasie testu. */
const NIP = '1234567890';

let owner = '';
let obcy = '';
let counter = 0;

const ctx: JobContext = {
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_n, fn) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
};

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

/** Zadanie OCR po wgraniu zdjęcia, jak `acceptExpenseUpload`. */
async function zadanieOcr(tenantId = ORG, createdBy = owner): Promise<string> {
  counter += 1;
  const id = `00205205-1111-4000-8000-${String(counter).padStart(12, '0')}`;
  const { error } = await admin.from('ocr_jobs').insert({
    id,
    tenant_id: tenantId,
    created_by: createdBy,
    status: 'pending',
    source_file_path: `${tenantId}/expenses/${id}.jpg`,
    source_file_mime: 'image/jpeg',
  });
  if (error) throw new Error(`insert ocr_jobs ${counter}: ${error.message}`);
  return id;
}

/** Odczyt modelu: paragon albo faktura w złotych. */
function odczyt(fields: Record<string, unknown>) {
  return {
    seller_name: 'Sprzedawca',
    seller_nip: null,
    seller_address: null,
    document_number: `P/205/${counter}`,
    document_type: 'receipt',
    issue_date: '2026-11-10',
    net_amount: 162.6,
    vat_amount: 37.4,
    gross_amount: 200,
    vat_rate: '23',
    line_items: null,
    ocr_confidence: 0.97,
    notes: null,
    ...fields,
  };
}

async function kosztZadania(ocrJobId: string) {
  const { data, error } = await admin
    .from('expenses')
    .select('id, categorization_method, category_label, kpir_column, source')
    .eq('tenant_id', ORG)
    .eq('ocr_job_id', ocrJobId);
  if (error) throw error;
  return data ?? [];
}

async function stanZadania(ocrJobId: string) {
  const { data, error } = await admin.from('ocr_jobs').select('status, expense_id').eq('id', ocrJobId).single();
  if (error) throw error;
  return data as { status: string; expense_id: string | null };
}

/** Klient przeglądarki: klucz anon, hasło, aktywna firma w nagłówku. */
async function sesja(email: string, org: string): Promise<SupabaseClient> {
  const client = createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { 'x-active-org': org } },
  });
  const { error } = await client.auth.signInWithPassword({ email, password: PASS });
  if (error) throw error;
  return client;
}

async function cleanup() {
  for (const org of [ORG, OTHER_ORG]) {
    await admin.from('flo_proposals').delete().eq('tenant_id', org);
    await admin.from('ocr_jobs').delete().eq('tenant_id', org);
    await admin.from('expenses').delete().eq('tenant_id', org);
    await admin.from('app_notifications').delete().eq('tenant_id', org);
    await admin.from('invoices').delete().eq('tenant_id', org);
  }
}

/** Dwie firmy z właścicielem i jedna reguła globalna po fikcyjnym NIP, dodana osobno. */
async function przygotuj() {
  owner = await userId(EMAIL);
  obcy = await userId(OTHER_EMAIL);
  await cleanup();
  await admin.from('memberships').delete().in('organization_id', [ORG, OTHER_ORG]);
  // Wpisy audytu zostają po przebiegu (00052), więc firma też: upsert zamiast kasowania.
  const tenant = await admin.from('tenants').upsert(
    [
      { id: ORG, nip: NIP, name: 'Firma Reguły Globalne' },
      { id: OTHER_ORG, nip: NIP, name: 'Inna Firma Reguły Globalne' },
    ],
    { onConflict: 'id' },
  );
  if (tenant.error) throw tenant.error;
  const profile = await admin.from('users').upsert(
    [
      { id: owner, name: 'owner' },
      { id: obcy, name: 'obcy' },
    ],
    { onConflict: 'id' },
  );
  if (profile.error) throw profile.error;
  const membership = await admin
    .from('memberships')
    .insert([
      { organization_id: ORG, user_id: owner, role: 'owner', status: 'active' },
      { organization_id: OTHER_ORG, user_id: obcy, role: 'owner', status: 'active' },
    ]);
  if (membership.error) throw membership.error;
  await admin.from('kpir_global_rules').delete().eq('nip', NIP);
  const rule = await admin
    .from('kpir_global_rules')
    .insert({ nip: NIP, kpir_column: 'col_13', category_label: 'Energia elektryczna', notes: 'test 00242' });
  if (rule.error) throw rule.error;
}

async function posprzataj() {
  await cleanup();
  await admin.from('kpir_global_rules').delete().eq('nip', NIP);
  await admin.from('memberships').delete().in('organization_id', [ORG, OTHER_ORG]);
}

describe.skipIf(!hasDatabase)('koszt z regułą globalną (00242)', () => {
  beforeAll(przygotuj);

  beforeEach(async () => {
    await cleanup();
    m.ocrCalls = 0;
  });

  afterAll(async () => {
    if (hasDatabase) await posprzataj();
  });

  it('paragon ze stacji paliw (słowo „Stacja” z reguł globalnych) zapisuje się po jednym odczycie', async () => {
    const ocrJobId = await zadanieOcr();
    m.doc = odczyt({ seller_name: 'Stacja Paliw Testowa sp. z o.o.' });

    const result = await runProcessOcr({ ocrJobId, tenantId: ORG }, ctx);

    expect(result).toMatchObject({ success: true });
    const koszty = await kosztZadania(ocrJobId);
    expect(koszty).toHaveLength(1);
    expect(koszty[0]).toMatchObject({
      categorization_method: 'rule_global_keyword',
      category_label: 'Paliwo',
      kpir_column: 'col_13',
      source: 'ocr_photo',
    });
    expect(await stanZadania(ocrJobId)).toEqual({ status: 'completed', expense_id: koszty[0].id });
    expect(m.ocrCalls).toBe(1);
  });

  it('faktura od sprzedawcy z NIP-em w regułach globalnych zapisuje się po jednym odczycie', async () => {
    const ocrJobId = await zadanieOcr();
    m.doc = odczyt({
      seller_name: 'Dostawca Prądu Testowy',
      seller_nip: NIP,
      document_type: 'invoice',
      document_number: `FV/205/${counter}`,
    });

    const result = await runProcessOcr({ ocrJobId, tenantId: ORG }, ctx);

    expect(result).toMatchObject({ success: true });
    const koszty = await kosztZadania(ocrJobId);
    expect(koszty).toHaveLength(1);
    expect(koszty[0]).toMatchObject({
      categorization_method: 'rule_global_nip',
      category_label: 'Energia elektryczna',
      kpir_column: 'col_13',
    });
    expect(await stanZadania(ocrJobId)).toEqual({ status: 'completed', expense_id: koszty[0].id });
    expect(m.ocrCalls).toBe(1);
  });

  it('ta sama reguła globalna w dwóch firmach: każda widzi i zmienia tylko swój koszt', async () => {
    m.doc = odczyt({ seller_name: 'Stacja Paliw Testowa sp. z o.o.' });
    const zadanieA = await zadanieOcr();
    const zadanieB = await zadanieOcr(OTHER_ORG, obcy);
    await runProcessOcr({ ocrJobId: zadanieA, tenantId: ORG }, ctx);
    await runProcessOcr({ ocrJobId: zadanieB, tenantId: OTHER_ORG }, ctx);

    const klientA = await sesja(EMAIL, ORG);
    const klientB = await sesja(OTHER_EMAIL, OTHER_ORG);
    // Obcy podstawia w nagłówku firmę A, której nie jest członkiem.
    const podszyty = await sesja(OTHER_EMAIL, ORG);
    const widoczne = async (client: SupabaseClient) => {
      const { data, error } = await client
        .from('expenses')
        .select('id, tenant_id')
        .eq('categorization_method', 'rule_global_keyword')
        .in('tenant_id', [ORG, OTHER_ORG]);
      if (error) throw error;
      return data;
    };

    const kosztA = await widoczne(klientA);
    expect(kosztA.map((k) => k.tenant_id)).toEqual([ORG]);
    const kosztB = await widoczne(klientB);
    expect(kosztB.map((k) => k.tenant_id)).toEqual([OTHER_ORG]);
    expect((await widoczne(podszyty)).filter((k) => k.tenant_id === ORG)).toEqual([]);

    const zmiana = await klientB.from('expenses').update({ notes: 'cudzy wpis' }).eq('id', kosztA[0].id).select('id');
    expect(zmiana.error).toBeNull();
    expect(zmiana.data).toEqual([]);
    // Kontrola: ten sam zapis na własnym koszcie przechodzi, więc pusty wynik wyżej to RLS, nie brak uprawnień.
    const wlasna = await klientB.from('expenses').update({ notes: 'własny wpis' }).eq('id', kosztB[0].id).select('id');
    expect(wlasna.error).toBeNull();
    expect(wlasna.data).toEqual([{ id: kosztB[0].id }]);
    const poZmianie = await admin.from('expenses').select('notes').eq('id', kosztA[0].id).single();
    expect(poZmianie.error).toBeNull();
    expect(poZmianie.data?.notes).not.toBe('cudzy wpis');
  });

  it('klient czyta reguły globalne, ale ich nie dopisuje', async () => {
    const klient = await sesja(EMAIL, ORG);
    const odczytane = await klient.from('kpir_global_rules').select('category_label').eq('nip', NIP);
    expect(odczytane.error).toBeNull();
    expect(odczytane.data).toEqual([{ category_label: 'Energia elektryczna' }]);

    const wpis = await klient
      .from('kpir_global_rules')
      .insert({ keyword: 'Sprzedawca z testu 00242', kpir_column: 'col_13', category_label: 'Paliwo' });
    expect(wpis.error?.code).toBe('42501');
  });

  // Obie drogi zapisu kosztu (process-ocr i auto-categorize-inbox dla faktur
  // z KSeF) wstawiają wynik klasyfikatora wprost do tej kolumny.
  it.each(CATEGORIZATION_METHODS)('baza przyjmuje koszt z metodą %s, którą może zwrócić klasyfikator', async (method) => {
    counter += 1;
    const { error } = await admin.from('expenses').insert({
      tenant_id: ORG,
      created_by: owner,
      source: 'manual',
      seller_name: `Dostawca ${counter}`,
      document_number: `FV/205/${counter}`,
      document_type: 'invoice',
      issue_date: '2026-11-10',
      net_amount: 100,
      vat_amount: 23,
      gross_amount: 123,
      kpir_column: 'col_13',
      category_label: 'Pozostałe wydatki',
      categorization_method: method,
      categorization_confidence: 0.9,
    });

    expect(error).toBeNull();
  });
});

const MIGRACJE = join(process.cwd(), 'supabase/migrations');
const SQL_00034 = readFileSync(join(MIGRACJE, '00034_expenses_kpir_ocr.sql'), 'utf8');

/** Wiersze listy z 00034: `(nip, …)` albo `(keyword, …)`. */
function lista00034(kolumna: 'nip' | 'keyword'): string[][] {
  const insert = new RegExp(`INSERT INTO public\\.kpir_global_rules \\(${kolumna}, [^)]*\\) VALUES([\\s\\S]*?);`).exec(SQL_00034);
  if (!insert) throw new Error(`brak listy ${kolumna} w 00034`);
  return insert[1]
    .split('\n')
    .filter((linia) => linia.trim().startsWith('('))
    .map((linia) => [...linia.matchAll(/'([^']*)'/g)].map(([, wartosc]) => wartosc));
}

const NIPY_00034 = lista00034('nip').map(([nip]) => nip);
const SLOWA_00034 = lista00034('keyword');

describe.skipIf(!hasDatabase)('sprzedawcy po NIP z 00034 (Z-082)', () => {
  beforeAll(przygotuj);

  beforeEach(async () => {
    await cleanup();
    vi.stubEnv('KSEF_ENV', 'test');
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (hasDatabase) await posprzataj();
  });

  /** Cała tabela reguł globalnych, w stałej kolejności. */
  async function reguly() {
    const { data, error } = await admin
      .from('kpir_global_rules')
      .select('id, nip, keyword, kpir_column, category_label, notes, created_at')
      .order('id');
    if (error) throw error;
    return data;
  }

  /** `psql` na tej samej lokalnej bazie; wynik bez nagłówków. */
  function psql(sql: string): string {
    const r = spawnSync('psql', ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-d', getRlsTestDatabaseUrl(), '-f', '-'], {
      input: sql,
      encoding: 'utf8',
    });
    if (r.error) throw new Error(`psql niedostępny: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
    return r.stdout.trim();
  }

  function trescMigracji(): string {
    const plik = readdirSync(MIGRACJE).find((f) => /^\d{5}_sprzedawcy_po_nip\.sql$/.test(f));
    if (!plik) throw new Error('brak migracji sprzedawcy_po_nip');
    return readFileSync(join(MIGRACJE, plik), 'utf8');
  }

  /** Koszt z faktury zakupu z KSeF: prawdziwy runner skrzynki, kategoria z reguł w bazie. */
  async function kosztZKsef(sellerName: string, sellerNip: string | null) {
    counter += 1;
    const invoiceId = `00205205-2222-4000-8000-${String(counter).padStart(12, '0')}`;
    const { error } = await admin.from('invoices').insert({
      id: invoiceId,
      tenant_id: ORG,
      direction: 'incoming',
      origin: 'ksef_inbox',
      invoice_type: 'VAT',
      internal_number: `FV/Z082/${counter}`,
      ksef_number: `1234567890-20261110-Z082${String(counter).padStart(8, '0')}-01`,
      ksef_status: 'accepted',
      ksef_environment: 'test',
      issue_date: '2026-11-10',
      seller_nip: sellerNip,
      buyer_nip: NIP,
      seller_data: { name: sellerName, ...(sellerNip ? { nip: sellerNip } : {}) },
      buyer_data: { nip: NIP },
      fa3_data: { _pendingFullFetch: true },
      currency: 'PLN',
      net_total: 100,
      vat_total: 23,
      gross_total: 123,
    });
    if (error) throw new Error(`faktura ${counter}: ${error.message}`);

    await expect(runAutoCategorizeInbox({ invoiceId, tenantId: ORG, environment: 'test' }, ctx)).resolves.toEqual({ success: true });

    const koszt = await admin
      .from('expenses')
      .select('seller_nip, category_label, kpir_column, categorization_method, is_reviewed')
      .eq('ksef_invoice_id', invoiceId)
      .single();
    if (koszt.error) throw koszt.error;
    return koszt.data;
  }

  it('lista z 00034 to 18 sprzedawców po NIP i 19 po nazwie', () => {
    expect(new Set(NIPY_00034).size).toBe(18);
    expect(SLOWA_00034).toHaveLength(19);
  });

  it('w bazie nie ma żadnego z 18 numerów, a wiersze po nazwie są wszystkie', async () => {
    const wiersze = await reguly();
    expect(wiersze.filter((w) => w.nip !== null && NIPY_00034.includes(w.nip))).toEqual([]);
    const poNazwie = wiersze.filter((w) => w.keyword !== null).map((w) => [w.keyword, w.kpir_column, w.category_label]);
    expect(poNazwie).toEqual(expect.arrayContaining(SLOWA_00034));
  });

  it('druga próba niczego nie zmienia, a wiersz po NIP dodany osobno zostaje', async () => {
    const przed = await reguly();
    expect(przed.filter((w) => w.nip === NIP)).toHaveLength(1);
    psql(trescMigracji());
    expect(await reguly()).toEqual(przed);
  });

  it('na bazie z listą z 00034 treść migracji usuwa te 18 wierszy i tylko je', () => {
    const wartosci = lista00034('nip').map((w) => `(${w.map((x) => `'${x}'`).join(', ')})`).join(', ');
    // Transakcja z ROLLBACK: baza zostaje, jaka była.
    const wynik = psql(`BEGIN;
      INSERT INTO public.kpir_global_rules (nip, kpir_column, category_label, notes)
        SELECT v.nip, v.kolumna::public.kpir_column, v.kategoria, v.opis
          FROM (VALUES ${wartosci}) AS v(nip, kolumna, kategoria, opis)
        ON CONFLICT DO NOTHING;
      CREATE TEMP TABLE przed ON COMMIT DROP AS SELECT * FROM public.kpir_global_rules;
      ${trescMigracji()}
      SELECT string_agg(p.nip, ',' ORDER BY p.nip) FROM przed p
       WHERE NOT EXISTS (SELECT 1 FROM public.kpir_global_rules r WHERE r.id = p.id);
      ROLLBACK;`);
    expect(wynik.split(',')).toEqual([...NIPY_00034].sort());
  });

  it('faktura za telefon z KSeF od Orange Polska to telekomunikacja, nie paliwo', async () => {
    expect(await kosztZKsef('Orange Polska S.A.', '5260250995')).toEqual({
      seller_nip: '5260250995',
      category_label: 'Telekomunikacja',
      kpir_column: 'col_13',
      categorization_method: 'rule_global_keyword',
      is_reviewed: false,
    });
  });

  // 7740001454 to prawdziwy numer Orlenu, w 00034 zapisany pod inną nazwą.
  it.each([['z NIP', '7740001454'], ['bez NIP', null]])('koszt od Orlenu %s to dalej paliwo', async (_opis, nip) => {
    expect(await kosztZKsef('Orlen', nip)).toMatchObject({
      seller_nip: nip,
      category_label: 'Paliwo',
      kpir_column: 'col_13',
      categorization_method: 'rule_global_keyword',
    });
  });
});
