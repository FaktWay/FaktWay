import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

/**
 * LIM-05, ustalenie z #800 („Ryzyka, które zostają”, punkt 1): seria
 * nieudanych odczytów OCR (zawieszony albo niedostępny dostawca, odwołany
 * klucz, brak środków) nie dawała alarmu na bieżąco, tylko liczby w raporcie
 * o 6:00. `inngest_failures` jej nie widzi (job po `mark-failed` kończy się
 * sukcesem), a kolejka OCR czyta zdjęcia po kolei, więc przy zawieszonym
 * dostawcy w 5 min są 1–2 porażki.
 *
 * Atrapa tylko dla bazy (PostgREST z prawdziwym filtrowaniem wierszy),
 * Redisa, wysyłki alarmu (Slack i Telegram to HTTP) i transportu HTTP SDK
 * Anthropic. Komunikaty porażek buduje prawdziwy silnik OCR.
 */

type Row = Record<string, unknown>;
interface Query { table: string; columns: string; head: boolean; filters: string[] }

const db = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  /** Zapytania, które kończą się błędem bazy (odpowiedź jak z postgrest-js). */
  failWhen: null as null | ((query: { table: string; filters: string[] }) => boolean),
  failure: { status: 500, error: { message: '' } as { message: string; code?: string } },
  /** Odpowiedź bez liczby (count: null) mimo braku błędu. */
  nullCountWhen: null as null | ((query: { table: string; filters: string[] }) => boolean),
  queries: [] as Array<{ table: string; columns: string; head: boolean; filters: string[] }>,
}));

const mocks = vi.hoisted(() => ({
  alertCritical: vi.fn(),
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  captureException: vi.fn(),
  reportCriticalIssues: vi.fn(),
}));

/**
 * ILIKE z samym `%` (bez `_` i ucieczek), bez wielkości liter i zakotwiczony
 * jak w Postgresie: `timed out%` nie pasuje do „Request timed out.”.
 */
function ilike(pattern: string, text: string): boolean {
  if (/[_\\]/.test(pattern)) throw new Error('atrapa ILIKE obsługuje tylko %: ' + pattern);
  const parts = pattern.toLowerCase().split('%');
  let rest = text.toLowerCase();
  const first = parts.shift()!;
  if (!rest.startsWith(first)) return false;
  rest = rest.slice(first.length);
  if (parts.length === 0) return rest === '';
  const last = parts.pop()!;
  for (const part of parts) {
    const at = rest.indexOf(part);
    if (at < 0) return false;
    rest = rest.slice(at + part.length);
  }
  return rest.endsWith(last);
}

/** Tabele, które atrapa filtruje naprawdę; reszta monitora dostaje spokojne odpowiedzi. */
const ROW_TABLES = new Set(['ocr_jobs', 'flo_usage']);

