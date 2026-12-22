/**
 * Próba 14 planu skalowania 3000 (`docs/koordynacja/PLAN-SKALOWANIE-3000.md`):
 * odświeżanie sesji w `SessionCache` na prawdziwym KSeF TEST.
 *
 * Uruchom (bez sekretów, wszystko powstaje w locie; trwa tyle, ile żyje token
 * dostępu, plus kilka minut):
 *   pnpm exec tsx scripts/test-ksef-odswiezanie-sesji.ts
 *
 * Co sprawdza (fakty z odpowiedzi KSeF, nie z atrap):
 *   1. token dostępu w buforze 5 min i po wygaśnięciu: następne `getSession`
 *      idzie przez refresh token, bez drugiego logowania XAdES,
 *   2. refresh token odrzucony (sesja unieważniona, zły token): status, kod
 *      i treść od MF, wynik `isRefreshRejected` i dokładnie jedno pełne logowanie,
 *   3. 429 na odświeżeniu: błąd idzie wyżej, sesja zostaje (następne pytanie
 *      to lokalna pauza L1a bez żądania), po pauzie odświeżenie bez XAdES.
 *
 * Jak liczy drogi: opakowanie `globalThis.fetch` zapisuje każde żądanie do KSeF
 * (kto pytał, metoda, ścieżka, status, `Retry-After`, początek treści błędu;
 * bez tokenów). `POST /auth/xades-signature` = pełne logowanie,
 * `POST /auth/token/refresh` = odświeżenie. Kod produktu bez zmian: skrypt woła
 * `ksefSessionCache.getSession`, ten sam obiekt co joby i `getValidSession`
 * (ta dokłada tylko odczyt poświadczeń firmy z bazy).
 *
 * Zasady jak w `scripts/test-ksef-wysylka.ts`: tylko KSeF TEST (przy
 * `KSEF_ENV=production`, atrapie `E2E_MOCK_KSEF=1`, ustawionym
 * `UPSTASH_REDIS_REST_URL` albo innym adresie odmawia startu), fikcyjne NIP-y i certyfikaty samopodpisane w pamięci, nic nie
 * zapisuje w repo, dane TEST są współdzielone między integratorami. Limity API
 * zmienia tylko jednorazowej firmie C (`POST /testdata/rate-limits`) i przywraca
 * je na końcu. Seria odświeżeń firmy C (krok 8) idzie najwyżej raz na bieg.
 *
 * Firmy: A (bufor 5 min), B (token po wygaśnięciu), C (429), D (sesja
 * unieważniona). Wynik: tabela w logu, dziennik żądań i podsumowanie joba.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomInt, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';

import type { KsefAuth, KsefAuthSession } from '../lib/ksef/auth';
import { isRefreshRejected, refreshKsefSession } from '../lib/ksef/auth-refresh';
import { getKsefBaseUrl, isKsefLocalPause, KsefApiError, ksefErrorCodes, ksefFetch } from '../lib/ksef/client';
import { prepareKsefCredentials } from '../lib/ksef/connect-credentials';
import { KSEF_PAUSE_DEFAULT_MS, ksefPausedUntil } from '../lib/ksef/rate-limit-pause';
import { ksefSessionCache } from '../lib/ksef/session-cache';
import { makeSelfSignedCertificate } from '../tests/helpers/self-signed-cert';

const ENV = 'test' as const;
/** Jedyny adres, z którego wynik się liczy: prawdziwy KSeF TEST, nie atrapa na 127.0.0.1. */
const KSEF_TEST_HOST = 'api-test.ksef.mf.gov.pl';
/**
 * Bufor odświeżenia z `lib/ksef/session-cache.ts` (`REFRESH_BUFFER_MS`, pole
 * prywatne). Gdy się rozjedzie, krok 5 pokaże pytanie bez żądania do KSeF.
 */
const REFRESH_BUFFER_MS = 5 * 60_000;
/** Zapas po wejściu w bufor albo po wygaśnięciu tokenu, zanim skrypt zapyta cache. */
const MARGIN_MS = 2_000;
/**
 * Seria odświeżeń firmy C naraz: MF podaje 60 żądań na sekundę dla
 * `/auth/token/refresh` (`x-rate-limits` w `open-api.json`), poza 13 grupami,
 * które zmienia `POST /testdata/rate-limits`. Najwyżej raz na bieg.
 */
const BURST_SIZE = 80;
/** Najdłużej tyle czekamy na koniec blokady MF po 429 (jak scenariusz 17 w `test-ksef-wysylka.ts`). */
const MAX_PAUSE_WAIT_MS = 5 * 60_000;
/** Pytań cache po pauzie, gdy MF dalej odpowiada 429. */
const MAX_AFTER_PAUSE_TRIES = 3;
/** Odstęp między zapytaniami grupy `other`, gdy firma C ma w niej 1 żądanie na sekundę. */
const OTHER_GAP_MS = 1_100;

/**
 * Grupy, które przyjmuje `POST /testdata/rate-limits` (`SetRateLimitsRequest`
 * w `open-api.json` MF, wszystkie wymagane). `GET /rate-limits` zwraca jeszcze
 * `onlineSessionClose`, `batchSessionClose`, `anonymous` i `global`.
 */
const SETTABLE_LIMIT_GROUPS = [
  'onlineSession',
  'batchSession',
  'invoiceSend',
  'invoiceStatus',
  'sessionList',
  'sessionInvoiceList',
  'sessionMisc',
  'invoiceMetadata',
  'invoiceExport',
  'invoiceExportStatus',
  'invoiceDownload',
  'collectiveIdentifier',
  'other',
] as const;

/** Ścieżki, które dziennik pokazuje dosłownie; reszta `/auth/…` to status logowania po numerze. */
const KNOWN_PATHS = new Set([
  '/auth/challenge',
  '/auth/xades-signature',
  '/auth/token/redeem',
  '/auth/token/refresh',
  '/auth/sessions/current',
  '/rate-limits',
  '/testdata/rate-limits',
]);

