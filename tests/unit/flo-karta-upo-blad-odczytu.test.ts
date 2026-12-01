import { randomUUID } from 'node:crypto';

import { createClient } from '@supabase/supabase-js';
import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { opcje } from '../filtr/generatory/ustawienia';

/**
 * Ustalenie z #802 („Osobne ustalenia”, punkt 1; R2 `powiadomienia`): karta
 * Flo po przyjęciu faktury w KSeF (`notify-user`, krok `flo-status-card`)
 * potrafiła podać nieprawdę o poświadczeniu odbioru (UPO).
 *
 * 1. Odczyt `upo_receipts` liczył wiersze bez statusu. Wiersz `pending`
 *    powstaje przed pierwszą próbą pobrania (`download-upo.ts`, krok
 *    `upsert-upo-record`), a `failed` zostaje po nieudanej. Oba dawały kartę
 *    „Poświadczenie odbioru pobrane i schowane w archiwum”, choć UPO nie było.
 * 2. Odczyty `invoices` i `upo_receipts` nie sprawdzały `error`. Przy 5xx albo
 *    limicie czasu liczba wierszy to `null`, więc wychodziło „UPO nie ma”:
 *    powstawała karta „czekam na poświadczenie” albo nadpisywała otwartą kartę
 *    „pobrane”, zamiast wpisu o awarii w logu.
 *
 * Niezmiennik: `hasUpo` jest prawdą wtedy i tylko wtedy, gdy UPO jest pobrane
 * (`downloaded` albo `archived`). Błąd odczytu nie tworzy ani nie nadpisuje
 * karty ani wpisu trybu cichego, a e-mail i push wychodzą raz.
 *
 * Testy idą przez prawdziwy runner `runNotifySuccess`, prawdziwy `step`
 * workera, prawdziwe `createProposal` (przełączniki, kanarek, wyciszenia, tryb
 * cichy), prawdziwy odczyt właściciela i prawdziwego klienta Supabase. Baza to
 * atrapa `fetch` klienta (PostgREST i GoTrue w pamięci). Pozostałe atrapy to
 * wyjścia HTTP: Resend (`@/lib/email/send`), Web Push (`@/lib/push/sender`)
 * i Sentry. Limit czasu klienta to odrzucony `fetch` z tym samym
 * `SupabaseTimeoutError`, który rzuca `createSupabaseFetch`.
 */

type Row = Record<string, unknown>;

const m = vi.hoisted(() => ({
  client: null as unknown,
  acceptedEmail: vi.fn(),
  push: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  upoDownload: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/email/send', () => ({
  sendInvoiceAcceptedEmail: m.acceptedEmail,
  sendInvoiceFailedEmail: vi.fn(),
  sendInvoiceDuplicateDecisionEmail: vi.fn(),
}));
vi.mock('@/lib/push/sender', () => ({ sendPushToUser: m.push, sendPushToTenant: vi.fn() }));
// Wyjścia joba UPO: KSeF, magazyn plików, PDF, pauza po 429 (Redis) i audyt.
vi.mock('@/lib/ksef/upo-client', () => ({ downloadUpoFromKsef: m.upoDownload }));
vi.mock('@/lib/ksef/upo-storage', () => ({
  uploadUpoXml: vi.fn(async () => 'upo.xml'),
  uploadUpoPdf: vi.fn(async () => 'upo.pdf'),
}));
vi.mock('@/lib/ksef/upo-pdf-generator', () => ({ generateUpoPdf: vi.fn(async () => Buffer.from('pdf')) }));
vi.mock('@/lib/ksef/rate-limit-pause', async (original) => ({
  ...(await original<typeof import('@/lib/ksef/rate-limit-pause')>()),
  ksefPausedUntil: vi.fn(async () => null),
}));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({
  captureException: m.captureException,
  captureMessage: m.captureMessage,
  addBreadcrumb: vi.fn(),
}));

import type { JobContext } from '@/lib/jobs/registry';
import { runDownloadUpo } from '@/lib/jobs/runners/download-upo';
import { runNotifySuccess } from '@/lib/jobs/runners/notify-user';
import { createJobStep } from '@/lib/jobs/step-shim';
import { SupabaseTimeoutError, WORKER_READ_TIMEOUT_MS } from '@/lib/supabase/fetch-timeout';
import { Constants, type Database } from '@/types/database';

const T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID = '11111111-1111-4111-8111-111111111111';
/** Inna firma i inna faktura tej firmy: ich UPO nie mówi nic o fakturze `ID`. */
const OTHER_TENANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_INVOICE = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const OWNER_EMAIL = 'wlasciciel@example.test';
const NUMBER = 'FV/2026/11/16';
/** Numer KSeF z fikcyjnym NIP-em testowym. */
const KSEF_NUMBER = '1234567890-20261116-0100A0B0C0D0-3C';
const TOPIC = `ksef.status:${ID}`;
const MIN = 60_000;

