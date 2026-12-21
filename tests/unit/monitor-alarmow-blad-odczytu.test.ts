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
 * Alarm „kontrole bez wyniku” nie budzi nikogo przy pojedynczym mrugnięciu
 * bazy i nie zalewa: idzie po dwóch przebiegach bez wyniku z rzędu, najwyżej
 * raz na 30 minut, przypomina co 6 godzin, a kontrola, która odzyskała wynik,
 * traci wyciszenie.
 *
 * Testy idą przez prawdziwy runner, prawdziwy `step` workera, prawdziwego
 * klienta Supabase, prawdziwe `lib/alerts/slack.ts` i `telegram.ts`, prawdziwy
 * cache i prawdziwe `lib/alerts/github-issue.ts` (bez tokenu: sprawdza listę
 * dozwolonych kodów i nic nie wysyła). Atrapy: `@/lib/supabase/server` oddaje
 * klienta z atrapą `fetch` (PostgREST w pamięci), globalny `fetch` udaje
 * webhook Slacka, bota Telegrama i nakładkę SRH Redisa (polecenia
 * `@upstash/redis` w pamięci), a `@sentry/nextjs` jest tylko obserwowany.
 * Bez zmiennych Redisa cache nic nie pamięta, więc stan alarmu trzyma pamięć
 * procesu. Limit czasu klienta to odrzucony `fetch` z tym samym
 * `SupabaseTimeoutError`, który rzuca `createSupabaseFetch`. Każdy test ładuje
 * monitor od nowa (`vi.resetModules`), jak świeży proces workera.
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
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Atrapa adresu webhooka: bez cyfr i bez kształtu prawdziwego sekretu Slacka. */
const SLACK_URL = 'https://hooks.slack.com/services/atrapa/monitor/kontrole';
/** Atrapa tokenu bota (bez cyfr) i identyfikator czatu, który przechodzi walidację. */
const TELEGRAM_TOKEN = 'atrapa-tokenu-bota';
const TELEGRAM_URL = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;
const TELEGRAM_CHAT = '-1';
/** Atrapa nakładki SRH: adres, który nigdzie nie prowadzi, i token bez cyfr. */
const REDIS_URL = 'https://redis.example.invalid';
const REDIS_TOKEN = 'atrapa-tokenu-redisa';
/** Klucz stanu alarmu „kontrole bez wyniku” w Redisie. */
const STATE_KEY = 'alerts:critical:check_error_state';
/** Tytuł alarmu „monitor nie sprawdził”. */
const META_TITLE = 'Monitor alarmów: kontrole bez wyniku';
/** Firma z KSeF zweryfikowanym 3 dni temu: historia i skrzynka działają. */
const TENANT = 'firma-zweryfikowana';

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

interface Fault {
  /** Co się stało; kod PostgREST tylko tam, gdzie odpowiedź ma treść. */
  name: string;
  /** Ta sama awaria widziana przez licznik (`head: true`): bez treści, więc bez kodu. */
  headName?: string;
  /** Kod PostgREST w treści błędu (GET i POST). */
  code?: string;
  /** Status, który widzi monitor po przeróbkach biblioteki (0: żądanie nie doszło). */
  status: number;
  /** Awaria tylko licznika. */
  countOnly?: boolean;
  /** `path`: `tabela` albo `rpc/funkcja`. */
  respond: (path: string, method: string) => Response;
}

const pgError = (code: string, message: string, status: number, headers?: HeadersInit) =>
  Response.json({ code, message, details: null, hint: null }, { status, headers });

/** Strona błędu bramki: kilka kilobajtów HTML, do Sentry ma iść tylko początek. */
const GATEWAY_503_PAGE = `<html><head><title>503 Service Temporarily Unavailable</title></head><body>${'<p>upstream unavailable</p>'.repeat(200)}</body></html>`;