function rowQuery(table: string) {
  const predicates: Array<(r: Row) => boolean> = [];
  const query: Query = { table, columns: '', head: false, filters: [] };
  const q = {
    select: (columns: string, opts?: { head?: boolean }) => {
      query.columns = columns;
      query.head = Boolean(opts?.head);
      return q;
    },
    eq: (k: string, v: unknown) => {
      query.filters.push(k + '=eq.' + String(v));
      predicates.push((r) => r[k] === v);
      return q;
    },
    // Jak w Postgresie: NULL nie spełnia porównania ani wzorca.
    gte: (k: string, v: string) => {
      query.filters.push(k + '=gte.' + v);
      predicates.push((r) => r[k] != null && String(r[k]) >= v);
      return q;
    },
    lte: (k: string, v: string) => {
      query.filters.push(k + '=lte.' + v);
      predicates.push((r) => r[k] != null && String(r[k]) <= v);
      return q;
    },
    ilike: (k: string, pattern: string) => {
      query.filters.push(k + '=ilike.' + pattern);
      predicates.push((r) => r[k] != null && ilike(pattern, String(r[k])));
      return q;
    },
    not: (k: string, operator: string, pattern: string) => {
      if (operator !== 'ilike') throw new Error('atrapa: not.' + operator + ' nieobsługiwane');
      query.filters.push(k + '=not.ilike.' + pattern);
      predicates.push((r) => r[k] != null && !ilike(pattern, String(r[k])));
      return q;
    },
    // Drzewo logiczne PostgREST: `kolumna.ilike.wzorzec` po przecinku. Znaki
    // `,.:()` to jego składnia, więc wzorzec z nimi PostgREST by źle podzielił.
    or: (expression: string) => {
      query.filters.push('or=(' + expression + ')');
      const alternatives = expression.split(',').map((part) => {
        const match = /^([a-z_]+)\.ilike\.(.*)$/.exec(part);
        if (!match) throw new Error('atrapa: or obsługuje tylko <kolumna>.ilike.<wzorzec>: ' + part);
        const column = match[1]!;
        const pattern = match[2]!;
        if (/[,.:()]/.test(pattern)) throw new Error('atrapa: znak składni PostgREST we wzorcu: ' + pattern);
        return (r: Row) => r[column] != null && ilike(pattern, String(r[column]));
      });
      predicates.push((r) => alternatives.some((matches) => matches(r)));
      return q;
    },
    then: (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) => {
      db.queries.push(query);
      if (db.failWhen?.(query)) {
        return Promise.resolve({
          data: null, count: null, error: db.failure.error, status: db.failure.status, statusText: 'Error',
        }).then(ok, fail);
      }
      const rows = (db.tables[table] ?? []).filter((r) => predicates.every((p) => p(r)));
      const count = db.nullCountWhen?.(query) ? null : rows.length;
      return Promise.resolve({
        data: query.head ? null : rows, count, error: null, status: 200, statusText: 'OK',
      }).then(ok, fail);
    },
  };
  return q;
}

/** Pozostałe kontrole monitora: zero wierszy i świeża kopia bazy (alarmy milczą). */
function quietQuery() {
  const q: Record<string, unknown> = {};
  for (const name of ['select', 'eq', 'neq', 'not', 'is', 'in', 'gte', 'gt', 'lt', 'lte', 'or', 'order', 'limit', 'ilike']) {
    q[name] = () => q;
  }
  q.maybeSingle = async () => ({ data: { started_at: new Date().toISOString() }, error: null });
  q.then = (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) =>
    Promise.resolve({ count: 0, error: null, data: [], status: 200 }).then(ok, fail);
  return q;
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => (ROW_TABLES.has(table) ? rowQuery(table) : quietQuery()),
    rpc: async () => ({ data: [], error: null }),
  }),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: mocks.captureException, captureMessage: vi.fn() }));
vi.mock('@/lib/alerts/slack', () => ({ alertCritical: mocks.alertCritical }));
vi.mock('@/lib/cache', () => ({ cacheGet: mocks.cacheGet, cacheSet: mocks.cacheSet }));
vi.mock('@/lib/alerts/github-issue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/alerts/github-issue')>()),
  reportCriticalIssues: mocks.reportCriticalIssues,
}));

import { APIConnectionTimeoutError } from '@anthropic-ai/sdk';

import { AI_DAILY_OCR_LIMIT, checkTenantAiBudget } from '@/lib/ai/tenant-ai-budget';
import {
  checkOcrFailures,
  OCR_DOCUMENT_ERROR_PATTERNS,
  OCR_PROVIDER_ACCOUNT_ERROR_PATTERNS,
  OCR_TENANT_LIMIT_ERROR_PATTERN,
  runCriticalAlertsMonitor,
} from '@/lib/jobs/runners/critical-alerts-monitor';
import { IMAGE_TOO_LARGE_MESSAGE } from '@/lib/ocr/image-for-api';

