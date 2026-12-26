import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import {
  AUTH_BUSY_MESSAGE,
  isAuthRateLimited,
  isAuthServiceFailure,
  isAuthServiceUnavailable,
  logAuthServiceFailure,
} from '@/lib/auth/gotrue-errors';
import { getPanelMfaState } from '@/lib/auth/panel-mfa';
import { PASSKEY_SESSION_COOKIE } from '@/lib/auth/passkey/session-marker';
import { safeRedirectPath } from '@/lib/auth/safe-redirect';
import { getVerifiedMfaState } from '@/lib/auth/verified-mfa';
import { celPoLogowaniu, dostepDoBiura } from '@/lib/biuro/dostep';
import { czyWPaneluBiura, NAGLOWEK_SCIEZKI, PANEL_BIURA } from '@/lib/biuro/nawigacja';
import { isMaintenanceMode, MAINTENANCE_PATH } from '@/lib/feature-flags/maintenance';
import { BUYER_PAGE_HEADERS, isBuyerInvoicePath } from '@/lib/invoice-share/policy';
import { isTelemetryTunnelPath } from '@/lib/telemetry-tunnel';

import { ACTIVE_ORG_COOKIE, ACTIVE_ORG_HEADER, isUuid, WYBOR_FIRMY } from './active-org';
import { createAuthUserFetch } from './auth-user-fetch';
import {
  createSupabaseDeadline,
  createSupabaseFetch,
  PROXY_GATE_TIMEOUT_MS,
  TIMED_OUT,
  type SupabaseDeadline,
} from './fetch-timeout';
import { withRefreshRateLimit } from './refresh-rate-limit';
import { ciasteczkoFirmy, wybierzFirme } from './wybor-firmy';

/**
 * Ścieżki marketingowe — dostęp bez logowania (spec 19.1.3).
 * Dopasowanie: dokładnie `p` albo prefiks `p/`.
 */
export const MARKETING_PATHS = [
  '/',
  '/pricing',
  '/blog',
  '/vs',
  '/kalkulator-oszczednosci',
  '/kontakt',
  '/legal',
  '/pomoc',
  '/mobile',
  '/about',
] as const;

const AUTH_PUBLIC_PREFIXES = [
  '/login',
  '/register',
  '/forgot-password',
  '/reset-password',
  '/auth',
  '/onboarding',
  '/invite',
  '/accountant',
  // Od sesji 31 planu skalowania `/share-target` jest poza matcherem proxy
  // (`proxy.ts`) i sam sprawdza sesję. Wpis zostaje jako zabezpieczenie:
  // gdyby trasa wróciła pod proxy, POST bez sesji nie może skończyć się
  // przekierowaniem, które gubi ciało.
  '/share-target',
  '/gdpr',
] as const;

const PUBLIC_API_PREFIXES = [
  '/api/health',
  '/api/status',
  '/api/portal',
  '/api/email',
  // Logowanie biometrią jest przed sesją. Dodawanie i usuwanie urządzeń
  // (`/api/auth/passkey`, `/register`, `/[id]`) zostaje za bramką.
  '/api/auth/passkey/login',
  // Dev-only diagnostyka (route sam zwraca 404 na production)
  '/api/dev',
] as const;

// Stripe authenticates this one endpoint with its raw-body signature.
// Billing APIs and any nested paths must still require a user session.
const PUBLIC_API_EXACT = ['/api/stripe/webhook'] as const;

/**
 * Ścieżki obsługiwane BEZ klienta Supabase: proxy nie czyta sesji, nie
 * odświeża ciasteczek i nie woła GoTrue (przy kluczu HS256 każde sprawdzenie
 * sesji to wywołanie sieciowe). Tylko trasy, które nie zależą od tego, kto
 * pyta, i nie zwracają danych firmy. Odpowiedź nie niesie `Set-Cookie`, więc
 * trasa może ją oznaczyć jako cache'owalną. Wszystkie są publiczne
 * (`isPublicPath`).
 * `exact` — tylko `path`; `prefix` — `path` albo `path/…`. Trasy API dawaj
 * jako `exact`: sąsiednie trasy (`/api/ksef/...`) zostają za bramką.
 */