/** Odpowiedzi PostgREST albo bramki przed nim, przy których odczyt się nie udał. */
const FAULTS: Fault[] = [
  {
    name: 'limit czasu zapytania (57014, HTTP 500)',
    headName: 'błąd bazy (HTTP 500 bez treści)',
    code: '57014',
    status: 500,
    respond: () => pgError('57014', 'canceling statement due to statement timeout', 500),
  },
  {
    // 503 biblioteka ponawia sama (GET i HEAD do 3 razy); `Retry-After: 0`, żeby test nie czekał.
    name: 'bramka 503 ze stroną HTML',
    headName: 'bramka 503 (HEAD bez treści)',
    status: 503,
    respond: () =>
      new Response(GATEWAY_503_PAGE, { status: 503, headers: { 'content-type': 'text/html', 'retry-after': '0' } }),
  },
  {
    name: 'baza niedostępna (PGRST001, HTTP 503)',
    headName: 'baza niedostępna (HTTP 503 bez treści)',
    code: 'PGRST001',
    status: 503,
    respond: () => pgError('PGRST001', 'Database client error. Retrying the connection.', 503, { 'retry-after': '0' }),
  },
  {
    // 504 biblioteka nie ponawia.
    name: 'pula połączeń zajęta (PGRST003, HTTP 504)',
    headName: 'pula połączeń zajęta (HTTP 504 bez treści)',
    code: 'PGRST003',
    status: 504,
    respond: () => pgError('PGRST003', 'Timed out acquiring connection from connection pool.', 504),
  },
  {
    name: 'brak uprawnień (42501, HTTP 403)',
    headName: 'brak uprawnień (HTTP 403 bez treści)',
    code: '42501',
    status: 403,
    respond: (path) =>
      pgError(
        '42501',
        path.startsWith('rpc/') ? `permission denied for function ${path.slice(4)}` : `permission denied for table ${path}`,
        403,
      ),
  },
  {
    // Treść błędu to dowolny JSON, który przyszedł: tu bez `message` i `code`.
    name: 'bramka 502 z JSON-em bez pola message',
    headName: 'bramka 502 (HEAD bez treści)',
    status: 502,
    respond: () => Response.json({ error: 'upstream' }, { status: 502 }),
  },
  {
    // Odrzucony `fetch`: biblioteka nie ponawia i oddaje `error` bez kodu, ze statusem 0.
    name: 'limit czasu klienta (SupabaseTimeoutError)',
    status: 0,
    respond: (path, method) => {
      const limit = method === 'GET' || method === 'HEAD' ? WORKER_READ_TIMEOUT_MS : WORKER_WRITE_TIMEOUT_MS;
      throw new SupabaseTimeoutError(limit, `${method} ${path}`);
    },
  },
  {
    // Odpowiedź spoza umowy: biblioteka oddaje `data: null` i `count: null` bez `error`.
    name: 'pusta odpowiedź 200 bramki',
    status: 200,
    respond: () => new Response('', { status: 200 }),
  },
  {
    // PostgREST bez tabeli w schemacie (brak migracji, nieodświeżony schemat) odpowiada 404;
    // licznik nie ma treści, a 404 bez treści biblioteka podaje jako 204 bez `error`.
    name: '404 bez treści (biblioteka podaje 204)',
    status: 204,
    respond: () => new Response('', { status: 404 }),
  },
  {
    // Suma `*` w Content-Range: biblioteka liczy `parseInt('*')`, czyli `NaN`.
    name: 'licznik bez sumy w Content-Range (0-9/*)',
    status: 200,
    countOnly: true,
    respond: () => new Response(null, { status: 200, headers: { 'content-range': '0-9/*' } }),
  },
];

const faultNamed = (name: string): Fault => FAULTS.find((f) => f.name === name)!;
const DB_DOWN = faultNamed('baza niedostępna (PGRST001, HTTP 503)');

/** Fragment komunikatu w Sentry: status HTTP zawsze, kod PostgREST tam, gdzie odpowiedź ma treść. */
function expectedSentryMessage(fault: Fault, method: string): string | RegExp {
  if (fault.status === 204) return /HTTP 404 bez treści .*schemacie PostgREST/;
  if (fault.status === 200) return 'bez danych i bez błędu (HTTP 200)';
  if (method === 'HEAD' || !fault.code) return `HTTP ${fault.status}, bez kodu`;
  return `HTTP ${fault.status}, ${fault.code}: `;
}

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
  /** Historia KSeF firmy pada na poświadczeniach, choć skrzynka tym samym certyfikatem pobiera. */
  historyCredentialsError: boolean;
}

const healthyDb = (): Db => ({ health: [], jobFailures: 0, paymentFailures: 0, historyCredentialsError: false });

const contentRange = (count: number) => (count === 0 ? '*/0' : `0-${count - 1}/${count}`);

/**
 * PostgREST w pamięci. Zdrowa baza odpowiada na każde zapytanie monitora;
 * `fault(req)` decyduje, które żądanie pada (także w ponowieniach biblioteki).
 * Żądanie, którego atrapa nie zna, ląduje w `unexpected` i dostaje 400.
 */
function database(db: Db) {
  const srv = {
    fault: null as ((req: Req) => Fault | null) | null,
    /** Ile żądań dostało awarię: test, który niczego nie zepsuł, niczego nie dowodzi. */
    faulted: 0,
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
          srv.faulted += 1;
          const res = fault.respond(req.path, method);
          // Odpowiedź na HEAD nie ma treści (tak oddaje ją `fetch`): zostają status i nagłówki.
          return method === 'HEAD' ? new Response(null, { status: res.status, headers: res.headers }) : res;
        }
        return healthy(db, req, srv.unexpected);
      },
    },
  });
  return srv;
}

