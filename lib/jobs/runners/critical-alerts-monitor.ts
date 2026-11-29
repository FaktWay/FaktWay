/**
 * Critical alerts monitor (Faza 27).
 *
 * Cron co 5 minut. Sprawdza kilka progów i strzela Slack #urgent gdy
 * coś przekroczone. Idempotency: claim w Redis per typ alertu — nie
 * spamujemy tym samym alertem co 5 min, tylko raz na 30 min.
 *
 * Sprawdzamy:
 *   1. **KSeF down** >= 5 min (z `ksef_health_log` — Faza 23+24)
 *   2. **Offline24 queue rośnie** — > 50 pending invoices
 *   3. **Inngest job failures** — > 10 failed runs w ostatnich 5 min
 *   4. **Payment failures** — > 5 failed Stripe payments w ostatniej godzinie
 *   5. **Refund reconciliation** — processing > 15 min lub reconciliation_required
 *   6. **Stale Stripe webhooks** — processing > 15 min lub failed
 *   7. **Stale dunning notifications** — sending starsze niż 15 min
 *   8. **Checkout claims** — creating > 15 min albo uncertain/held
 *   9. **Stale VAT enqueue** — faktura powiązana, ale brak potwierdzenia emisji > 15 min
 *  10. **KSeF reconciliation** — numer KSeF przy niezaakceptowanym statusie lub ROZ hold
 *  11. **Kopia bazy nieaktualna** — najnowsza udana kopia starsza niż 26 h (AUD-37)
 *  12. **Skrzynka KSeF zaległa** — opóźnienie względem harmonogramu firmy (00160)
 *  13. **Opłacone bez faktury VAT** — płatność Stripe > 60 min bez dokumentu (AUD-40)
 *  14. **KSeF sending bez wyniku** — faktura w `sending` > 15 min od przejęcia wysyłki (#71)
 *  15. **Historia KSeF stoi** — brak startu strumieni, przebieg bez sukcesu > 6 h,
 *      zaległość bez postępu > 24 h, podejrzane błędy poświadczeń (decyzja
 *      Bartosza 22.10.2026)
 *  16. **Historia KSeF: faktury do operatora** — pozycje zablokowane z powodem
 *      operatorskim i strumienie przy limicie (raz na dobę)
 *  17. **Historia KSeF: 429 u wielu firm** — globalny bezpiecznik fan-outu
 *  18. **OCR: seria nieudanych odczytów** w ostatniej godzinie: błąd konta
 *      u dostawcy modelu, co najmniej 3 limity czasu albo 5 porażek i więcej
 *      niż udanych odczytów; bez odmów z limitu firmy i porażek zależnych od
 *      dokumentu (LIM-05, ustalenie z #800)
 *
 * Odpalony alarm zakłada też issue na GitHubie (`lib/alerts/github-issue.ts`,
 * plan usprawnień 3.5): jedno na kod, sam kod i liczniki, bez danych.
 *
 * Wszystkie progi konserwatywne — wolimy false-positive niż przegapić
 * critical incident. Operator może zignorować, ale nie chcemy gubić alertów.
 */

import * as Sentry from '@sentry/nextjs';

import { OPERATOR_DUPLICATE_MESSAGES } from '@/lib/admin/ksef-operator-policy';
import { CRITICAL_ISSUE_SOURCE_MONITOR, reportCriticalIssues } from '@/lib/alerts/github-issue';
import { alertCritical } from '@/lib/alerts/slack';
import { backupAgeHours, isBackupStale, MAX_BACKUP_AGE_HOURS } from '@/lib/backup/freshness';
import { STALE_REFUND_OPERATION_MS } from '@/lib/billing/refund-operations';
import { reconcileExpiredOpenCheckoutAttempts } from '@/lib/stripe/checkout-reconcile';
import { cacheGet, cacheSet } from '@/lib/cache';
import { OFFLINE_QUEUE_OPEN_STATUSES } from '@/lib/ksef/offline-queue-status';
import { createAdminClient } from '@/lib/supabase/admin';
import { configuredKsefEnvironment, requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { INBOX_ALARM_OVERDUE_MS } from '@/lib/ksef/inbox-schedule';
import { readInboxAlarmCounts } from '@/lib/ksef/inbox-schedule-db';
import { GLOBAL_429_TENANTS } from '@/lib/ksef/history-sync/constants';
import { OCR_TIMEOUT_ERROR_PATTERN } from '@/lib/observability/business-metrics';

import type { JobContext } from '@/lib/jobs/registry';

const ALERT_DEDUP_TTL_SECONDS = 30 * 60; // 30 min
const ALERT_DEDUP_KEY_PREFIX = 'alerts:critical:lastsent';

/**
 * Znaczniki „wysłano” w pamięci procesu — zapas na brak albo awarię Redisa:
 * cache wtedy nic nie pamięta i ten sam alarm szedłby co 5 minut (N2).
 * Na produkcji worker ma Redisa (stan 23.10.2026), więc to ścieżka awaryjna.
 * Monitor chodzi w jednym, długo żyjącym procesie workera, więc pamięć
 * procesu wystarcza; restart workera najwyżej powtórzy alarm raz.
 */
const deliveredLocally = new Map<string, number>();

/**
 * Sprawdza czy ten typ alertu wysyłaliśmy w ciągu ostatnich 30 min.
 * Jeśli tak — pomiń. Nowy znacznik zapisujemy dopiero po potwierdzonym 2xx.
 */
export async function shouldSendAlert(alertKey: string): Promise<boolean> {
  const cacheKey = `${ALERT_DEDUP_KEY_PREFIX}:${alertKey}`;
  const until = deliveredLocally.get(cacheKey);
  if (until !== undefined && until > Date.now()) return false;
  const existing = await cacheGet<string>(cacheKey);
  return !existing;
}

/** Cache dedup only after the critical transport confirms a 2xx response. */
export async function markAlertDelivered(
  alertKey: string,
  ttlSeconds: number = ALERT_DEDUP_TTL_SECONDS,
): Promise<void> {
  const cacheKey = ALERT_DEDUP_KEY_PREFIX + ':' + alertKey;
  // Cache is fail-soft: a failed write can duplicate a later alert, but never
  // suppress a retry of an undelivered one.
  const stored = await cacheSet(cacheKey, new Date().toISOString(), ttlSeconds);
  // Cache niczego nie zapisał (brak Redisa albo jego awaria) — pamięć procesu (N2).
  if (stored === false) deliveredLocally.set(cacheKey, Date.now() + ttlSeconds * 1000);
}
interface AlertCheckResult {
  type: string;
  fired: boolean;
  reason?: string;
}

async function checkKsefDowntime(): Promise<AlertCheckResult> {
  const supabase = createAdminClient();
  const cutoffIso = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // 10 min window
  const { data } = await supabase
    .from('ksef_health_log')
    .select('level, recorded_at')
    .gte('recorded_at', cutoffIso)
    .order('recorded_at', { ascending: true });

  const rows = (data ?? []) as Array<{ level: string; recorded_at: string }>;
  if (rows.length === 0) return { type: 'ksef_down', fired: false };

  // Policz minut spędzonych w `down`.
  let downtimeMs = 0;
  for (let i = 0; i < rows.length; i++) {
    const cur = rows[i]!;
    if (cur.level !== 'down') continue;
    const next = rows[i + 1];
    const endMs = next ? new Date(next.recorded_at).getTime() : Date.now();
    downtimeMs += endMs - new Date(cur.recorded_at).getTime();
  }
  const downtimeMin = Math.round(downtimeMs / 60000);

  if (downtimeMin < 5) return { type: 'ksef_down', fired: false };

  const shouldSend = await shouldSendAlert('ksef_down');
  if (!shouldSend) return { type: 'ksef_down', fired: false, reason: 'dedup' };

  await alertCritical(
    `KSeF API niedostępny: ${downtimeMin} min w ostatnich 10 minutach`,
    `Health monitor wykrył *${downtimeMin}* minut "down" status w ostatnim 10-min oknie. Wysyłki faktur są przerzucane do Offline24 queue.`,
    {
      fields: [
        { label: 'Downtime', value: `${downtimeMin} min` },
        { label: 'Window', value: '10 min' },
      ],
      link: {
        label: 'Otwórz /admin/system',
        url: `${process.env.NEXT_PUBLIC_APP_URL ?? ''}/admin/system`,
      },
    },
  );

  await markAlertDelivered('ksef_down');
  return { type: 'ksef_down', fired: true };
}

async function checkOfflineQueueBacklog(): Promise<AlertCheckResult> {
  const environment = requireConfiguredKsefEnvironment();
  const { count, error } = await createAdminClient()
    .from('ksef_offline_queue')
    .select('id', { count: 'exact', head: true })
    .in('status', [...OFFLINE_QUEUE_OPEN_STATUSES])
    .eq('ksef_environment', environment);
  // A failed count is not an empty queue. The monitor reports the check error
  // to Sentry instead of silently hiding invoices with statutory deadlines.
  if (error || typeof count !== 'number') {
    throw error ?? new Error('Offline24 queue count unavailable');
  }
  if (count < 50) return { type: 'offline_backlog', fired: false };

  const dedupKey = 'offline_backlog:' + environment;
  if (!(await shouldSendAlert(dedupKey))) {
    return { type: 'offline_backlog', fired: false, reason: 'dedup' };
  }
  await alertCritical(
    'Offline24 queue rośnie: ' + count + ' otwartych wpisów',
    'Faktur czekających lub w trakcie wysyłki Offline24: ' + count + '. Sprawdź dostępność KSeF i recovery cron.',
    {
      fields: [
        { label: 'Queued + sending', value: String(count) },
        { label: 'KSeF env', value: environment },
      ],
      link: {
        label: 'Otwórz /admin/system',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/system',
      },
    },
  );
  await markAlertDelivered(dedupKey);
  return { type: 'offline_backlog', fired: true };
}

/** Legacy or cross-environment queue items must never silently disappear. */
export async function checkBlockedKsefOfflineQueue(): Promise<AlertCheckResult> {
  const environment = requireConfiguredKsefEnvironment();
  const filter = 'ksef_environment.is.null,ksef_environment.neq.' + environment;
  const supabase = createAdminClient();
  const [blocked, nearest] = await Promise.all([
    supabase.from('ksef_offline_queue')
      .select('id', { count: 'exact', head: true })
      .in('status', [...OFFLINE_QUEUE_OPEN_STATUSES]).or(filter),
    supabase.from('ksef_offline_queue')
      .select('deadline')
      .in('status', [...OFFLINE_QUEUE_OPEN_STATUSES]).or(filter)
      .order('deadline', { ascending: true }).limit(1).maybeSingle(),
  ]);
  if (blocked.error || nearest.error || blocked.count === null) {
    throw blocked.error ?? nearest.error ?? new Error('Blocked Offline24 queue count unavailable');
  }
  if (blocked.count === 0) return { type: 'offline_environment_blocked', fired: false };
  if (!nearest.data?.deadline) throw new Error('Blocked Offline24 deadline unavailable');

  const dedupKey = 'offline_environment_blocked:' + environment;
  if (!(await shouldSendAlert(dedupKey))) {
    return { type: 'offline_environment_blocked', fired: false, reason: 'dedup' };
  }
  await alertCritical(
    'Offline24 wymaga uzgodnienia środowiska',
    'Co najmniej jeden oczekujący lub rozpoczęty wpis Offline24 nie ma potwierdzonego środowiska lub dotyczy innego środowiska. Nie wznawiaj go automatycznie; uzgodnij z KSeF i kolejkami przed zmianą konfiguracji.',
    {
      fields: [
        { label: 'Zablokowane', value: String(blocked.count) },
        { label: 'Najbliższy deadline', value: nearest.data.deadline },
        { label: 'KSeF env', value: environment },
      ],
      link: {
        label: 'Otwórz /admin/system',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/system',
      },
    },
  );
  await markAlertDelivered(dedupKey);
  return { type: 'offline_environment_blocked', fired: true };
}
async function checkInngestFailures(): Promise<AlertCheckResult> {
  const supabase = createAdminClient();
  const cutoffIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const { count } = await supabase
    .from('inngest_run_log')
    .select('*', { count: 'exact', head: true })
    .in('status', ['error', 'failed'])
    .gte('created_at', cutoffIso);

  const failures = count ?? 0;
  if (failures < 10) return { type: 'inngest_failures', fired: false };

  const shouldSend = await shouldSendAlert('inngest_failures');
  if (!shouldSend) return { type: 'inngest_failures', fired: false, reason: 'dedup' };

  await alertCritical(
    `${failures} Inngest job failures w ostatnich 5 min`,
    `Burst failures w background jobs — sprawdź który job pada.`,
    {
      fields: [
        { label: 'Failures (5min)', value: String(failures) },
        { label: 'Threshold', value: '10' },
      ],
      link: {
        label: 'Otwórz /admin/system',
        url: `${process.env.NEXT_PUBLIC_APP_URL ?? ''}/admin/system`,
      },
    },
  );

  await markAlertDelivered('inngest_failures');
  return { type: 'inngest_failures', fired: true };
}

async function checkPaymentFailures(): Promise<AlertCheckResult> {
  const supabase = createAdminClient();
  const cutoffIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count } = await supabase
    .from('stripe_payments')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'failed')
    .gte('created_at', cutoffIso);

  const failures = count ?? 0;
  if (failures < 5) return { type: 'payment_failures', fired: false };

  const shouldSend = await shouldSendAlert('payment_failures');
  if (!shouldSend) return { type: 'payment_failures', fired: false, reason: 'dedup' };

  await alertCritical(
    `${failures} Stripe payment failures w ostatniej godzinie`,
    `Może to wskazywać na problem z Stripe API, odmowy banków albo fraud attempt.`,
    {
      fields: [
        { label: 'Failures (1h)', value: String(failures) },
        { label: 'Threshold', value: '5' },
      ],
      link: {
        label: 'Otwórz /admin/support',
        url: `${process.env.NEXT_PUBLIC_APP_URL ?? ''}/admin/support`,
      },
    },
  );

  await markAlertDelivered('payment_failures');
  return { type: 'payment_failures', fired: true };
}