/** Tytuł karty „gotowe” (`lib/flo/copy.ts`) i karty „czekam” (`ksef-status.ts`), przepisane ręcznie. */
const TITLE_DONE = `Faktura ${NUMBER} przyjęta przez KSeF`;
const TITLE_WAITING = `Faktura ${NUMBER} przyjęta, czekam na poświadczenie`;

type UpoStatus = Database['public']['Enums']['upo_status_enum'];

/**
 * Pobrane: plik UPO jest w magazynie (`downloaded`) albo już w archiwum
 * (`archived`). Mapa obejmuje cały enum `upo_status_enum` (00015), więc nowy
 * stan w typach bazy nie przejdzie typechecku, dopóki ktoś nie rozstrzygnie,
 * czy to „pobrane”, a test od razu sprawdzi go na runnerze. Działa to od
 * odświeżenia `types/database.ts` po migracji; do tego czasu runner liczy
 * nowy stan jako niepobrany, czyli karta mówi „czekam”, a nie „pobrane”.
 */
const IS_DOWNLOADED: Record<UpoStatus, boolean> = { pending: false, downloaded: true, failed: false, archived: true };

/** Stan wiersza `upo_receipts`; `brak` = wiersza nie ma. */
type Upo = 'brak' | UpoStatus;
const UPO_STATES: Upo[] = ['brak', ...Constants.public.Enums.upo_status_enum];
const DOWNLOADED = new Set<Upo>(Constants.public.Enums.upo_status_enum.filter((status) => IS_DOWNLOADED[status]));

/**
 * Karta tego tematu w bazie przed przebiegiem:
 * - `otwarta-pobrane`: z wcześniejszego przebiegu, gdy UPO już było;
 * - `otwarta-czekam`: z wcześniejszego przebiegu, gdy UPO jeszcze nie było;
 * - `zatwierdzona`: zatwierdzonej `createProposal` nie podmienia.
 */
type Card = 'brak' | 'otwarta-pobrane' | 'otwarta-czekam' | 'zatwierdzona';
const CARDS: Card[] = ['brak', 'otwarta-pobrane', 'otwarta-czekam', 'zatwierdzona'];

/** Karta widoczna dla klienta (wpis operatora `flo_kind_flags`) albo tryb cichy (konto poza kanarkiem). */
type Mode = 'karta' | 'cichy';

/** Błędy odczytu, jakie zwraca PostgREST albo bramka przed nim (wzór: `archiwum-skrot-xml.test.ts`). */
const FAULTS = {
  'limit czasu zapytania (57014)': () =>
    Response.json(
      { code: '57014', message: 'canceling statement due to statement timeout', details: null, hint: null },
      { status: 500 },
    ),
  // 503 biblioteka ponawia sama (do 3 razy); `Retry-After: 0`, żeby test nie czekał.
  'bramka 503 ze stroną HTML': () =>
    new Response('<html><head><title>503 Service Temporarily Unavailable</title></head></html>', {
      status: 503,
      headers: { 'content-type': 'text/html', 'retry-after': '0' },
    }),
  'baza niedostępna (PGRST001)': () =>
    Response.json(
      { code: 'PGRST001', message: 'Database client error. Retrying the connection.', details: null, hint: null },
      { status: 503, headers: { 'retry-after': '0' } },
    ),
  'brak uprawnień (42501)': (table: string) =>
    Response.json(
      { code: '42501', message: `permission denied for table ${table}`, details: null, hint: null },
      { status: 403 },
    ),
  // Odrzucony `fetch`: biblioteka nie ponawia i oddaje `error` z pustym kodem.
  'limit czasu klienta (SupabaseTimeoutError)': (table: string) => {
    throw new SupabaseTimeoutError(WORKER_READ_TIMEOUT_MS, `GET ${table}`);
  },
  // Odpowiedzi spoza umowy: biblioteka oddaje `data: null` bez `error`.
  'pusta odpowiedź 200 bramki': () => new Response('', { status: 200 }),
  '404 bez treści (biblioteka zgłasza 204)': () => new Response('', { status: 404 }),
} satisfies Record<string, (table: string) => Response>;

type Fault = keyof typeof FAULTS;
const FAULT_NAMES = Object.keys(FAULTS) as Fault[];

/**
 * Treść błędu, którą biblioteka oddaje w `error` dla danej awarii, a `null`,
 * gdy oddaje `data: null` bez `error`. Ta treść ma trafić do komunikatu karty:
 * to źródło błędu dla operatora w logu i w Sentry.
 */