interface LimitValues {
  perSecond: number;
  perMinute: number;
  perHour: number;
}

/** Odpowiedź `GET /rate-limits` (`EffectiveApiRateLimits`): grupy na wierzchu obiektu. */
type RateLimits = Record<string, unknown>;

/** Kto wysłał żądanie: `cache` = `ksefSessionCache.getSession`, `sonda` = skrypt wprost. */
type Actor = 'cache' | 'sonda';

interface Hit {
  actor: Actor | 'skrypt';
  at: number;
  method: string;
  path: string;
  status: number | 'sieć';
  retryAfter: string | null;
  body: string;
}

type Verdict = 'OK' | 'BŁĄD' | 'BEZ WYNIKU';

interface Row {
  id: string;
  title: string;
  verdict: Verdict;
  facts: string[];
}

interface Firm {
  name: string;
  auth: KsefAuth;
  /** Sesja z pierwszego logowania; cache trzyma potem nowszą. */
  session: KsefAuthSession;
  loggedInAt: number;
}

interface Attempt<T> {
  value?: T;
  error?: unknown;
  at: number;
}

interface Probe {
  status: number | 'lokalna' | 'sieć';
  retryAfterMs: number | null;
  codes: number[];
  at: number;
}

interface LimitState {
  /** `GET /rate-limits` firmy C przed zmianą. */
  defaults: RateLimits | null;
  /** `POST /testdata/rate-limits` wysłany (także bez odpowiedzi): limity trzeba przywrócić. */
  changed: boolean;
  /** Najpóźniejszy znany koniec blokady MF firmy C (ms), 0 = brak. */
  blockEnd: number;
  /** Token dostępu firmy C do zapytań administracyjnych (nigdy nie trafia do logu). */
  access: string | null;
}

const actorStore = new AsyncLocalStorage<Actor>();
const hits: Hit[] = [];

function asActor<T>(actor: Actor, fn: () => Promise<T>): Promise<T> {
  return actorStore.run(actor, fn);
}