/** Strumienie historii KSeF zweryfikowanej firmy: obie strony działają, zaległość pobrana. */
function historyStreams(db: Db): Row[] {
  return (['outgoing', 'incoming'] as const).map((direction) => {
    const credentials = direction === 'outgoing' && db.historyCredentialsError;
    return {
      tenant_id: TENANT,
      direction,
      created_at: ago(3 * DAY),
      backfill_completed_at: ago(2 * DAY),
      backfill_issue: null,
      backfill_progress_at: ago(2 * DAY),
      last_success_at: ago(10 * MINUTE),
      last_error_code: credentials ? 'credentials' : null,
      last_error_at: credentials ? ago(2 * HOUR) : null,
      paused_until: null,
      rate_limit_hits: 0,
      client_paused_at: null,
    };
  });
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
        return Response.json([{ started_at: ago(HOUR) }]);
      case 'tenants':
        return Response.json(
          url.searchParams.get('select') === 'id,ksef_verified_at' ? [{ id: TENANT, ksef_verified_at: ago(3 * DAY) }] : [],
        );
      case 'ksef_history_sync':
        return Response.json(historyStreams(db));
      case 'ksef_inbox_cursor':
        return Response.json([{ tenant_id: TENANT, last_page_at: ago(10 * MINUTE) }]);
      case 'ksef_offline_queue':
      case 'stripe_checkout_attempts':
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
const slack = { posts: [] as SlackPost[], status: 200 };
/** Bot Telegrama: każda próba wysłania (HTML). */
const telegram = { posts: [] as Array<{ html: string; delivered: boolean }>, status: 200 };

/**
 * Nakładka SRH w pamięci (API zgodne z Upstash, kodowanie base64): GET, SET
 * z EX i DEL. `down`: każde polecenie dostaje 500; `readsFail`: GET dostaje
 * 500, zapis działa; `writesFail`: SET dostaje 500, odczyt działa (stany
 * mieszane).
 */
const redis = {
  store: new Map<string, { value: string; expiresAt: number | null }>(),
  commands: [] as string[][],
  mode: 'ok' as 'ok' | 'down' | 'readsFail' | 'writesFail',
};
/** Żądania poza znanymi usługami. */
let unexpectedFetches: string[] = [];

function slackHook(init?: RequestInit): Response {
  const payload = JSON.parse(String(init?.body)) as {
    text: string;
    attachments?: Array<{ fields: Array<{ title: string; value: string }> }>;
  };
  const fields = Object.fromEntries((payload.attachments?.[0]?.fields ?? []).map((f) => [f.title, f.value]));
  slack.posts.push({ text: payload.text, fields, delivered: slack.status < 300 });
  return new Response(slack.status < 300 ? 'ok' : '', { status: slack.status });
}

function telegramBot(init?: RequestInit): Response {
  const payload = JSON.parse(String(init?.body)) as { chat_id: string; text: string };
  if (payload.chat_id !== TELEGRAM_CHAT) unexpectedFetches.push(`telegram chat ${payload.chat_id}`);
  telegram.posts.push({ html: payload.text, delivered: telegram.status < 300 });
  return Response.json({ ok: telegram.status < 300 }, { status: telegram.status });
}

function redisSrh(init?: RequestInit): Response {
  const command = (JSON.parse(String(init?.body)) as unknown[]).map(String);
  redis.commands.push(command);
  const name = command[0]!.toLowerCase();
  if (
    redis.mode === 'down' ||
    (redis.mode === 'readsFail' && name === 'get') ||
    (redis.mode === 'writesFail' && name === 'set')
  ) {
    return Response.json(
      { error: 'SRH: Unable to connect to the Redis server. See SRH logs for more information.' },
      { status: 500 },
    );
  }
  const now = Date.now();
  const live = (key: string) => {
    const entry = redis.store.get(key);
    if (entry?.expiresAt != null && entry.expiresAt <= now) {
      redis.store.delete(key);
      return undefined;
    }
    return entry;
  };
  if (name === 'get') {
    const entry = live(command[1]!);
    return Response.json({ result: entry ? Buffer.from(entry.value).toString('base64') : null });
  }
  if (name === 'set') {
    const ex = command.findIndex((arg) => arg.toLowerCase() === 'ex');
    redis.store.set(command[1]!, { value: command[2]!, expiresAt: ex > 0 ? now + Number(command[ex + 1]) * 1000 : null });
    return Response.json({ result: 'OK' });
  }
  if (name === 'del') {
    return Response.json({ result: command.slice(1).filter((key) => redis.store.delete(key)).length });
  }
  return Response.json({ error: `atrapa SRH: nieobsługiwane ${name}` }, { status: 400 });
}

async function servicesFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  if (url === SLACK_URL) return slackHook(init);
  if (url === TELEGRAM_URL) return telegramBot(init);
  if (url === REDIS_URL) return redisSrh(init);
  unexpectedFetches.push(url);
  return new Response('', { status: 404 });
}

