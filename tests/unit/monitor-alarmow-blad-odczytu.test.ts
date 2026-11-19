import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Ustalenie z #802 (plan skalowania 3000, „Osobne ustalenia”, punkt 1; R3
 * `jobs.infrastruktura`): monitor alarmów krytycznych
 * (`cron.critical-alerts-monitor`, co 5 minut) milczał, gdy odczyt z bazy
 * przez PostgREST się nie udał. `checkKsefDowntime` nie sprawdzał `error`
 * i brał `data ?? []`, a `checkInngestFailures` i `checkPaymentFailures` brały
 * `count ?? 0`. Limit czasu zapytania, 5xx bramki, przerwa bazy, brak
 * uprawnień i odpowiedź spoza umowy (pusta treść, licznik bez sumy) wyglądały
 * jak „wszystko w porządku”: kontrola kończyła się `fired: false` bez powodu
 * i bez śladu w Sentry. Kilka innych odczytów brało `data: null` bez `error`
 * za pustą listę. Kontrole, które błąd zgłaszały, wracały z
 * `reason: 'check-error'`, ale to też nie docierało do nikogo: job kończył się
 * sukcesem, a Slack i Telegram milczały. Monitor był ślepy i nikt o tym nie
 * wiedział.
 *
 * Testy idą przez prawdziwy runner, prawdziwy `step` workera, prawdziwego
 * klienta Supabase, prawdziwe `lib/alerts/slack.ts`, prawdziwy cache (bez
 * Redisa, więc znaczniki „wysłano” trzyma pamięć procesu) i prawdziwe
 * `lib/alerts/github-issue.ts` (bez tokenu: sprawdza listę dozwolonych kodów
 * i nic nie wysyła). Atrapy: `@/lib/supabase/server` oddaje klienta z atrapą
 * `fetch` (PostgREST w pamięci), globalny `fetch` łapie webhook Slacka,
 * a `@sentry/nextjs` jest tylko obserwowany. Limit czasu klienta to odrzucony
 * `fetch` z tym samym `SupabaseTimeoutError`, który rzuca `createSupabaseFetch`.
 * Każdy test ładuje monitor od nowa (`vi.resetModules`), jak świeży proces
 * workera: pamięć deduplikacji nie przechodzi między testami.
 */

type Row = Record<string, unknown>;

const m = vi.hoisted(() => ({
  client: null as unknown,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => m.client }));
vi.mock('@sentry/nextjs', () => ({
  captureException: m.captureException,
  captureMessage: m.captureMessage,
  addBreadcrumb: m.addBreadcrumb,
}));

import type { JobContext } from '@/lib/jobs/registry';
import { createJobStep } from '@/lib/jobs/step-shim';
import {
  SupabaseTimeoutError,
  WORKER_READ_TIMEOUT_MS,
  WORKER_WRITE_TIMEOUT_MS,
} from '@/lib/supabase/fetch-timeout';

/** Noc, kiedy alarm ma kogoś obudzić. */
const NOW = new Date('2026-11-19T02:00:00.000Z');
const MINUTE = 60_000;
/** Atrapa adresu webhooka: bez cyfr i bez kształtu prawdziwego sekretu Slacka. */
const SLACK_URL = 'https://hooks.slack.com/services/atrapa/monitor/kontrole';
/** Tytuł alarmu „monitor nie sprawdził”. */
const META_TITLE = 'Monitor alarmów: kontrole bez wyniku';

/**
 * Odpowiedzi PostgREST albo bramki przed nim, przy których odczyt się nie
 * udał. Funkcja dostaje ścieżkę (`tabela` albo `rpc/funkcja`) i metodę.
 */
const FAULTS = {
  'limit czasu zapytania (57014)': () =>
    Response.json(
      { code: '57014', message: 'canceling statement due to statement timeout', details: null, hint: null },
      { status: 500 },
    ),
  // 503 biblioteka ponawia sama (GET i HEAD do 3 razy); `Retry-After: 0`, żeby test nie czekał.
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
  'brak uprawnień (42501)': (path: string) =>
    Response.json(
      {
        code: '42501',
        message: path.startsWith('rpc/')
          ? `permission denied for function ${path.slice(4)}`
          : `permission denied for table ${path}`,
        details: null,
        hint: null,
      },
      { status: 403 },
    ),
  // Odrzucony `fetch`: biblioteka nie ponawia i oddaje `error` z pustym kodem.
  'limit czasu klienta (SupabaseTimeoutError)': (path: string, method: string) => {
    const limit = method === 'GET' || method === 'HEAD' ? WORKER_READ_TIMEOUT_MS : WORKER_WRITE_TIMEOUT_MS;
    throw new SupabaseTimeoutError(limit, `${method} ${path}`);
  },
  // Odpowiedzi spoza umowy: biblioteka oddaje `data: null` i `count: null` bez `error`.
  'pusta odpowiedź 200 bramki': () => new Response('', { status: 200 }),
  '404 bez treści (biblioteka zgłasza 204)': () => new Response('', { status: 404 }),
} satisfies Record<string, (path: string, method: string) => Response>;