const FAULT_CAUSE: Record<Fault, string | null> = {
  'limit czasu zapytania (57014)': 'canceling statement due to statement timeout',
  'bramka 503 ze stroną HTML': '503 Service Temporarily Unavailable',
  'baza niedostępna (PGRST001)': 'Database client error',
  'brak uprawnień (42501)': 'permission denied for table',
  'limit czasu klienta (SupabaseTimeoutError)': 'Supabase nie odpowiedział',
  'pusta odpowiedź 200 bramki': null,
  '404 bez treści (biblioteka zgłasza 204)': null,
};

/** Który odczyt karty pada: faktura (`invoices`) albo poświadczenie (`upo_receipts`). */
type Target = 'faktura' | 'upo';
const TARGETS: Target[] = ['faktura', 'upo'];

/** Awaria jednego odczytu karty. */
type Failure = { target: Target; fault: Fault };

/**
 * Fragmenty komunikatu błędu karty: który odczyt padł i dlaczego. Gdy
 * biblioteka oddaje `error`, komunikat niesie jego treść. Gdy oddaje
 * `data: null` bez `error`, komunikat mówi, że wiersza albo listy nie było.
 */
function cardErrorFragments({ target, fault }: Failure): string[] {
  const read = target === 'faktura' ? 'faktury do karty Flo' : 'poświadczenia odbioru do karty Flo';
  const cause = FAULT_CAUSE[fault];
  if (cause !== null) return [`Nie można odczytać ${read}: `, cause];
  return [read, target === 'faktura' ? 'bez wiersza i bez błędu' : 'bez listy wierszy'];
}

function columnValue(row: Row, column: string): unknown {
  const [root, ...path] = column.split(/->>?/);
  let value: unknown = row[root!];
  for (const part of path) value = value && typeof value === 'object' ? (value as Row)[part] : undefined;
  return value;
}

/** Warunek z adresu: tylko operatory, których używają runner i `createProposal`. */
function condition(column: string, raw: string): (row: Row) => boolean {
  if (raw === 'is.null') return (row) => columnValue(row, column) == null;
  const dot = raw.indexOf('.');
  const op = raw.slice(0, dot);
  const arg = raw.slice(dot + 1);
  const text = (row: Row) => {
    const value = columnValue(row, column);
    return value == null ? null : String(value);
  };
  switch (op) {
    case 'eq':
      return (row) => text(row) === arg;
    case 'gt':
      return (row) => {
        const value = text(row);
        return value !== null && value > arg;
      };
    case 'in': {
      const list = arg.replace(/^\(|\)$/g, '').split(',').map((v) => v.replace(/^"|"$/g, ''));
      return (row) => {
        const value = text(row);
        return value !== null && list.includes(value);
      };
    }
    default:
      throw new Error(`atrapa PostgREST: nieobsługiwany operator ${raw} (${column})`);
  }
}

const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'columns', 'on_conflict']);

function project(row: Row, select: string | null): Row {
  if (!select || select === '*') return { ...row };
  return Object.fromEntries(select.split(',').map((c) => [c, row[c] ?? null]));
}

function pgError(status: number, code: string, message: string) {
  return Response.json({ code, message, details: null, hint: null }, { status });
}

/** Odczyt karty: faktura z `updated_at` (granica firmy czyta `id, tenant_id`, push `internal_number`). */
function targetOf(table: string, method: string, select: string | null): Target | null {
  if (table === 'upo_receipts') return 'upo';
  if (table === 'invoices' && method === 'GET' && (select ?? '').split(',').includes('updated_at')) return 'faktura';
  return null;
}

/** `.single()` prosi o jeden obiekt zamiast listy. */
const asObject = (headers: Headers) => (headers.get('accept') ?? '').includes('vnd.pgrst.object');