async function attempt<T>(fn: () => Promise<T>): Promise<Attempt<T>> {
  try {
    const value = await fn();
    return { value, at: Date.now() };
  } catch (error) {
    return { error, at: Date.now() };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function clock(ms: number | null): string {
  return ms === null ? 'brak' : `${new Date(ms).toISOString().slice(11, 19)} UTC`;
}

function seconds(ms: number | null): string {
  return ms === null ? 'brak' : `${Math.round(ms / 1000)} s`;
}

function minutes(ms: number): string {
  return `${(ms / 60_000).toFixed(1)} min`;
}

function hours(ms: number): string {
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

/** Tekst z KSeF do logu: bez białych znaków na zapas, bez niczego, co wygląda na JWT. */
function excerpt(body: unknown): string {
  const text = typeof body === 'string' ? body : (JSON.stringify(body) ?? '');
  const clean = text.replace(/[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '<jwt>').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 300) : 'pusta';
}

function pathLabel(path: string): string {
  if (KNOWN_PATHS.has(path)) return path;
  return path.startsWith('/auth/rev2/') ? '/auth/rev2/{ref}' : path;
}

/**
 * Dziennik żądań do KSeF na cały bieg. Ruch do innych hostów (Redis modułu
 * pauzy) idzie dalej bez zapisu; z `UPSTASH_REDIS_REST_URL` skrypt nie startuje.
 */
function installRequestLog(): void {
  const original = globalThis.fetch;
  const base = new URL(getKsefBaseUrl(ENV));
  const prefix = base.pathname.replace(/\/$/, '');
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== base.hostname) return original(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const path = url.pathname.startsWith(`${prefix}/`) ? url.pathname.slice(prefix.length) : url.pathname;
    const hit: Hit = {
      actor: actorStore.getStore() ?? 'skrypt',
      at: Date.now(),
      method,
      path: pathLabel(path),
      status: 'sieć',
      retryAfter: null,
      body: '',
    };
    hits.push(hit);
    const response = await original(input, init);
    hit.status = response.status;
    hit.retryAfter = response.headers.get('retry-after');
    // Nieczytelna treść błędu nie może zgubić statusu: `ksefFetch` musi dostać odpowiedź (429 = pauza).
    if (!response.ok) hit.body = excerpt(await response.clone().text().catch(() => 'treść nieczytelna'));
    return response;
  };
}

function cacheHits(from: number): Hit[] {
  return hits.slice(from).filter((hit) => hit.actor === 'cache');
}

const isXades = (hit: Hit) => hit.method === 'POST' && hit.path === '/auth/xades-signature';
const isRefresh = (hit: Hit) => hit.method === 'POST' && hit.path === '/auth/token/refresh';
/** Każde żądanie pełnego logowania (wyzwanie, podpis, status, odbiór tokenów). */
const isLoginStep = (hit: Hit) =>
  ['/auth/challenge', '/auth/xades-signature', '/auth/token/redeem', '/auth/rev2/{ref}'].includes(hit.path);

function describeHits(list: Hit[]): string {
  if (list.length === 0) return 'bez żądań do KSeF';
  const parts: string[] = [];
  let last = '';
  let count = 0;
  const flush = () => {
    if (count > 0) parts.push(count > 1 ? `${last} x${count}` : last);
  };
  for (const hit of list) {
    const key = `${hit.method} ${hit.path} ${hit.status}`;
    if (key === last) {
      count += 1;
    } else {
      flush();
      last = key;
      count = 1;
    }
  }
  flush();
  return parts.join(', ');
}

function describeError(error: unknown): string {
  if (isKsefLocalPause(error) && error instanceof KsefApiError) {
    return `lokalna pauza L1a (bez żądania do KSeF), zostało ${seconds(error.retryAfterMs)}`;
  }
  if (error instanceof KsefApiError) {
    const codes = ksefErrorCodes(error.body);
    return [
      `HTTP ${error.status}`,
      codes.length > 0 ? `kody ${codes.join('/')}` : 'bez kodu',
      error.retryAfterMs !== null ? `Retry-After ${seconds(error.retryAfterMs)}` : '',
      `treść: ${excerpt(error.body)}`,
    ]
      .filter(Boolean)
      .join(', ');
  }
  return error instanceof Error ? `${error.name}: ${error.message.slice(0, 200)}` : String(error);
}

/** Wynik bezpośredniego odświeżenia z oceną `isRefreshRejected` (tak ocenia je cache). */
function describeRefresh(result: Attempt<KsefAuthSession>): string {
  if (result.value) return 'HTTP 200, przyjęty';
  return `${describeError(result.error)}; isRefreshRejected: ${isRefreshRejected(result.error) ? 'tak' : 'nie'}`;
}

function asLimit(value: unknown): LimitValues | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { perSecond, perMinute, perHour } = value as Record<string, unknown>;
  if (typeof perSecond !== 'number' || typeof perMinute !== 'number' || typeof perHour !== 'number') return undefined;
  return { perSecond, perMinute, perHour };
}

function formatLimit(limit: LimitValues | undefined): string {
  return limit ? `${limit.perSecond}/${limit.perMinute}/${limit.perHour}` : 'brak';
}

function formatAllLimits(limits: RateLimits): string {
  return Object.entries(limits)
    .map(([group, value]) => `${group} ${formatLimit(asLimit(value))}`)
    .join(', ');
}

function sameLimit(a: LimitValues | undefined, b: LimitValues | undefined): boolean {
  if (!a || !b) return false;
  return a.perSecond === b.perSecond && a.perMinute === b.perMinute && a.perHour === b.perHour;
}

/** Limity bieżącego kontekstu (grupa `other`). Poza kolejką firmy, więc bez bramki L1a. */
function readLimits(value: string): Promise<RateLimits> {
  return ksefFetch<RateLimits>('/rate-limits', { accessToken: value, env: ENV });
}

function fictionalNip(): string {
  const weights = [6, 5, 7, 2, 3, 4, 5, 6, 7];
  for (;;) {
    const digits = Array.from({ length: 9 }, (_, i) => randomInt(i === 0 ? 1 : 0, 10));
    const control = digits.reduce((sum, digit, i) => sum + digit * weights[i]!, 0) % 11;
    if (control !== 10) return `${digits.join('')}${control}`;
  }
}

/** Świeża firma na TEST: losowy fikcyjny NIP i certyfikat samopodpisany w pamięci (TEST je dopuszcza). */
function makeFirm(): { ok: true; auth: KsefAuth } | { ok: false; problem: string } {
  const nip = fictionalNip();
  const material = makeSelfSignedCertificate({ kind: 'rsa', nip, subject: 'seal' });
  const prepared = prepareKsefCredentials({
    certificate: Buffer.from(material.certPem),
    privateKey: Buffer.from(material.keyPem),
  });
  if (!prepared.ok) return { ok: false, problem: prepared.problem };
  return {
    ok: true,
    auth: {
      type: 'xades',
      nip,
      certificatePem: prepared.certificatePem,
      privateKeyPem: prepared.privateKeyPem,
    },
  };
}

/**
 * Prawdziwy JWT z jednym znakiem zmienionym w środku podpisu. Ostatni znak
 * base64url niesie bity dopełnienia, więc jego zmiana mogłaby dać ten sam podpis.
 */
function tamper(jwt: string): string {
  const parts = jwt.split('.');
  const target = parts.length === 3 ? 2 : parts.length - 1;
  const segment = parts[target] ?? '';
  const i = Math.floor(segment.length / 2);
  const swapped = segment[i] === 'A' ? 'B' : 'A';
  parts[target] = `${segment.slice(0, i)}${swapped}${segment.slice(i + 1)}`;
  return parts.join('.');
}

function lastHit(path: string): Hit | undefined {
  for (let i = hits.length - 1; i >= 0; i -= 1) {
    if (hits[i]!.path === path) return hits[i];
  }
  return undefined;
}

async function waitUntil(at: number, why: string): Promise<void> {
  const waitMs = at - Date.now();
  if (waitMs <= 0) return;
  console.log(`[${clock(Date.now())}] czekam ${seconds(waitMs)}, do ${clock(Date.now() + waitMs)}: ${why}`);
  await sleep(waitMs);
}

function pushRow(rows: Row[], row: Row): void {
  rows.push(row);
  console.log(`[${clock(Date.now())}] ${row.id}. ${row.title}: ${row.verdict}`);
  for (const fact of row.facts) console.log(`    - ${fact}`);
}

/** Pytanie do cache w imieniu firmy, z żądaniami cache wysłanymi w trakcie. */
async function askCache(auth: KsefAuth): Promise<{ result: Attempt<KsefAuthSession>; list: Hit[] }> {
  const mark = hits.length;
  const result = await attempt(() => asActor('cache', () => ksefSessionCache.getSession(auth, ENV)));
  return { result, list: cacheHits(mark) };
}

/** Czy świeży token dostępu działa: `GET /rate-limits` poza kolejką firmy. */
async function accessWorks(session: KsefAuthSession | undefined): Promise<string> {
  if (!session) return 'brak sesji';
  const check = await attempt(() => asActor('sonda', () => readLimits(session.accessToken)));
  return check.error ? describeError(check.error) : 'HTTP 200';
}

async function rawRefresh(session: KsefAuthSession): Promise<Probe> {
  const result = await attempt(() => asActor('sonda', () => refreshKsefSession(session, ENV)));
  if (result.value) return { status: 200, retryAfterMs: null, codes: [], at: result.at };
  if (isKsefLocalPause(result.error)) return { status: 'lokalna', retryAfterMs: null, codes: [], at: result.at };
  if (result.error instanceof KsefApiError) {
    return {
      status: result.error.status,
      retryAfterMs: result.error.retryAfterMs,
      codes: ksefErrorCodes(result.error.body),
      at: result.at,
    };
  }
  return { status: 'sieć', retryAfterMs: null, codes: [], at: result.at };
}

function summarizeProbes(probes: Probe[]): string {
  const byStatus = new Map<string, number>();
  for (const probe of probes) {
    const key = typeof probe.status === 'number' ? `HTTP ${probe.status}` : probe.status;
    byStatus.set(key, (byStatus.get(key) ?? 0) + 1);
  }
  const retry = probes.map((probe) => probe.retryAfterMs).filter((ms): ms is number => ms !== null);
  const range = retry.length > 0 ? `, Retry-After ${seconds(Math.min(...retry))} do ${seconds(Math.max(...retry))}` : '';
  return `${[...byStatus.entries()].map(([status, count]) => `${status} x${count}`).join(', ')}${range}`;
}

// --- Kroki -----------------------------------------------------------------

/** Krok 1: cztery świeże firmy, każda jedno pełne logowanie i zero odświeżeń. */
async function coldStart(rows: Row[]): Promise<Firm[] | null> {
  const facts: string[] = [];
  const firms: Firm[] = [];
  let ok = true;
  for (const name of ['A', 'B', 'C', 'D']) {
    const made = makeFirm();
    if (!made.ok) {
      facts.push(`firma ${name}: certyfikat odrzucony lokalnie (${made.problem})`);
      ok = false;
      break;
    }
    const firm = { name, auth: made.auth };
    const { result, list } = await askCache(made.auth);
    const xades = list.filter(isXades).length;
    const refreshes = list.filter(isRefresh).length;
    facts.push(
      `firma ${name} (NIP ${made.auth.nip}): ${result.value ? `XAdES ${xades}, odświeżeń ${refreshes}` : describeError(result.error)}; ${describeHits(list)}`,
    );
    if (!result.value) {
      ok = false;
      break;
    }
    if (xades !== 1 || refreshes !== 0) ok = false;
    firms.push({ ...firm, session: result.value, loggedInAt: result.at });
  }
  const first = firms[0];
  if (first) {
    const accessLifeMs = first.session.accessTokenExpiresAt - first.loggedInAt;
    const refreshLifeMs = first.session.refreshTokenExpiresAt - first.loggedInAt;
    facts.push(`firma A: token dostępu ważny ${minutes(accessLifeMs)}, refresh token ${hours(refreshLifeMs)} od końca logowania`);
    if (accessLifeMs < REFRESH_BUFFER_MS + 60_000) {
      facts.push('token dostępu żyje krócej niż bufor 5 min z zapasem: plan kroków 5 i 7 nie ma sensu');
      ok = false;
    }
  }
  pushRow(rows, { id: '1', title: 'Zimny start: pełne logowanie XAdES, bez odświeżenia', verdict: ok ? 'OK' : 'BŁĄD', facts });
  return ok && firms.length === 4 ? firms : null;
}

/** Krok 2: ciepła sesja wraca z pamięci, bez żądania. */
async function warmCache(a: Firm, rows: Row[]): Promise<void> {
  const mark = hits.length;
  const result = await attempt(() => asActor('cache', () => ksefSessionCache.getSession(a.auth, ENV)));
  const list = hits.slice(mark);
  const same = result.value !== undefined && result.value.accessToken === a.session.accessToken;
  pushRow(rows, {
    id: '2',
    title: 'Ciepła sesja z pamięci',
    verdict: same && list.length === 0 ? 'OK' : 'BŁĄD',
    facts: [`getSession A od razu po logowaniu: ${result.value ? (same ? 'ta sama sesja' : 'inna sesja') : describeError(result.error)}, ${describeHits(list)}`],
  });
}

/** Krok 3: odświeżenie złym refresh tokenem (wprost, poza cache i poza kolejką firmy). */
async function badRefreshTokens(a: Firm, rows: Row[]): Promise<void> {
  const facts: string[] = [];
  // Losowy napis w biegu, nie stała w kodzie: to nie JWT, więc MF nie ma czego sprawdzać.
  const notJwt = randomUUID();
  const garbage = await attempt(() =>
    asActor('sonda', () => refreshKsefSession({ ...a.session, refreshToken: notJwt }, ENV)),
  );
  facts.push(`losowy napis zamiast tokenu: ${describeRefresh(garbage)}`);
  const forged = await attempt(() =>
    asActor('sonda', () => refreshKsefSession({ ...a.session, refreshToken: tamper(a.session.refreshToken) }, ENV)),
  );
  facts.push(`prawdziwy refresh token z podrobionym podpisem: ${describeRefresh(forged)}`);
  const swapped = await attempt(() =>
    asActor('sonda', () => refreshKsefSession({ ...a.session, refreshToken: a.session.accessToken }, ENV)),
  );
  facts.push(`token dostępu zamiast refresh tokenu (tylko fakt): ${describeRefresh(swapped)}`);
  const ok = isRefreshRejected(garbage.error) && isRefreshRejected(forged.error);
  pushRow(rows, { id: '3', title: 'Zły refresh token: odpowiedź MF i isRefreshRejected', verdict: ok ? 'OK' : 'BŁĄD', facts });
}

/** Krok 4: unieważnienie sesji D (`DELETE /auth/sessions/current`) i odświeżenie jej refresh tokenem. */
async function revokeSession(d: Firm, rows: Row[]): Promise<boolean> {
  const facts: string[] = [];
  const revoked = await attempt(() =>
    asActor('sonda', () => ksefFetch('/auth/sessions/current', { method: 'DELETE', accessToken: d.session.accessToken, env: ENV })),
  );
  const deleteHit = lastHit('/auth/sessions/current');
  facts.push(
    `DELETE /auth/sessions/current tokenem dostępu D: ${revoked.error ? describeError(revoked.error) : `HTTP ${deleteHit?.status ?? '?'}`}, o ${clock(revoked.at)}`,
  );
  await sleep(OTHER_GAP_MS);
  facts.push(`token dostępu D po unieważnieniu (GET /rate-limits): ${await accessWorks(d.session)}`);
  const refreshed = await attempt(() => asActor('sonda', () => refreshKsefSession(d.session, ENV)));
  facts.push(`odświeżenie refresh tokenem unieważnionej sesji (wprost): ${describeRefresh(refreshed)}`);
  const ok = revoked.error === undefined && isRefreshRejected(refreshed.error);
  pushRow(rows, { id: '4', title: 'Sesja unieważniona: odpowiedź MF na refresh token', verdict: ok ? 'OK' : 'BŁĄD', facts });
  // Krok 6 ma sens tylko wtedy, gdy ten refresh token naprawdę jest odrzucany.
  return ok;
}

/** Krok 5: token A wchodzi w bufor 5 min; cache odświeża refresh tokenem, bez XAdES. */
async function bufferRefresh(a: Firm, rows: Row[]): Promise<void> {
  await waitUntil(a.session.accessTokenExpiresAt - REFRESH_BUFFER_MS + MARGIN_MS, 'krok 5, token A w buforze 5 min');
  const { result, list } = await askCache(a.auth);
  const refreshes = list.filter(isRefresh);
  const xades = list.filter(isXades).length;
  const renewed = result.value !== undefined && result.value.accessToken !== a.session.accessToken;
  const works = await accessWorks(result.value);
  const facts = [
    `getSession A po ${minutes(result.at - a.loggedInAt)} od logowania: ${result.value ? 'sesja' : describeError(result.error)}; ${describeHits(list)}`,
    `XAdES ${xades}, odświeżeń ${refreshes.length}, nowy token dostępu: ${renewed ? 'tak' : 'nie'}${result.value ? `, ważny ${minutes(result.value.accessTokenExpiresAt - result.at)}` : ''}, działa (GET /rate-limits): ${works}`,
  ];
  const ok = renewed && refreshes.length === 1 && refreshes[0]!.status === 200 && xades === 0 && works === 'HTTP 200';
  pushRow(rows, { id: '5', title: 'Token w buforze 5 min: odświeżenie, bez XAdES', verdict: ok ? 'OK' : 'BŁĄD', facts });
}

/** Krok 6: token D (sesja unieważniona w kroku 4) w buforze; cache dostaje odmowę i loguje się raz. */
async function rejectedInCache(d: Firm, revokedRejected: boolean, rows: Row[]): Promise<void> {
  await waitUntil(d.session.accessTokenExpiresAt - REFRESH_BUFFER_MS + MARGIN_MS, 'krok 6, token D w buforze 5 min');
  const { result, list } = await askCache(d.auth);
  const refreshes = list.filter(isRefresh);
  const xades = list.filter(isXades).length;
  const status = refreshes[0]?.status;
  const rejected = typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
  const works = await accessWorks(result.value);
  const facts = [
    `getSession D: ${result.value ? 'sesja' : describeError(result.error)}; ${describeHits(list)}`,
    `odświeżenie w cache: ${refreshes.length === 0 ? 'brak' : `HTTP ${status}${refreshes[0]!.body ? `, treść: ${refreshes[0]!.body}` : ''}`}; pełnych logowań XAdES: ${xades}; nowa sesja działa (GET /rate-limits): ${works}`,
  ];
  let verdict: Verdict = rejected && refreshes.length === 1 && xades === 1 && works === 'HTTP 200' ? 'OK' : 'BŁĄD';
  if (!revokedRejected) {
    facts.push('w kroku 4 refresh token po unieważnieniu nie został odrzucony (albo unieważnienie nie przeszło), więc ten krok niczego nie dowodzi');
    verdict = 'BEZ WYNIKU';
  }
  pushRow(rows, { id: '6', title: 'Odrzucony refresh token w cache: jedno pełne logowanie', verdict, facts });
}

/** Krok 7: token B po wygaśnięciu (firma zimna); cache odświeża, bez XAdES. */
async function expiredRefresh(b: Firm, rows: Row[]): Promise<void> {
  await waitUntil(b.session.accessTokenExpiresAt + MARGIN_MS, 'krok 7, token B wygasł');
  const facts = [`wygasły token dostępu B (GET /rate-limits, tylko fakt): ${await accessWorks(b.session)}`];
  const { result, list } = await askCache(b.auth);
  const refreshes = list.filter(isRefresh);
  const xades = list.filter(isXades).length;
  const works = await accessWorks(result.value);
  facts.push(
    `getSession B ${seconds(result.at - b.session.accessTokenExpiresAt)} po wygaśnięciu: ${result.value ? 'sesja' : describeError(result.error)}; ${describeHits(list)}`,
    `XAdES ${xades}, odświeżeń ${refreshes.length}, nowy token działa (GET /rate-limits): ${works}`,
  );
  const ok = result.value !== undefined && refreshes.length === 1 && refreshes[0]!.status === 200 && xades === 0 && works === 'HTTP 200';
  pushRow(rows, { id: '7', title: 'Token po wygaśnięciu: odświeżenie, bez XAdES', verdict: ok ? 'OK' : 'BŁĄD', facts });
}

/**
 * Seria `size` odświeżeń naraz, poza cache i poza kolejką firmy (bez pauzy
 * L1a). Po pierwszym 429 od razu pyta cache (`onFirst429`), póki blokada trwa.
 */
async function burst(
  session: KsefAuthSession,
  size: number,
  onFirst429: () => Promise<Attempt<KsefAuthSession>>,
): Promise<{ probes: Probe[]; cacheCall: Promise<Attempt<KsefAuthSession>> | null }> {
  const holder: { call: Promise<Attempt<KsefAuthSession>> | null } = { call: null };
  const probes = await Promise.all(
    Array.from({ length: size }, async () => {
      const probe = await rawRefresh(session);
      if (probe.status === 429 && holder.call === null) holder.call = onFirst429();
      return probe;
    }),
  );
  return { probes, cacheCall: holder.call };
}

/** Kroki 8a-8f. Zwraca wynik; fakty dopisuje do `facts`. */
async function runRateLimit(c: Firm, state: LimitState, facts: string[]): Promise<Verdict> {
  // a) Token do zapytań administracyjnych: odświeżenie poza cache, surowa odpowiedź (jakie pola zwraca MF).
  const raw = await asActor('sonda', () =>
    ksefFetch<unknown>('/auth/token/refresh', { method: 'POST', accessToken: c.session.refreshToken, env: ENV }),
  );
  const fields = raw && typeof raw === 'object' ? Object.keys(raw) : [];
  facts.push(`odpowiedź POST /auth/token/refresh ma pola: ${fields.join(', ') || 'brak'}`);
  const access = (raw as { accessToken?: { token?: unknown } } | null)?.accessToken?.token;
  if (typeof access !== 'string') {
    facts.push('odpowiedź bez accessToken.token');
    return 'BŁĄD';
  }
  state.access = access;

  // b) Limity domyślne firmy C, wszystkie grupy (także te, których POST nie przyjmuje).
  const defaults = await asActor('sonda', () => readLimits(access));
  facts.push(`limity domyślne TEST (s/min/h): ${formatAllLimits(defaults)}`);
  const lowered: Record<string, LimitValues> = {};
  for (const group of SETTABLE_LIMIT_GROUPS) {
    const limit = asLimit(defaults[group]);
    if (!limit) {
      facts.push(`GET /rate-limits bez grupy ${group}`);
      return 'BŁĄD';
    }
    lowered[group] = { perSecond: 1, perMinute: 5, perHour: limit.perHour };
  }
  state.defaults = defaults;

  // c) 13 grup na 1/s i 5/min (tylko TEST, kontekst firmy C): czy któraś obejmuje odświeżenie.
  console.log(`[${clock(Date.now())}] zmieniam limity jednorazowej firmy C (NIP ${c.auth.nip}); przywrócenie na końcu kroku 8`);
  state.changed = true;
  await sleep(OTHER_GAP_MS);
  await asActor('sonda', () =>
    ksefFetch('/testdata/rate-limits', { method: 'POST', accessToken: access, env: ENV, body: { rateLimits: lowered } }),
  );
  await sleep(OTHER_GAP_MS);
  const applied = await asActor('sonda', () => readLimits(access));
  const notApplied = SETTABLE_LIMIT_GROUPS.filter((group) => !sameLimit(asLimit(applied[group]), lowered[group]));
  facts.push(
    notApplied.length === 0
      ? 'po POST /testdata/rate-limits 13 grup ma 1/s i 5/min'
      : `po POST /testdata/rate-limits bez zmiany: ${notApplied.join(', ')}`,
  );
  if (notApplied.length > 0) return 'BŁĄD';

  const callCache = () => attempt(() => asActor('cache', () => ksefSessionCache.getSession(c.auth, ENV)));
  const mark = hits.length;
  const pair = await Promise.all([rawRefresh(c.session), rawRefresh(c.session)]);
  facts.push(`dwa odświeżenia naraz poza cache przy 13 grupach 1/s: ${summarizeProbes(pair)}`);
  let source: string;
  let cacheCall: Promise<Attempt<KsefAuthSession>> | null;
  if (pair.some((probe) => probe.status === 429)) {
    source = 'limity z /testdata/rate-limits';
    cacheCall = callCache();
  } else {
    // d) Seria odświeżeń naraz (MF: 60/s). Cache pyta po pierwszym 429, w trakcie blokady.
    const startedAt = Date.now();
    const out = await burst(c.session, BURST_SIZE, callCache);
    const first429 = hits.slice(mark).find((hit) => isRefresh(hit) && hit.status === 429);
    facts.push(
      `seria ${BURST_SIZE} odświeżeń naraz poza cache: ${summarizeProbes(out.probes)}, w ${seconds(Date.now() - startedAt)}${first429 ? `; treść 429: ${first429.body}` : ''}`,
    );
    source = `seria ${BURST_SIZE} odświeżeń`;
    cacheCall = out.cacheCall;
  }
  if (cacheCall === null) {
    facts.push('429 na odświeżeniu nie dał się wymusić (ani limitami z /testdata/rate-limits, ani serią), więc ścieżki 429 w cache na TEST nie sprawdzono');
    return 'BEZ WYNIKU';
  }

  // e) Pytanie cache w blokadzie: prawdziwy 429 od MF idzie wyżej, bez pełnego logowania.
  const first = await cacheCall;
  const firstHits = cacheHits(mark);
  facts.push(`getSession C w blokadzie (${source}): ${first.value ? 'sesja, bez 429' : describeError(first.error)}; ${describeHits(firstHits)}`);
  if (first.value) {
    facts.push('cache dostał sesję, zanim MF zablokował jego odświeżenie: ścieżki 429 w cache nie sprawdzono');
    return firstHits.some(isLoginStep) ? 'BŁĄD' : 'BEZ WYNIKU';
  }
  const real429 = first.error instanceof KsefApiError && first.error.status === 429 && !isKsefLocalPause(first.error);
  const retryAfterMs = first.error instanceof KsefApiError ? first.error.retryAfterMs : null;
  let ok = real429 && firstHits.filter(isRefresh).length === 1 && !firstHits.some(isLoginStep);

  // Sesja zostaje: od razu drugie pytanie kończy się lokalną pauzą L1a, bez żądania do KSeF.
  const mark2 = hits.length;
  const second = await attempt(() => asActor('cache', () => ksefSessionCache.getSession(c.auth, ENV)));
  const secondHits = hits.slice(mark2);
  const pausedUntil = await ksefPausedUntil(ENV, c.auth.nip);
  facts.push(
    `od razu drugie getSession: ${second.value ? 'sesja' : describeError(second.error)}, ${describeHits(secondHits)}, pauza firmy do ${clock(pausedUntil)} (Retry-After od MF: ${seconds(retryAfterMs)})`,
  );
  ok = ok && isKsefLocalPause(second.error) && secondHits.length === 0;

  // f) Po pauzie: odświeżenie bez XAdES. MF może przedłużyć blokadę, więc najwyżej kilka pytań.
  state.blockEnd = Math.max(pausedUntil ?? 0, first.at + (retryAfterMs ?? KSEF_PAUSE_DEFAULT_MS));
  const deadline = Date.now() + MAX_PAUSE_WAIT_MS;
  const mark3 = hits.length;
  let recovered: Attempt<KsefAuthSession> | null = null;
  for (let tries = 1; tries <= MAX_AFTER_PAUSE_TRIES; tries += 1) {
    const until = Math.max(state.blockEnd, (await ksefPausedUntil(ENV, c.auth.nip)) ?? 0);
    if (until + MARGIN_MS > deadline) {
      facts.push(`blokada do ${clock(until)}, dłużej niż ${MAX_PAUSE_WAIT_MS / 60_000} min: koniec czekania`);
      break;
    }
    await sleep(until + MARGIN_MS - Date.now());
    const next = await attempt(() => asActor('cache', () => ksefSessionCache.getSession(c.auth, ENV)));
    if (next.value) {
      recovered = next;
      state.access = next.value.accessToken;
      break;
    }
    facts.push(`getSession po pauzie, pytanie ${tries}: ${describeError(next.error)}`);
    if (next.error instanceof KsefApiError && next.error.status === 429 && !isKsefLocalPause(next.error)) {
      state.blockEnd = Math.max(state.blockEnd, next.at + (next.error.retryAfterMs ?? KSEF_PAUSE_DEFAULT_MS));
    } else if (!isKsefLocalPause(next.error)) {
      break;
    }
  }
  const afterHits = cacheHits(mark3);
  facts.push(`po pauzie: ${recovered ? `sesja po ${seconds(recovered.at - first.at)} od 429` : 'bez sesji'}; ${describeHits(afterHits)}`);
  const all = cacheHits(mark);
  facts.push(`razem przez cache w kroku 8: odświeżeń ${all.filter(isRefresh).length}, pełnych logowań XAdES ${all.filter(isXades).length}`);
  ok = ok && recovered !== null && !all.some(isLoginStep);
  return ok ? 'OK' : 'BŁĄD';
}

/**
 * Koniec kroku 8: czeka na koniec blokady MF firmy C (najwyżej
 * `MAX_PAUSE_WAIT_MS`), przywraca domyślne limity i sprawdza je. Dłuższa
 * blokada: bez `DELETE` (żądanie w blokadzie mogłoby ją wydłużyć), zmienione
 * limity zostają wtedy na jednorazowym fikcyjnym NIP.
 */
async function restoreLimits(c: Firm, state: LimitState, facts: string[]): Promise<boolean> {
  const until = Math.max(state.blockEnd, (await ksefPausedUntil(ENV, c.auth.nip)) ?? 0);
  const waitMs = until > 0 ? until + MARGIN_MS - Date.now() : 0;
  if (waitMs > MAX_PAUSE_WAIT_MS) {
    facts.push(`blokada do ${clock(until)}: bez DELETE /testdata/rate-limits (zmienione limity zostają na jednorazowym NIP ${c.auth.nip})`);
    return false;
  }
  await sleep(waitMs);
  let deleted = false;
  try {
    let value = state.access;
    if (value === null) value = (await asActor('sonda', () => refreshKsefSession(c.session, ENV))).accessToken;
    const remove = (current: string) =>
      asActor('sonda', () => ksefFetch('/testdata/rate-limits', { method: 'DELETE', accessToken: current, env: ENV }));
    for (let tries = 1; ; tries += 1) {
      try {
        await remove(value);
        break;
      } catch (error) {
        if (!(error instanceof KsefApiError) || tries >= MAX_AFTER_PAUSE_TRIES) throw error;
        if (error.status === 401) {
          // Token z kroku 8a mógł wygasnąć przy długiej blokadzie: odświeżenie poza cache.
          value = (await asActor('sonda', () => refreshKsefSession(c.session, ENV))).accessToken;
        } else if (error.status === 429) {
          const wait = (error.retryAfterMs ?? KSEF_PAUSE_DEFAULT_MS) + MARGIN_MS;
          if (wait > MAX_PAUSE_WAIT_MS) throw error;
          facts.push(`DELETE /testdata/rate-limits dostał 429, czekam ${seconds(wait)} i ponawiam`);
          await sleep(wait);
        } else {
          throw error;
        }
      }
    }
    deleted = true;
    await sleep(OTHER_GAP_MS);
    const current = value;
    const restored = await asActor('sonda', () => readLimits(current));
    const differs = SETTABLE_LIMIT_GROUPS.filter((group) => !sameLimit(asLimit(restored[group]), asLimit(state.defaults?.[group])));
    facts.push(
      differs.length === 0
        ? 'po DELETE /testdata/rate-limits limity domyślne'
        : `po DELETE /testdata/rate-limits inne niż domyślne: ${differs.map((group) => `${group} ${formatLimit(asLimit(restored[group]))}`).join(', ')}`,
    );
    return differs.length === 0;
  } catch (error) {
    facts.push(
      `${deleted ? 'DELETE /testdata/rate-limits przeszedł, ale limitów nie udało się odczytać' : 'przywrócenie limitów nieudane'}: ${describeError(error)}`,
    );
    return false;
  }
}

/** Krok 8: 429 na odświeżeniu firmy C; na końcu zawsze próba przywrócenia limitów. */
async function rateLimitStep(c: Firm, rows: Row[]): Promise<void> {
  const facts: string[] = [];
  const state: LimitState = { defaults: null, changed: false, blockEnd: 0, access: null };
  let verdict: Verdict;
  try {
    verdict = await runRateLimit(c, state, facts);
  } catch (error) {
    facts.push(`przerwany: ${describeError(error)}`);
    verdict = 'BŁĄD';
  }
  if (state.changed && !(await restoreLimits(c, state, facts)) && verdict === 'OK') verdict = 'BŁĄD';
  pushRow(rows, { id: '8', title: '429 na odświeżeniu: błąd idzie wyżej, sesja zostaje, bez XAdES', verdict, facts });
}

/** Krok w osobnym bloku: wyjątek kończy się wierszem BŁĄD, a bieg idzie dalej. */
async function guarded(rows: Row[], id: string, title: string, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    pushRow(rows, { id, title, verdict: 'BŁĄD', facts: [`przerwany: ${describeError(error)}`] });
  }
}