const NO_SESSION_PATHS: readonly { path: string; match: 'exact' | 'prefix' }[] = [
  // baner KSeF w każdej karcie panelu (plan skalowania, sesja 1)
  { path: '/api/ksef/health', match: 'exact' },
  // stan wdrożenia dla workflowu `obrazy.yml`; trasa sama sprawdza token
  // (plan usprawnień 3.1)
  { path: '/api/ops/deploy-state', match: 'exact' },
  // Adres kalendarza klienta (krok 7.3): iCal pod niezgadywalnym tokenem
  // w ścieżce, więc `prefix`. Odpowiedź zależy od tokenu, nie od sesji; trasa
  // sama ustawia `Cache-Control: private` i nie dostaje ciasteczek z proxy.
  { path: '/api/kalendarz', match: 'prefix' },
  // Pliki techniczne (plan skalowania, sesja 2). Przeglądarka sprawdza `/sw.js`
  // przy pełnych nawigacjach w zasięgu workera i pobiera manifest, a roboty
  // wyszukiwarek pobierają `robots.txt` i `sitemap.xml`. Żaden nie zależy od
  // tego, kto pyta. `robots.txt` i `sitemap.xml` muszą zostać publiczne:
  // do 1.10.2026 kończyły się przekierowaniem na /login.
  { path: '/sw.js', match: 'exact' },
  { path: '/manifest.webmanifest', match: 'exact' },
  { path: '/robots.txt', match: 'exact' },
  { path: '/sitemap.xml', match: 'exact' },
  // Podgląd linku: obrazek statyczny, ten sam dla każdego. Do 1.10.2026
  // kończył się przekierowaniem na /login.
  { path: '/opengraph-image', match: 'exact' },
  // Tu kieruje bramka przerwy technicznej, więc musi być osiągalna. Strona jest
  // statyczna i nie czyta sesji, a powrót do panelu znów przechodzi bramkę.
  { path: MAINTENANCE_PATH, match: 'exact' },
];

/**
 * Publiczne API (plan kompletnej aplikacji, krok 7.1): `/api/v1/…` każda
 * trasa uwierzytelnia sama, kluczem API z nagłówka `Authorization: Bearer`
 * (`lib/api/v1/auth.ts`), a `/api/docs` to statyczna dokumentacja. Proxy nie
 * tworzy dla nich klienta Supabase: sesja z ciasteczek nie otwiera w API
 * niczego i nie jest tu odświeżana. Łącze MCP (krok 7.2, `/api/mcp`) działa
 * na tych samych kluczach. Tylko te prefiksy (dokładnie albo z `/`);
 * `/api/v10`, `/api/v1x` i `/api/docsy` zostają za bramką sesji.
 */
const API_KEY_PREFIXES = ['/api/v1', '/api/docs', '/api/mcp'] as const;