const NOW = new Date('2026-11-16T22:00:00.000Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

/** Komunikat, który silnik OCR zapisuje po limicie czasu SDK (`lib/ocr/engine.ts`, catch). */
const TIMEOUT = new APIConnectionTimeoutError().message;
/** Treść nieczytelnego paragonu: silnik wkleja do komunikatu do 200 znaków odpowiedzi modelu. */
const RECEIPT_TEXT = '{"sprzedawca":"Sklep Testowy","nip":"1234567890","suma":"12,30"';

/**
 * Komunikaty porażek z prawdziwej ścieżki silnika (`extractInvoiceFromImage`):
 * SDK Anthropic dostaje podstawiony transport HTTP i samo buduje komunikat
 * („<status> <treść odpowiedzi w JSON>”), a silnik zapisuje go jak na
 * produkcji. Wypełnia `beforeAll`.
 */
const engine = {
  /** Brak `ANTHROPIC_API_KEY` w zmiennych (`getAnthropic`). */
  missingKey: '',
  /** 401: zły albo odwołany klucz. */
  auth: '',
  /** 402: płatności. */
  billing: '',
  /** 400 z „credit balance”: brak środków. */
  credits: '',
  /** 403: klucz bez uprawnień. */
  permission: '',
  /** 404: model niedostępny (np. zły `ANTHROPIC_OCR_MODEL`). */
  modelGone: '',
  /** 429 z `enforced_spend_limit_reached`: miesięczny limit wydatków (kształt z dokumentu błędów API). */
  spendCap: '',
  /** 400 z „specified API usage limits”: limit wydatków bez `details` (kształt sprzed dokumentu, założenie). */
  usageLimits: '',
  /** Zwykłe 429 po ponowieniach: mija samo. */
  rateLimited: '',
  /** 529 po ponowieniach: mija samo. */
  overloaded: '',
  /** 400 za uszkodzony PDF: zależy od dokumentu, ale wygląda jak błąd zapytania. */
  badPdf: '',
  invalidJson: '',
  schema: '',
  noText: '',
};

const accountMessages = () => [
  engine.missingKey, engine.auth, engine.billing, engine.credits, engine.permission, engine.modelGone, engine.spendCap,
  engine.usageLimits,
];
const documentMessages = () => [engine.noText, engine.invalidJson, engine.schema, IMAGE_TOO_LARGE_MESSAGE];
const transientMessages = () => [engine.overloaded, engine.rateLimited, engine.badPdf];

beforeAll(async () => {
  // SDK bierze globalny `fetch` w konstruktorze, a `getAnthropic()` trzyma
  // klienta w module: świeże moduły i transport podstawiony przed klientem.
  vi.resetModules();
  const transport = vi.fn<(input: unknown, init?: unknown) => Promise<Response>>();
  vi.stubGlobal('fetch', transport);
  vi.stubEnv('E2E_MOCK_ANTHROPIC', '');
  try {
    const { extractInvoiceFromImage } = await import('@/lib/ocr/engine');

    const read = async (): Promise<string> => {
      const result = await extractInvoiceFromImage(Buffer.from('%PDF-1.4 atrapa').toString('base64'), 'application/pdf');
      if (result.success || !result.error) throw new Error('silnik OCR miał zwrócić porażkę');
      return result.error;
    };
    // `x-should-retry: false`: bez czekania na ponowienie, które i tak dałoby ten sam komunikat.
    const apiError = (status: number, error: Record<string, unknown>) =>
      transport.mockResolvedValueOnce(new Response(
        JSON.stringify({ type: 'error', error, request_id: 'req_atrapa' }),
        { status, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } },
      ));
    const modelReply = (content: Array<{ type: 'text'; text: string }>) =>
      transport.mockResolvedValueOnce(new Response(
        JSON.stringify({
          id: 'msg_atrapa', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content,
          stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1200, output_tokens: 40 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));

    vi.stubEnv('ANTHROPIC_API_KEY', '');
    engine.missingKey = await read();
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-atrapa');

    apiError(401, { type: 'authentication_error', message: 'invalid x-api-key' });
    engine.auth = await read();
    apiError(402, { type: 'billing_error', message: 'There is an issue with your billing information.' });
    engine.billing = await read();
    apiError(400, {
      type: 'invalid_request_error',
      message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
    });
    engine.credits = await read();
    apiError(403, { type: 'permission_error', message: 'Your API key does not have permission to use the specified resource.' });
    engine.permission = await read();
    apiError(404, { type: 'not_found_error', message: 'model: claude-sonnet-4-6' });
    engine.modelGone = await read();
    // Dokument błędów API: 429 z `error.details.error_code`; treści komunikatu nie podaje.
    apiError(429, {
      type: 'rate_limit_error',
      message: 'You have reached your specified API usage limits.',
      details: { error_code: 'enforced_spend_limit_reached' },
    });
    engine.spendCap = await read();
    // Ten sam limit jako 400 z samym tekstem, bez `details`: dokument tego wariantu nie opisuje.
    apiError(400, {
      type: 'invalid_request_error',
      message: 'You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.',
    });
    engine.usageLimits = await read();
    apiError(429, { type: 'rate_limit_error', message: 'Number of request tokens has exceeded your per-minute rate limit.' });
    engine.rateLimited = await read();
    apiError(529, { type: 'overloaded_error', message: 'Overloaded' });
    engine.overloaded = await read();
    apiError(400, { type: 'invalid_request_error', message: 'The PDF specified was not valid.' });
    engine.badPdf = await read();

    modelReply([{ type: 'text', text: RECEIPT_TEXT }]);
    engine.invalidJson = await read();
    modelReply([{ type: 'text', text: '{"seller_name":null,"document_number":null}' }]);
    engine.schema = await read();
    modelReply([]);
    engine.noText = await read();

    expect(transport).toHaveBeenCalledTimes(13);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

const failed = (message: string, minutesAgo: number, tenant = 't1'): Row => ({
  tenant_id: tenant, status: 'failed', error_message: message, completed_at: ago(minutesAgo),
});
const completed = (minutesAgo: number, tenant = 't1'): Row => ({
  tenant_id: tenant, status: 'completed', error_message: null, completed_at: ago(minutesAgo),
});
const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const matchesAny = (patterns: readonly string[], text: string) => patterns.some((p) => ilike(p, text));

function ocrJobs(rows: Row[]) {
  db.tables.ocr_jobs = rows;
}

function alertFields() {
  expect(mocks.alertCritical).toHaveBeenCalledOnce();
  return (mocks.alertCritical.mock.calls[0]![2] as { fields: Array<{ label: string; value: string }> }).fields;
}

const fields = (failedCount: number, timedOut: number, account: number, completedCount: number) => [
  { label: 'Nieudane (60 min)', value: String(failedCount) },
  { label: 'W tym limit czasu', value: String(timedOut) },
  { label: 'W tym błąd konta (klucz, środki, model)', value: String(account) },
  { label: 'Udane (60 min)', value: String(completedCount) },
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  db.tables = {};
  db.failWhen = null;
  db.nullCountWhen = null;
  db.failure = { status: 500, error: { message: '' } };
  db.queries = [];
  mocks.cacheGet.mockResolvedValue(null);
  mocks.cacheSet.mockResolvedValue(true);
  mocks.alertCritical.mockResolvedValue(undefined);
  mocks.reportCriticalIssues.mockResolvedValue({ enabled: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe('alarm OCR na bieżąco: wzorce na komunikatach z prawdziwego silnika', () => {
  it('błąd konta: klucz, płatności, środki, uprawnienia, model, limit wydatków', () => {
    expect(engine.missingKey).toBe('ANTHROPIC_API_KEY missing');
    expect(engine.auth).toMatch(/^401 \{/);
    expect(engine.spendCap).toContain('enforced_spend_limit_reached');
    expect(engine.usageLimits).toMatch(/^400 \{.*specified API usage limits/);
    expect(engine.usageLimits).not.toContain('enforced_spend_limit_reached');
    for (const message of accountMessages()) {
      expect(matchesAny(OCR_PROVIDER_ACCOUNT_ERROR_PATTERNS, message), message).toBe(true);
      expect(matchesAny(OCR_DOCUMENT_ERROR_PATTERNS, message), message).toBe(false);
    }
    // To mija samo albo zależy od dokumentu: nie budzi od jednej porażki.
    for (const message of [...transientMessages(), TIMEOUT, ...documentMessages()]) {
      expect(matchesAny(OCR_PROVIDER_ACCOUNT_ERROR_PATTERNS, message), message).toBe(false);
    }
  });

  it('zależne od dokumentu: brak tekstu, zły JSON, niezgodność ze schematem, za duże zdjęcie', () => {
    // Silnik nie zapisuje już fragmentu odpowiedzi modelu (LIM-05), tylko jej długość.
    expect(engine.invalidJson).toMatch(/^Claude zwrócił nieprawidłowy JSON: znaków \d+/);
    expect(engine.invalidJson).not.toContain('Sklep Testowy');
    expect(engine.schema).toMatch(/^Schema validation: /);
    for (const message of documentMessages()) {
      expect(matchesAny(OCR_DOCUMENT_ERROR_PATTERNS, message), message).toBe(true);
    }
    for (const message of [...accountMessages(), ...transientMessages(), TIMEOUT]) {
      expect(matchesAny(OCR_DOCUMENT_ERROR_PATTERNS, message), message).toBe(false);
    }
  });
});

describe('alarm OCR na bieżąco: zawieszony dostawca', () => {
  it('3 porażki z limitem czasu w godzinie dają alarm, nawet gdy udanych odczytów jest więcej', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://faktway.test');
    ocrJobs([...times(3, (i) => failed(TIMEOUT, 5 + i * 4)), ...times(10, (i) => completed(2 + i))]);

    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: true });

    expect(mocks.alertCritical.mock.calls[0]![0]).toBe('OCR: seria nieudanych odczytów');
    expect(alertFields()).toEqual(fields(3, 3, 0, 10));
    // Panel systemu jak w pozostałych alarmach jobów (porażek z `mark-failed` w nim nie ma: runbook).
    expect(mocks.alertCritical.mock.calls[0]![2]).toMatchObject({
      link: { label: 'Otwórz /admin/system', url: 'https://faktway.test/admin/system' },
    });
    // Deduplikacja jak w innych alarmach: znacznik dopiero po wysłaniu, 30 min.
    expect(mocks.cacheSet).toHaveBeenCalledWith('alerts:critical:lastsent:ocr_failures', expect.any(String), 30 * 60);
  });

  it('2 porażki z limitem czasu to jeszcze nie seria', async () => {
    ocrJobs([...times(2, (i) => failed(TIMEOUT, 5 + i)), ...times(10, (i) => completed(2 + i))]);

    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: false });
    expect(mocks.alertCritical).not.toHaveBeenCalled();
  });
});

describe('alarm OCR na bieżąco: awaria bez limitu czasu', () => {
  it('błąd konta budzi od pierwszej porażki, nawet przy wielu udanych odczytach', async () => {
    for (const message of accountMessages()) {
      mocks.alertCritical.mockClear();
      ocrJobs([failed(message, 3), ...times(50, (i) => completed(1 + i))]);

      await expect(checkOcrFailures(), message).resolves.toEqual({ type: 'ocr_failures', fired: true });
      expect(alertFields()).toEqual(fields(1, 0, 1, 50));
    }
  });

  it('nieczytelne dokumenty jednej firmy nikogo nie budzą, nawet bez udanych odczytów', async () => {
    ocrJobs(times(12, (i) => failed(documentMessages()[i % 4]!, 1 + i * 4)));

    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: false });
    expect(db.queries).toHaveLength(1);
    expect(mocks.alertCritical).not.toHaveBeenCalled();
  });

  it('przejściowe porażki (529, 429, zły PDF) budzą dopiero od 5 i gdy przeważają nad udanymi', async () => {
    const transient = transientMessages();
    ocrJobs([...times(6, (i) => failed(transient[i % 3]!, 1 + i)), ...times(6, (i) => completed(10 + i))]);
    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: false });

    // Siódma porażka przeważa: alarm.
    ocrJobs([...times(7, (i) => failed(transient[i % 3]!, 1 + i)), ...times(6, (i) => completed(10 + i))]);
    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: true });
    expect(alertFields()).toEqual(fields(7, 0, 0, 6));

    // 4 porażki bez żadnego udanego odczytu to jeszcze nie seria.
    mocks.alertCritical.mockClear();
    ocrJobs(times(4, (i) => failed(engine.overloaded, 1 + i)));
    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: false });
    expect(mocks.alertCritical).not.toHaveBeenCalled();
  });
});