/** Unresolved or stalled refunds stay blocked until an operator reconciles Stripe. */
export async function checkStaleRefundOperations(): Promise<AlertCheckResult> {
  const supabase = createAdminClient();
  const cutoffIso = new Date(Date.now() - STALE_REFUND_OPERATION_MS).toISOString();
  const [processingResult, reconciliationResult] = await Promise.all([
    supabase
      .from('stripe_refund_operations')
      .select('payment_id', { count: 'exact', head: true })
      .eq('status', 'processing')
      .lt('created_at', cutoffIso),
    supabase
      .from('stripe_refund_operations')
      .select('payment_id', { count: 'exact', head: true })
      .eq('status', 'reconciliation_required'),
  ]);

  if (processingResult.error || reconciliationResult.error ||
      processingResult.count === null || reconciliationResult.count === null) {
    throw processingResult.error ?? reconciliationResult.error ??
      new Error('Refund operation counts unavailable');
  }
  const staleProcessing = processingResult.count;
  const needsReconciliation = reconciliationResult.count;
  if (staleProcessing + needsReconciliation === 0) {
    return { type: 'stale_refund_operations', fired: false };
  }

  const shouldSend = await shouldSendAlert('stale_refund_operations');
  if (!shouldSend) return { type: 'stale_refund_operations', fired: false, reason: 'dedup' };

  await alertCritical(
    'Zwroty Stripe wymagają uzgodnienia',
    'Co najmniej jedna operacja zwrotu utknęła w processing ponad 15 minut lub ma status reconciliation_required. Sprawdź płatność i zwroty w Stripe przed jakąkolwiek kolejną próbą; nie odblokowuj automatycznie.',
    {
      fields: [
        { label: 'Processing > 15 min', value: String(staleProcessing) },
        { label: 'Wymaga uzgodnienia', value: String(needsReconciliation) },
      ],
      link: {
        label: 'Otwórz panel administratora',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/support',
      },
    },
  );

  await markAlertDelivered('stale_refund_operations');
  return { type: 'stale_refund_operations', fired: true };
}