/** PostgREST i GoTrue w pamięci, za prawdziwym klientem Supabase. */
function server(tables: Record<string, Row[]>) {
  const srv = {
    fault: null as null | { target: Target; fault: Fault },
    /** Tabela, której każde zapytanie kończy się błędem 500. */
    broken: null as string | null,
    /** Wołane po obsłużeniu żądania, przed oddaniem odpowiedzi: miejsce na drugi job. */
    after: null as null | (() => Promise<void>),
    requests: 0,
  };
  const respond = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);

    // GoTrue: `auth.admin.getUserById` (odczyt adresu właściciela).
    if (url.pathname.startsWith('/auth/v1/admin/users/')) {
      const id = url.pathname.split('/').pop();
      if (id !== OWNER) return Response.json({ code: 404, error_code: 'user_not_found', msg: 'User not found' }, { status: 404 });
      return Response.json({
        id: OWNER,
        aud: 'authenticated',
        role: 'authenticated',
        email: OWNER_EMAIL,
        app_metadata: {},
        user_metadata: {},
        created_at: '2026-01-05T09:00:00.000Z',
      });
    }

    const table = url.pathname.replace(/^\/rest\/v1\//, '');
    const select = url.searchParams.get('select');
    const target = targetOf(table, method, select);
    if (target && srv.fault?.target === target) {
      const res = FAULTS[srv.fault.fault](table);
      // Odpowiedź na HEAD nie ma treści (tak oddaje ją prawdziwy `fetch`).
      return method === 'HEAD' ? new Response(null, { status: res.status, headers: res.headers }) : res;
    }

    if (srv.broken === table) return pgError(500, 'XX000', `awaria tabeli ${table}`);

    const rows = (tables[table] ??= []);
    let filters: Array<(row: Row) => boolean>;
    try {
      filters = [...url.searchParams].filter(([key]) => !RESERVED.has(key)).map(([key, raw]) => condition(key, raw));
    } catch (e) {
      return pgError(400, 'PGRST100', String(e));
    }
    let matching = rows.filter((row) => filters.every((f) => f(row)));
    const prefer = headers.get('prefer') ?? '';

    if (method === 'GET' || method === 'HEAD') {
      const order = url.searchParams.get('order');
      if (order) {
        const [column, direction] = order.split('.');
        const sign = direction === 'desc' ? -1 : 1;
        matching = [...matching].sort((a, b) => String(a[column!] ?? '').localeCompare(String(b[column!] ?? '')) * sign);
      }
      const limit = Number(url.searchParams.get('limit') ?? 1000);
      const page = matching.slice(0, limit);
      const range = page.length > 0 ? `0-${page.length - 1}/${matching.length}` : `*/${matching.length}`;
      const rangeHeaders = prefer.includes('count=') ? { 'content-range': range } : undefined;
      if (method === 'HEAD') return new Response(null, { status: 200, headers: rangeHeaders });
      return Response.json(page.map((row) => project(row, select)), { headers: rangeHeaders });
    }

    const body = typeof init?.body === 'string' && init.body !== '' ? (JSON.parse(init.body) as Row | Row[]) : null;
    const representation = prefer.includes('return=representation');

    if (method === 'POST' && body) {
      const inserted: Row[] = [];
      for (const input of Array.isArray(body) ? body : [body]) {
        const row: Row = { id: randomUUID(), created_at: new Date().toISOString(), ...input };
        if (table === 'flo_proposals') {
          row.status ??= 'open';
          // Unikalny indeks częściowy: jeden żywy temat na firmę.
          const live = rows.some(
            (r) =>
              r.tenant_id === row.tenant_id &&
              r.topic_key === row.topic_key &&
              (r.status === 'open' || r.status === 'approved'),
          );
          if (live) return pgError(409, '23505', 'duplicate key value violates unique constraint "flo_proposals_live_topic"');
        }
        if (table === 'flo_shadow') row.matched ??= null;
        rows.push(row);
        inserted.push(row);
      }
      if (!representation) return new Response(null, { status: 201 });
      const created = inserted.map((row) => project(row, select));
      return Response.json(asObject(headers) ? created[0] : created, { status: 201 });
    }

    if (method === 'PATCH' && body && !Array.isArray(body)) {
      for (const row of matching) Object.assign(row, body);
      if (!representation) return new Response(null, { status: 204 });
      const updated = matching.map((row) => project(row, select));
      return Response.json(asObject(headers) ? updated[0] : updated);
    }

    return pgError(400, 'PGRST000', `atrapa PostgREST: nieobsługiwane ${method} ${table}`);
  };

  const handle = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const response = await respond(input, init);
    srv.requests += 1;
    await srv.after?.();
    return response;
  };

  m.client = createClient('https://database.example.invalid', 'synthetic-local-key', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => handle(input, init) },
  });
  return srv;
}

function upoRow(status: Exclude<Upo, 'brak'>, now: number): Row {
  const downloaded = DOWNLOADED.has(status);
  return {
    id: '44444444-4444-4444-8444-444444444444',
    tenant_id: T,
    invoice_id: ID,
    ksef_number: KSEF_NUMBER,
    ksef_environment: 'test',
    status,
    download_attempts: status === 'failed' ? 1 : 0,
    last_error: status === 'failed' ? 'UPO jeszcze niedostępne w KSeF' : null,
    upo_xml_path: downloaded ? `${T}/upo/${ID}.xml` : null,
    upo_pdf_path: downloaded ? `${T}/upo/${ID}.pdf` : null,
    archive_glacier_key: status === 'archived' ? `${T}/2026/11/${ID}-upo.xml` : null,
    ksef_acceptance_timestamp: new Date(now - 3 * MIN).toISOString(),
    downloaded_at: downloaded ? new Date(now - 2 * MIN).toISOString() : null,
    archived_at: status === 'archived' ? new Date(now - MIN).toISOString() : null,
    created_at: new Date(now - 3 * MIN).toISOString(),
  };
}

