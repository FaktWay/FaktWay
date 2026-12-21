import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';
import type { DailyMetrics } from '@/lib/observability/business-metrics';

/**
 * Raport 06:00 (mail i Telegram) i przegląd tygodniowy (mail i Slack) brały
 * liczniki z `count ?? 0` i `data ?? []`. Gdy baza nie odpowiedziała, raport
 * pokazywał zero, które wygląda jak spokojna doba: „Faktury z błędem: 0”,
 * „KSeF: ✅ dostępny przez całą dobę”, „100% uptime”. Teraz licznik
 * z nieudanego zapytania to `null`, raport pisze „brak danych” z ostrzeżeniem
 * (wzór liczników OCR z #800), a progi i ostrzeżenia nie biorą `null` za 0.
 * Przyczyna idzie do logu workera: nazwa licznika, status HTTP, kod
 * i komunikat błędu, bez wierszy, `details` i `hint`.
 */

vi.mock('server-only', () => ({}));

type Row = Record<string, unknown>;
/** Zapytanie tak, jak je zbudował kod: tabela, kolumny, `head` i filtry. */
type Query = { table: string; columns: string; head: boolean; filters: string[] };
/** Odpowiedź w kształcie postgrest-js, który nie rzuca wyjątków. */
type DbResponse = { data: unknown; count: unknown; error: unknown; status: number; statusText: string };

const db = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  /** Podmiana odpowiedzi dla wybranych zapytań; `undefined` to zwykła odpowiedź z `tables`. */
  respond: (() => undefined) as (q: Query) => DbResponse | undefined,
  queries: [] as Query[],
}));
const mail = vi.hoisted(() => ({ sendEmail: vi.fn() }));
const slack = vi.hoisted(() => ({ alertMetrics: vi.fn() }));

/** Atrapa PostgREST z filtrami, których używają liczniki raportów. */
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const predicates: Array<(r: Row) => boolean> = [];
      const query: Query = { table, columns: '', head: false, filters: [] };
      const q = {
        select: (columns: string, opts?: { head?: boolean }) => {
          query.columns = columns;
          query.head = Boolean(opts?.head);
          return q;
        },
        eq: (k: string, v: unknown) => {
          query.filters.push(`${k}=${String(v)}`);
          predicates.push((r) => r[k] === v);
          return q;
        },
        neq: (k: string, v: unknown) => {
          query.filters.push(`${k}!=${String(v)}`);
          predicates.push((r) => r[k] != null && r[k] !== v);
          return q;
        },
        in: (k: string, vs: unknown[]) => {
          query.filters.push(`${k} in ${vs.join(',')}`);
          predicates.push((r) => vs.includes(r[k]));
          return q;
        },
        // Jak w Postgresie: NULL nie spełnia porównania.
        gte: (k: string, v: string) => {
          query.filters.push(`${k}>=`);
          predicates.push((r) => r[k] != null && String(r[k]) >= v);
          return q;
        },
        // Wystarczy wzorzec `%tekst%` (limit czasu OCR).
        ilike: (k: string, pattern: string) => {
          const needle = pattern.replace(/%/g, '').toLowerCase();
          query.filters.push(`${k} ilike`);
          predicates.push((r) => String(r[k] ?? '').toLowerCase().includes(needle));
          return q;
        },
        gt: (k: string, v: string) => { predicates.push((r) => String(r[k]) > v); return q; },
        limit: () => q,
        order: () => q,
        then: (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) => {
          db.queries.push(query);
          const override = db.respond(query);
          if (override !== undefined) return Promise.resolve(override).then(ok, fail);
          const rows = (db.tables[table] ?? []).filter((r) => predicates.every((p) => p(r)));
          return Promise.resolve({
            data: query.head ? null : rows,
            count: rows.length,
            error: null,
            status: 200,
            statusText: 'OK',
          }).then(ok, fail);
        },
      };
      return q;
    },
  }),
}));

vi.mock('@/lib/email/send', () => ({ sendEmail: mail.sendEmail }));
vi.mock('@/lib/alerts/slack', () => ({ alertMetrics: slack.alertMetrics }));