/** Tylko liczniki (`head: true`): suma `*` w Content-Range to dla biblioteki `NaN`. */
const COUNT_FAULTS = {
  'licznik bez sumy w Content-Range (0-9/*)': () =>
    new Response(null, { status: 200, headers: { 'content-range': '0-9/*' } }),
} satisfies Record<string, () => Response>;

const ALL_FAULTS: Record<string, (path: string, method: string) => Response> = { ...FAULTS, ...COUNT_FAULTS };
type FaultName = keyof typeof FAULTS | keyof typeof COUNT_FAULTS;

interface Req {
  method: string;
  /** `tabela` albo `rpc/funkcja`. */
  path: string;
  url: URL;
}

/** Stan bazy: tylko to, co rozróżniają kontrole w testach. */
interface Db {
  /** `ksef_health_log`: poziomy z ostatnich minut. */
  health: Array<{ level: string; recorded_at: string }>;
  /** Nieudane joby w `inngest_run_log` (okno 5 minut). */
  jobFailures: number;
  /** Nieudane płatności w `stripe_payments` (okno godziny). */
  paymentFailures: number;
}

const healthyDb = (): Db => ({ health: [], jobFailures: 0, paymentFailures: 0 });

const contentRange = (count: number) => (count === 0 ? '*/0' : `0-${count - 1}/${count}`);

/**
 * PostgREST w pamięci. Zdrowa baza odpowiada na każde zapytanie monitora;
 * `fault(req)` decyduje, które żądanie pada (także w ponowieniach biblioteki).
 * Żądanie, którego atrapa nie zna, ląduje w `unexpected` i dostaje 400.
 */
function database(db: Db) {
  const srv = {
    fault: null as ((req: Req) => FaultName | null) | null,
    unexpected: [] as string[],
    client: null as unknown,
  };
  srv.client = createClient('https://database.example.invalid', 'synthetic-local-key', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const req: Req = { method, path: url.pathname.replace(/^\/rest\/v1\//, ''), url };
        const fault = srv.fault?.(req) ?? null;
        if (fault) {
          const res = ALL_FAULTS[fault]!(req.path, method);
          // Odpowiedź na HEAD nie ma treści (tak oddaje ją `fetch`): zostają status i nagłówki.
          return method === 'HEAD' ? new Response(null, { status: res.status, headers: res.headers }) : res;
        }
        return healthy(db, req, srv.unexpected);
      },
    },
  });
  return srv;
}

function healthy(db: Db, { method, path, url }: Req, unexpected: string[]): Response {
  if (method === 'HEAD') {
    const count =
      path === 'inngest_run_log'
        ? db.jobFailures
        : path === 'stripe_payments' && url.searchParams.get('status') === 'eq.failed'
          ? db.paymentFailures
          : 0;
    return new Response(null, { status: 200, headers: { 'content-range': contentRange(count) } });
  }
  if (method === 'POST' && path === 'rpc/ksef_lifecycle_violations') return Response.json([]);
  if (method === 'POST' && path === 'rpc/ksef_inbox_alarm_counts') {
    return Response.json([
      { live: 3, overdue: 0, failing: 0, hwm_behind: 0, credentials: 0, rate_limited: 0, unscheduled: 0 },
    ]);
  }
  if (method === 'GET') {
    switch (path) {
      case 'ksef_health_log': {
        const since = url.searchParams.get('recorded_at')?.replace(/^gte\./, '') ?? '';
        return Response.json(db.health.filter((row) => row.recorded_at >= since));
      }
      case 'backup_log':
        // Kopia sprzed godziny: alarm o kopii milczy.
        return Response.json([{ started_at: new Date(Date.now() - 60 * MINUTE).toISOString() }]);
      case 'ksef_offline_queue':
      case 'stripe_checkout_attempts':
      case 'tenants':
      case 'ksef_history_sync':
      case 'ksef_inbox_cursor':
      case 'ksef_history_item_counts':
        return Response.json([] as Row[]);
    }
  }
  unexpected.push(`${method} ${path}`);
  return Response.json(
    { code: 'PGRST000', message: `atrapa PostgREST: nieobsługiwane ${method} ${path}`, details: null, hint: null },
    { status: 400 },
  );
}