/** Stan alarmu „kontrole bez wyniku” zapisany w atrapie Redisa. */
function storedState(): { at: number; unchecked: string[]; muted: Record<string, number>; floorUntil: number } | null {
  const entry = redis.store.get(STATE_KEY);
  return entry ? JSON.parse(entry.value) : null;
}

function useRedis(mode: typeof redis.mode = 'ok') {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', REDIS_URL);
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', REDIS_TOKEN);
  redis.mode = mode;
}

function useTelegram() {
  vi.stubEnv('TELEGRAM_BOT_TOKEN', TELEGRAM_TOKEN);
  vi.stubEnv('TELEGRAM_ALERT_CHAT_IDS', TELEGRAM_CHAT);
}

const metaAlarms = (posts: SlackPost[]) => posts.filter((p) => p.text.startsWith(`*${META_TITLE}*`));

/** Kody kontroli wymienione w alarmie (tekst i pola). */
function named(post: SlackPost, types: string[]): string[] {
  const all = [post.text, ...Object.entries(post.fields).map(([k, v]) => `${k}: ${v}`)].join('\n');
  return types.filter((t) => new RegExp(`(^|[^a-z_])${t}([^a-z_]|$)`).test(all));
}

const sentryCalls = () =>
  m.captureException.mock.calls
    .map(([err, ctx]) => ({ err, tags: (ctx as { tags?: Record<string, string> } | undefined)?.tags }))
    .filter(({ tags }) => tags?.area === 'observability.critical-alerts');

/** Błędy kontroli zgłoszone do Sentry: wartość tagu `alertType`, w kolejności. */
const sentryCheckErrors = (): string[] => sentryCalls().map(({ tags }) => tags!.alertType!);

/** Komunikat pierwszego błędu tej kontroli w Sentry. */
function sentryMessage(type: string): string {
  const call = sentryCalls().find(({ tags }) => tags?.alertType === type);
  return call ? String((call.err as Error).message) : '';
}

function context(): JobContext {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { step: createJobStep(logger), logger, attempt: 0 };
}

type Monitor = typeof import('@/lib/jobs/runners/critical-alerts-monitor');

/** Monitor jak w świeżym procesie workera (pusta pamięć procesu). */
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

/** Przebiegi co 5 minut od `from` do `to` włącznie: minuty, w których poszła wiadomość „kontrole bez wyniku”. */
async function runEveryFiveMinutes(
  monitor: Monitor,
  from: number,
  to: number,
  beforeRun?: (minute: number) => void,
): Promise<Array<{ minute: number; named: string[] }>> {
  const sent: Array<{ minute: number; named: string[] }> = [];
  for (let minute = from; minute <= to; minute += 5) {
    at(minute);
    beforeRun?.(minute);
    const run = await tick(monitor);
    expect(run.posts.filter((p) => !metaAlarms([p]).length)).toEqual([]);
    for (const post of metaAlarms(run.posts)) sent.push({ minute, named: named(post, run.types).sort() });
  }
  return sent;
}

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
  vi.stubGlobal('fetch', vi.fn(servicesFetch));
  slack.posts = [];
  slack.status = 200;
  telegram.posts = [];
  telegram.status = 200;
  redis.store = new Map();
  redis.commands = [];
  redis.mode = 'ok';
  unexpectedFetches = [];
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
  // Sprzątanie przed asercją: jej błąd nie może zostawić atrap kolejnym testom.
  expect(unexpectedFetches).toEqual([]);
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
  // Seria porażek OCR (LIM-05): pierwszy licznik, przy zdrowej bazie jedyny.
  { name: 'licznik ocr_jobs', type: 'ocr_failures', path: 'ocr_jobs', method: 'HEAD' },
  // Ten sam błąd w tym pliku: `error` sprawdzony, ale `data: null` to pusta lista.
  // Bez `rpc/ksef_inbox_alarm_counts`: brak wiersza zamienia na zera `readInboxAlarmCounts`
  // w `lib/ksef/inbox-schedule-db.ts` (R1), osobne ustalenie w PR.
  {
    name: 'rpc ksef_lifecycle_violations',
    type: 'ksef_lifecycle_violations',
    path: 'rpc/ksef_lifecycle_violations',
    method: 'POST',
  },
  // Historia: bez firm alarm milkł, bez strumieni zweryfikowana firma wyglądała na „bez startu”.
  { name: 'tenants (historia KSeF)', type: 'stale_ksef_history_sync', path: 'tenants', method: 'GET' },
  { name: 'ksef_history_sync (strumienie)', type: 'stale_ksef_history_sync', path: 'ksef_history_sync', method: 'GET' },
  { name: 'ksef_inbox_cursor', type: 'stale_ksef_history_sync', path: 'ksef_inbox_cursor', method: 'GET' },
  { name: 'ksef_history_item_counts', type: 'ksef_history_blocked', path: 'ksef_history_item_counts', method: 'GET' },
];