// Stan bazy do Telegrama czyta przez połączenie pg-boss: zdrowa baza.
vi.mock('@/lib/jobs/boss', () => ({
  startBoss: async () => ({
    getDb: () => ({
      executeSql: async () => ({
        rows: [{ db_bytes: '207618048', slot_wal_bytes: '0', slot_name: null, backup_at: new Date(), backup_failed_24h: '0' }],
      }),
    }),
  }),
}));

import { runDailySummaryEmail } from '@/lib/jobs/runners/daily-summary-email';
import { runWeeklyBusinessReview } from '@/lib/jobs/runners/weekly-business-review';
import { getDailyMetrics, getWeeklyMetrics } from '@/lib/observability/business-metrics';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MISSING = '[business-metrics] licznik bez danych';
const pln = (n: number) => n.toLocaleString('pl-PL', { style: 'currency', currency: 'PLN' });

/** Doba z ruchem w każdej tabeli, którą czytają raporty. */
function healthyTables(): Record<string, Row[]> {
  return {
    tenants: [
      { id: 'firma-nowa', created_at: ago(2 * HOUR) },
      { id: 'firma-starsza', created_at: ago(2 * DAY) },
    ],
    invoices: [
      { id: 'przyjeta-1', direction: 'outgoing', origin: 'app', ksef_status: 'accepted', created_at: ago(HOUR) },
      { id: 'przyjeta-2', direction: 'outgoing', origin: 'app', ksef_status: 'accepted', created_at: ago(2 * HOUR) },
      { id: 'odrzucona', direction: 'outgoing', origin: 'app', ksef_status: 'rejected', created_at: ago(3 * HOUR) },
      { id: 'offline', direction: 'outgoing', origin: 'app', ksef_status: 'offline_queued', created_at: ago(4 * HOUR) },
      // Sprzedaż pobrana z historii KSeF nie jest wystawiona w FaktWay.
      { id: 'import', direction: 'outgoing', origin: 'ksef_import', ksef_status: 'accepted', created_at: ago(HOUR) },
      // Sprzed doby: tylko w przeglądzie tygodniowym.
      { id: 'wczorajsza', direction: 'outgoing', origin: 'app', ksef_status: 'accepted', created_at: ago(30 * HOUR) },
    ],
    ocr_jobs: [
      { id: 'ocr-udany', status: 'completed', error_message: null, completed_at: ago(HOUR) },
      { id: 'ocr-nieudany', status: 'failed', error_message: 'nieczytelne zdjęcie', completed_at: ago(2 * HOUR) },
    ],
    // 10 minut w stanie `down`, najdłuższa seria: 2 nieudane próby.
    ksef_health_log: [
      { id: 'zdrowie-1', level: 'operational', response_time_ms: 200, consecutive_failures: 0, recorded_at: ago(3 * HOUR) },
      { id: 'zdrowie-2', level: 'down', response_time_ms: null, consecutive_failures: 2, recorded_at: ago(2 * HOUR) },
      { id: 'zdrowie-3', level: 'operational', response_time_ms: 210, consecutive_failures: 0, recorded_at: ago(2 * HOUR - 10 * 60_000) },
    ],
    inngest_run_log: [
      { id: 'job-nieudany', status: 'failed', created_at: ago(HOUR) },
      { id: 'job-udany', status: 'completed', created_at: ago(HOUR) },
    ],
    stripe_payments: [
      { id: 'platnosc-udana', status: 'succeeded', amount_cents: 12_300, paid_at: ago(HOUR), created_at: ago(HOUR) },
      { id: 'platnosc-nieudana', status: 'failed', amount_cents: 12_300, paid_at: null, created_at: ago(2 * HOUR) },
    ],
    subscriptions: [
      { id: 'sub-1', status: 'active', plan: 'monthly', canceled_at: null },
      { id: 'sub-2', status: 'active', plan: 'monthly', canceled_at: null },
      { id: 'sub-3', status: 'trialing', plan: 'monthly', canceled_at: null },
      { id: 'sub-4', status: 'canceled', plan: 'monthly', canceled_at: ago(2 * DAY) },
      // Sprzed tygodnia: poza churnem.
      { id: 'sub-5', status: 'canceled', plan: 'monthly', canceled_at: ago(10 * DAY) },
    ],
  };
}