describe('alarm OCR na bieżąco: odmowy z limitu firmy', () => {
  it('dzienny i miesięczny limit firmy to nie awaria, a błąd odczytu zużycia tak', async () => {
    // Komunikaty z prawdziwego `checkTenantAiBudget` (zużycie z atrapy bazy,
    // dzienny limit z licznika w pamięci, bo test nie ma Redisa).
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '');
    db.tables.flo_usage = [{ tenant_id: 't-miesiac', day: NOW.toISOString().slice(0, 10), cost_usd: 100 }];
    const monthly = await checkTenantAiBudget('t-miesiac', 'ocr');
    for (let i = 0; i < AI_DAILY_OCR_LIMIT; i++) {
      await expect(checkTenantAiBudget('t-dzien', 'ocr')).resolves.toEqual({ allowed: true });
    }
    const daily = await checkTenantAiBudget('t-dzien', 'ocr');
    db.failWhen = (query) => query.table === 'flo_usage';
    const unavailable = await checkTenantAiBudget('t-awaria', 'ocr');
    db.failWhen = null;
    if (monthly.allowed || daily.allowed || unavailable.allowed) throw new Error('budżet AI miał odmówić');
    expect(new Set([monthly.message, daily.message, unavailable.message]).size).toBe(3);

    expect(ilike(OCR_TENANT_LIMIT_ERROR_PATTERN, monthly.message)).toBe(true);
    expect(ilike(OCR_TENANT_LIMIT_ERROR_PATTERN, daily.message)).toBe(true);
    expect(ilike(OCR_TENANT_LIMIT_ERROR_PATTERN, unavailable.message)).toBe(false);
    for (const message of [monthly.message, daily.message, unavailable.message]) {
      expect(matchesAny(OCR_PROVIDER_ACCOUNT_ERROR_PATTERNS, message), message).toBe(false);
      expect(matchesAny(OCR_DOCUMENT_ERROR_PATTERNS, message), message).toBe(false);
    }

    // Paczka paragonów po dziennym limicie albo po miesięcznym: zero alarmu.
    ocrJobs([...times(10, (i) => failed(daily.message, 1 + i)), ...times(10, (i) => failed(monthly.message, 20 + i, 't2'))]);
    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: false });
    expect(mocks.alertCritical).not.toHaveBeenCalled();

    // Budżet nie odczytał zużycia: odmowa u wszystkich firm, to jest awaria.
    ocrJobs(times(5, (i) => failed(unavailable.message, 1 + i, 't' + i)));
    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: true });
  });
});