function requestLog(): string[] {
  const lines: string[] = [];
  let last = '';
  let count = 0;
  let line = '';
  const flush = () => {
    if (count > 0) lines.push(count > 1 ? `${line} (x${count})` : line);
  };
  for (const hit of hits) {
    const request = `${hit.actor} ${hit.method} ${hit.path} ${hit.status}`;
    const retry = hit.retryAfter !== null ? `Retry-After ${hit.retryAfter}` : '';
    // `Retry-After` w kluczu: rosnąca blokada nie chowa się w jednym wierszu „(xN)”.
    const key = `${request} ${retry}`;
    if (key === last) {
      count += 1;
      continue;
    }
    flush();
    last = key;
    count = 1;
    line = [
      new Date(hit.at).toISOString().slice(11, 23),
      request,
      retry,
      hit.body ? `treść: ${hit.body}` : '',
    ]
      .filter(Boolean)
      .join(' ');
  }
  flush();
  return lines;
}

function finish(runId: string, rows: Row[]): number {
  const cache = hits.filter((hit) => hit.actor === 'cache');
  const report = [
    `## KSeF TEST: odświeżanie sesji w SessionCache (próba 14), przebieg ${runId}`,
    '',
    '| Krok | Wynik | Co odpowiedział KSeF |',
    '|---|---|---|',
    ...rows.map((row) => `| ${row.id}. ${row.title} | ${row.verdict} | ${row.facts.join('; ').replace(/\s+/g, ' ').replaceAll('|', '/')} |`),
    '',
    `Żądań do KSeF: ${hits.length}. Przez cache: pełnych logowań XAdES ${cache.filter(isXades).length}, odświeżeń ${cache.filter(isRefresh).length}. Wprost ze skryptu: odświeżeń ${hits.filter((hit) => hit.actor === 'sonda' && isRefresh(hit)).length}.`,
    '',
    '### Dziennik żądań (czas UTC, kto, metoda, ścieżka, status)',
    '',
    '```',
    ...requestLog(),
    '```',
    '',
  ].join('\n');
  console.log(`\n${report}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  return rows.length === 8 && rows.every((row) => row.verdict === 'OK') ? 0 : 1;
}

async function main(): Promise<number> {
  if (process.env.KSEF_ENV === 'production') {
    console.error('Odmowa: ten skrypt działa wyłącznie na KSeF TEST.');
    return 2;
  }
  if (process.env.E2E_MOCK_KSEF === '1') {
    console.error('Odmowa: E2E_MOCK_KSEF=1 podmienia odpowiedzi KSeF na atrapy, a próba potrzebuje prawdziwych.');
    return 2;
  }
  if (process.env.UPSTASH_REDIS_REST_URL) {
    console.error('Odmowa: ustawione UPSTASH_REDIS_REST_URL, a pauza L1a trafiłaby do tego Redisa. Uruchom bez tej zmiennej.');
    return 2;
  }
  const base = getKsefBaseUrl(ENV);
  if (new URL(base).hostname !== KSEF_TEST_HOST) {
    console.error(`Odmowa: ${base} to nie KSeF TEST (${KSEF_TEST_HOST}).`);
    return 2;
  }
  installRequestLog();

  const runId = randomUUID().slice(0, 8).toUpperCase();
  console.log(`KSeF: ${base}, przebieg ${runId}, start ${clock(Date.now())}`);
  console.log('Pauza L1a: tylko pamięć procesu (skrypt odmawia startu z Redisem)');

  const rows: Row[] = [];
  const firms = await coldStart(rows);
  if (!firms) return finish(runId, rows);
  const [a, b, c, d] = firms as [Firm, Firm, Firm, Firm];
  const startedAt = Date.now();
  console.log(
    `Plan: krok 5 za ${seconds(a.session.accessTokenExpiresAt - REFRESH_BUFFER_MS - startedAt)}, krok 7 za ${seconds(b.session.accessTokenExpiresAt - startedAt)}, potem krok 8 (do ok. ${MAX_PAUSE_WAIT_MS / 30_000} min)`,
  );

  await guarded(rows, '2', 'Ciepła sesja z pamięci', () => warmCache(a, rows));
  await guarded(rows, '3', 'Zły refresh token: odpowiedź MF i isRefreshRejected', () => badRefreshTokens(a, rows));
  let revokedRejected = false;
  await guarded(rows, '4', 'Sesja unieważniona: odpowiedź MF na refresh token', async () => {
    revokedRejected = await revokeSession(d, rows);
  });
  await guarded(rows, '5', 'Token w buforze 5 min: odświeżenie, bez XAdES', () => bufferRefresh(a, rows));
  await guarded(rows, '6', 'Odrzucony refresh token w cache: jedno pełne logowanie', () => rejectedInCache(d, revokedRejected, rows));
  await guarded(rows, '7', 'Token po wygaśnięciu: odświeżenie, bez XAdES', () => expiredRefresh(b, rows));
  await guarded(rows, '8', '429 na odświeżeniu: błąd idzie wyżej, sesja zostaje, bez XAdES', () => rateLimitStep(c, rows));

  return finish(runId, rows);
}

/** Wyjście dopiero po opróżnieniu stdout, żeby raport nie urwał się w potoku. */
function exitAfterFlush(code: number): void {
  process.stdout.write('', () => process.exit(code));
}

main()
  .then(exitAfterFlush)
  .catch((error: unknown) => {
    console.error(error);
    exitAfterFlush(1);
  });