/** Pobrane UPO, które do faktury `ID` w firmie `T` nie należy. */
function foreignUpoRow(id: string, tenantId: string, invoiceId: string, now: number): Row {
  return {
    ...upoRow('downloaded', now),
    id,
    tenant_id: tenantId,
    invoice_id: invoiceId,
    upo_xml_path: `${tenantId}/upo/${invoiceId}.xml`,
    upo_pdf_path: `${tenantId}/upo/${invoiceId}.pdf`,
  };
}

function cardRow(card: Exclude<Card, 'brak'>, now: number): Row {
  const downloaded = card !== 'otwarta-czekam';
  return {
    id: '55555555-5555-4555-8555-555555555555',
    tenant_id: T,
    kind: 'ksef.status',
    topic_key: TOPIC,
    title: downloaded ? TITLE_DONE : TITLE_WAITING,
    body: downloaded
      ? 'Poświadczenie odbioru pobrane i schowane w archiwum.'
      : 'KSeF przyjął dokument. Urzędowe poświadczenie odbioru jeszcze nie przyszło, czekam 1 min. Dam znać, jak będzie.',
    fingerprint: downloaded ? 'odcisk-z-poprzedniego-przebiegu-pobrane' : 'odcisk-z-poprzedniego-przebiegu-czekam',
    expires_at: new Date(now + 30 * 24 * 60 * MIN).toISOString(),
    priority: downloaded ? 70 : 65,
    payload: { invoiceId: ID, state: 'accepted', hasUpo: downloaded, primaryIntent: 'open', primaryLabel: 'Pokaż fakturę' },
    evidence: [{ label: `Faktura ${NUMBER}`, href: `/invoices/${ID}` }],
    status: card === 'zatwierdzona' ? 'approved' : 'open',
    created_at: new Date(now - 6 * MIN).toISOString(),
  };
}

function seed({ upo, card, mode }: { upo: Upo; card: Card; mode: Mode }) {
  const now = Date.now();
  const tables: Record<string, Row[]> = {
    invoices: [
      {
        id: ID,
        tenant_id: T,
        internal_number: NUMBER,
        ksef_number: KSEF_NUMBER,
        ksef_status: 'accepted',
        ksef_environment: 'test',
        updated_at: new Date(now - 3 * MIN).toISOString(),
      },
    ],
    // Obok wiersza tej faktury leżą pobrane UPO, które do niej nie należą:
    // innej faktury tej firmy, a gdy ta faktura nie ma swojego wiersza
    // (`UNIQUE (invoice_id)`), też wiersz z jej id w innej firmie. Odczyt karty
    // bez filtra po fakturze albo po firmie powiedziałby wtedy „pobrane”.
    upo_receipts: [
      ...(upo === 'brak'
        ? [foreignUpoRow('66666666-6666-4666-8666-666666666666', OTHER_TENANT, ID, now)]
        : [upoRow(upo, now)]),
      foreignUpoRow('77777777-7777-4777-8777-777777777777', T, OTHER_INVOICE, now),
    ],
    memberships: [{ organization_id: T, user_id: OWNER, role: 'owner', status: 'active', joined_at: '2026-01-05T09:00:00.000Z' }],
    global_feature_flags: [{ flag: 'killFloAgent', enabled: false }],
    // Konto we wczesnym dostępie (wpis operatora przebija kanarka). Bez wpisu
    // i bez wiersza `flo_rollout` konto jest poza kanarkiem: tryb cichy.
    flo_kind_flags: mode === 'karta' ? [{ tenant_id: T, kind: 'ksef.status', enabled: true, reason: 'wczesny dostęp' }] : [],
    flo_rollout: [],
    flo_decisions: [],
    flo_proposals: card === 'brak' ? [] : [cardRow(card, now)],
    flo_shadow: [],
  };
  return { tables, srv: server(tables) };
}

interface LogEntry {
  level: 'info' | 'warn' | 'error' | 'debug';
  msg: string;
  extra: unknown;
}