describe('alarm OCR na bieżąco: okno i koszt zapytań', () => {
  it('liczy po końcu odczytu z ostatnich 60 min; starsze porażki się nie liczą', async () => {
    ocrJobs([
      ...times(5, () => failed(engine.overloaded, 61)),
      ...times(5, () => failed(TIMEOUT, 61)),
      failed(engine.auth, 61),
      failed(engine.overloaded, 59),
    ]);

    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: false });
    expect(db.queries[0]!.filters).toEqual([
      'status=eq.failed',
      'completed_at=gte.' + ago(60),
      'completed_at=lte.' + NOW.toISOString(),
      'error_message=not.ilike.' + OCR_TENANT_LIMIT_ERROR_PATTERN,
      ...OCR_DOCUMENT_ERROR_PATTERNS.map((p) => 'error_message=not.ilike.' + p),
    ]);
  });

  it('wiersze z datą z przyszłości (zły zegar, zapis spoza workera) nie wchodzą do okna', async () => {
    // Przyszłe limity czasu nie budzą…
    ocrJobs(times(3, () => failed(TIMEOUT, -60)));
    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: false });
    expect(db.queries).toHaveLength(1);

    // …a przyszłe udane odczyty nie zagłuszają awarii teraz.
    ocrJobs([...times(5, (i) => failed(engine.overloaded, 1 + i)), ...times(10, () => completed(-30))]);
    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: true });
    expect(alertFields()).toEqual(fields(5, 0, 0, 0));
  });

  it('spokojna godzina to jedno zapytanie; żadne nie czyta wierszy ani treści błędu', async () => {
    ocrJobs([...times(2, (i) => failed(engine.invalidJson, 1 + i)), ...times(5, (i) => completed(10 + i))]);
    await checkOcrFailures();
    expect(db.queries).toHaveLength(1);

    db.queries = [];
    ocrJobs([
      ...times(3, (i) => failed(TIMEOUT, 1 + i)),
      ...times(3, (i) => failed(engine.invalidJson, 10 + i)),
      failed(engine.auth, 20),
    ]);
    await expect(checkOcrFailures()).resolves.toMatchObject({ fired: true });
    expect(db.queries).toHaveLength(4);
    for (const query of db.queries) {
      expect(query).toMatchObject({ table: 'ocr_jobs', columns: 'id', head: true });
    }
    expect(alertFields()).toEqual(fields(4, 3, 1, 0));
    // Do alarmu idą same liczby: ani treść paragonu, ani komunikat SDK.
    const sent = JSON.stringify(mocks.alertCritical.mock.calls);
    for (const fragment of ['Sklep Testowy', '1234567890', 'nieprawidłowy JSON', TIMEOUT, 'invalid x-api-key', 'authentication_error']) {
      expect(sent).not.toContain(fragment);
    }
  });
});