/** Webhook Slacka: każda próba wysłania, z polami załącznika. */
interface SlackPost {
  text: string;
  fields: Record<string, string>;
  delivered: boolean;
}
const slack = {
  posts: [] as SlackPost[],
  status: 200,
  unexpected: [] as string[],
};

async function slackFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== SLACK_URL) {
    slack.unexpected.push(url);
    return new Response('', { status: 404 });
  }
  const payload = JSON.parse(String(init?.body)) as {
    text: string;
    attachments?: Array<{ fields: Array<{ title: string; value: string }> }>;
  };
  const fields = Object.fromEntries((payload.attachments?.[0]?.fields ?? []).map((f) => [f.title, f.value]));
  slack.posts.push({ text: payload.text, fields, delivered: slack.status < 300 });
  return new Response(slack.status < 300 ? 'ok' : '', { status: slack.status });
}

const metaAlarms = (posts: SlackPost[]) => posts.filter((p) => p.text.startsWith(`*${META_TITLE}*`));

/** Kody kontroli wymienione w alarmie (tekst i pola). */
function named(post: SlackPost, types: string[]): string[] {
  const all = [post.text, ...Object.entries(post.fields).map(([k, v]) => `${k}: ${v}`)].join('\n');
  return types.filter((t) => new RegExp(`(^|[^a-z_])${t}([^a-z_]|$)`).test(all));
}

/** Błędy kontroli zgłoszone do Sentry: wartość tagu `alertType`, w kolejności. */
function sentryCheckErrors(): string[] {
  return m.captureException.mock.calls
    .map(([, ctx]) => (ctx as { tags?: Record<string, string> } | undefined)?.tags)
    .filter((tags) => tags?.area === 'observability.critical-alerts')
    .map((tags) => tags!.alertType!);
}

function context(): JobContext {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { step: createJobStep(logger), logger, attempt: 0 };
}

type Monitor = typeof import('@/lib/jobs/runners/critical-alerts-monitor');

/** Monitor jak w świeżym procesie workera (pusta pamięć deduplikacji). */
async function freshMonitor(): Promise<Monitor> {
  vi.resetModules();
  return import('@/lib/jobs/runners/critical-alerts-monitor');
}

/** Jeden przebieg crona: wynik i próby wysłania na Slacka z tego przebiegu. */
async function tick(monitor: Monitor) {
  const before = slack.posts.length;
  const result = await monitor.runCriticalAlertsMonitor(context());
  const posts = slack.posts.slice(before);
  return { result, posts, types: result.details.map((d) => d.type) };
}

const at = (minutes: number) => vi.setSystemTime(new Date(NOW.getTime() + minutes * MINUTE));

/** Ostrzeżenia listy dozwolonych kodów GitHuba (`[github-issue] … spoza listy`). */
const rejectedGitHubCodes = () =>
  vi.mocked(console.warn).mock.calls.flat().map(String).filter((line) => line.includes('spoza listy'));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubEnv('KSEF_ENV', 'test');
  vi.stubEnv('SLACK_WEBHOOK_URGENT', SLACK_URL);
  vi.stubEnv('TELEGRAM_BOT_TOKEN', '');
  vi.stubEnv('TELEGRAM_ALERT_CHAT_IDS', '');
  vi.stubEnv('GITHUB_ALERT_ISSUES_TOKEN', '');
  vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.example.invalid');
  vi.stubGlobal('fetch', vi.fn(slackFetch));
  slack.posts = [];
  slack.status = 200;
  slack.unexpected = [];
  m.captureException.mockReset();
  m.captureMessage.mockReset();
  m.addBreadcrumb.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Odczyt monitora, który po błędzie milczał albo brał brak danych za pustą listę. */
interface Target {
  name: string;
  /** Kontrola, do której należy odczyt. */
  type: string;
  path: string;
  method: 'GET' | 'HEAD' | 'POST';
  /** Gdy ścieżkę czyta kilka kontroli: które żądanie to ten odczyt. */
  match?: (url: URL) => boolean;
}