async function run(tables: Record<string, Row[]>) {
  const logs: LogEntry[] = [];
  const log = (level: LogEntry['level']) => (msg: string, extra?: unknown) => logs.push({ level, msg, extra });
  const logger = { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') };
  const ctx: JobContext = { step: createJobStep(logger), logger, attempt: 0 };
  const before = structuredClone({ proposals: tables.flo_proposals, shadow: tables.flo_shadow });
  const result = await runNotifySuccess(
    { tenantId: T, invoiceId: ID, ksefNumber: KSEF_NUMBER, environment: 'test' },
    ctx,
  );
  return { logs, before, result };
}

const liveCards = (tables: Record<string, Row[]>) =>
  (tables.flo_proposals ?? []).filter(
    (row) => row.topic_key === TOPIC && (row.status === 'open' || row.status === 'approved'),
  );

/**
 * Wpis o nieudanej karcie: `step FAIL` workera, ostrzeżenie `floCard` i Sentry
 * z nazwą kroku. Błąd ma pochodzić ze sprawdzenia tego odczytu, który padł,
 * i nieść przyczynę z biblioteki (`cardErrorFragments`), a nie pochodzić
 * z innego miejsca kroku.
 */
function expectCardFailureReported(logs: LogEntry[], failure: Failure) {
  expect(logs.some((l) => l.level === 'error' && l.msg === 'step FAIL: flo-status-card')).toBe(true);
  const warn = logs.find(
    (l) =>
      l.level === 'warn' &&
      (l.extra as Row | undefined)?.step === 'flo-status-card' &&
      (l.extra as Row | undefined)?.invoiceId === ID,
  );
  expect(warn).toBeDefined();
  expect(m.captureException).toHaveBeenCalledTimes(1);
  const logged = String((warn!.extra as Row).error);
  const reported = String(m.captureException.mock.calls[0]![0]);
  for (const fragment of cardErrorFragments(failure)) {
    expect(logged).toContain(fragment);
    expect(reported).toContain(fragment);
  }
  expect(m.captureException.mock.calls[0]![1]).toMatchObject({ tags: { job: 'notify-user', step: 'flo-status-card' } });
}

/** E-mail (z kluczem idempotencji) i push wychodzą dokładnie raz. */
function expectNotifiedOnce() {
  expect(m.acceptedEmail).toHaveBeenCalledTimes(1);
  expect(m.acceptedEmail).toHaveBeenCalledWith(
    OWNER_EMAIL,
    { ksefNumber: KSEF_NUMBER, invoiceId: ID },
    { idempotencyKey: `invoice-accepted/${ID}` },
  );
  expect(m.push).toHaveBeenCalledTimes(1);
  expect(m.push.mock.calls[0]![0]).toBe(OWNER);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('KSEF_ENV', 'test');
  m.upoDownload.mockResolvedValue({
    success: true,
    upoXml: '<UPO/>',
    upoXmlHash: 'skrot',
    upoId: 'UPO-1',
    acceptanceTimestamp: new Date().toISOString(),
  });
  m.acceptedEmail.mockResolvedValue({ sent: true });
  m.push.mockResolvedValue({ sent: 1, failed: 0 });
});