describe('alarm OCR na bieżąco: błędy i deduplikacja', () => {
  it('błąd zapytania nie udaje zera: kontrola rzuca, alarm nie idzie', async () => {
    ocrJobs(times(5, (i) => failed(engine.auth, 1 + i)));
    // Kształty z postgrest-js przy `head: true`: błąd HTTP bez treści to pusty
    // komunikat bez kodu (kod Postgresa, np. 57014, tu nie dochodzi), a błąd
    // sieci albo limit czasu klienta to status 0 z komunikatem klienta.
    db.failWhen = () => true;
    db.failure = { status: 503, error: { message: '' } };
    await expect(checkOcrFailures()).rejects.toThrow('ocr_jobs (porażki): odczyt nie udał się (HTTP 503, bez kodu)');

    db.failure = { status: 0, error: { message: 'TypeError: fetch failed', code: '' } };
    await expect(checkOcrFailures()).rejects.toThrow('ocr_jobs (porażki): odczyt nie udał się (HTTP 0, bez kodu: TypeError: fetch failed)');

    // Pierwsze zapytanie w porządku, padł jeden z kolejnych liczników.
    db.failure = { status: 500, error: { message: '' } };
    for (const failing of [
      (query: { filters: string[] }) => query.filters.includes('status=eq.completed'),
      (query: { filters: string[] }) => query.filters.some((f) => f.startsWith('error_message=ilike.')),
      (query: { filters: string[] }) => query.filters.some((f) => f.startsWith('or=')),
    ]) {
      db.failWhen = failing;
      await expect(checkOcrFailures()).rejects.toThrow(/HTTP 500/);
    }

    db.failWhen = null;
    db.nullCountWhen = () => true;
    await expect(checkOcrFailures()).rejects.toThrow(/bez danych/);

    expect(mocks.cacheGet).not.toHaveBeenCalled();
    expect(mocks.alertCritical).not.toHaveBeenCalled();
  });

  it('drugi alarm w ciągu 30 min nie idzie, a niedostarczony nie zapisuje znacznika', async () => {
    ocrJobs(times(5, (i) => failed(engine.auth, 1 + i)));
    mocks.cacheGet.mockResolvedValue('2026-11-16T21:50:00.000Z');
    await expect(checkOcrFailures()).resolves.toEqual({ type: 'ocr_failures', fired: false, reason: 'dedup' });
    expect(mocks.cacheGet).toHaveBeenCalledWith('alerts:critical:lastsent:ocr_failures');
    expect(mocks.alertCritical).not.toHaveBeenCalled();

    mocks.cacheGet.mockResolvedValue(null);
    mocks.alertCritical.mockRejectedValue(new Error('Critical alert delivery was not confirmed on any channel'));
    await expect(checkOcrFailures()).rejects.toThrow('not confirmed');
    expect(mocks.cacheSet).not.toHaveBeenCalled();
  });
});