/** Liczniki doby z `healthyTables()`. */
const HEALTHY: Omit<DailyMetrics, 'period'> = {
  signups: 1, newTenants: 1, onboardingCompletions: 1, firstInvoiceCount: 0,
  invoicesIssued: 4, invoicesAccepted: 2, invoicesFailed: 1, invoicesOfflineQueued: 1,
  ocrJobsCompleted: 1, ocrJobsFailed: 1, ocrJobsTimedOut: 0,
  ksefDowntimeMinutes: 10, ksefMaxConsecutiveFailures: 2,
  totalAuditErrors: 0, totalInngestFailures: 1,
  paymentsSucceeded: 1, paymentsFailed: 1, paymentsTotalGrossPln: 123,
};

/** Zapytanie każdego licznika, rozpoznane po tabeli i filtrach. */
const QUERY: Record<string, (q: Query) => boolean> = {
  'tenants.created': (q) => q.table === 'tenants',
  'invoices.issued': (q) => q.table === 'invoices' && !q.filters.some((f) => f.startsWith('ksef_status')),
  'invoices.accepted': (q) => q.table === 'invoices' && q.filters.includes('ksef_status=accepted'),
  'invoices.failed': (q) => q.table === 'invoices' && q.filters.includes('ksef_status in failed,rejected'),
  'invoices.offline_queued': (q) => q.table === 'invoices' && q.filters.includes('ksef_status=offline_queued'),
  'ocr_jobs.completed': (q) => q.table === 'ocr_jobs' && q.filters.includes('status=completed'),
  'ksef_health_log.downtime': (q) => q.table === 'ksef_health_log',
  'inngest_run_log.failed': (q) => q.table === 'inngest_run_log',
  'stripe_payments.succeeded': (q) => q.table === 'stripe_payments' && q.filters.includes('status=succeeded'),
  'stripe_payments.failed': (q) => q.table === 'stripe_payments' && q.filters.includes('status=failed'),
  'subscriptions.canceled': (q) => q.table === 'subscriptions' && q.filters.includes('status=canceled'),
};

/** Licznik, jego pola w metrykach i to, czy pyta o samą liczbę (`head`). */
const CASES: Array<{ metric: string; fields: Array<keyof DailyMetrics>; head: boolean }> = [
  { metric: 'tenants.created', fields: ['signups', 'newTenants', 'onboardingCompletions'], head: true },
  { metric: 'invoices.issued', fields: ['invoicesIssued'], head: true },
  { metric: 'invoices.accepted', fields: ['invoicesAccepted'], head: true },
  { metric: 'invoices.failed', fields: ['invoicesFailed'], head: true },
  { metric: 'invoices.offline_queued', fields: ['invoicesOfflineQueued'], head: true },
  { metric: 'ksef_health_log.downtime', fields: ['ksefDowntimeMinutes', 'ksefMaxConsecutiveFailures'], head: false },
  { metric: 'inngest_run_log.failed', fields: ['totalInngestFailures'], head: true },
  { metric: 'stripe_payments.succeeded', fields: ['paymentsSucceeded', 'paymentsTotalGrossPln'], head: false },
  { metric: 'stripe_payments.failed', fields: ['paymentsFailed'], head: true },
];

/**
 * Błąd HTTP przy `head: true`: odpowiedź bez treści, więc postgrest-js daje
 * pusty komunikat bez kodu, a przyczynę niesie tylko status.
 */
const HEAD_ERROR: DbResponse = {
  data: null, count: null, error: { message: '' }, status: 500, statusText: 'Internal Server Error',
};
/** Błąd przy zapytaniu o wiersze: ciało błędu PostgREST z `details` i `hint`, których log nie bierze. */
const ROWS_ERROR: DbResponse = {
  data: null, count: null, status: 500, statusText: 'Internal Server Error',
  error: {
    message: 'canceling statement due to statement timeout',
    code: '57014',
    details: 'szczegoly-z-bazy',
    hint: 'podpowiedz-z-bazy',
  },
};

/** Każde zapytanie pasujące do `match` kończy się błędem bazy. */
function failWhere(match: (q: Query) => boolean): void {
  db.respond = (q) => (match(q) ? (q.head ? HEAD_ERROR : ROWS_ERROR) : undefined);
}

function expectedLog(metric: string, head: boolean) {
  return head
    ? { metric, status: 500, code: null, message: null }
    : { metric, status: 500, code: '57014', message: 'canceling statement due to statement timeout' };
}

let warn: MockInstance<typeof console.warn>;