describe('karta Flo po przyjęciu faktury: UPO tylko, gdy jest pobrane (flo-status-card)', () => {
  it.each(UPO_STATES)('wiersz UPO „%s”: karta mówi o poświadczeniu wtedy i tylko wtedy, gdy UPO jest pobrane', async (upo) => {
    const { tables } = seed({ upo, card: 'brak', mode: 'karta' });

    await run(tables);

    const cards = liveCards(tables);
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect((card.payload as Row).hasUpo).toBe(DOWNLOADED.has(upo));
    expect(card.title).toBe(DOWNLOADED.has(upo) ? TITLE_DONE : TITLE_WAITING);
    expect(m.captureException).not.toHaveBeenCalled();
    expectNotifiedOnce();
  });

  it.each(UPO_STATES)('wiersz UPO „%s”: otwarta karta „pobrane” z wcześniejszego przebiegu zostaje tylko przy pobranym UPO', async (upo) => {
    const { tables } = seed({ upo, card: 'otwarta-pobrane', mode: 'karta' });

    await run(tables);

    const cards = liveCards(tables);
    expect(cards).toHaveLength(1);
    expect((cards[0]!.payload as Row).hasUpo).toBe(DOWNLOADED.has(upo));
    expect(cards[0]!.title).toBe(DOWNLOADED.has(upo) ? TITLE_DONE : TITLE_WAITING);
  });

  describe.each(TARGETS)('błąd odczytu (%s)', (target) => {
    it.each(FAULT_NAMES)('%s: karta nie powstaje, wpis w logu i Sentry, e-mail i push raz', async (fault) => {
      const { tables, srv } = seed({ upo: 'downloaded', card: 'brak', mode: 'karta' });
      srv.fault = { target, fault };

      // Zadanie kończy się sukcesem, więc pg-boss go nie ponawia.
      const { logs } = await run(tables);

      expect(tables.flo_proposals).toEqual([]);
      expectCardFailureReported(logs, { target, fault });
      expectNotifiedOnce();
    });

    it.each(FAULT_NAMES)('%s: otwarta karta „pobrane” zostaje bez zmian', async (fault) => {
      const { tables, srv } = seed({ upo: 'downloaded', card: 'otwarta-pobrane', mode: 'karta' });
      srv.fault = { target, fault };

      const { logs, before } = await run(tables);

      expect(tables.flo_proposals).toEqual(before.proposals);
      expectCardFailureReported(logs, { target, fault });
      expectNotifiedOnce();
    });

    it.each(FAULT_NAMES)('%s: tryb cichy nie zapisuje wpisu', async (fault) => {
      const { tables, srv } = seed({ upo: 'pending', card: 'brak', mode: 'cichy' });
      srv.fault = { target, fault };

      const { logs } = await run(tables);

      expect(tables.flo_shadow).toEqual([]);
      expect(tables.flo_proposals).toEqual([]);
      expectCardFailureReported(logs, { target, fault });
      expectNotifiedOnce();
    });
  });

  it('tryb cichy: odcisk wpisu zależy od pobranego UPO, a nie od samego wiersza', async () => {
    const fingerprints: Record<string, unknown> = {};
    for (const upo of UPO_STATES) {
      vi.clearAllMocks();
      m.acceptedEmail.mockResolvedValue({ sent: true });
      m.push.mockResolvedValue({ sent: 1, failed: 0 });
      const { tables } = seed({ upo, card: 'brak', mode: 'cichy' });
      await run(tables);
      expect(tables.flo_proposals).toEqual([]);
      expect(tables.flo_shadow).toHaveLength(1);
      fingerprints[upo] = (tables.flo_shadow[0]!.proposal as Row).fingerprint;
    }

    // `brak`, `pending` i `failed` to ten sam stan „UPO nie ma”, `downloaded`
    // i `archived` to „UPO jest”; dwa stany, dwa różne odciski.
    expect(fingerprints.pending).toBe(fingerprints.brak);
    expect(fingerprints.failed).toBe(fingerprints.brak);
    expect(fingerprints.archived).toBe(fingerprints.downloaded);
    expect(fingerprints.downloaded).not.toBe(fingerprints.brak);
  });

  // 100 pełnych przebiegów runnera, więc jawny limit czasu zamiast domyślnych 5 s.
  it('niezmiennik dla dowolnego wiersza UPO, karty, trybu i awarii odczytu', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...UPO_STATES),
        fc.constantFrom(...CARDS),
        fc.constantFrom<Mode>('karta', 'cichy'),
        fc.option(fc.record({ target: fc.constantFrom(...TARGETS), fault: fc.constantFrom(...FAULT_NAMES) }), { nil: null }),
        async (upo, card, mode, failure) => {
          vi.clearAllMocks();
          m.acceptedEmail.mockResolvedValue({ sent: true });
          m.push.mockResolvedValue({ sent: 1, failed: 0 });
          const { tables, srv } = seed({ upo, card, mode });
          srv.fault = failure;

          const { logs, before } = await run(tables);

          // E-mail i push wychodzą raz bez względu na kartę.
          expectNotifiedOnce();

          if (failure) {
            // Błąd odczytu: nic nie powstaje i nic się nie zmienia.
            expect(tables.flo_proposals).toEqual(before.proposals);
            expect(tables.flo_shadow).toEqual(before.shadow);
            expectCardFailureReported(logs, failure);
            return;
          }

          expect(m.captureException).not.toHaveBeenCalled();
          const cards = liveCards(tables);
          if (mode === 'cichy') {
            // Poza kanarkiem karta nie powstaje, a istniejąca zostaje bez zmian.
            expect(tables.flo_proposals).toEqual(before.proposals);
            return;
          }
          expect(cards).toHaveLength(1);
          if (card === 'zatwierdzona') {
            // Zatwierdzonej karty `createProposal` nie podmienia.
            expect(cards[0]).toEqual(before.proposals[0]);
            return;
          }
          expect((cards[0]!.payload as Row).hasUpo).toBe(DOWNLOADED.has(upo));
          expect(cards[0]!.title).toBe(DOWNLOADED.has(upo) ? TITLE_DONE : TITLE_WAITING);
        },
      ),
      opcje(100),
    );
  }, 60_000);
});