const reads = (target: Target) => (req: Req) =>
  req.path === target.path && req.method === target.method && (target.match?.(req.url) ?? true);

const CASES = TARGETS.flatMap((target) =>
  FAULTS.filter((fault) => !fault.countOnly || target.method === 'HEAD').map(
    (fault) =>
      [`${target.name} (${target.method})`, target.method === 'HEAD' ? (fault.headName ?? fault.name) : fault.name, fault, target] as const,
  ),
);

describe('monitor alarmów: odczyt z bazy, który się nie udał, to nie „nic do alarmu” (ustalenie z #802)', () => {
  it.each(CASES)(
    '%s, %s: kontrola zgłasza, że nie sprawdziła, a po drugim przebiegu z rzędu operator dostaje alarm „kontrole bez wyniku”',
    async (_name, _faultName, fault, target) => {
      const srv = database(healthyDb());
      m.client = srv.client;
      srv.fault = (req) => (reads(target)(req) ? fault : null);
      const monitor = await freshMonitor();

      const first = await tick(monitor);

      expect(srv.unexpected).toEqual([]);
      expect(srv.faulted).toBeGreaterThan(0);
      // 21 → 22: seria nieudanych odczytów OCR (LIM-05, ustalenie z #800).
      expect(first.result.checked).toBe(22);
      // Kontrola nie udaje, że sprawdziła, i nie alarmuje na podstawie śmieci.
      expect(first.result.details.filter((d) => d.reason === 'check-error')).toEqual([
        { type: target.type, fired: false, reason: 'check-error' },
      ]);
      expect(first.result.details.filter((d) => d.fired)).toEqual([]);
      expect(sentryCheckErrors()).toEqual([target.type]);
      // W Sentry status HTTP (licznik nie ma nic więcej) i najwyżej początek strony błędu.
      expect(sentryMessage(target.type)).toMatch(expectedSentryMessage(fault, target.method));
      expect(sentryMessage(target.type).length).toBeLessThan(400);
      // Jeden przebieg bez wyniku to jeszcze nie alarm: pojedyncze mrugnięcie bazy nikogo nie budzi.
      expect(first.posts).toEqual([]);

      at(5);
      const second = await tick(monitor);

      expect(second.result.details.filter((d) => d.reason === 'check-error')).toEqual([
        { type: target.type, fired: false, reason: 'check-error' },
      ]);
      expect(second.result.details.filter((d) => d.fired)).toEqual([]);
      // Operator: jeden alarm, z kodem tej kontroli i tylko jej.
      expect(second.posts).toHaveLength(1);
      expect(metaAlarms(second.posts)).toHaveLength(1);
      expect(named(second.posts[0]!, second.types)).toEqual([target.type]);
      // Kod alarmu jest na liście dozwolonych kodów GitHuba.
      expect(rejectedGitHubCodes()).toEqual([]);
    },
  );

  it('historia KSeF: błędy poświadczeń, choć skrzynka pobiera; nieudany odczyt kursorów to „bez wyniku”, nie cisza', async () => {
    const db = healthyDb();
    db.historyCredentialsError = true;
    const srv = database(db);
    m.client = srv.client;

    // Bez awarii alarm idzie: skrzynka pobiera tym samym certyfikatem, więc błąd jest po naszej stronie.
    const healthyRun = await tick(await freshMonitor());
    expect(healthyRun.result.details).toContainEqual({ type: 'stale_ksef_history_sync', fired: true });

    slack.posts = [];
    srv.fault = (req) => (req.path === 'ksef_inbox_cursor' ? faultNamed('pusta odpowiedź 200 bramki') : null);
    const monitor = await freshMonitor();
    const first = await tick(monitor);
    expect(first.result.details).toContainEqual({ type: 'stale_ksef_history_sync', fired: false, reason: 'check-error' });
    at(5);
    const second = await tick(monitor);
    expect(metaAlarms(second.posts).map((p) => named(p, second.types))).toEqual([['stale_ksef_history_sync']]);
  });
});