export function isPublicApiPath(pathname: string): boolean {
  return API_KEY_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/**
 * API aplikacji na telefon (plan aplikacji mobilnej 4.3, M6): każda trasa
 * `/api/mobile/…` uwierzytelnia sama, tokenem sesji Supabase z nagłówka
 * `Authorization: Bearer` (`lib/api/mobile/auth.ts`: token, 2FA, firma,
 * limity, przerwa techniczna). Jak przy `/api/v1` proxy nie buduje tu klienta
 * z ciasteczek: sesja przeglądarki nic w tym API nie otwiera, więc nie ma tu
 * CSRF, a proxy nie odpowiada 401, zanim trasa sprawdzi token telefonu.
 * Tylko ten prefiks (dokładnie albo z `/`); `/api/mobilex` zostaje za bramką.
 */
const MOBILE_API_PREFIX = '/api/mobile';

export function isMobileApiPath(pathname: string): boolean {
  return pathname === MOBILE_API_PREFIX || pathname.startsWith(`${MOBILE_API_PREFIX}/`);
}

export function isNoSessionPath(pathname: string): boolean {
  // Tunele PostHog i Sentry mają własny mechanizm (`lib/telemetry-tunnel.ts`,
  // wołany w `proxy.ts` przed `updateSession`: zdejmuje też ciasteczka).
  // Delegacja zamiast drugiego wpisu — jedna lista, żeby obie ścieżki nie
  // rozjechały się przy następnej zmianie przepisań w `next.config.ts`.
  if (isTelemetryTunnelPath(pathname)) return true;
  // Publiczne API ma własne uwierzytelnienie kluczem (`isPublicApiPath`).
  if (isPublicApiPath(pathname)) return true;
  // API aplikacji na telefon: token sesji w nagłówku (`isMobileApiPath`).
  if (isMobileApiPath(pathname)) return true;
  return NO_SESSION_PATHS.some(({ path, match }) =>
    pathname === path || (match === 'prefix' && pathname.startsWith(`${path}/`)),
  );
}

export function isMarketingPath(pathname: string): boolean {
  return MARKETING_PATHS.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}

/**
 * Trasy dostępne bez sesji (techniczne + marketing + auth + wybrane API).
 * Całość `/api/*` NIE jest publiczna — tylko jawne prefiksy (bezpieczeństwo).
 */
export function isPublicPath(pathname: string): boolean {
  // Obejmuje `NO_SESSION_PATHS` i tunele telemetrii (PostHog musi być
  // publiczny: skrypt ładuje się przed logowaniem). `startsWith('/ingest')`
  // robiło publicznymi też `/ingestion` i `/ingest-raport`, których Next
  // nie przepisuje do PostHog.
  if (isNoSessionPath(pathname)) return true;
  if (isMarketingPath(pathname)) return true;
  // Strona faktury dla nabywcy (krok 2.10): tylko `/faktura/<token>` i pliki
  // pod nią; sam `/faktura` i podobne początki zostają za logowaniem.
  if (isBuyerInvoicePath(pathname)) return true;
  if (pathname.startsWith('/api/')) {
    return PUBLIC_API_EXACT.some((p) => pathname === p) || PUBLIC_API_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    );
  }
  return isAuthPublicPath(pathname);
}

/** Trasy logowania/rejestracji — dostępne bez sesji. */
export function isAuthPublicPath(pathname: string): boolean {
  return AUTH_PUBLIC_PREFIXES.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}

const APP_HOME = '/dashboard';

/**
 * Proxy / „middleware” — odświeżenie sesji Supabase + reguły routingu.
 *
 * Reguły:
 *  0. Zalogowany na `/` (landing) → `APP_HOME` (pulpit aplikacji), a pracownik
 *     biura do `/biuro` (`celPoLogowaniu`, jak po zalogowaniu).
 *  1. Niezalogowany na trasie spoza `isPublicPath` → `/login?redirect=…`.
 *  2. Zalogowany na /login lub /register → bezpieczny cel z `redirect`, inaczej jak w regule 0.
 *  3. Bootstrap `ksef.active_org` na chronionych trasach (bez /onboarding, bez /api),
 *     w tym samym żądaniu, bez przekierowania.
 *     `WYBOR_FIRMY` robi to samo przy nieaktualnym ciasteczku i wraca pod `dalej`.
 *     Bez żadnej firmy: `/onboarding`, a pracownik biura `/biuro` (Z-056).
 *  4. /onboarding — bez redirectu z proxy (soft-nav loop); strona sama decyduje.
 *  5. Supabase nie odpowiada w terminie bramki, GoTrue ma awarię albo odmawia
 *     limitem (429), zapytanie o członkostwo zwraca błąd: chroniona trasa
 *     dostaje 503 „spróbuj ponownie” (przy limicie osobny tekst i wpis
 *     `[auth] gotrue_rate_limited`), publiczna jedzie dalej jak dla gościa.
 *     Nigdy przekierowanie na logowanie ani skasowanie sesji (plan skalowania
 *     3000, sesje 5 i 7).
 */
export async function updateSession(request: NextRequest) {
  // Przed `createServerClient`: bez klienta nie ma `getClaims()` ani
  // odświeżenia ciasteczek (zob. `NO_SESSION_PATHS`).
  if (isNoSessionPath(request.nextUrl.pathname)) return NextResponse.next();

  // Plan skalowania 3000, sesja 5: jeden termin na wszystkie wywołania
  // Supabase w bramce. Bez niego zawieszony GoTrue trzymał żądanie do 300 s,
  // a błąd po czasie kończył się przekierowaniem na logowanie.
  const gate = createSupabaseDeadline(PROXY_GATE_TIMEOUT_MS, 'bramka proxy');
  try {
    return await decideSession(request, gate);
  } finally {
    gate.dispose();
  }
}