/** Wpisy logu workera o licznikach bez danych (kontekst drugiego argumentu). */
function missingLogs(): unknown[] {
  return warn.mock.calls.filter(([msg]) => msg === MISSING).map(([, ctx]) => ctx);
}

/** Kafelek maila po etykiecie: wartość i kolor z atrybutu `style`. */
function tile(html: string, label: string): { value?: string; color?: string } {
  const at = html.indexOf(`<p class="stat-label">${label}</p>`);
  if (at === -1) return {};
  const m = html.slice(at).match(/<p class="stat-value"(?: style="color:([^"]*)")?>([^<]*)<\/p>/);
  return { value: m?.[2], color: m?.[1] };
}

function jobContext(): JobContext {
  const step = { run: async <T>(_name: string, fn: () => Promise<T> | T): Promise<T> => fn() };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { step: step as unknown as JobContext['step'], logger, attempt: 0 };
}

/** Nic z tego nie może trafić do raportu: tak wygląda `null` wklejone w napis. */
const LEAKS = /\bnull\b|\bNaN\b|\bundefined\b/;

beforeEach(() => {
  db.tables = healthyTables();
  db.respond = () => undefined;
  db.queries.length = 0;
  mail.sendEmail.mockReset();
  mail.sendEmail.mockResolvedValue({ sent: true });
  slack.alertMetrics.mockReset();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('metryki dzienne: błąd bazy to brak danych, nie 0', () => {
  it('zdrowa baza: liczby z bazy, bez wpisów w logu', async () => {
    const metrics = await getDailyMetrics(24);

    expect(metrics).toEqual({ period: expect.anything(), ...HEALTHY });
    expect(missingLogs()).toEqual([]);
  });

  it.each(CASES)('$metric: tylko jego liczniki to null, przyczyna w logu', async ({ metric, fields, head }) => {
    failWhere(QUERY[metric]!);

    const metrics = await getDailyMetrics(24);

    const nulls = Object.fromEntries(fields.map((field) => [field, null]));
    expect(metrics).toEqual({ period: expect.anything(), ...HEALTHY, ...nulls });
    expect(missingLogs()).toEqual([expectedLog(metric, head)]);
  });

  it('baza nie odpowiada: każdy licznik z zapytania to null, po jednym wpisie w logu na licznik', async () => {
    failWhere(() => true);

    const metrics = await getDailyMetrics(24);

    for (const field of CASES.flatMap((c) => c.fields)) expect(metrics[field], field).toBeNull();
    expect(metrics.ocrJobsCompleted).toBeNull();
    expect(metrics.ocrJobsFailed).toBeNull();
    expect(metrics.ocrJobsTimedOut).toBeNull();
    // Te dwa nie pytają bazy (stałe 0 w kodzie): osobne ustalenie, nie ta naprawa.
    expect(metrics.firstInvoiceCount).toBe(0);
    expect(metrics.totalAuditErrors).toBe(0);
    const logged = missingLogs().map((ctx) => (ctx as { metric: string }).metric);
    expect(logged.sort()).toEqual(
      [...CASES.map((c) => c.metric), 'ocr_jobs.completed', 'ocr_jobs.failed', 'ocr_jobs.timed_out'].sort(),
    );
    // Do logu nie idą `details` ani `hint` z ciała błędu.
    const log = JSON.stringify(warn.mock.calls);
    expect(log).not.toContain('szczegoly-z-bazy');
    expect(log).not.toContain('podpowiedz-z-bazy');
  });

  it.each([
    {
      label: 'tabela nie istnieje: postgrest-js zamienia 404 bez treści na 204 bez błędu',
      metric: 'invoices.failed',
      response: { data: null, count: null, error: null, status: 204, statusText: 'No Content' },
      log: { status: 204, code: null, message: 'odpowiedź bez liczby' },
    },
    {
      label: 'Content-Range bez sumy: postgrest-js daje NaN bez błędu',
      metric: 'invoices.failed',
      response: { data: null, count: Number.NaN, error: null, status: 200, statusText: 'OK' },
      log: { status: 200, code: null, message: 'odpowiedź bez liczby' },
    },
    {
      label: 'licznik OCR: NaN to też brak danych',
      metric: 'ocr_jobs.completed',
      response: { data: null, count: Number.NaN, error: null, status: 200, statusText: 'OK' },
      log: { status: 200, code: null, message: 'odpowiedź bez liczby' },
    },
    {
      label: 'limit czasu klienta: postgrest-js łapie przerwany fetch',
      metric: 'invoices.failed',
      response: {
        data: null, count: null, status: 0, statusText: '',
        error: { message: 'TimeoutError: The operation was aborted due to timeout', details: 'stos-wywolan', hint: '', code: '23' },
      },
      log: { status: 0, code: '23', message: 'TimeoutError: The operation was aborted due to timeout' },
    },
  ])('$label: licznik to null', async ({ metric, response, log }) => {
    db.respond = (q) => (QUERY[metric]!(q) ? response : undefined);

    const metrics = await getDailyMetrics(24);

    const field = metric === 'ocr_jobs.completed' ? 'ocrJobsCompleted' : 'invoicesFailed';
    expect(metrics[field]).toBeNull();
    expect(missingLogs()).toEqual([{ metric, ...log }]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('stos-wywolan');
  });

  it('długi komunikat błędu (np. strona HTML przy 502): w logu jedna linia, najwyżej 200 znaków', async () => {
    const html = [
      '<html>',
      '<head><title>502 Bad Gateway</title></head>',
      '<body>',
      'x'.repeat(500),
      '</body>',
      '</html>',
    ].join('\r\n');
    db.respond = (q) =>
      QUERY['stripe_payments.succeeded']!(q)
        ? { data: null, count: null, error: { message: html }, status: 502, statusText: 'Bad Gateway' }
        : undefined;

    await getDailyMetrics(24);

    const [entry] = missingLogs() as { message: string }[];
    expect(entry!.message).toMatch(/^<html> <head><title>502 Bad Gateway/);
    expect(entry!.message).not.toContain('\n');
    expect(entry!.message).not.toContain('\r');
    expect(entry!.message.length).toBeLessThanOrEqual(200);
  });

  it('wiersze płatności bez błędu i bez tablicy: brak danych, nie doba bez płatności', async () => {
    db.respond = (q) =>
      QUERY['stripe_payments.succeeded']!(q)
        ? { data: null, count: null, error: null, status: 200, statusText: 'OK' }
        : undefined;

    const metrics = await getDailyMetrics(24);

    expect(metrics.paymentsSucceeded).toBeNull();
    expect(metrics.paymentsTotalGrossPln).toBeNull();
    expect(missingLogs()).toEqual([
      { metric: 'stripe_payments.succeeded', status: 200, code: null, message: 'odpowiedź bez wierszy' },
    ]);
  });
});

describe('raport dzienny 06:00: brak danych zamiast zera', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAILS', 'operator@example.com');
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'syntetyczny-token-bota');
    vi.stubEnv('TELEGRAM_ALERT_CHAT_IDS', '111');
  });

  async function runReport() {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    await runDailySummaryEmail(jobContext());
    const telegram = fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse((init as { body: string }).body) as { text: string }).text,
    );
    const mails = mail.sendEmail.mock.calls.map(([arg]) => arg as { subject: string; html: string });
    expect(telegram).toHaveLength(1);
    expect(mails).toHaveLength(1);
    return { lines: telegram[0]!.split('\n'), telegram: telegram[0]!, subject: mails[0]!.subject, html: mails[0]!.html };
  }

  it('zdrowa baza: liczby jak dotąd', async () => {
    const { lines, subject, html } = await runReport();

    expect(subject).toBe('📊 FaktWay daily: 4 faktur, 1 płatności');
    expect(lines).toEqual(
      expect.arrayContaining([
        'Rejestracje: 1 · nowe firmy: 1 · pierwsza faktura: 0',
        'Faktury: wystawione 4, przyjęte 2, nieudane 1, offline 1',
        'Odczyty OCR: udane 1, nieudane 1, w tym limit czasu 0',
        'KSeF: ⚠️ 10 min niedostępności (maks. 2 nieudanych prób z rzędu)',
        `Płatności: udane 1 (${pln(123)}), nieudane 1`,
        'Błędy: audyt 0, joby 1',
      ]),
    );
    expect(tile(html, 'Nowi userzy')).toEqual({ value: '1', color: undefined });
    expect(tile(html, 'Nowe organizacje')).toEqual({ value: '1', color: undefined });
    expect(tile(html, 'Faktury wystawione')).toEqual({ value: '4', color: undefined });
    expect(tile(html, 'Zaakceptowane przez KSeF')).toEqual({ value: '2 (50%)', color: undefined });
    expect(tile(html, 'Faktury z błędem')).toEqual({ value: '1', color: '#dc2626' });
    expect(tile(html, 'Offline24 queue')).toEqual({ value: '1', color: '#f59e0b' });
    expect(tile(html, 'Płatności OK')).toEqual({ value: '1', color: undefined });
    expect(tile(html, 'Suma brutto')).toEqual({ value: pln(123), color: undefined });
    expect(tile(html, 'Inngest job failures')).toEqual({ value: '1', color: '#111' });
    expect(tile(html, 'Max consecutive KSeF fails')).toEqual({ value: '2', color: '#111' });
    expect(html).toContain('<span style="color:#f59e0b">10 min downtime</span>');
    expect(html).toContain('Płatności nieudane (⚠️)</p><p class="stat-value" style="color:#dc2626">1</p>');
    expect(html).not.toContain('Coś wymaga uwagi');
  });

  it('baza nie odpowiada: każdy licznik „brak danych” z ostrzeżeniem, nigdzie 0 ani „✅”', async () => {
    failWhere(() => true);

    const { lines, telegram, subject, html } = await runReport();

    expect(subject).toBe('📊 FaktWay daily: ⚠️ brak danych o fakturach, ⚠️ brak danych o płatnościach');
    expect(lines).toEqual(
      expect.arrayContaining([
        'Rejestracje: ⚠️ brak danych · nowe firmy: ⚠️ brak danych · pierwsza faktura: 0',
        'Faktury: wystawione ⚠️ brak danych, przyjęte ⚠️ brak danych, nieudane ⚠️ brak danych, offline ⚠️ brak danych',
        'Odczyty OCR: udane ⚠️ brak danych, nieudane ⚠️ brak danych, w tym limit czasu ⚠️ brak danych',
        'KSeF: ⚠️ brak danych',
        'Płatności: udane ⚠️ brak danych, nieudane ⚠️ brak danych',
        'Błędy: audyt 0, joby ⚠️ brak danych',
      ]),
    );
    expect(telegram).not.toContain('✅');
    for (const label of [
      'Nowi userzy',
      'Nowe organizacje',
      'Faktury wystawione',
      'Zaakceptowane przez KSeF',
      'Faktury z błędem',
      'Offline24 queue',
      'Płatności OK',
      'Suma brutto',
      'Inngest job failures',
      'Max consecutive KSeF fails',
    ]) {
      expect(tile(html, label), label).toEqual({ value: 'brak danych', color: '#f59e0b' });
    }
    expect(html).toContain('<span style="color:#f59e0b">brak danych</span>');
    expect(html).not.toContain('uptime');
    // Kafelek nieudanych płatności pokazuje się też bez danych, bo 0 to nie to samo.
    expect(html).toContain('Płatności nieudane (⚠️)</p><p class="stat-value" style="color:#f59e0b">brak danych</p>');
    expect(html).toContain('Coś wymaga uwagi');
    for (const text of [telegram, subject, html]) expect(text).not.toMatch(LEAKS);
  });

  it('dziennik dostępności KSeF bez danych: ani „✅ dostępny przez całą dobę”, ani „100% uptime”', async () => {
    failWhere(QUERY['ksef_health_log.downtime']!);

    const { lines, telegram, html } = await runReport();

    expect(lines).toContain('KSeF: ⚠️ brak danych');
    expect(telegram).not.toContain('✅');
    expect(html).toContain('<span style="color:#f59e0b">brak danych</span>');
    expect(html).not.toContain('uptime');
    expect(tile(html, 'Max consecutive KSeF fails')).toEqual({ value: 'brak danych', color: '#f59e0b' });
  });

  it('jeden licznik bez danych: reszta raportu bez zmian', async () => {
    failWhere(QUERY['invoices.failed']!);

    const { lines, html } = await runReport();

    expect(lines).toContain('Faktury: wystawione 4, przyjęte 2, nieudane ⚠️ brak danych, offline 1');
    expect(tile(html, 'Faktury z błędem')).toEqual({ value: 'brak danych', color: '#f59e0b' });
    expect(tile(html, 'Faktury wystawione')).toEqual({ value: '4', color: undefined });
    expect(tile(html, 'Zaakceptowane przez KSeF')).toEqual({ value: '2 (50%)', color: undefined });
  });

  it('bez liczby wystawionych: przyjęte bez odsetka (dawniej „100%”)', async () => {
    failWhere(QUERY['invoices.issued']!);

    const { subject, html } = await runReport();

    expect(tile(html, 'Zaakceptowane przez KSeF')).toEqual({ value: '2', color: undefined });
    expect(subject).toBe('📊 FaktWay daily: ⚠️ brak danych o fakturach, 1 płatności');
  });

  it.each(['invoices.offline_queued', 'stripe_payments.failed'])(
    '%s bez danych: ostrzeżenie w mailu (próg nie bierze braku za 0)',
    async (metric) => {
      failWhere(QUERY[metric]!);

      const { html } = await runReport();

      expect(html).toContain('Coś wymaga uwagi');
    },
  );
});