/** Review cases are independent of webhook receipts; processed means durably recorded. */
export async function checkOpenStripeFinancialCases(): Promise<AlertCheckResult> {
  const supabase = createAdminClient();
  const cutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const countCases = () => supabase
    .from('stripe_financial_cases')
    .select('stripe_object_id', { count: 'exact', head: true });
  const [quarantined, open, awaitingAdmin] = await Promise.all([
    countCases().eq('case_state', 'quarantined'),
    countCases().eq('case_state', 'open'),
    countCases().eq('case_state', 'awaiting_admin').lt('first_seen_at', cutoffIso),
  ]);

  if (quarantined.error || open.error || awaitingAdmin.error ||
      quarantined.count === null || open.count === null ||
      awaitingAdmin.count === null) {
    throw quarantined.error ?? open.error ?? awaitingAdmin.error ??
      new Error('Stripe financial case counts unavailable');
  }
  if (quarantined.count + open.count + awaitingAdmin.count === 0) {
    return { type: 'open_stripe_financial_cases', fired: false };
  }

  const shouldSend = await shouldSendAlert('open_stripe_financial_cases');
  if (!shouldSend) {
    return { type: 'open_stripe_financial_cases', fired: false, reason: 'dedup' };
  }

  await alertCritical(
    'Zwroty lub spory Stripe wymagają uzgodnienia',
    'Przejrzyj sprawy finansowe po pełnym ID w Stripe i bazie. Kwarantanna oznacza brak pewnego powiązania; nie zgaduj firmy, nie ponawiaj zwrotu i nie usuwaj blokady bez udokumentowanej decyzji.',
    {
      fields: [
        { label: 'Bez powiązania', value: String(quarantined.count) },
        { label: 'Powiązane, otwarte', value: String(open.count) },
        { label: 'Admin > 15 min', value: String(awaitingAdmin.count) },
      ],
      link: {
        label: 'Otwórz panel administratora',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/support',
      },
    },
  );
  await markAlertDelivered('open_stripe_financial_cases');
  return { type: 'open_stripe_financial_cases', fired: true };
}
/** A Customer create can succeed at Stripe even when its response is lost. */
export async function checkStaleStripeCustomerAttempts(): Promise<AlertCheckResult> {
  const supabase = createAdminClient();
  const cutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const countAttempts = () => supabase
    .from('stripe_customer_attempts')
    .select('id', { count: 'exact', head: true });
  const [creating, uncertain] = await Promise.all([
    countAttempts().eq('status', 'creating').lt('created_at', cutoffIso),
    countAttempts().eq('status', 'uncertain'),
  ]);

  if (creating.error || uncertain.error ||
      creating.count === null || uncertain.count === null) {
    throw creating.error ?? uncertain.error ??
      new Error('Stripe Customer attempt counts unavailable');
  }
  if (creating.count + uncertain.count === 0) {
    return { type: 'stale_stripe_customer_attempts', fired: false };
  }

  const shouldSend = await shouldSendAlert('stale_stripe_customer_attempts');
  if (!shouldSend) {
    return { type: 'stale_stripe_customer_attempts', fired: false, reason: 'dedup' };
  }
  await alertCritical(
    'Stripe Customer wymaga uzgodnienia',
    'Tworzenie Customer utknęło albo wynik Stripe jest niepewny. Sprawdź dokładny Customer i przypisanie do firmy; nie zwalniaj claimu ani nie ponawiaj tworzenia na podstawie samego czasu.',
    {
      fields: [
        { label: 'Creating > 15 min', value: String(creating.count) },
        { label: 'Niepewne', value: String(uncertain.count) },
      ],
      link: {
        label: 'Otwórz panel administratora',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/support',
      },
    },
  );
  await markAlertDelivered('stale_stripe_customer_attempts');
  return { type: 'stale_stripe_customer_attempts', fired: true };
}
/** A Checkout create can succeed at Stripe even when its response is lost. */
export async function checkStaleStripeCheckoutAttempts(): Promise<AlertCheckResult> {
  const supabase = createAdminClient();
  const cutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  try {
    await reconcileExpiredOpenCheckoutAttempts(cutoffIso);
  } catch (error) {
    // A failed check must leave the stale rows visible to the alert.
    Sentry.captureException(error, {
      tags: { area: 'billing.checkout.reconcile' },
    });
  }
  const countAttempts = () => supabase
    .from('stripe_checkout_attempts')
    .select('id', { count: 'exact', head: true });
  const [creating, uncertain, held, expiredOpen] = await Promise.all([
    countAttempts().eq('status', 'creating').lt('created_at', cutoffIso),
    countAttempts().eq('status', 'uncertain'),
    countAttempts().eq('status', 'held'),
    countAttempts().eq('status', 'open').lt('session_expires_at', cutoffIso),
  ]);

  if (creating.error || uncertain.error || held.error || expiredOpen.error ||
      creating.count === null || uncertain.count === null ||
      held.count === null || expiredOpen.count === null) {
    throw creating.error ?? uncertain.error ?? held.error ?? expiredOpen.error ??
      new Error('Stripe Checkout attempt counts unavailable');
  }
  if (creating.count + uncertain.count + held.count + expiredOpen.count === 0) {
    return { type: 'stale_stripe_checkout_attempts', fired: false };
  }

  const shouldSend = await shouldSendAlert('stale_stripe_checkout_attempts');
  if (!shouldSend) {
    return { type: 'stale_stripe_checkout_attempts', fired: false, reason: 'dedup' };
  }
  await alertCritical(
    'Checkout Stripe wymaga uzgodnienia',
    'Trwała próba Checkout utknęła, ma niepewny wynik lub minęła zapisana data wygaśnięcia. Świeży stan sesji potwierdź w Stripe. Nie usuwaj claimu ani nie ponawiaj utworzenia sesji bez dowodu.',
    {
      fields: [
        { label: 'Creating > 15 min', value: String(creating.count) },
        { label: 'Niepewne', value: String(uncertain.count) },
        { label: 'Wstrzymane', value: String(held.count) },
        { label: 'Open po terminie > 15 min', value: String(expiredOpen.count) },
      ],
      link: {
        label: 'Otwórz panel administratora',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/support',
      },
    },
  );
  await markAlertDelivered('stale_stripe_checkout_attempts');
  return { type: 'stale_stripe_checkout_attempts', fired: true };
}
/** A stopped webhook may already have emitted jobs. Never reset it automatically. */
export async function checkStaleStripeWebhookEvents(): Promise<AlertCheckResult> {
  const supabase = createAdminClient();
  const cutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const [processingResult, failedResult, retryableResult] = await Promise.all([
    supabase
      .from('stripe_webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('processing_status', 'processing')
      .lt('received_at', cutoffIso),
    supabase
      .from('stripe_webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('processing_status', 'failed'),
    supabase
      .from('stripe_webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('processing_status', 'retryable')
      .lt('received_at', cutoffIso),
  ]);

  if (processingResult.error || failedResult.error || retryableResult.error ||
      processingResult.count === null || failedResult.count === null ||
      retryableResult.count === null) {
    throw processingResult.error ?? failedResult.error ?? retryableResult.error ??
      new Error('Stripe webhook receipt count unavailable');
  }
  const staleProcessing = processingResult.count;
  const failed = failedResult.count;
  const staleRetryable = retryableResult.count;
  if (staleProcessing + failed + staleRetryable === 0) {
    return { type: 'stale_stripe_webhooks', fired: false };
  }

  const shouldSend = await shouldSendAlert('stale_stripe_webhooks');
  if (!shouldSend) {
    return { type: 'stale_stripe_webhooks', fired: false, reason: 'dedup' };
  }

  await alertCritical(
    'Webhooki Stripe wymagają uzgodnienia',
    'Co najmniej jeden webhook Stripe utknął w processing/retryable ponad 15 minut lub ma status failed. Nie resetuj claimu i nie ponawiaj handlera bez sprawdzenia skutków w bazie, kolejce i Stripe.',
    {
      fields: [
        { label: 'Processing > 15 min', value: String(staleProcessing) },
        { label: 'Failed', value: String(failed) },
        { label: 'Retryable > 15 min', value: String(staleRetryable) },
      ],
      link: {
        label: 'Otwórz panel administratora',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/support',
      },
    },
  );

  await markAlertDelivered('stale_stripe_webhooks');
  return { type: 'stale_stripe_webhooks', fired: true };
}

/**
 * AUD-40: płatność opłacona ponad godzinę temu, a faktury VAT brak — np.
 * `FAKTFLOW_OPERATOR_TENANT_ID` nieustawione (job kończy „skipped”) albo job
 * padł przed utworzeniem dokumentu. Klient zapłacił, sprzedaż bez faktury.
 */
export async function checkPaidWithoutVatInvoice(): Promise<AlertCheckResult> {
  const cutoffIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count, error } = await createAdminClient()
    .from('stripe_payments')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'succeeded')
    .is('vat_invoice_id', null)
    .lt('paid_at', cutoffIso);

  if (error || count === null) {
    throw error ?? new Error('Paid-without-VAT count unavailable');
  }
  if (count === 0) return { type: 'paid_without_vat_invoice', fired: false };

  const shouldSend = await shouldSendAlert('paid_without_vat_invoice');
  if (!shouldSend) {
    return { type: 'paid_without_vat_invoice', fired: false, reason: 'dedup' };
  }

  await alertCritical(
    'Opłacone abonamenty bez faktury VAT',
    'Co najmniej jedna płatność Stripe jest opłacona ponad godzinę, a faktura VAT nie powstała. Sprawdź FAKTFLOW_OPERATOR_TENANT_ID i job self-invoice-payment; fakturę wystaw ręcznie, jeśli zadanie jej nie utworzy.',
    {
      fields: [
        { label: 'Płatności', value: String(count) },
        { label: 'Próg', value: '60 min' },
      ],
      link: {
        label: 'Otwórz panel administratora',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/support',
      },
    },
  );

  await markAlertDelivered('paid_without_vat_invoice');
  return { type: 'paid_without_vat_invoice', fired: true };
}

/** A KSeF send may have succeeded despite a lost response; never retry it blindly. */
export async function checkStaleKsefSendingInvoices(): Promise<AlertCheckResult> {
  const cutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  // The send claim writes submitted_to_ksef_at together with `sending`.
  // Invoice updated_at can change later, so it cannot age this claim reliably.
  // Legacy rows with no claim timestamp violate that invariant and also need
  // reconciliation, regardless of invoice updated_at or creation time.
  const supabase = createAdminClient();
  const [staleResult, missingClaimResult] = await Promise.all([
    supabase.from('invoices')
      .select('id', { count: 'exact', head: true })
      .eq('ksef_status', 'sending')
      .lt('submitted_to_ksef_at', cutoffIso),
    supabase.from('invoices')
      .select('id', { count: 'exact', head: true })
      .eq('ksef_status', 'sending')
      .is('submitted_to_ksef_at', null),
  ]);

  if (staleResult.error || missingClaimResult.error ||
      typeof staleResult.count !== 'number' ||
      typeof missingClaimResult.count !== 'number') {
    throw staleResult.error ?? missingClaimResult.error ??
      new Error('Stale KSeF sending invoice counts unavailable');
  }
  if (staleResult.count + missingClaimResult.count === 0) {
    return { type: 'stale_ksef_sending_invoices', fired: false };
  }

  const dedupKey = 'stale_ksef_sending_invoices';
  if (!(await shouldSendAlert(dedupKey))) {
    return { type: dedupKey, fired: false, reason: 'dedup' };
  }

  await alertCritical(
    'Wysyłka faktur do KSeF wymaga uzgodnienia',
    'Co najmniej jedna faktura pozostaje w sending ponad 15 minut od przejęcia wysyłki lub nie ma znacznika przejęcia. Sprawdź stan w KSeF i bazie przed zmianą statusu; nie ponawiaj wysyłki automatycznie.',
    {
      fields: [
        { label: 'Faktury > 15 min', value: String(staleResult.count) },
        { label: 'Brak znacznika wysyłki', value: String(missingClaimResult.count) },
        { label: 'Próg', value: '15 min' },
      ],
      link: {
        label: 'Otwórz /admin/system',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/system',
      },
    },
  );
  await markAlertDelivered(dedupKey);
  return { type: dedupKey, fired: true };
}

/** A linked VAT draft without a confirmed enqueue must never be resent blindly. */
export async function checkStaleBillingVatEnqueues(): Promise<AlertCheckResult> {
  const cutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  // The invoice and payment link are created in one DB transaction. Invoice
  // created_at is stable; payment.updated_at can move on later webhooks.
  const { count, error } = await createAdminClient()
    .from('stripe_payments')
    .select(
      'id, invoices!stripe_payments_vat_invoice_id_fkey!inner(created_at)',
      { count: 'exact', head: true },
    )
    .not('vat_invoice_id', 'is', null)
    .is('vat_invoice_submitted_at', null)
    .lt('invoices.created_at', cutoffIso);

  if (error || count === null) {
    throw error ?? new Error('Stale billing VAT enqueue count unavailable');
  }
  if (count === 0) return { type: 'stale_billing_vat_enqueues', fired: false };

  const shouldSend = await shouldSendAlert('stale_billing_vat_enqueues');
  if (!shouldSend) {
    return { type: 'stale_billing_vat_enqueues', fired: false, reason: 'dedup' };
  }

  await alertCritical(
    'Faktury VAT Stripe wymagają uzgodnienia z KSeF',
    'Co najmniej jedna płatność ma powiązaną fakturę VAT starszą niż 15 minut bez potwierdzenia emisji zlecenia. Ręcznie uzgodnij stan kolejki i KSeF przed zmianą znacznika; nie wysyłaj zlecenia automatycznie ponownie.',
    {
      fields: [
        { label: 'Faktury > 15 min', value: String(count) },
        { label: 'Próg', value: '15 min' },
      ],
      link: {
        label: 'Otwórz panel administratora',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/support',
      },
    },
  );

  await markAlertDelivered('stale_billing_vat_enqueues');
  return { type: 'stale_billing_vat_enqueues', fired: true };
}

/**
 * A KSeF number must not coexist with an unaccepted outgoing invoice. A ROZ
 * hold is an operator reconciliation state, not a rejection from KSeF. Count
 * both independently: one invoice can satisfy both predicates.
 */
export async function checkKsefReconciliationAnomalies(): Promise<AlertCheckResult> {
  const supabase = createAdminClient();
  const countOutgoing = () => supabase
    .from('invoices')
    .select('id', { count: 'exact', head: true })
    .eq('direction', 'outgoing');
  const [acceptedMismatch, rozHold] = await Promise.all([
    countOutgoing()
      .not('ksef_number', 'is', null)
      .or('ksef_status.is.null,ksef_status.neq.accepted'),
    countOutgoing()
      .eq('last_error_code', 'ROZ_HOLD_RECONCILE')
      .or('ksef_status.is.null,ksef_status.neq.accepted'),
  ]);

  if (acceptedMismatch.error || rozHold.error ||
      acceptedMismatch.count === null || rozHold.count === null) {
    throw acceptedMismatch.error ?? rozHold.error ??
      new Error('KSeF reconciliation counts unavailable');
  }
  if (acceptedMismatch.count === 0 && rozHold.count === 0) {
    return { type: 'ksef_reconciliation', fired: false };
  }

  // A newly appearing category must alert immediately even if the other one
  // was delivered within the 30-minute dedup window.
  const alertKey = `ksef_reconciliation:${acceptedMismatch.count > 0 ? 'number' : 'none'}:${rozHold.count > 0 ? 'roz' : 'none'}`;
  const shouldSend = await shouldSendAlert(alertKey);
  if (!shouldSend) {
    return { type: 'ksef_reconciliation', fired: false, reason: 'dedup' };
  }

  await alertCritical(
    'Faktury wymagają ręcznego uzgodnienia z KSeF',
    'Numer KSeF przy statusie innym niż accepted lub lokalna blokada ROZ wymaga sprawdzenia dokumentu i stanu w KSeF. Nie oznacza to odrzucenia przez KSeF. Nie ponawiaj wysyłki ani nie zmieniaj statusu przed ręcznym uzgodnieniem.',
    {
      fields: [
        { label: 'Numer KSeF, status niezaakceptowany', value: String(acceptedMismatch.count) },
        { label: 'ROZ wstrzymane', value: String(rozHold.count) },
      ],
      link: {
        label: 'Otwórz panel administratora',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/support',
      },
    },
  );

  await markAlertDelivered(alertKey);
  return { type: 'ksef_reconciliation', fired: true };
}

/** Wiersz I5D (00148), którego oryginał sprawdzono w innym albo nieznanym środowisku KSeF. */
export const I5D_ENV_INVARIANT = 'I5D-env';

/** PR C (00156, 5.8): przegląd pliku z oznaczeniem FaktWay (I5R) czeka na operatora co najmniej tyle — alarm krytyczny `I5R-72h`. */
export const I5R_ALARM_INVARIANT = 'I5R-72h';
const I5R_ALARM_AFTER_MS = 72 * 60 * 60 * 1000;

/**
 * Inwariant do alarmu dla wiersza strażnika. I5D (00148, D-A4-1b-3 PR B,
 * decyzja 4) — faktura czeka na decyzję klienta: nie alarm, także gdy
 * powiadomienie nie doszło. E-mail „czeka na Twoją decyzję” idzie raz i nikt
 * go automatycznie nie ponawia; gdy nie doszedł — operator: „Przypomnij
 * klientowi” (raport dzienny, /admin/ksef z kolumną „Powiadomienie klienta”). Wyjątek: dane oryginału sprawdzono w innym środowisku KSeF niż
 * obecne (albo KSEF_ENV jest nieznane) — wtedy `I5D-env`, bo klient nie
 * zapisze decyzji (RPC ENV). `null` — wiersz nie alarmuje.
 *
 * PR C (00156, spec v3 5.8): `I3K` (K zapisana decyzją bez sesji UPO albo bez daty nadania) nie alarmuje
 * z monitora — to trwały sygnał w raporcie i KPI, a alarm Sentry idzie z akcji decyzji. `I5R`
 * (przegląd pliku przez operatora; klient usłyszał „damy znać”) alarmuje dopiero po 72 h od ostatniego
 * udanego sprawdzenia (`detail.checked_at`): młodsze `checked_at` → `null`; brak albo nieczytelna wartość →
 * `I5R-72h` od razu (fail-closed: nie wiemy, od kiedy klient czeka). Zegar liczy od ostatniego sprawdzenia:
 * „Tylko uzgodnij”, które pobierze plik, zapisuje nowe `checkedAt` i zaczyna 72 h od nowa (nowa ocena
 * = nowy przegląd).
 */
function alertingInvariant(row: { invariant: string; detail?: unknown }, environment: string | null, now: number): string | null {
  const detail = typeof row.detail === 'object' && row.detail !== null ? (row.detail as Record<string, unknown>) : null;
  switch (row.invariant) {
    case 'I5D':
      return environment !== null && detail?.env === environment ? null : I5D_ENV_INVARIANT;
    case 'I3K':
      return null;
    case 'I5R': {
      const checkedAt = typeof detail?.checked_at === 'string' ? Date.parse(detail.checked_at) : Number.NaN;
      return Number.isNaN(checkedAt) || now - checkedAt >= I5R_ALARM_AFTER_MS ? I5R_ALARM_INVARIANT : null;
    }
    default:
      return row.invariant;
  }
}

/**
 * W3 / cykl życia faktury (PR 4b): naruszenia strażnika `ksef_lifecycle_violations()`
 * (00131). I1 i klasa transient mają automat w `cron.ksef-lifecycle-reconcile`;
 * reszta (I2 sending ponad dzierżawę, I3 accepted bez UPO/XML, I4 failed bez
 * kodu, I5 stary wpis sent, I9 failed z numerem) to praca operatora w /admin/ksef.
 * I5D (00148) — faktura czeka na decyzję klienta: nie alarm (e-mail idzie raz
 * i nie jest ponawiany; gdy nie doszedł — operator: „Przypomnij klientowi” —
 * widzi fakturę w raporcie i w /admin/ksef); I5D-env — alarm, bo klient nie
 * zapisze decyzji. PR C (00156): I5R (przegląd pliku) — alarm `I5R-72h` po 72 h,
 * I3K — bez alarmu z monitora (patrz `alertingInvariant`).
 */
export async function checkKsefLifecycleViolations(): Promise<AlertCheckResult> {
  const { data, error } = await createAdminClient().rpc('ksef_lifecycle_violations');
  if (error) throw new Error(`ksef_lifecycle_violations: ${error.message}`);
  const environment = configuredKsefEnvironment();
  const now = Date.now();
  const alerting = ((data ?? []) as Array<{ invariant: string; detail?: unknown }>)
    .map((row) => alertingInvariant(row, environment, now))
    .filter((inv): inv is string => inv !== null);
  if (alerting.length === 0) {
    return { type: 'ksef_lifecycle_violations', fired: false };
  }
  const counts = new Map<string, number>();
  for (const inv of alerting) counts.set(inv, (counts.get(inv) ?? 0) + 1);
  const invariants = [...counts.keys()].sort();
  // Nowy inwariant ma alarmować od razu, nawet gdy inny poszedł w oknie dedup.
  const alertKey = `ksef_lifecycle_violations:${invariants.join('+')}`;
  if (!(await shouldSendAlert(alertKey))) {
    return { type: 'ksef_lifecycle_violations', fired: false, reason: 'dedup' };
  }
  await alertCritical(
    'Strażnik cyklu życia faktury: naruszenia',
    'Faktury w stanie sprzecznym z cyklem życia. I1 (queued bez zlecenia) i klasę transient naprawia cron ponowień; pozostałe wymagają operatora: I2 sending ponad dzierżawę, I3 accepted bez UPO/XML, I4 failed bez kodu z katalogu, I5 wpis sent starszy niż 48 h, I9 failed z numerem KSeF. ' +
      OPERATOR_DUPLICATE_MESSAGES.i5dEnv +
      (counts.has(I5R_ALARM_INVARIANT) ? ` ${OPERATOR_DUPLICATE_MESSAGES.i5r72h}` : ''),
    {
      fields: invariants.map((inv) => ({ label: inv, value: String(counts.get(inv)) })),
      link: {
        label: 'Otwórz /admin/ksef',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/ksef',
      },
    },
  );
  await markAlertDelivered(alertKey);
  return { type: 'ksef_lifecycle_violations', fired: true };
}

/** An uncertain email send must be reconciled before any new delivery. */
export async function checkStaleDunningNotifications(): Promise<AlertCheckResult> {
  const cutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const { count, error } = await createAdminClient()
    .from('billing_notifications')
    .select('id', { count: 'exact', head: true })
    .eq('kind', 'payment_failed')
    .eq('status', 'sending')
    .lt('sent_at', cutoffIso);

  if (error || count === null) {
    throw error ?? new Error('Stale dunning notification count unavailable');
  }
  if (count === 0) return { type: 'stale_dunning_notifications', fired: false };

  const shouldSend = await shouldSendAlert('stale_dunning_notifications');
  if (!shouldSend) {
    return { type: 'stale_dunning_notifications', fired: false, reason: 'dedup' };
  }

  await alertCritical(
    'Powiadomienia o nieudanej płatności wymagają uzgodnienia',
    'Co najmniej jedna próba wysyłki pozostaje w sending ponad 15 minut. Sprawdź aktualną płatność i wynik wysyłki w Resend przed zmianą statusu; nie ponawiaj wysyłki automatycznie.',
    {
      fields: [
        { label: 'Próby > 15 min', value: String(count) },
        { label: 'Próg', value: '15 min' },
      ],
      link: {
        label: 'Otwórz panel administratora',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/support',
      },
    },
  );

  await markAlertDelivered('stale_dunning_notifications');
  return { type: 'stale_dunning_notifications', fired: true };
}

/** Nieaktualna kopia nie budzi w nocy co 30 min — przypomnienie raz na 6 h. */
const STALE_BACKUP_DEDUP_TTL_SECONDS = 6 * 60 * 60;

/**
 * Najnowsza udana kopia bazy starsza niż 26 h (AUD-37). Łapie też cron, który
 * przestał się uruchamiać — wtedy snapshot nie zgłasza żadnej porażki.
 */
export async function checkStaleBackup(): Promise<AlertCheckResult> {
  const { data, error } = await createAdminClient()
    .from('backup_log')
    .select('started_at')
    .eq('status', 'success')
    .order('started_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;

  const newestAt = (data as { started_at: string } | null)?.started_at ?? null;
  if (!isBackupStale(newestAt)) return { type: 'stale_backup', fired: false };

  const shouldSend = await shouldSendAlert('stale_backup');
  if (!shouldSend) return { type: 'stale_backup', fired: false, reason: 'dedup' };

  const age = backupAgeHours(newestAt);
  await alertCritical(
    'Kopia bazy jest nieaktualna',
    'Nocny snapshot bazy nie powstał. Sprawdź workera (kolejka cron.daily-db-snapshot), wpisy w backup_log i Sentry. Do czasu naprawy zrób kopię ręcznie według docs/runbooks/backup-restore.md.',
    {
      fields: [
        {
          label: 'Najnowsza udana kopia',
          value: age === null ? 'brak' : `${Math.floor(age)} h temu`,
        },
        { label: 'Próg', value: `${MAX_BACKUP_AGE_HOURS} h` },
      ],
    },
  );

  await markAlertDelivered('stale_backup', STALE_BACKUP_DEDUP_TTL_SECONDS);
  return { type: 'stale_backup', fired: true };
}

/** Błędy certyfikatu naprawia klient; tyle firm i taki udział to już podejrzenie, że winny jest nasz klucz. */
const INBOX_CREDENTIALS_SUSPICIOUS_MIN = 3;
const INBOX_CREDENTIALS_SUSPICIOUS_SHARE = 0.2;

/**
 * Zaległość skrzynki KSeF (AUD-18). Próg to opóźnienie względem harmonogramu
 * firmy, nie stała liczba godzin: firma zimna po 5 h jest w normie, firma gorąca
 * po 2 h nie. Liczy baza (00160), więc alarm działa też ponad limitem 1000 wierszy
 * odpowiedzi. Firmy usunięte, nieaktywne i z wygasłym certyfikatem nie budzą:
 * tych nikt nie odpytuje. W alarmie liczby, bez NIP.
 */
export async function checkStaleInboxSync(): Promise<AlertCheckResult> {
  const environment = configuredKsefEnvironment();
  if (!environment) return { type: 'stale_inbox_sync', fired: false };

  const counts = await readInboxAlarmCounts(environment);
  const credentialsSuspicious = counts.credentials >= INBOX_CREDENTIALS_SUSPICIOUS_MIN
    && counts.credentials >= counts.live * INBOX_CREDENTIALS_SUSPICIOUS_SHARE;
  if (counts.overdue + counts.failing + counts.hwmBehind + counts.unscheduled === 0 && !credentialsSuspicious) {
    return { type: 'stale_inbox_sync', fired: false };
  }

  const shouldSend = await shouldSendAlert('stale_inbox_sync');
  if (!shouldSend) return { type: 'stale_inbox_sync', fired: false, reason: 'dedup' };

  await alertCritical(
    'Skrzynka KSeF nie pobiera faktur',
    'Faktury kosztowe z KSeF nie są pobierane zgodnie z harmonogramem. Sprawdź linię ksef.inbox.dispatch w logu workera, kolejkę inbox.poll.tenant i Sentry (docs/runbooks/skrzynka-ksef-pojemnosc.md). Po naprawie skrzynka sama nadrobi zaległość od ostatniego pełnego przebiegu.',
    {
      fields: [
        { label: `Termin minął ponad ${Math.round(INBOX_ALARM_OVERDUE_MS / 60_000)} min temu`, value: String(counts.overdue) },
        { label: 'Błędy po stronie KSeF albo naszej, bez sukcesu ponad normę poziomu', value: String(counts.failing) },
        { label: 'HWM stoi ponad normę poziomu', value: String(counts.hwmBehind) },
        { label: 'Bez harmonogramu (nikt nie odpytuje)', value: String(counts.unscheduled) },
        { label: 'Podejrzane błędy certyfikatu', value: credentialsSuspicious ? String(counts.credentials) : '0' },
        { label: 'Firmy z 429 w ostatniej godzinie', value: String(counts.rateLimited) },
        { label: 'Żywe firmy z KSeF', value: String(counts.live) },
      ],
    },
  );

  await markAlertDelivered('stale_inbox_sync');
  return { type: 'stale_inbox_sync', fired: true };
}

// ═══════════════════════════════════════════════════════════════
// Synchronizacja historii KSeF (decyzja Bartosza 22.10.2026, 00155)
// ═══════════════════════════════════════════════════════════════

/** Przebieg historii bez sukcesu dłużej niż tyle godzin = alarm „stoi”. */
export const KSEF_HISTORY_STALE_HOURS = 6;
/** Zaległość bez postępu dłużej niż tyle godzin = alarm. */
export const KSEF_HISTORY_BACKFILL_STUCK_HOURS = 24;
/** Błędy poświadczeń naprawia klient — chyba że jest ich podejrzanie dużo. */
const KSEF_HISTORY_CLIENT_FIXABLE = new Set(['credentials', 'certificate_expired', 'permission']);
/** Powody zablokowania, które wymagają operatora (reszta ma ścieżkę klienta albo czeka na KSeF). */
export const KSEF_HISTORY_OPERATOR_REASONS = [
  'parse_failed', 'local_conflict', 'number_taken_local', 'file_import_mismatch', 'own_send_unresolved',
  'save_failed', 'repair_failed', 'download_failed', 'archive_conflict', 'metadata_mismatch',
] as const;
const KSEF_HISTORY_BLOCKED_TTL_SECONDS = 24 * 60 * 60;

interface HistoryStreamAlertRow {
  tenant_id: string;
  direction: 'outgoing' | 'incoming';
  created_at: string;
  backfill_completed_at: string | null;
  backfill_issue: string | null;
  backfill_progress_at: string | null;
  last_success_at: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  paused_until: string | null;
  rate_limit_hits: number;
  client_paused_at: string | null;
}

export interface KsefHistoryStaleClasses {
  noStartOutgoing: number;
  noStartIncoming: number;
  stalled: number;
  backfillStuck: number;
  credentialsSuspicious: number;
}

/** Klasy alarmu „historia stoi” (czysta funkcja — testy). W wyniku tylko liczby. */
export function ksefHistoryStaleClasses(input: {
  tenants: Array<{ id: string; ksef_verified_at: string | null }>;
  streams: HistoryStreamAlertRow[];
  cursors: Array<{ tenant_id: string; last_page_at: string | null }>;
  now: number;
}): KsefHistoryStaleClasses {
  const { tenants, streams, cursors, now } = input;
  const hour = 3_600_000;
  const out: KsefHistoryStaleClasses = { noStartOutgoing: 0, noStartIncoming: 0, stalled: 0, backfillStuck: 0, credentialsSuspicious: 0 };
  const lastPage = new Map(cursors.map((c) => [c.tenant_id, c.last_page_at] as const));
  const allOutgoing = streams.filter((s) => s.direction === 'outgoing');
  const credentialStreams = allOutgoing.filter((s) => s.last_error_code === 'credentials');
  let inboxWorksDespiteCredentials = 0;

  for (const tenant of tenants) {
    const outgoing = streams.find((s) => s.tenant_id === tenant.id && s.direction === 'outgoing');
    const incoming = streams.find((s) => s.tenant_id === tenant.id && s.direction === 'incoming');
    if (outgoing?.client_paused_at) continue;
    if (!outgoing) {
      if (tenant.ksef_verified_at && Date.parse(tenant.ksef_verified_at) < now - hour) out.noStartOutgoing += 1;
      continue;
    }
    if (!incoming && Date.parse(outgoing.created_at) < now - 2 * hour) out.noStartIncoming += 1;

    const lastOk = Date.parse(outgoing.last_success_at ?? outgoing.created_at);
    const clientFixable = outgoing.last_error_code !== null && KSEF_HISTORY_CLIENT_FIXABLE.has(outgoing.last_error_code);
    const rateLimited = outgoing.paused_until !== null && Date.parse(outgoing.paused_until) > now;
    const longRateLimit = rateLimited && (outgoing.rate_limit_hits >= 4
      || Date.parse(outgoing.paused_until!) > now + KSEF_HISTORY_STALE_HOURS * hour);
    if (lastOk < now - KSEF_HISTORY_STALE_HOURS * hour && !clientFixable && (!rateLimited || longRateLimit)) {
      out.stalled += 1;
    }
    for (const stream of [outgoing, incoming]) {
      if (!stream || stream.backfill_completed_at || stream.backfill_issue === 'capacity') continue;
      const progress = Date.parse(stream.backfill_progress_at ?? stream.created_at);
      if (progress < now - KSEF_HISTORY_BACKFILL_STUCK_HOURS * hour) out.backfillStuck += 1;
    }
    if (outgoing.last_error_code === 'credentials' && outgoing.last_error_at) {
      const page = lastPage.get(tenant.id);
      // Skrzynka tej firmy pobiera faktury tym samym certyfikatem — błąd jest po naszej stronie.
      if (page && Date.parse(page) > Date.parse(outgoing.last_error_at)) inboxWorksDespiteCredentials += 1;
    }
  }
  const manyCredentialErrors = credentialStreams.length >= 3
    && allOutgoing.length > 0 && credentialStreams.length / allOutgoing.length >= 0.2;
  out.credentialsSuspicious = manyCredentialErrors ? credentialStreams.length : inboxWorksDespiteCredentials;
  return out;
}

/**
 * Historia KSeF stoi (punkt 5 i 8 krytyki): strumienie nie wystartowały,
 * przebieg nie ma sukcesu od 6 h (poza błędami, które naprawia klient,
 * i krótką pauzą po 429), zaległość bez postępu od doby, podejrzane błędy
 * poświadczeń. Firmy wstrzymane przez klienta — pomijane.
 */
export async function checkStaleKsefHistorySync(): Promise<AlertCheckResult> {
  const type = 'stale_ksef_history_sync';
  const environment = configuredKsefEnvironment();
  if (!environment) return { type, fired: false };
  const supabase = createAdminClient();
  const [tenantsRes, streamsRes, cursorsRes] = await Promise.all([
    supabase.from('tenants').select('id, ksef_verified_at')
      .not('ksef_credentials_encrypted', 'is', null)
      .not('ksef_verified_at', 'is', null)
      .eq('ksef_verified_environment', environment)
      .is('deleted_at', null)
      .eq('is_active', true),
    supabase.from('ksef_history_sync')
      .select('tenant_id, direction, created_at, backfill_completed_at, backfill_issue, backfill_progress_at, last_success_at, last_error_code, last_error_at, paused_until, rate_limit_hits, client_paused_at')
      .eq('environment', environment),
    supabase.from('ksef_inbox_cursor').select('tenant_id, last_page_at'),
  ]);
  for (const r of [tenantsRes, streamsRes, cursorsRes]) if (r.error) throw r.error;
  const classes = ksefHistoryStaleClasses({
    tenants: (tenantsRes.data ?? []) as Array<{ id: string; ksef_verified_at: string | null }>,
    streams: (streamsRes.data ?? []) as HistoryStreamAlertRow[],
    cursors: (cursorsRes.data ?? []) as Array<{ tenant_id: string; last_page_at: string | null }>,
    now: Date.now(),
  });
  const total = Object.values(classes).reduce((a, b) => a + b, 0);
  if (total === 0) return { type, fired: false };

  if (!(await shouldSendAlert(type))) return { type, fired: false, reason: 'dedup' };
  await alertCritical(
    'Synchronizacja historii KSeF stoi',
    'Synchronizacja historii KSeF stoi. Sprawdź `scripts/ops/ksef-historia.sh stan`, kolejkę ksef.history-sync.tenant i cron.ksef-history-sync, Sentry. Po naprawie pobieranie wznowi się od zapisanego miejsca (docs/runbooks/synchronizacja-historii-ksef.md).',
    {
      fields: [
        { label: 'Bez startu sprzedaży (> 1 h od weryfikacji)', value: String(classes.noStartOutgoing) },
        { label: 'Bez startu zakupów (> 2 h; zwykle przyczynę pokazuje stale_inbox_sync)', value: String(classes.noStartIncoming) },
        { label: `Bez sukcesu > ${KSEF_HISTORY_STALE_HOURS} h`, value: String(classes.stalled) },
        { label: `Zaległość bez postępu > ${KSEF_HISTORY_BACKFILL_STUCK_HOURS} h`, value: String(classes.backfillStuck) },
        { label: 'Podejrzane błędy poświadczeń', value: String(classes.credentialsSuspicious) },
      ],
    },
  );
  await markAlertDelivered(type);
  return { type, fired: true };
}

/**
 * Faktury historii KSeF, których nie pobraliśmy z powodu wymagającego
 * operatora, i strumienie przy limicie dziennika — raz na dobę.
 */
export async function checkKsefHistoryBlocked(): Promise<AlertCheckResult> {
  const type = 'ksef_history_blocked';
  const environment = configuredKsefEnvironment();
  if (!environment) return { type, fired: false };
  const supabase = createAdminClient();
  const [countsRes, capacityRes] = await Promise.all([
    supabase.from('ksef_history_item_counts')
      .select('reason_code, item_count')
      .eq('environment', environment)
      .eq('status', 'blocked')
      .in('reason_code', [...KSEF_HISTORY_OPERATOR_REASONS]),
    supabase.from('ksef_history_sync')
      .select('id', { count: 'exact', head: true })
      .eq('environment', environment)
      .eq('backfill_issue', 'capacity'),
  ]);
  if (countsRes.error) throw countsRes.error;
  if (capacityRes.error || typeof capacityRes.count !== 'number') {
    throw capacityRes.error ?? new Error('ksef_history_sync capacity count unavailable');
  }
  const byReason = new Map<string, number>();
  for (const row of (countsRes.data ?? []) as Array<{ reason_code: string | null; item_count: number }>) {
    if (!row.reason_code) continue;
    byReason.set(row.reason_code, (byReason.get(row.reason_code) ?? 0) + (Number(row.item_count) || 0));
  }
  const blocked = [...byReason.values()].reduce((a, b) => a + b, 0);
  const capacity = capacityRes.count;
  if (blocked + capacity === 0) return { type, fired: false };

  if (!(await shouldSendAlert(type))) return { type, fired: false, reason: 'dedup' };
  await alertCritical(
    'Historia KSeF: faktury do sprawdzenia',
    'Synchronizacja historii KSeF odłożyła faktury, które wymagają operatora. Lista: `scripts/ops/ksef-historia.sh pozycje <firma>`; po wyjaśnieniu `odblokuj <firma> <powód> --tak` (docs/runbooks/synchronizacja-historii-ksef.md).',
    {
      fields: [
        ...[...byReason.entries()].sort(([a], [b]) => a.localeCompare(b))
          .map(([reason, count]) => ({ label: reason, value: String(count) })),
        { label: 'Strumienie przy limicie 25 000', value: String(capacity) },
      ],
    },
  );
  await markAlertDelivered(type, KSEF_HISTORY_BLOCKED_TTL_SECONDS);
  return { type, fired: true };
}

/** Wiele firm z 429 w ostatniej godzinie — ten sam warunek co bezpiecznik fan-outu. */
export async function checkKsefHistoryRateLimited(): Promise<AlertCheckResult> {
  const type = 'ksef_history_rate_limited';
  const environment = configuredKsefEnvironment();
  if (!environment) return { type, fired: false };
  const { count, error } = await createAdminClient()
    .from('ksef_history_sync')
    .select('id', { count: 'exact', head: true })
    .eq('environment', environment)
    .eq('direction', 'outgoing')
    .gte('rate_limited_at', new Date(Date.now() - 60 * 60 * 1000).toISOString());
  if (error || typeof count !== 'number') throw error ?? new Error('ksef_history_sync rate limit count unavailable');
  if (count < GLOBAL_429_TENANTS) return { type, fired: false };

  if (!(await shouldSendAlert(type))) return { type, fired: false, reason: 'dedup' };
  await alertCritical(
    'Historia KSeF: KSeF ogranicza tempo',
    // L1a: 429 zatrzymuje całą firmę (`lib/ksef/rate-limit-pause.ts`), więc
    // dawne „wysyłka i skrzynka działają” nie jest już prawdą dla tych firm.
    'KSeF ogranicza tempo wielu firmom — pobieranie historii wstrzymane automatycznie, żeby nie ryzykować blokady adresu. Firma z 429 czeka w całości (wysyłka, UPO, skrzynka i historia) do końca pauzy z `Retry-After` i rusza sama; pozostałe firmy działają, a przy 429 u wielu firm naraz wysyłka zwalnia. Sprawdź `ksef-historia.sh stan`; w razie potrzeby `wstrzymaj-wszystko`.',
    { fields: [{ label: 'Firmy z 429 w ostatniej godzinie', value: String(count) }] },
  );
  await markAlertDelivered(type);
  return { type, fired: true };
}

// ═══════════════════════════════════════════════════════════════
// OCR: seria nieudanych odczytów (LIM-05, ustalenie z #800)
// ═══════════════════════════════════════════════════════════════

/**
 * Okno alarmu OCR, liczone po końcu odczytu: `completed_at` ustawiają oba
 * zapisy porażki i oba zapisy sukcesu w `process-ocr.ts`, więc zdjęcie
 * wgrane przed oknem, a skończone w nim, też się liczy. Górna granica okna
 * (teraz) nie wpuszcza wierszy z datą z przyszłości. Kolejka
 * `ocr.process-photo` czyta zdjęcia po kolei, a zawieszone wywołanie trzyma
 * ją ok. 241 s (2 próby po 120 s, `ANTHROPIC_WORKER_LIMITS`): w 5 min
 * (okno `inngest_failures`) mieszczą się 1–2 porażki, w godzinie do ok. 15.
 */
const OCR_ALARM_WINDOW_MS = 60 * 60 * 1000;
/**
 * Tyle limitów czasu w oknie to zawieszony dostawca modelu albo magazyn
 * plików, który stanął w trakcie przesyłania (gniazdo bez ruchu), nie jeden
 * duży plik. Magazyn, który w ogóle nie odpowiada (`StorageTimeoutError`,
 * bez „timed out” w treści), liczy się tylko do zwykłych porażek.
 */
const OCR_TIMEOUT_ALARM_MIN = 3;
/**
 * Pozostałe porażki niezależne od dokumentu (529 i 5xx po ponowieniu, 429,
 * błąd magazynu plików albo bazy): jedna czy dwie bywają przejściowe, stąd
 * próg 5. Do tego porażek musi być więcej niż udanych odczytów, żeby zwykły
 * odsetek porażek w ruchliwej godzinie milczał. Jedno wgranie to jeden
 * wiersz (`accept-upload.ts`): ponowienie joba i powtórka z telefonu z tym
 * samym kluczem zmieniają ten sam, a ponowne wgranie zakłada nowy. Porażki
 * zależne od dokumentu do licznika nie wchodzą.
 */
const OCR_FAILURE_ALARM_MIN = 5;
/**
 * Błąd konta u dostawcy (klucz, środki, model) nie mija sam, więc alarm od
 * pierwszej porażki.
 */
const OCR_PROVIDER_ACCOUNT_ALARM_MIN = 1;
/**
 * Odmowy z dziennego i miesięcznego limitu firmy (`checkTenantAiBudget`):
 * zachowanie produktu, nie awaria (paczka paragonów ponad 40 odczytów w dobie
 * daje serię takich odmów u jednej firmy). Odmowa po błędzie odczytu zużycia
 * („chwilowo niedostępne”) dotyka wszystkich firm i się liczy. Wzorzec ILIKE;
 * `tests/unit/alarm-ocr-na-biezaco.test.ts` sprawdza go na prawdziwych
 * komunikatach budżetu.
 */
export const OCR_TENANT_LIMIT_ERROR_PATTERN = 'Wykorzystano%limit odczytu dokumentów%';
/**
 * Porażki zależne od dokumentu, nie od dostawcy: model nie oddał danych
 * w umówionej postaci (brak tekstu, zły JSON, niezgodność ze schematem) albo
 * zdjęcie ma ponad 8000 px. Seria takich porażek to paczka nieczytelnych
 * dokumentów jednej firmy, nie awaria. Model jest przypięty (`OCR_MODEL`),
 * więc zmiana jego odpowiedzi przychodzi z wdrożeniem albo zmianą zmiennych,
 * nie sama w nocy. Wzorce ILIKE na początek komunikatów z `lib/ocr/engine.ts`
 * i `IMAGE_TOO_LARGE_MESSAGE`; test sprawdza je na komunikatach z prawdziwej
 * ścieżki silnika.
 */
export const OCR_DOCUMENT_ERROR_PATTERNS = [
  'Brak text response z Claude%',
  'Claude zwrócił nieprawidłowy JSON:%',
  'Schema validation:%',
  'Zdjęcie ma ponad 8000 px%',
] as const;
/**
 * Błąd konta u dostawcy modelu. Komunikat SDK to „<status> <treść odpowiedzi
 * w JSON>”: 401 zły albo odwołany klucz, 402 płatności, 403 brak uprawnień,
 * 404 model niedostępny (także zły `ANTHROPIC_OCR_MODEL`), 400 z „credit
 * balance” brak środków, 429 z `enforced_spend_limit_reached` miesięczny limit
 * wydatków (dokument błędów API: `error.details.error_code`; zwykłe 429 mija
 * samo i liczy się do porażek). Dokument nie podaje treści komunikatu ani nie
 * opisuje limitu ustawionego przez organizację, więc limit wydatków łapie też
 * sam tekst „specified API usage limits”, bez względu na status (wcześniej API
 * oddawało go jako 400). Do tego brak klucza w zmiennych (`getAnthropic`).
 * Wzorce idą do `or` PostgREST, więc bez znaków `,.:()` (jego składnia) i bez
 * `_` (w ILIKE dowolny znak).
 */
export const OCR_PROVIDER_ACCOUNT_ERROR_PATTERNS = [
  '401 %',
  '402 %',
  '403 %',
  '404 %',
  '400 %credit balance%',
  '429 %enforced%spend%limit%reached%',
  '%specified API usage limits%',
  'ANTHROPIC%API%KEY missing',
] as const;

interface OcrCountResponse {
  count: number | null;
  error: { message?: string } | null;
  status: number;
}

/**
 * Błąd albo brak liczby to nie zero: kontrola rzuca, a `captureAndReturn`
 * zgłasza to do Sentry. Przy `head: true` odpowiedź nie ma treści, więc
 * postgrest-js przy błędzie HTTP daje pusty komunikat bez kodu (kod Postgresa,
 * np. 57014, widać tylko w logu PostgREST), a 404 zamienia w 204 bez liczby.
 * Niepusty komunikat pochodzi więc tylko od klienta (status 0: błąd sieci albo
 * limit czasu z `lib/supabase/fetch-timeout.ts`), nigdy z wierszy.
 */
function ocrCount(metric: string, res: OcrCountResponse): number {
  if (res.error || !Number.isInteger(res.count)) {
    const cause = res.error?.message ? ': ' + res.error.message.slice(0, 200) : '';
    throw new Error('Licznik OCR ' + metric + ' bez danych (HTTP ' + res.status + cause + ')');
  }
  return res.count as number;
}

/**
 * Seria nieudanych odczytów OCR. `inngest_failures` jej nie widzi, bo job po
 * `mark-failed` kończy się sukcesem. Same liczby: `error_message` (bywa w nim
 * treść paragonu) służy tylko filtrom w bazie i nie trafia do alarmu.
 * Liczniki zakładają niepusty `error_message` przy statusie `failed` (dają go
 * oba zapisy porażki w `process-ocr.ts`): NULL nie spełnia `NOT ILIKE`, więc
 * taki wiersz wypadłby z liczników. Zadań porzuconych przez pg-boss (wiersz
 * zostaje w `processing`, bez `completed_at`) kontrola nie widzi; pilnuje ich
 * heartbeat (`lib/jobs/jobs-health.ts`).
 */
export async function checkOcrFailures(): Promise<AlertCheckResult> {
  const type = 'ocr_failures';
  const supabase = createAdminClient();
  const nowMs = Date.now();
  const sinceIso = new Date(nowMs - OCR_ALARM_WINDOW_MS).toISOString();
  const untilIso = new Date(nowMs).toISOString();
  const ended = (status: 'failed' | 'completed') =>
    supabase
      .from('ocr_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('status', status)
      .gte('completed_at', sinceIso)
      .lte('completed_at', untilIso);
  // Porażki, które mówią coś o dostawcy albo infrastrukturze: bez odmów
  // z limitu firmy i bez porażek zależnych od dokumentu. Kolejne filtry
  // na tej samej kolumnie PostgREST łączy przez AND.
  const counted = () => {
    let query = ended('failed').not('error_message', 'ilike', OCR_TENANT_LIMIT_ERROR_PATTERN);
    for (const pattern of OCR_DOCUMENT_ERROR_PATTERNS) {
      query = query.not('error_message', 'ilike', pattern);
    }
    return query;
  };

  const failed = ocrCount('failed', await counted());
  // Najniższy próg to jeden błąd konta, więc godzina bez porażek liczonych to jedno zapytanie.
  if (failed < OCR_PROVIDER_ACCOUNT_ALARM_MIN) return { type, fired: false };

  const [timedOutRes, accountRes, completedRes] = await Promise.all([
    counted().ilike('error_message', OCR_TIMEOUT_ERROR_PATTERN),
    counted().or(OCR_PROVIDER_ACCOUNT_ERROR_PATTERNS.map((p) => 'error_message.ilike.' + p).join(',')),
    ended('completed'),
  ]);
  const timedOut = ocrCount('timed_out', timedOutRes);
  const accountErrors = ocrCount('provider_account', accountRes);
  const completed = ocrCount('completed', completedRes);
  const account = accountErrors >= OCR_PROVIDER_ACCOUNT_ALARM_MIN;
  const hung = timedOut >= OCR_TIMEOUT_ALARM_MIN;
  const failing = failed >= OCR_FAILURE_ALARM_MIN && failed > completed;
  if (!account && !hung && !failing) return { type, fired: false };

  if (!(await shouldSendAlert(type))) return { type, fired: false, reason: 'dedup' };
  await alertCritical(
    'OCR: seria nieudanych odczytów',
    'Odczyty zdjęć kosztów z ostatniej godziny padają: błąd konta u dostawcy modelu (klucz, ' +
      'środki, model), co najmniej ' + OCR_TIMEOUT_ALARM_MIN + ' z limitem czasu albo co najmniej ' +
      OCR_FAILURE_ALARM_MIN + ' porażek i więcej porażek niż udanych odczytów. Nie liczą się ' +
      'odmowy z limitu firmy ani porażki zależne od dokumentu (nieczytelny dokument, za duże ' +
      'zdjęcie). Sprawdź dostawcę modelu (status Anthropic, klucz API, środki i limit wydatków ' +
      'na koncie), magazyn plików i logi workera (`ocr.process-photo`).',
    {
      fields: [
        { label: 'Nieudane (60 min)', value: String(failed) },
        { label: 'W tym limit czasu', value: String(timedOut) },
        { label: 'W tym błąd konta (klucz, środki, model)', value: String(accountErrors) },
        { label: 'Udane (60 min)', value: String(completed) },
      ],
      link: {
        label: 'Otwórz /admin/system',
        url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/system',
      },
    },
  );
  await markAlertDelivered(type);
  return { type, fired: true };
}

/**
 * Runner joba (worker pg-boss).
 * Rejestracja pg-boss: lib/jobs/handlers/package-b.ts
 */
export async function runCriticalAlertsMonitor({ step }: JobContext) {
    const results = await Promise.all([
      step.run('check-ksef', () => checkKsefDowntime().catch(captureAndReturn('ksef_down'))),
      step.run('check-offline', () =>
        checkOfflineQueueBacklog().catch(captureAndReturn('offline_backlog')),
      ),
      step.run('check-offline-environment', () =>
        checkBlockedKsefOfflineQueue().catch(captureAndReturn('offline_environment_blocked')),
      ),
      step.run('check-inngest', () =>
        checkInngestFailures().catch(captureAndReturn('inngest_failures')),
      ),
      step.run('check-payments', () =>
        checkPaymentFailures().catch(captureAndReturn('payment_failures')),
      ),
      step.run('check-stale-refunds', () =>
        checkStaleRefundOperations().catch(captureAndReturn('stale_refund_operations')),
      ),
      step.run('check-stale-webhooks', () =>
        checkStaleStripeWebhookEvents().catch(captureAndReturn('stale_stripe_webhooks')),
      ),
      step.run('check-financial-cases', () =>
        checkOpenStripeFinancialCases().catch(captureAndReturn('open_stripe_financial_cases')),
      ),
      step.run('check-checkout-attempts', () =>
        checkStaleStripeCheckoutAttempts().catch(captureAndReturn('stale_stripe_checkout_attempts')),
      ),
      step.run('check-customer-attempts', () =>
        checkStaleStripeCustomerAttempts().catch(captureAndReturn('stale_stripe_customer_attempts')),
      ),
      step.run('check-stale-dunning-notifications', () =>
        checkStaleDunningNotifications().catch(captureAndReturn('stale_dunning_notifications')),
      ),
      step.run('check-stale-ksef-sending-invoices', () =>
        checkStaleKsefSendingInvoices().catch(captureAndReturn('stale_ksef_sending_invoices')),
      ),
      step.run('check-stale-billing-vat-enqueues', () =>
        checkStaleBillingVatEnqueues().catch(captureAndReturn('stale_billing_vat_enqueues')),
      ),
      step.run('check-paid-without-vat-invoice', () =>
        checkPaidWithoutVatInvoice().catch(captureAndReturn('paid_without_vat_invoice')),
      ),
      step.run('check-ksef-reconciliation', () =>
        checkKsefReconciliationAnomalies().catch(captureAndReturn('ksef_reconciliation')),
      ),
      step.run('check-ksef-lifecycle', () =>
        checkKsefLifecycleViolations().catch(captureAndReturn('ksef_lifecycle_violations')),
      ),
      step.run('check-stale-backup', () =>
        checkStaleBackup().catch(captureAndReturn('stale_backup')),
      ),
      step.run('check-stale-inbox-sync', () =>
        checkStaleInboxSync().catch(captureAndReturn('stale_inbox_sync')),
      ),
      // Synchronizacja historii KSeF (decyzja Bartosza 22.10.2026): 18 → 21.
      step.run('check-stale-ksef-history-sync', () =>
        checkStaleKsefHistorySync().catch(captureAndReturn('stale_ksef_history_sync')),
      ),
      step.run('check-ksef-history-blocked', () =>
        checkKsefHistoryBlocked().catch(captureAndReturn('ksef_history_blocked')),
      ),
      step.run('check-ksef-history-rate-limited', () =>
        checkKsefHistoryRateLimited().catch(captureAndReturn('ksef_history_rate_limited')),
      ),
      // Seria nieudanych odczytów OCR (LIM-05, ustalenie z #800): 21 → 22.
      step.run('check-ocr-failures', () =>
        checkOcrFailures().catch(captureAndReturn('ocr_failures')),
      ),
    ]);

    // Plan usprawnień 3.5: odpalone alarmy zakładają issue na GitHubie, obok
    // Slacka i Telegrama (te poszły już w kontrolach). Do GitHuba idzie tylko
    // kod i źródło; moduł nigdy nie rzuca, a `.catch` chroni wynik monitora.
    const fired = results.filter((r) => r.fired);
    if (fired.length > 0) {
      await step.run('report-github-issues', () =>
        reportCriticalIssues(
          fired.map((r) => ({ code: r.type, source: CRITICAL_ISSUE_SOURCE_MONITOR })),
        ).catch((err: unknown) => {
          Sentry.captureException(err, { tags: { area: 'observability.critical-alerts.github' } });
          return null;
        }),
      );
    }

    return {
      checked: results.length,
      fired: fired.length,
      details: results,
    };
}

function captureAndReturn(type: string): (err: unknown) => AlertCheckResult {
  return (err) => {
    Sentry.captureException(err, {
      tags: { area: 'observability.critical-alerts', alertType: type },
    });
    return { type, fired: false, reason: 'check-error' };
  };
}