function logGateTimeout(step: string, outcome: string): void {
  console.warn(`[proxy] Supabase nie odpowiedział w ${PROXY_GATE_TIMEOUT_MS} ms (krok: ${step}): ${outcome}`);
}

async function decideSession(request: NextRequest, gate: SupabaseDeadline) {
  // Przed pierwszym `NextResponse.next({ request })`, które kopiuje nagłówki.
  request.headers.set(NAGLOWEK_SCIEZKI, request.nextUrl.pathname + request.nextUrl.search);
  let supabaseResponse = NextResponse.next({ request });
  // Nagłówki, które `@supabase/ssr` podaje w `setAll` razem z ciasteczkami
  // sesji (`Cache-Control: private, no-store…`, `Expires`, `Pragma`). Odpowiedź
  // z odświeżonym ciasteczkiem nie może trafić do wspólnego cache'u (CDN,
  // reverse proxy) — oddałby cudzą sesję następnemu klientowi. Next nie
  // nadpisuje `Cache-Control` ustawionego w proxy, więc ten nagłówek wygrywa
  // też z `public, s-maxage` trasy i z cache'em statycznej strony. Jadą z KAŻDĄ
  // odpowiedzią niosącą ciasteczka sesji, dlatego kopiuje je `withSessionCookies`.
  let sessionCacheHeaders: Record<string, string> = {};

  function withSessionCookies(response: NextResponse): NextResponse {
    for (const cookie of supabaseResponse.cookies.getAll()) response.cookies.set(cookie);
    for (const [name, value] of Object.entries(sessionCacheHeaders)) response.headers.set(name, value);
    return response;
  }
  function denyApi(error: string, status: number): NextResponse {
    return withSessionCookies(NextResponse.json({ error }, {
      status, headers: { 'Cache-Control': 'no-store' },
    }));
  }

  const path = request.nextUrl.pathname;
  // Dokąd wrócić po zalogowaniu i po kodzie: z parametrami, bo w nich jest miesiąc albo firma i cel z powiadomienia (Z-154).
  const powrot = path + request.nextUrl.search;
  const isApi = path === '/api' || path.startsWith('/api/');
  const isAdmin = path === '/admin' || path.startsWith('/admin/');

  /**
   * Sesji nie da się teraz sprawdzić: 503 „spróbuj ponownie”, ciasteczka sesji
   * zostają. `busy` (limit GoTrue): tekst „przeciążony, spróbuj za minutę”.
   * API dostaje ten sam kod błędu w obu przypadkach.
   */
  function sessionUnavailable(busy = false): NextResponse {
    return isApi
      ? denyApi('session_verification_failed', 503)
      : withSessionCookies(new NextResponse(busy ? AUTH_BUSY_MESSAGE : 'Nie udało się zweryfikować sesji. Spróbuj ponownie.', {
        status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      }));
  }
  /**
   * Wpis w logu, gdy bramka skończyła się bez odpowiedzi: limit GoTrue przy
   * odświeżeniu sesji (`gate.fail`) albo termin. Zwraca, czy to limit.
   */
  function noteGateFailure(step: string, outcome: string): boolean {
    const reason: unknown = gate.signal.reason;
    if (isAuthRateLimited(reason)) {
      logAuthServiceFailure(`proxy:${step}`, reason);
      return true;
    }
    logGateTimeout(step, outcome);
    return false;
  }
  function gateFailed(step: string): NextResponse {
    return sessionUnavailable(noteGateFailure(step, '503'));
  }

  const activeOrgCookie = request.cookies.get(ACTIVE_ORG_COOKIE)?.value;

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet, headers) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options),
          );
          // Od `@supabase/ssr` 0.12 nagłówki przychodzą tylko w pierwszym
          // `setAll` żądania, kolejne (np. skasowanie sesji zaraz po
          // odświeżeniu) dostają `{}`. Zbieramy je, żeby nowa odpowiedź
          // ich nie zgubiła.
          sessionCacheHeaders = { ...sessionCacheHeaders, ...headers };
          for (const [name, value] of Object.entries(sessionCacheHeaders)) supabaseResponse.headers.set(name, value);
        },
      },
      global: {
        // Wszystkie sprawdzenia tokenu w tym żądaniu dzielą jedną odpowiedź GoTrue,
        // a każde wywołanie Supabase przerywa termin bramki. Limit GoTrue (429)
        // przy odświeżeniu sesji kończy bramkę od razu i nie kasuje sesji.
        fetch: createAuthUserFetch(withRefreshRateLimit(
          createSupabaseFetch({ deadline: gate.signal }),
          (error) => gate.fail(error),
        )),
        ...(isUuid(activeOrgCookie) ? { headers: { [ACTIVE_ORG_HEADER]: activeOrgCookie } } : {}),
      },
    },
  );

  // Audyt przedlaunchowy (blok A5): `getClaims()` zamiast `getUser()`.
  // `getUser()` robił sieciowy round-trip do GoTrue na KAŻDE żądanie HTML —
  // przy kilku tysiącach userów to główny mnożnik latencji proxy.
  // `getClaims()`:
  //   - odświeża sesję jak dotąd (network tylko gdy token wygasł),
  //   - przy asymetrycznych JWT signing keys weryfikuje podpis LOKALNIE
  //     (JWKS cache — zero round-tripów w hot path),
  //   - przy legacy HS256 sam spada do `getUser()` — zachowanie identyczne
  //     jak przed zmianą, więc migracja kluczy w dashboardzie Supabase
  //     jest przełącznikiem wydajności, nie warunkiem poprawności.
  // Trade-off: przy weryfikacji lokalnej unieważniona sesja (force-logout)
  // żyje w proxy do wygaśnięcia access tokenu (~1h max). Akceptowalne:
  // każda mutacja i odczyt danych przechodzi przez Server Action / route,
  // które robią pełny `auth.getUser()` w `requireUserAndActiveOrg()`.
  const claims = await gate.within(supabase.auth.getClaims());
  if (claims === TIMED_OUT) {
    // Po terminie auth-js oddaje „brak sesji”, choć sesja może być ważna.
    // Chroniona trasa: 503 (fail-closed bez wylogowania). Publiczna sesji
    // nie potrzebuje, więc jedzie dalej jak dla gościa, z nietkniętymi ciasteczkami.
    if (!isPublicPath(path)) return gateFailed('sesja');
    noteGateFailure('sesja', 'trasa publiczna jak dla gościa');
  }
  // Awaria albo limit GoTrue (przy HS256 `getClaims` pyta GoTrue, przy ES256
  // pobiera klucze JWKS) to nie „brak sesji”: ta sama reguła co po terminie.
  // Odmowa (zły token, usunięta sesja) zostaje odmową.
  const claimsError = claims === TIMED_OUT ? null : claims.error;
  if (claimsError && isAuthServiceFailure(claimsError)) {
    logAuthServiceFailure('proxy:sesja', claimsError);
    if (!isPublicPath(path)) return sessionUnavailable(isAuthRateLimited(claimsError));
  }
  const userId = claims === TIMED_OUT ? null : claims.data?.claims.sub ?? null;

  /** Pulpit albo panel biura. Mieści się w terminie bramki, a bez odpowiedzi to pulpit. */
  async function homeFor(): Promise<string> {
    const home = await gate.within(celPoLogowaniu(supabase, APP_HOME));
    return home === TIMED_OUT ? APP_HOME : home;
  }

  // Zalogowany na landingu jedzie na `APP_HOME`, także z telefonu: panel jest
  // dostępny na każdym urządzeniu (FaktWay 1.0, bez bramki BUG-008).
  if (userId && path === '/') {
    const url = request.nextUrl.clone();
    url.pathname = await homeFor();
    url.search = '';
    const res = NextResponse.redirect(url);
    withSessionCookies(res);
    return res;
  }

  if (!userId && !isPublicPath(path)) {
    if (isApi) {
      return denyApi('not_authenticated', 401);
    }
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.search = '';
    url.searchParams.set('redirect', powrot);
    const res = NextResponse.redirect(url);
    withSessionCookies(res);
    return res;
  }

  if (userId && (path === '/login' || path === '/register')) {
    // Zalogowany wraca tam, dokąd szedł (`?redirect=` z reguły 1), ale tylko
    // na ścieżkę w aplikacji (`safeRedirectPath`) i nie z powrotem na logowanie.
    const url = request.nextUrl.clone();
    const target = new URL(safeRedirectPath(request.nextUrl.searchParams.get('redirect')), request.nextUrl);
    const loops = target.pathname === '/login' || target.pathname === '/register';
    const home = loops || target.pathname + target.search + target.hash === APP_HOME;
    url.pathname = home ? await homeFor() : target.pathname;
    url.search = home ? '' : target.search;
    url.hash = home ? '' : target.hash;
    const res = NextResponse.redirect(url);
    withSessionCookies(res);
    return res;
  }

  // AUD-63: przerwa techniczna (`maintenanceMode`) blokuje panel zalogowanego,
  // także onboarding (zapisy w bazie). Poza bramką: strony publiczne, /admin
  // (operator) i logowanie. Przed MFA i danymi firmy — w przerwie nie
  // dotykamy bazy bardziej, niż trzeba.
  const isOnboarding = path === '/onboarding' || path.startsWith('/onboarding/');
  if (userId && !isAdmin && (!isPublicPath(path) || isOnboarding)) {
    const maintenance = await gate.within(isMaintenanceMode());
    if (maintenance === TIMED_OUT) return gateFailed('przerwa techniczna');
    if (maintenance) {
      if (isApi) return denyApi('maintenance', 503);
      const url = request.nextUrl.clone();
      url.pathname = MAINTENANCE_PATH;
      url.search = '';
      return withSessionCookies(NextResponse.redirect(url));
    }
  }

  // Recheck authoritative factors and the claims of the exact session token.
  // The SDK's no-argument AAL helper reads session.user from client cookies.
  // Private APIs must enforce the same policy as HTML before any org lookup.
  // Sesja po biometrii (znacznik tej sesji) przechodzi przez panel bez kodu;
  // `/admin` zawsze wymaga prawdziwego kodu, a tu zachowujemy też głęboki link.
  if (userId && !isPublicPath(path)) {
    const state = await gate.within((isAdmin
      ? getVerifiedMfaState(supabase)
      : getPanelMfaState(supabase, () => request.cookies.get(PASSKEY_SESSION_COOKIE)?.value)
    ).catch((error: unknown) => ({ failed: error })));
    if (state === TIMED_OUT) return gateFailed('2FA');
    if ('failed' in state) {
      // Awaria albo limit GoTrue przy sprawdzeniu 2FA: wpis w logu i 503,
      // przy limicie z osobnym tekstem. Inny błąd weryfikacji: 503 jak dotąd.
      if (!isAuthServiceUnavailable(state.failed)) return sessionUnavailable();
      logAuthServiceFailure('proxy:2FA', state.failed);
      return sessionUnavailable(state.failed.rateLimited);
    }
    if (state.status !== 'unauthenticated' && state.user.id !== userId) return sessionUnavailable();
    if (state.status === 'unauthenticated') {
      if (isApi) return denyApi('not_authenticated', 401);
      const url = request.nextUrl.clone();
      url.pathname = '/login';
      url.search = '';
      url.searchParams.set('redirect', powrot);
      const res = NextResponse.redirect(url);
      withSessionCookies(res);
      return res;
    }
    if (state.status === 'challenge_required') {
      if (isApi) return denyApi('mfa_required', 403);
      const url = request.nextUrl.clone();
      url.pathname = '/login/two-factor';
      url.search = '';
      url.searchParams.set('redirect', powrot);
      const res = NextResponse.redirect(url);
      withSessionCookies(res);
      return res;
    }
  }

  // Panel odsyła na `WYBOR_FIRMY`, gdy firma z ciasteczka jest nieaktualna.
  const ponownyWybor = path === WYBOR_FIRMY;
  const needsBootstrap =
    !!userId && !isPublicPath(path) && !isApi && !isAdmin && (ponownyWybor || !isUuid(activeOrgCookie));

  // Next pobiera strony przez `fetch` bez `text/html`. Odpowiedź, która nie jest
  // stroną Nexta, każe mu wczytać adres od nowa, razem z ramką (zob. `WYBOR_FIRMY`).
  if (userId && ponownyWybor && !request.headers.get('accept')?.includes('text/html')) {
    return withSessionCookies(new NextResponse('Wczytaj stronę ponownie.', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' },
    }));
  }

  if (needsBootstrap) {
    const wybor = await gate.within(wybierzFirme(supabase, userId!, ponownyWybor ? activeOrgCookie : undefined));
    // Po terminie brak odpowiedzi to nie „brak firm”: bez tego proxy wysłałoby na /onboarding.
    if (wybor === TIMED_OUT) return gateFailed('wybór firmy');
    // Błąd zapytania (np. przekroczony czas w bazie, brak połączenia w puli) też
    // nie: zalogowany z firmą nie może trafić na „Załóż firmę” (sesja 7).
    if (wybor.status === 'blad') {
      console.warn('[proxy] Zapytanie o członkostwo nie powiodło się (krok: wybór firmy): 503', {
        code: wybor.kod,
      });
      return sessionUnavailable();
    }

    if (wybor.status === 'brak-firm') {
      // O biuro pytamy dopiero tu: kto ma firmę, nie płaci za to zapytaniem.
      const biuro = await gate.within(dostepDoBiura(supabase).catch(() => 'blad' as const));
      if (biuro === TIMED_OUT) return gateFailed('biuro');
      // Powód jest już w logu (`[biuro] dostęp`).
      if (biuro === 'blad') return sessionUnavailable();
      if (!biuro || !czyWPaneluBiura(path)) {
        const url = request.nextUrl.clone();
        url.pathname = biuro ? PANEL_BIURA : '/onboarding';
        url.search = '';
        const res = NextResponse.redirect(url);
        withSessionCookies(res);
        return res;
      }
      // W panelu biura żądanie idzie dalej bez firmy, jak każda inna strona.
    }

    // Kod 2FA jest już sprawdzony wyżej, więc ani wejście bez firmy, ani brak
    // albo zepsucie ciasteczka firmy niczego nie omija.
    // Firmę dostaje od razu strona (ciasteczko żądania), a przeglądarka zapisuje
    // ją z odpowiedzi. Bez przekierowania na ten sam adres: Next pobiera stronę
    // po `redirect()` z akcji serwera sam i nie zapamiętuje ciasteczek, więc
    // kręcił się tu 20 razy przy każdym logowaniu.
    if (wybor.status === 'wybrana' && ponownyWybor) {
      const dalej = new URL(safeRedirectPath(request.nextUrl.searchParams.get('dalej')), request.nextUrl);
      if (dalej.pathname === WYBOR_FIRMY) dalej.pathname = APP_HOME;
      const res = withSessionCookies(NextResponse.redirect(dalej));
      res.cookies.set(ciasteczkoFirmy(wybor.firma));
      if (!res.headers.has('Cache-Control')) res.headers.set('Cache-Control', 'private, no-store');
      return res;
    }
    if (wybor.status === 'wybrana') {
      request.cookies.set(ACTIVE_ORG_COOKIE, wybor.firma);
      supabaseResponse = withSessionCookies(NextResponse.next({ request }));
      supabaseResponse.cookies.set(ciasteczkoFirmy(wybor.firma));
    }
    // Odpowiedź zależna od członkostw jest tylko dla tej osoby.
    if (!supabaseResponse.headers.has('Cache-Control')) supabaseResponse.headers.set('Cache-Control', 'private, no-store');
  }

  // Strona nabywcy niesie dane faktury, a token jest w adresie: bez cache,
  // bez indeksowania i bez Referer. Ścieżka publiczna dochodzi tylko tutaj.
  if (isBuyerInvoicePath(path)) {
    for (const [name, value] of Object.entries(BUYER_PAGE_HEADERS)) supabaseResponse.headers.set(name, value);
  }

  return supabaseResponse;
}
