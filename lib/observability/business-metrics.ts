/**
 * Business metrics aggregator (Faza 27).
 *
 * Używane przez Daily summary cron (06:00 PL) + Weekly review cron (Mon 09:00 PL).
 * Każda funkcja przyjmuje period (dni) i zwraca agregat in-memory — żaden cache,
 * cronów jest 2 dziennie/tydzień, freshness > performance.
 */

import { MONTHLY_NET_PLN } from '@/lib/billing/pricing';
import { configuredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { KeysetPageError, readAllById } from '@/lib/pagination/keyset';
import { createAdminClient } from '@/lib/supabase/admin';
import { roundToCents } from '@/lib/xml/invoice-calculator';

import { logger } from './logger';

/**
 * Wzorzec `ilike` na limit czasu w `ocr_jobs.error_message` (opis przy
 * `DailyMetrics.ocrJobsTimedOut`). Test z prawdziwym klientem SDK Anthropic
 * sprawdza, że jego komunikat ten wzorzec łapie.
 */
export const OCR_TIMEOUT_ERROR_PATTERN = '%timed out%';

/**
 * Każdy licznik z zapytania do bazy ma `null`, gdy baza nie odpowiedziała:
 * raport pisze wtedy „brak danych”, nie 0, bo zero przy błędzie zapytania
 * wygląda jak spokojna doba („Faktury z błędem: 0”). Stałe bez zapytania
 * (`firstInvoiceCount`, `totalAuditErrors`) zostają liczbami.
 */
export interface DailyMetrics {
  /** ISO date range. */
  period: { from: string; to: string };

  // Acquisition
  signups: number | null;
  newTenants: number | null;

  // Activation
  onboardingCompletions: number | null;
  firstInvoiceCount: number;

  // Operations
  invoicesIssued: number | null;
  invoicesAccepted: number | null;
  invoicesFailed: number | null;
  invoicesOfflineQueued: number | null;
  /**
   * Odczyty OCR zakończone w oknie, udane i nieudane osobno. Obie liczby idą
   * po `completed_at` (kiedy odczyt się skończył), więc da się je porównać.
   * Nieudane obejmują też odmowy z limitu AI firmy. `null`: baza nie
   * odpowiedziała, raport pisze „brak danych”, nie 0.
   */
  ocrJobsCompleted: number | null;
  ocrJobsFailed: number | null;
  /**
   * W tym limity czasu: `error_message` z napisem „timed out”, bez wielkości
   * liter. Dziś daje go tylko SDK Anthropic („Request timed out.”, także przy
   * limicie połączenia). Klient S3 limitów czasu jeszcze nie ma; gdy je dostanie
   * (reszta LIM-05), z jego komunikatów wzorzec złapie tylko bezczynność gniazda
   * („socket timed out”). `null` jak wyżej.
   */
  ocrJobsTimedOut: number | null;

  // KSeF health: obie z tych samych wierszy, więc `null` razem.
  ksefDowntimeMinutes: number | null;
  ksefMaxConsecutiveFailures: number | null;

  // Errors
  totalAuditErrors: number;
  totalInngestFailures: number | null;

  // Billing (Faza 25): udane i ich suma z tych samych wierszy, więc `null` razem.
  paymentsSucceeded: number | null;
  paymentsFailed: number | null;
  paymentsTotalGrossPln: number | null;
}

/** Część odpowiedzi postgrest-js, z której liczniki biorą przyczynę braku danych. */
type DbResult = { error: { code?: string; message?: string } | null; status?: number };

/**
 * Przyczyna braku licznika do logu workera, bo raport pokaże tylko „brak
 * danych”. Same metadane błędu: nazwa licznika, status HTTP, kod i komunikat.
 * Bez wierszy i bez `details`/`hint` (przy zerwanym połączeniu postgrest-js
 * wkłada tam stos wywołań). Przy `head: true` odpowiedź z błędem nie ma
 * treści, więc postgrest-js daje pusty komunikat bez kodu: przyczynę widać
 * wtedy tylko po statusie HTTP. Komunikat idzie w jednej linii i najwyżej
 * 200 znaków: przy 502 bywa nim cała strona HTML proxy.
 */
function logMissing(metric: string, res: DbResult, withoutError: string): void {
  const errorMessage = res.error?.message?.replace(/\s+/g, ' ').slice(0, 200);
  logger.warn('[business-metrics] licznik bez danych', {
    metric,
    status: res.status ?? null,
    code: res.error?.code || null,
    message: res.error ? errorMessage || null : withoutError,
  });
}

/**
 * Liczba z zapytania `count` albo `null`, gdy baza nie odpowiedziała: licznik
 * porażek pokazujący 0 przy błędzie zapytania udawałby, że wszystko działa.
 * Liczba musi być całkowita i nieujemna: bez sumy w nagłówku Content-Range
 * postgrest-js daje NaN bez błędu, a przy tabeli, której nie ma, `null` bez
 * błędu (404 bez treści zamienia na 204).
 */
function countOrNull(metric: string, res: DbResult & { count: number | null }): number | null {
  const n = res.count;
  if (!res.error && typeof n === 'number' && Number.isInteger(n) && n >= 0) return n;
  logMissing(metric, res, 'odpowiedź bez liczby');
  return null;
}

/**
 * Wszystkie wiersze, stronami po `id` (QAL-09: serwer ucina odpowiedź do 1000
 * bez błędu), albo `null`, gdy którejś strony nie dało się odczytać: pusta albo
 * częściowa lista wyglądałaby jak doba bez zdarzeń (np. KSeF bez awarii).
 * Wiersze przychodzą w kolejności `id`, nie w czasie.
 */
async function allRowsOrNull<T extends { id: string }>(
  metric: string,
  fetchPage: (afterId: string | null, limit: number) => PromiseLike<DbResult & { data: unknown }>,
): Promise<T[] | null> {
  let last: DbResult & { data: unknown } = { error: null, data: null };
  try {
    return await readAllById<T>(metric, async (afterId, limit) => {
      const res = await fetchPage(afterId, limit);
      last = res;
      return { data: res.data as T[] | null, error: res.error && { message: res.error.message ?? '' } };
    });
  } catch (error) {
    if (!(error instanceof KeysetPageError)) throw error;
    logMissing(metric, last, Array.isArray(last.data) ? error.reason : 'odpowiedź bez wierszy');
    return null;
  }
}

type HealthRow = {
  id: string;
  level: 'operational' | 'degraded' | 'down';
  response_time_ms: number | null;
  consecutive_failures: number;
  recorded_at: string;
};

export async function getDailyMetrics(hours = 24): Promise<DailyMetrics> {
  const supabase = createAdminClient();
  const now = new Date();
  const fromIso = new Date(now.getTime() - hours * 60 * 60 * 1000).toISOString();
  const toIso = now.toISOString();

  // Wszystkie liczniki równolegle: nie czekamy 12 zapytań po kolei.
  const [
    tenantsRes,
    invoicesRes,
    acceptedRes,
    failedRes,
    offlineRes,
    ocrRes,
    ocrFailedRes,
    ocrTimedOutRes,
    healthRows,
    inngestFailRes,
    payments,
    paymentsFailedRes,
  ] = await Promise.all([
    supabase
      .from('tenants')
      .select('id', { count: 'exact', head: true })
      .gte('created_at', fromIso),
    // Faktury wystawione W FaktWay: bez sprzedaży pobranej z historii KSeF
    // (`origin = ksef_import`, decyzja Bartosza 22.10.2026). `origin` jest
    // NOT NULL (00065), więc `neq` niczego nie gubi.
    supabase
      .from('invoices')
      .select('id', { count: 'exact', head: true })
      .eq('direction', 'outgoing')
      .neq('origin', 'ksef_import')
      .gte('created_at', fromIso),
    supabase
      .from('invoices')
      .select('id', { count: 'exact', head: true })
      .eq('direction', 'outgoing')
      .neq('origin', 'ksef_import')
      .eq('ksef_status', 'accepted')
      .gte('created_at', fromIso),
    supabase
      .from('invoices')
      .select('id', { count: 'exact', head: true })
      .in('ksef_status', ['failed', 'rejected'])
      .gte('created_at', fromIso),
    supabase
      .from('invoices')
      .select('id', { count: 'exact', head: true })
      .eq('ksef_status', 'offline_queued'),
    // Odczyty OCR liczymy w dobie, w której się skończyły (`completed_at`;
    // ustawiają go wszystkie zapisy `completed` i `failed` w process-ocr), nie
    // wgrania: przy awarii dostawcy kolejka się zatyka i paragon wgrany przed
    // oknem kończy się już w nim, a po `created_at` nie trafiłby do żadnego
    // raportu. Okno jest kroczące (`hours` wstecz od startu raportu), jak w
    // każdym liczniku: opóźniony start crona przesuwa odczyty z granicy okna,
    // a przy zmianie czasu godzina odczytów w październiku nie trafia do
    // żadnego raportu, a w marcu trafia do dwóch. Same liczby: w
    // `error_message` bywa treść paragonu, więc filtruje baza, nic nie
    // pobieramy.
    supabase
      .from('ocr_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'completed')
      .gte('completed_at', fromIso),
    supabase
      .from('ocr_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'failed')
      .gte('completed_at', fromIso),
    // W tym limity czasu (co łapie wzorzec: opis przy `ocrJobsTimedOut`).
    supabase
      .from('ocr_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'failed')
      .gte('completed_at', fromIso)
      .ilike('error_message', OCR_TIMEOUT_ERROR_PATTERN),
    // Tydzień to ok. 2000 wpisów, więc stronami.
    allRowsOrNull<HealthRow>('ksef_health_log.downtime', (afterId, limit) => {
      let query = supabase
        .from('ksef_health_log')
        .select('id, level, response_time_ms, consecutive_failures, recorded_at')
        .gte('recorded_at', fromIso);
      if (afterId) query = query.gt('id', afterId);
      return query.order('id', { ascending: true }).limit(limit);
    }),
    supabase
      .from('inngest_run_log')
      .select('id', { count: 'exact', head: true })
      .in('status', ['error', 'failed'])
      .gte('created_at', fromIso),
    allRowsOrNull<{ id: string; amount_cents: number }>('stripe_payments.succeeded', (afterId, limit) => {
      let query = supabase
        .from('stripe_payments')
        .select('id, amount_cents, status')
        .eq('status', 'succeeded')
        .gte('paid_at', fromIso);
      if (afterId) query = query.gt('id', afterId);
      return query.order('id', { ascending: true }).limit(limit);
    }),
    supabase
      .from('stripe_payments')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'failed')
      .gte('created_at', fromIso),
  ]);

  // KSeF downtime — sumujemy minuty spędzone w `down` level. Bez wierszy
  // (błąd bazy) obie liczby to `null`: doba bez odczytu to nie doba bez awarii.
  let ksefDowntimeMs = 0;
  let maxConsecutiveFailures = 0;
  // Awaria trwa od wpisu do następnego, więc najpierw kolejność w czasie.
  const healthWindow = [...(healthRows ?? [])].sort(
    (a, b) => new Date(a.recorded_at).getTime() - new Date(b.recorded_at).getTime(),
  );
  for (let i = 0; i < healthWindow.length; i++) {
    const cur = healthWindow[i]!;
    if (cur.consecutive_failures > maxConsecutiveFailures) {
      maxConsecutiveFailures = cur.consecutive_failures;
    }
    if (cur.level === 'down') {
      const next = healthWindow[i + 1];
      const endMs = next ? new Date(next.recorded_at).getTime() : Date.now();
      ksefDowntimeMs += endMs - new Date(cur.recorded_at).getTime();
    }
  }

  // Sumuj gross w PLN (cents → PLN).
  const totalGrossCents = payments === null ? null : payments.reduce((s, p) => s + (p.amount_cents ?? 0), 0);

  // Signups: liczba nowych userów = approximation z nowych tenantów (każdy
  // onboarding kończy się tenant). `auth.users.created_at` wymagałoby
  // pełnego listUsers — w MVP wystarczy proxy.
  const newTenants = countOrNull('tenants.created', tenantsRes);
  const signups = newTenants;

  return {
    period: { from: fromIso, to: toIso },
    signups,
    newTenants,
    // Onboarding completion = same value bo create org JEST ukończeniem onboardingu.
    onboardingCompletions: newTenants,
    // First invoice — proxy: tenants którzy mają invoice po onboardingu.
    // Pełna logika "first ever invoice for tenant" wymagałaby JOIN — pomijamy.
    firstInvoiceCount: 0,
    invoicesIssued: countOrNull('invoices.issued', invoicesRes),
    invoicesAccepted: countOrNull('invoices.accepted', acceptedRes),
    invoicesFailed: countOrNull('invoices.failed', failedRes),
    invoicesOfflineQueued: countOrNull('invoices.offline_queued', offlineRes),
    ocrJobsCompleted: countOrNull('ocr_jobs.completed', ocrRes),
    ocrJobsFailed: countOrNull('ocr_jobs.failed', ocrFailedRes),
    ocrJobsTimedOut: countOrNull('ocr_jobs.timed_out', ocrTimedOutRes),
    ksefDowntimeMinutes: healthRows === null ? null : Math.round(ksefDowntimeMs / 60000),
    ksefMaxConsecutiveFailures: healthRows === null ? null : maxConsecutiveFailures,
    totalAuditErrors: 0, // Reserved — będzie z Sentry API w Faza 27 follow-up
    totalInngestFailures: countOrNull('inngest_run_log.failed', inngestFailRes),
    paymentsSucceeded: payments === null ? null : payments.length,
    paymentsFailed: countOrNull('stripe_payments.failed', paymentsFailedRes),
    paymentsTotalGrossPln: totalGrossCents === null ? null : Math.round(totalGrossCents / 100),
  };
}

// ─── Weekly metrics ────────────────────────────────────────────────

export interface WeeklyMetrics extends DailyMetrics {
  // Business
  mrrPln: number;
  activeSubscriptions: number;
  trialingSubscriptions: number;
  /** `null`: baza nie podała liczby (przegląd pisze „brak danych”, nie 0). */
  churnedSubscriptions: number | null;
  arpu: number; // Average Revenue Per User w PLN
}

export async function getWeeklyMetrics(): Promise<WeeklyMetrics> {
  const daily = await getDailyMetrics(7 * 24);

  const supabase = createAdminClient();

  // Liczby subskrypcji liczy baza (AUD-106) — wcześniej wszystkie wiersze
  // active/trialing trafiały do pamięci, bez limitu.
  const { active, trialing, monthlyCount, annualCount } = await readSubscriptionCounts(supabase);

  // MRR netto z jednej ceny (lib/billing/pricing.ts). Plan roczny wycofany —
  // ewentualne starsze subskrypcje roczne liczymy po tej samej stawce.
  const mrrPln = roundToCents((monthlyCount + annualCount) * MONTHLY_NET_PLN);

  // Churn — canceled w ostatnich 7 dniach.
  const fromIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const churnRes = (await (supabase as unknown as {
    from: (n: string) => {
      select: (c: string, opts: { count: 'exact'; head: true }) => {
        eq: (k: string, v: string) => {
          gte: (k: string, v: string) => Promise<DbResult & { count: number | null }>;
        };
      };
    };
  })
    .from('subscriptions')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'canceled')
    .gte('canceled_at', fromIso));

  const churnedSubscriptions = countOrNull('subscriptions.canceled', churnRes);

  const arpu = active > 0 ? Math.round(mrrPln / active) : 0;

  return {
    ...daily,
    mrrPln,
    activeSubscriptions: active,
    trialingSubscriptions: trialing,
    churnedSubscriptions,
    arpu,
  };
}

type CountQuery = {
  eq(column: string, value: string): CountQuery;
} & PromiseLike<{ count: number | null; error: { message: string } | null }>;

/** Liczby subskrypcji zapytaniami `count` — bez pobierania wierszy (AUD-106). */
export async function readSubscriptionCounts(
  supabase: ReturnType<typeof createAdminClient>,
): Promise<{ active: number; trialing: number; monthlyCount: number; annualCount: number }> {
  const count = async (status: string, plan?: string): Promise<number> => {
    let query = (supabase as unknown as {
      from(table: string): { select(columns: string, options: { count: 'exact'; head: true }): CountQuery };
    })
      .from('subscriptions')
      .select('id', { count: 'exact', head: true })
      .eq('status', status);
    if (plan) query = query.eq('plan', plan);
    const { count: n, error } = await query;
    if (error || n === null) throw new Error(`Liczba subskrypcji niedostępna: ${error?.message ?? 'brak'}`);
    return n;
  };
  const [monthlyCount, annualCount, trialing] = await Promise.all([
    count('active', 'monthly'),
    count('active', 'annual'),
    count('trialing'),
  ]);
  return { active: monthlyCount + annualCount, trialing, monthlyCount, annualCount };
}

// ─── Lejek firm ────────────────────────────────────────────────────

/** Jeden wiersz `admin_funnel_weekly` (00161): `source` to `all` albo kanał z listy. */
export interface FunnelWeekRow {
  /** Poniedziałek tygodnia założenia firmy (RRRR-MM-DD, czas Warszawy). */
  weekStart: string;
  source: string;
  newTenants: number;
  ksefConnected: number;
  firstInvoice: number;
  trialStarted: number;
  paying: number;
  churned: number;
}

export const FUNNEL_WEEKS = 12;

/**
 * Lejek z własnej bazy, niezależny od PostHoga i zgód. Liczy SQL, bo produkcja
 * ucina odpowiedzi do 1000 wierszy, a firm będzie więcej. Bez sesji: odczyt dla
 * człowieka idzie przez `getAdminFunnelWeekly` z lib/admin/metrics.
 */
export async function getFunnelWeekly(weeks = FUNNEL_WEEKS): Promise<FunnelWeekRow[]> {
  // „KSeF podłączony” liczy się w środowisku aplikacji, tak jak hasConfiguredKsefProof.
  const { data, error } = await createAdminClient().rpc('admin_funnel_weekly', {
    p_weeks: weeks,
    p_environment: configuredKsefEnvironment(),
  });
  if (error) throw new Error(`Lejek niedostępny: ${error.message}`);
  const rows = (data ?? []) as Array<{
    week_start: string;
    source: string;
    new_tenants: number;
    ksef_connected: number;
    first_invoice: number;
    trial_started: number;
    paying: number;
    churned: number;
  }>;
  return rows.map((row) => ({
    weekStart: row.week_start,
    source: row.source,
    newTenants: row.new_tenants,
    ksefConnected: row.ksef_connected,
    firstInvoice: row.first_invoice,
    trialStarted: row.trial_started,
    paying: row.paying,
    churned: row.churned,
  }));
}