describe('monitor alarmów: kontrole bez błędu działają jak dotąd', () => {
  it('zdrowa baza: każda kontrola sprawdzona, żadnego alarmu ani błędu w Sentry, stan alarmu bez zapisu', async () => {
    useRedis();
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    for (const minute of [0, 5]) {
      at(minute);
      const { result, posts } = await tick(monitor);
      expect(srv.unexpected).toEqual([]);
      expect(result).toMatchObject({ checked: 22, fired: 0 });
      for (const detail of result.details) expect(detail).toEqual({ type: detail.type, fired: false });
      expect(posts).toEqual([]);
    }
    expect(m.captureException).not.toHaveBeenCalled();
    // Zdrowy przebieg kosztuje jeden odczyt stanu, bez zapisu.
    expect(redis.commands).toEqual([
      ['get', STATE_KEY],
      ['get', STATE_KEY],
    ]);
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

/** Który odczyt psuje którą kontrolę w testach zalewu. */
const READ_OF: Record<string, (req: Req) => boolean> = {
  ksef_down: (req) => req.path === 'ksef_health_log',
  inngest_failures: (req) => req.path === 'inngest_run_log',
  payment_failures: (req) => req.path === 'stripe_payments' && req.url.searchParams.get('status') === 'eq.failed',
};
const failing = (types: string[]) => (req: Req) => (types.some((type) => READ_OF[type]!(req)) ? DB_DOWN : null);

describe('monitor alarmów: alarm „kontrole bez wyniku” bez budzenia na darmo, bez zalewu i bez gubienia', () => {
  it('jeden przebieg bez wyniku, potem zdrowy: bez alarmu; licznik „z rzędu” zaczyna się od nowa', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    const sent = await runEveryFiveMinutes(monitor, 0, 15, (minute) => {
      srv.fault = minute === 5 ? null : failing(['ksef_down']);
    });

    // 0: bez wyniku, 5: zdrowy, 10: bez wyniku (pierwszy z rzędu), 15: drugi z rzędu.
    expect(sent).toEqual([{ minute: 15, named: ['ksef_down'] }]);
  });

  it('ta sama awaria: jeden alarm po drugim przebiegu, potem cisza do przypomnienia po 6 godzinach', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['ksef_down']);
    const monitor = await freshMonitor();

    const sent = await runEveryFiveMinutes(monitor, 0, 6 * 60 + 10);

    expect(sent).toEqual([
      { minute: 5, named: ['ksef_down'] },
      { minute: 6 * 60 + 5, named: ['ksef_down'] },
    ]);
    // Kontrola zgłasza błąd w każdym przebiegu (Sentry, wynik), choć operator dostaje go raz na 6 h.
    expect(sentryCheckErrors().filter((t) => t === 'ksef_down')).toHaveLength(6 * 12 + 3);
  }, 30_000);

  it('przerwa w przebiegach dłuższa niż 12 min zeruje „z rzędu”; równo 12 min jeszcze się liczy', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['ksef_down']);
    const monitor = await freshMonitor();
    await tick(monitor);

    at(13);
    expect((await tick(monitor)).posts).toEqual([]);

    at(25);
    const third = await tick(monitor);
    expect(metaAlarms(third.posts).map((p) => named(p, third.types))).toEqual([['ksef_down']]);
  });

  it('po przerwie w przebiegach wyciszenie nie obowiązuje: nie wiadomo, czy kontrola w tym czasie wróciła', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['ksef_down']);
    const monitor = await freshMonitor();
    await runEveryFiveMinutes(monitor, 0, 5);

    // Dwie godziny bez przebiegów (np. stojący worker), potem znów bez wyniku.
    const sent = await runEveryFiveMinutes(monitor, 125, 135);

    expect(sent).toEqual([{ minute: 130, named: ['ksef_down'] }]);
  });

  it('wiadomość i wyciszenie obejmują tylko kontrole potwierdzone: druga, świeżo padła, nie milknie na 6 h', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    const sent = await runEveryFiveMinutes(monitor, 0, 45, (minute) => {
      srv.fault = failing(minute < 5 ? ['ksef_down'] : ['ksef_down', 'payment_failures']);
    });

    expect(sent).toEqual([
      { minute: 5, named: ['ksef_down'] },
      { minute: 35, named: ['ksef_down', 'payment_failures'] },
    ]);
  });

  it('kontrola odzyskała wynik i znów go straciła: alarm od nowa, bez czekania 6 godzin', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    const sent = await runEveryFiveMinutes(monitor, 0, 50, (minute) => {
      srv.fault = minute <= 5 || minute >= 40 ? failing(['inngest_failures']) : null;
    });

    expect(sent).toEqual([
      { minute: 5, named: ['inngest_failures'] },
      { minute: 45, named: ['inngest_failures'] },
    ]);
  });

  it('nowa kontrola bez wyniku po dwóch przebiegach, ale najwyżej jedna wiadomość na 30 minut; limit niczego nie wycisza', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    const sent = await runEveryFiveMinutes(monitor, 0, 45, (minute) => {
      srv.fault = failing(minute < 10 ? ['ksef_down'] : ['ksef_down', 'payment_failures']);
    });

    // payment_failures ma drugi przebieg z rzędu w minucie 15, ale limit 30 min trzyma do 35;
    // pierwszy przebieg po limicie wysyła, bo w czasie limitu nic się nie wyciszyło.
    expect(sent).toEqual([
      { minute: 5, named: ['ksef_down'] },
      { minute: 35, named: ['ksef_down', 'payment_failures'] },
    ]);
  });

  it('podzbiory kontroli na zmianę przez godzinę: najwyżej jedna wiadomość na 30 minut', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();
    const rotation = [
      ['ksef_down', 'inngest_failures'],
      ['inngest_failures', 'payment_failures'],
      ['payment_failures', 'ksef_down'],
    ];

    const sent = await runEveryFiveMinutes(monitor, 0, 55, (minute) => {
      srv.fault = failing(rotation[(minute / 5) % 3]!);
    });

    // W każdym przebiegu inna kontrola ma drugi z rzędu i świeżo zdjęte wyciszenie.
    expect(sent.map((s) => s.minute)).toEqual([5, 35]);
  });

  it('alarm nie doszedł (Slack 500, bez Telegrama): błąd w Sentry, nic nie wyciszone, następny przebieg wysyła znowu', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['inngest_failures']);
    const monitor = await freshMonitor();
    await tick(monitor);

    at(5);
    slack.status = 500;
    const second = await tick(monitor);
    expect(second.posts).toHaveLength(1);
    expect(second.posts[0]!.delivered).toBe(false);
    expect(sentryCheckErrors()).toEqual(['inngest_failures', 'inngest_failures', 'monitor_check_error']);

    at(10);
    slack.status = 200;
    const third = await tick(monitor);
    expect(metaAlarms(third.posts).map((p) => named(p, third.types))).toEqual([['inngest_failures']]);
    expect(third.posts[0]!.delivered).toBe(true);

    at(15);
    expect((await tick(monitor)).posts).toEqual([]);
  });

  it('PostgREST nie odpowiada na żaden odczyt: job się nie wywraca, po drugim przebiegu jeden alarm wymienia wszystkie 22 kontrole', async () => {
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = () => DB_DOWN;
    const monitor = await freshMonitor();

    const first = await tick(monitor);
    expect(first.posts).toEqual([]);

    at(5);
    const { result, posts, types } = await tick(monitor);

    expect(result.checked).toBe(22);
    expect(result.fired).toBe(0);
    for (const detail of result.details) expect(detail).toEqual({ type: detail.type, fired: false, reason: 'check-error' });
    expect(new Set(sentryCheckErrors())).toEqual(new Set(types));
    expect(posts).toHaveLength(1);
    expect(named(posts[0]!, types).sort()).toEqual([...types].sort());
    expect(rejectedGitHubCodes()).toEqual([]);
  });
});