const TARGETS: Target[] = [
  // Trzy kontrole z ustalenia: bez sprawdzenia `error`.
  { name: 'ksef_health_log', type: 'ksef_down', path: 'ksef_health_log', method: 'GET' },
  { name: 'licznik inngest_run_log', type: 'inngest_failures', path: 'inngest_run_log', method: 'HEAD' },
  {
    name: 'licznik stripe_payments (failed)',
    type: 'payment_failures',
    path: 'stripe_payments',
    method: 'HEAD',
    match: (url) => url.searchParams.get('status') === 'eq.failed',
  },
  // Ten sam błąd w tym pliku: `error` sprawdzony, ale `data: null` to pusta lista.
  {
    name: 'rpc ksef_lifecycle_violations',
    type: 'ksef_lifecycle_violations',
    path: 'rpc/ksef_lifecycle_violations',
    method: 'POST',
  },
  { name: 'tenants (historia KSeF)', type: 'stale_ksef_history_sync', path: 'tenants', method: 'GET' },
  { name: 'ksef_history_sync (strumienie)', type: 'stale_ksef_history_sync', path: 'ksef_history_sync', method: 'GET' },
  { name: 'ksef_inbox_cursor', type: 'stale_ksef_history_sync', path: 'ksef_inbox_cursor', method: 'GET' },
  { name: 'ksef_history_item_counts', type: 'ksef_history_blocked', path: 'ksef_history_item_counts', method: 'GET' },
];

const faultsFor = (target: Target): FaultName[] => [
  ...(Object.keys(FAULTS) as FaultName[]),
  ...(target.method === 'HEAD' ? (Object.keys(COUNT_FAULTS) as FaultName[]) : []),
];

const CASES = TARGETS.flatMap((target) => faultsFor(target).map((fault) => [target.name, fault, target] as const));

describe('monitor alarmów: odczyt z bazy, który się nie udał, to nie „nic do alarmu” (ustalenie z #802)', () => {
  it.each(CASES)(
    '%s, %s: kontrola zgłasza, że nie sprawdziła, a operator dostaje alarm „kontrole bez wyniku”',
    async (_name, fault, target) => {
      const srv = database(healthyDb());
      m.client = srv.client;
      srv.fault = (req) =>
        req.path === target.path && req.method === target.method && (target.match?.(req.url) ?? true) ? fault : null;
      const monitor = await freshMonitor();

      const { result, posts, types } = await tick(monitor);

      expect(srv.unexpected).toEqual([]);
      expect(slack.unexpected).toEqual([]);
      expect(result.checked).toBe(21);
      // Kontrola nie udaje, że sprawdziła, i nie alarmuje na podstawie śmieci.
      expect(result.details.filter((d) => d.reason === 'check-error')).toEqual([
        { type: target.type, fired: false, reason: 'check-error' },
      ]);
      expect(result.details.filter((d) => d.fired)).toEqual([]);
      expect(sentryCheckErrors()).toEqual([target.type]);
      // Operator: jeden alarm, z kodem tej kontroli i tylko jej.
      expect(posts).toHaveLength(1);
      expect(metaAlarms(posts)).toHaveLength(1);
      expect(named(posts[0]!, types)).toEqual([target.type]);
      // Kod alarmu jest na liście dozwolonych kodów GitHuba.
      expect(rejectedGitHubCodes()).toEqual([]);
    },
  );
});

describe('monitor alarmów: kontrole bez błędu działają jak dotąd', () => {
  it('zdrowa baza: każda kontrola sprawdzona, żadnego alarmu ani błędu w Sentry', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    const { result, posts } = await tick(monitor);

    expect(srv.unexpected).toEqual([]);
    expect(result).toMatchObject({ checked: 21, fired: 0 });
    for (const detail of result.details) expect(detail).toEqual({ type: detail.type, fired: false });
    expect(posts).toEqual([]);
    expect(m.captureException).not.toHaveBeenCalled();
  });

  it('KSeF niedostępny 9 minut z 10: alarm ksef_down idzie', async () => {
    const db = healthyDb();
    db.health = [
      { level: 'operational', recorded_at: new Date(NOW.getTime() - 9.5 * MINUTE).toISOString() },
      { level: 'down', recorded_at: new Date(NOW.getTime() - 9 * MINUTE).toISOString() },
    ];
    const srv = database(db);
    m.client = srv.client;
    const monitor = await freshMonitor();

    const { result, posts } = await tick(monitor);

    expect(result.details).toContainEqual({ type: 'ksef_down', fired: true });
    expect(posts.map((p) => p.text.split('\n')[0])).toEqual(['*KSeF API niedostępny: 9 min w ostatnich 10 minutach*']);
    expect(m.captureException).not.toHaveBeenCalled();
  });

  it('12 nieudanych jobów w 5 minut: alarm inngest_failures idzie', async () => {
    const db = healthyDb();
    db.jobFailures = 12;
    const srv = database(db);
    m.client = srv.client;
    const monitor = await freshMonitor();

    const { result, posts } = await tick(monitor);

    expect(result.details).toContainEqual({ type: 'inngest_failures', fired: true });
    expect(posts.map((p) => p.text.split('\n')[0])).toEqual(['*12 Inngest job failures w ostatnich 5 min*']);
    expect(m.captureException).not.toHaveBeenCalled();
  });

  it('6 nieudanych płatności w godzinę: alarm payment_failures idzie', async () => {
    const db = healthyDb();
    db.paymentFailures = 6;
    const srv = database(db);
    m.client = srv.client;
    const monitor = await freshMonitor();

    const { result, posts } = await tick(monitor);

    expect(result.details).toContainEqual({ type: 'payment_failures', fired: true });
    expect(posts.map((p) => p.text.split('\n')[0])).toEqual(['*6 Stripe payment failures w ostatniej godzinie*']);
    expect(m.captureException).not.toHaveBeenCalled();
  });
});