async function runUpo() {
  const logs: LogEntry[] = [];
  const log = (level: LogEntry['level']) => (msg: string, extra?: unknown) => logs.push({ level, msg, extra });
  const logger = { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') };
  const result = await runDownloadUpo(
    { tenantId: T, invoiceId: ID, ksefNumber: KSEF_NUMBER, environment: 'test', nip: '1234567890', sessionReferenceNumber: 'SESJA-1' },
    { step: createJobStep(logger), logger, attempt: 0 },
  );
  return { logs, result };
}

function expectDoneCard(tables: Record<string, Row[]>) {
  const cards = liveCards(tables);
  expect(cards).toHaveLength(1);
  expect((cards[0]!.payload as Row).hasUpo).toBe(true);
  expect(cards[0]!.title).toBe(TITLE_DONE);
}

/**
 * `submit-invoice` wysyła `invoice/upo.requested` i `invoice/submit.succeeded`
 * tuż po sobie. Karta „czekam” powstawała w `notify-user` i nic jej potem nie
 * ruszało. Niezmiennik: gdy oba zadania się skończyły i UPO jest pobrane,
 * żywa karta mówi o poświadczeniu, w każdej kolejności zadań.
 */
describe('karta Flo po pobraniu UPO (download-upo)', () => {
  it.each(['brak', 'pending', 'failed'] as const)('karta „czekam” i wiersz UPO „%s”: po pobraniu karta mówi „pobrane”', async (upo) => {
    // `brak` to pierwsze pobranie, `failed` to powrót przez `upo-retry-stale`.
    const { tables } = seed({ upo, card: 'otwarta-czekam', mode: 'karta' });
    if (upo === 'brak') {
      // Bez obcego wiersza z tym id faktury: atrapa nie ma `UNIQUE (invoice_id)`.
      tables.upo_receipts = tables.upo_receipts!.filter((row) => row.invoice_id !== ID);
    }

    await runUpo();

    expectDoneCard(tables);
    expect(m.captureException).not.toHaveBeenCalled();
  });

  it('ponowienie po `finalize-upo-record` (UPO już pobrane) też odświeża kartę, a drugie nic nie dokłada', async () => {
    const { tables } = seed({ upo: 'downloaded', card: 'otwarta-czekam', mode: 'karta' });

    await runUpo();
    await runUpo();

    expectDoneCard(tables);
    expect(tables.flo_proposals).toHaveLength(1);
    expect(m.upoDownload).not.toHaveBeenCalled();
  });

  it.each(['brak', 'zamknięta'] as const)('karta %s: pobranie UPO nie stawia nowej', async (state) => {
    const { tables } = seed({ upo: 'pending', card: state === 'brak' ? 'brak' : 'otwarta-czekam', mode: 'karta' });
    if (state === 'zamknięta') tables.flo_proposals![0]!.status = 'dismissed';
    const before = structuredClone(tables.flo_proposals);

    await runUpo();

    expect(tables.flo_proposals).toEqual(before);
  });

  it('błąd karty nie psuje pobrania UPO: log, Sentry, wiersz „downloaded”', async () => {
    const { tables, srv } = seed({ upo: 'pending', card: 'otwarta-czekam', mode: 'karta' });
    srv.broken = 'flo_proposals';

    const { logs, result } = await runUpo();

    expect(result).toMatchObject({ success: true });
    expect(tables.upo_receipts!.find((row) => row.invoice_id === ID && row.tenant_id === T)!.status).toBe('downloaded');
    expect(logs.some((l) => l.level === 'warn' && (l.extra as Row | undefined)?.step === 'flo-status-card')).toBe(true);
    expect(m.captureException).toHaveBeenCalledTimes(1);
    expect(m.captureException.mock.calls[0]![1]).toMatchObject({ tags: { job: 'download-upo', step: 'flo-status-card' } });
  });

  it('wyścig: pobranie UPO wchodzi po dowolnym zapytaniu `notify-user`', async () => {
    const probe = seed({ upo: 'pending', card: 'brak', mode: 'karta' });
    await run(probe.tables);
    const total = probe.srv.requests;
    expect(total).toBeGreaterThan(3);

    for (let at = 1; at <= total; at++) {
      const { tables, srv } = seed({ upo: 'pending', card: 'brak', mode: 'karta' });
      srv.after = async () => {
        if (srv.requests !== at) return;
        srv.after = null;
        await runUpo();
      };
      await run(tables);
      // Przebieg bez zapytania nr `at`: UPO po powiadomieniu.
      if (srv.after !== null) await runUpo();
      expectDoneCard(tables);
    }
  }, 60_000);

  it('wyścig: `notify-user` wchodzi po dowolnym zapytaniu pobrania UPO', async () => {
    const probe = seed({ upo: 'pending', card: 'brak', mode: 'karta' });
    await runUpo();
    const total = probe.srv.requests;
    expect(total).toBeGreaterThan(5);

    for (let at = 1; at <= total; at++) {
      const { tables, srv } = seed({ upo: 'pending', card: 'brak', mode: 'karta' });
      srv.after = async () => {
        if (srv.requests !== at) return;
        srv.after = null;
        await run(tables);
      };
      await runUpo();
      if (srv.after !== null) await run(tables);
      expectDoneCard(tables);
    }
  }, 60_000);
});