describe('monitor alarmów: alarm „kontrole bez wyniku” przez Telegram', () => {
  it('Slack 500, Telegram potwierdził: alarm dostarczony i wyciszony', async () => {
    useTelegram();
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['payment_failures']);
    const monitor = await freshMonitor();
    slack.status = 500;
    await tick(monitor);
    expect(telegram.posts).toEqual([]);

    at(5);
    await tick(monitor);
    expect(telegram.posts.map((p) => p.delivered)).toEqual([true]);
    expect(telegram.posts[0]!.html).toContain(META_TITLE);
    expect(telegram.posts[0]!.html).toContain('payment_failures');
    expect(sentryCheckErrors()).not.toContain('monitor_check_error');

    at(10);
    await tick(monitor);
    expect(telegram.posts).toHaveLength(1);
  });

  it('Slack i Telegram padły: błąd w Sentry, nic nie wyciszone, następny przebieg próbuje znowu', async () => {
    useTelegram();
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['payment_failures']);
    const monitor = await freshMonitor();
    slack.status = 500;
    telegram.status = 500;
    await tick(monitor);

    at(5);
    const second = await tick(monitor);
    expect(second.result.details).toContainEqual({ type: 'payment_failures', fired: false, reason: 'check-error' });
    expect(sentryCheckErrors()).toEqual(['payment_failures', 'payment_failures', 'monitor_check_error']);

    at(10);
    telegram.status = 200;
    await tick(monitor);
    expect(telegram.posts.map((p) => p.delivered)).toEqual([false, true]);
  });
});