describe('monitor alarmów: alarm „kontrole bez wyniku” bez zalewu i bez gubienia', () => {
  const failing = (paths: string[]) => (req: Req) =>
    paths.includes(req.path) && (req.path !== 'stripe_payments' || req.url.searchParams.get('status') === 'eq.failed')
      ? ('baza niedostępna (PGRST001)' as const)
      : null;

  it('ta sama awaria w kolejnych przebiegach: jeden alarm, przypomnienie po 6 godzinach', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['ksef_health_log']);
    const monitor = await freshMonitor();

    const first = await tick(monitor);
    expect(metaAlarms(first.posts).map((p) => named(p, first.types))).toEqual([['ksef_down']]);

    for (const minutes of [5, 10, 6 * 60 - 5]) {
      at(minutes);
      const next = await tick(monitor);
      // Kontrola dalej zgłasza błąd (Sentry, wynik), ale operator nie dostaje go co 5 minut.
      expect(next.result.details).toContainEqual({ type: 'ksef_down', fired: false, reason: 'check-error' });
      expect(next.posts).toEqual([]);
    }

    at(6 * 60 + 1);
    const reminder = await tick(monitor);
    expect(metaAlarms(reminder.posts).map((p) => named(p, reminder.types))).toEqual([['ksef_down']]);
    expect(sentryCheckErrors().filter((t) => t === 'ksef_down')).toHaveLength(5);
  });

  it('nowa kontrola bez wyniku alarmuje od razu, choć inna jest wyciszona', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['ksef_health_log']);
    const monitor = await freshMonitor();
    await tick(monitor);

    at(5);
    srv.fault = failing(['ksef_health_log', 'stripe_payments']);
    const second = await tick(monitor);
    expect(second.posts).toHaveLength(1);
    expect(named(second.posts[0]!, second.types).sort()).toEqual(['ksef_down', 'payment_failures']);

    at(10);
    const third = await tick(monitor);
    expect(third.posts).toEqual([]);
  });

  it('alarm nie doszedł (Slack 500): błąd w Sentry, następny przebieg wysyła go znowu', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['inngest_run_log']);
    const monitor = await freshMonitor();
    slack.status = 500;

    const first = await tick(monitor);
    expect(first.posts).toHaveLength(1);
    expect(first.posts[0]!.delivered).toBe(false);
    expect(sentryCheckErrors()).toEqual(['inngest_failures', 'monitor_check_error']);

    at(5);
    slack.status = 200;
    const second = await tick(monitor);
    expect(metaAlarms(second.posts).map((p) => named(p, second.types))).toEqual([['inngest_failures']]);
    expect(second.posts[0]!.delivered).toBe(true);

    at(10);
    expect((await tick(monitor)).posts).toEqual([]);
  });

  it('cała baza niedostępna: job się nie wywraca, jeden alarm wymienia wszystkie 21 kontroli', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = () => 'baza niedostępna (PGRST001)';
    const monitor = await freshMonitor();

    const { result, posts, types } = await tick(monitor);

    expect(result.checked).toBe(21);
    expect(result.fired).toBe(0);
    for (const detail of result.details) expect(detail).toEqual({ type: detail.type, fired: false, reason: 'check-error' });
    expect(new Set(sentryCheckErrors())).toEqual(new Set(types));
    expect(posts).toHaveLength(1);
    expect(named(posts[0]!, types).sort()).toEqual([...types].sort());
    expect(rejectedGitHubCodes()).toEqual([]);
  });
});