describe('alarm OCR na bieżąco: w monitorze co 5 minut', () => {
  it('monitor sprawdza OCR i zgłasza serię porażek jak pozostałe alarmy', async () => {
    ocrJobs([...times(5, (i) => failed(engine.credits, 1 + i)), completed(30)]);
    const step = { run: vi.fn(async (_name: string, fn: () => Promise<unknown>) => fn()) } as unknown as JobContext['step'];

    const result = await runCriticalAlertsMonitor({ step } as JobContext);

    expect(step.run).toHaveBeenCalledWith('check-ocr-failures', expect.any(Function));
    expect(result.details).toContainEqual({ type: 'ocr_failures', fired: true });
    expect(result).toMatchObject({ checked: 22, fired: 1 });
    // Pozostałe kontrole na atrapie bazy kończą się bez błędu, więc nic nie zasłania wyniku OCR.
    expect(result.details.filter((d) => d.reason === 'check-error')).toEqual([]);
    expect(mocks.alertCritical).toHaveBeenCalledWith('OCR: seria nieudanych odczytów', expect.any(String), expect.objectContaining({
      fields: fields(5, 0, 5, 1),
      link: expect.objectContaining({ url: expect.stringMatching(/\/admin\/system$/) }),
    }));
    expect(mocks.reportCriticalIssues).toHaveBeenCalledWith([{ code: 'ocr_failures', source: 'cron.critical-alerts-monitor' }]);
  });

  it('błąd bazy w kontroli OCR to check-error z kodem alarmu w Sentry, a monitor liczy dalej', async () => {
    ocrJobs(times(5, (i) => failed(engine.auth, 1 + i)));
    db.failWhen = (query) => query.table === 'ocr_jobs';
    const step = { run: vi.fn(async (_name: string, fn: () => Promise<unknown>) => fn()) } as unknown as JobContext['step'];

    const result = await runCriticalAlertsMonitor({ step } as JobContext);

    expect(result).toMatchObject({ checked: 22, fired: 0 });
    expect(result.details.filter((d) => d.reason === 'check-error')).toEqual([
      { type: 'ocr_failures', fired: false, reason: 'check-error' },
    ]);
    expect(mocks.captureException).toHaveBeenCalledOnce();
    const [error, context] = mocks.captureException.mock.calls[0]!;
    expect(error).toEqual(new Error('ocr_jobs (porażki): odczyt nie udał się (HTTP 500, bez kodu)'));
    expect(context).toEqual({ tags: { area: 'observability.critical-alerts', alertType: 'ocr_failures' } });
    expect(mocks.alertCritical).not.toHaveBeenCalled();
    expect(mocks.reportCriticalIssues).not.toHaveBeenCalled();
  });
});