describe('monitor alarmów: stan alarmu „kontrole bez wyniku” w Redisie', () => {
  it('jeden klucz z TTL; kolejne procesy workera dzielą przebiegi „z rzędu” i wyciszenie', async () => {
    useRedis();
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['ksef_down']);

    // Każdy przebieg w nowym procesie: stan przechodzi tylko przez Redisa.
    expect((await tick(await freshMonitor())).posts).toEqual([]);
    at(5);
    const second = await tick(await freshMonitor());
    expect(metaAlarms(second.posts).map((p) => named(p, second.types))).toEqual([['ksef_down']]);

    const sentAt = NOW.getTime() + 5 * MINUTE;
    expect(storedState()).toEqual({
      at: sentAt,
      unchecked: ['ksef_down'],
      muted: { ksef_down: sentAt + 6 * HOUR },
      floorUntil: sentAt + 30 * MINUTE,
    });
    // TTL: najdłuższe wyciszenie (6 h) i kwadrans zapasu.
    expect(redis.commands.filter(([name]) => name === 'set').map((c) => c.slice(3))).toEqual([
      ['ex', String(6 * 3600 + 15 * 60)],
      ['ex', String(6 * 3600 + 15 * 60)],
    ]);

    at(10);
    expect((await tick(await freshMonitor())).posts).toEqual([]);
  });

  it('Redis nie odpowiada: stan w pamięci procesu, alarm dalej po dwóch przebiegach i bez powtórek', async () => {
    useRedis('down');
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    const sent = await runEveryFiveMinutes(monitor, 0, 20, () => {
      srv.fault = failing(['inngest_failures']);
    });

    expect(sent).toEqual([{ minute: 5, named: ['inngest_failures'] }]);
  });

  it('Redis zapisuje, ale nie czyta: stan w pamięci procesu wygrywa, bez powtórek', async () => {
    useRedis('readsFail');
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    const sent = await runEveryFiveMinutes(monitor, 0, 20, () => {
      srv.fault = failing(['inngest_failures']);
    });

    expect(sent).toEqual([{ minute: 5, named: ['inngest_failures'] }]);
  });

  it('nieudany zapis po powrocie kontroli: następny zdrowy przebieg nadrabia, restart nie przywraca wyciszenia', async () => {
    useRedis();
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    await runEveryFiveMinutes(monitor, 0, 30, (minute) => {
      srv.fault = minute <= 5 ? failing(['ksef_down']) : null;
      redis.mode = minute === 10 ? 'writesFail' : 'ok';
    });
    expect(storedState()).toMatchObject({ unchecked: [], muted: {} });

    // Restart workera (np. wdrożenie), potem ta sama kontrola znów pada.
    const restarted = await freshMonitor();
    const sent = await runEveryFiveMinutes(restarted, 35, 40, () => {
      srv.fault = failing(['ksef_down']);
    });
    expect(sent).toEqual([{ minute: 40, named: ['ksef_down'] }]);
  });

  it('stan w Redisie nowszy niż kopia procesu wygrywa', async () => {
    useRedis();
    const srv = database(healthyDb());
    m.client = srv.client;
    srv.fault = failing(['ksef_down']);
    const monitor = await freshMonitor();
    await tick(monitor);

    // Inny proces zdążył wysłać alarm i wyciszyć tę kontrolę.
    const at1 = NOW.getTime() + MINUTE;
    redis.store.set(STATE_KEY, {
      value: JSON.stringify({ at: at1, unchecked: ['ksef_down'], muted: { ksef_down: at1 + 6 * HOUR }, floorUntil: 0 }),
      expiresAt: null,
    });

    at(5);
    expect((await tick(monitor)).posts).toEqual([]);
  });

  it('kopia procesu nowsza niż stan w Redisie wygrywa: zapis padł, bez powtórki alarmu', async () => {
    useRedis();
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    const sent = await runEveryFiveMinutes(monitor, 0, 20, (minute) => {
      srv.fault = failing(['inngest_failures']);
      redis.mode = minute === 5 ? 'writesFail' : 'ok';
    });

    expect(sent).toEqual([{ minute: 5, named: ['inngest_failures'] }]);
  });

  it.each([
    ['pusty obiekt', {}],
    ['lista', []],
    ['unchecked nie jest listą', { at: 1, unchecked: 'ksef_down', muted: {}, floorUntil: 0 }],
    ['napis', 'popsute'],
  ])('popsuty stan w Redisie (%s): monitor liczy od zera i dalej alarmuje', async (_nazwa, garbage) => {
    useRedis();
    redis.store.set(STATE_KEY, { value: JSON.stringify(garbage), expiresAt: null });
    const srv = database(healthyDb());
    m.client = srv.client;
    const monitor = await freshMonitor();

    const sent = await runEveryFiveMinutes(monitor, 0, 10, () => {
      srv.fault = failing(['ksef_down']);
    });

    expect(sent).toEqual([{ minute: 5, named: ['ksef_down'] }]);
  });
});