describe('przegląd tygodniowy: brak danych zamiast zera', () => {
  beforeEach(() => {
    vi.stubEnv('ADMIN_EMAILS', 'operator@example.com');
  });

  async function runWeekly() {
    await runWeeklyBusinessReview(jobContext());
    const { subject, html } = mail.sendEmail.mock.calls[0]![0] as { subject: string; html: string };
    const [, text, fields] = slack.alertMetrics.mock.calls[0]! as [string, string, Array<{ label: string; value: string }>];
    return { subject, html, slackText: text, slackFields: Object.fromEntries(fields.map((f) => [f.label, f.value])) };
  }

  it('churn: błąd bazy to null, nie 0', async () => {
    failWhere(QUERY['subscriptions.canceled']!);

    const metrics = await getWeeklyMetrics();

    expect(metrics.churnedSubscriptions).toBeNull();
    expect(metrics.activeSubscriptions).toBe(2);
    expect(missingLogs()).toEqual([expectedLog('subscriptions.canceled', true)]);
  });

  it('zdrowa baza: liczby jak dotąd', async () => {
    const { subject, html, slackText, slackFields } = await runWeekly();

    expect(subject.endsWith(', 2 nowych')).toBe(true);
    expect(tile(html, 'Churned (7d)')).toEqual({ value: '1 (33%)', color: '#111' });
    expect(tile(html, 'Signups')).toEqual({ value: '2', color: undefined });
    expect(tile(html, 'Faktur wystawionych')).toEqual({ value: '5', color: undefined });
    expect(tile(html, 'KSeF downtime')).toEqual({ value: '10 min', color: '#111' });
    expect(tile(html, 'Job failures')).toEqual({ value: '1', color: '#111' });
    expect(slackText).toBe('Tydzień zamknięty — *2* signups, *5* faktur, churn *1*');
    expect(slackFields).toMatchObject({ 'KSeF downtime': '10 min', 'Inngest fails': '1' });
  });

  it('baza nie odpowiada na liczniki: mail i Slack mówią „brak danych”', async () => {
    // Liczby subskrypcji (MRR) odpowiadają: ich błąd i tak przerywa przegląd.
    failWhere((q) => q.table !== 'subscriptions' || QUERY['subscriptions.canceled']!(q));

    const { subject, html, slackText, slackFields } = await runWeekly();

    expect(subject).toContain('⚠️ brak danych o rejestracjach');
    for (const label of [
      'Churned (7d)',
      'Signups',
      'Onboarding ukończony',
      'Faktur wystawionych',
      'Płatności OK',
      'KSeF downtime',
      'Job failures',
    ]) {
      expect(tile(html, label), label).toEqual({ value: 'brak danych', color: '#f59e0b' });
    }
    expect(tile(html, 'Aktywne')).toEqual({ value: '2', color: undefined });
    expect(slackText).toBe(
      'Tydzień zamknięty — *⚠️ brak danych* signups, *⚠️ brak danych* faktur, churn *⚠️ brak danych*',
    );
    expect(slackFields).toMatchObject({ 'KSeF downtime': '⚠️ brak danych', 'Inngest fails': '⚠️ brak danych' });
    for (const text of [subject, html, slackText, JSON.stringify(slackFields)]) expect(text).not.toMatch(LEAKS);
  });
});
