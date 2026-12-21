/**
 * Daily summary email (Faza 27).
 *
 * Codziennie 06:00 PL wysyła operatorowi (ADMIN_EMAILS) raport dzienny:
 * signups, faktury (issued/accepted/failed), KSeF uptime, payments, errors,
 * udane i nieudane odczyty OCR z osobną liczbą limitów czasu (LIM-05).
 * Licznik, którego baza nie podała (`null`), raport pokazuje jako „brak
 * danych” z ostrzeżeniem, nigdy jako 0, a progi nie biorą go za 0.
 *
 * Dlaczego email zamiast Slack: szczegółowe metryki w mailu są bardziej
 * skanowalne niż wall of text w Slack. Slack #metrics dostaje tylko
 * critical KPI summary (przez Krok 6 = weekly review).
 *
 * Idempotency: cron leci raz dziennie, brak retry-loop risk. Inngest
 * gwarantuje at-most-once dla crontab triggers.
 */

import * as Sentry from '@sentry/nextjs';

import { escapeTelegramHtml, isTelegramConfigured, sendTelegramMessage } from '@/lib/alerts/telegram';
import { sendEmail } from '@/lib/email/send';
import { getDailyMetrics, type DailyMetrics } from '@/lib/observability/business-metrics';
import { readDbHealth, type DbHealth } from '@/lib/observability/db-health';

import type { JobContext } from '@/lib/jobs/registry';

function parseAdminEmails(): string[] {
  const raw = process.env.ADMIN_EMAILS?.trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e.includes('@'));
}

function fmtNum(n: number): string {
  return n.toLocaleString('pl-PL');
}

function fmtPln(n: number): string {
  return n.toLocaleString('pl-PL', { style: 'currency', currency: 'PLN' });
}

/** Licznik, którego baza nie podała (`null`): napis zamiast fałszywego 0. */
function fmtOrMissing(n: number | null): string {
  return n === null ? 'brak danych' : fmtNum(n);
}

/** Kwota, której baza nie podała (`null`): napis zamiast fałszywego 0 zł. */
function fmtPlnOrMissing(n: number | null): string {
  return n === null ? 'brak danych' : fmtPln(n);
}

/** Brak danych w Telegramie: z ostrzeżeniem, bo kolorów tam nie ma. */
const MISSING_WARN = '⚠️ brak danych';

/** Licznik w Telegramie: brak danych z ostrzeżeniem, liczba jak dotąd. */
function countOrWarn(n: number | null): string {
  return n === null ? MISSING_WARN : fmtNum(n);
}

/** Styl kafelka bez progu: brak danych na żółto (jak OCR), liczba bez zmian. */
function missingStyle(n: number | null): string {
  return n === null ? ' style="color:#f59e0b"' : '';
}

/** Kolor kafelka z progiem: brak danych na żółto, powyżej progu `over`, reszta czarna. */
function thresholdColor(n: number | null, limit: number, over: string): string {
  if (n === null) return '#f59e0b';
  return n > limit ? over : '#111';
}

/**
 * Przyjęte przez KSeF z odsetkiem wystawionych. Odsetek tylko z obu liczb:
 * bez liczby wystawionych raport nie zgaduje (dawniej wychodziło 100%).
 */
function acceptedValue(m: DailyMetrics): string {
  if (m.invoicesAccepted === null) return 'brak danych';
  if (m.invoicesIssued === null) return fmtNum(m.invoicesAccepted);
  const rate = m.invoicesIssued > 0 ? Math.round((m.invoicesAccepted / m.invoicesIssued) * 100) : 100;
  return `${fmtNum(m.invoicesAccepted)} (${rate}%)`;
}

/**
 * Nieudanych odczytów OCR więcej niż udanych (obie liczby z tej samej doby).
 * Tak wygląda awaria bez limitu czasu, np. odwołany klucz API albo brak
 * środków u dostawcy: udanych jest wtedy 0.
 */
function ocrMostlyFailed(m: DailyMetrics): boolean {
  return m.ocrJobsFailed !== null && m.ocrJobsCompleted !== null && m.ocrJobsFailed > m.ocrJobsCompleted;
}

function buildHtml(metrics: DailyMetrics): string {
  const periodLabel = `${new Date(metrics.period.from).toLocaleDateString('pl-PL', {
    day: '2-digit',
    month: '2-digit',
  })} → ${new Date(metrics.period.to).toLocaleDateString('pl-PL', {
    day: '2-digit',
    month: '2-digit',
  })}`;

  // Bez dziennika dostępności nie ma „100% uptime”: doba bez odczytu to nie doba bez awarii.
  const ksefStatus =
    metrics.ksefDowntimeMinutes === null
      ? '<span style="color:#f59e0b">brak danych</span>'
      : metrics.ksefDowntimeMinutes > 30
        ? `<span style="color:#dc2626;font-weight:600">${metrics.ksefDowntimeMinutes} min downtime</span>`
        : metrics.ksefDowntimeMinutes > 0
          ? `<span style="color:#f59e0b">${metrics.ksefDowntimeMinutes} min downtime</span>`
          : '<span style="color:#10b981">100% uptime</span>';

  // Próg ostrzeżenia nie bierze braku danych za 0: brak też wymaga uwagi.
  const needsAttention = [metrics.invoicesOfflineQueued, metrics.paymentsFailed].some((n) => n === null || n > 5);

  // Limit czasu to zwykle kłopot z dostawcą OCR (czerwony), tak samo przewaga
  // porażek nad udanymi. Pojedyncze porażki bywają zwykłe (nieczytelne
  // zdjęcie), więc żółty; brak danych też żółty.
  const ocrCompletedColor = metrics.ocrJobsCompleted === null ? '#f59e0b' : '#111';
  const ocrFailedColor = ocrMostlyFailed(metrics) ? '#dc2626' : metrics.ocrJobsFailed !== 0 ? '#f59e0b' : '#111';
  const ocrTimedOutColor =
    metrics.ocrJobsTimedOut === null ? '#f59e0b' : metrics.ocrJobsTimedOut > 0 ? '#dc2626' : '#111';

  return `
<!DOCTYPE html>
<html lang="pl">
<head>
  <meta charset="utf-8" />
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #f6f6f6; margin: 0; padding: 20px; }
    .container { max-width: 640px; margin: 0 auto; background: #fff; padding: 32px; border-radius: 12px; }
    h1 { color: #111; font-size: 22px; margin: 0 0 4px; }
    .period { color: #6b7280; font-size: 14px; margin: 0 0 24px; }
    .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; margin: 16px 0; }
    .stat { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px; }
    .stat-label { color: #6b7280; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; margin: 0; }
    .stat-value { color: #111; font-size: 20px; font-weight: 600; margin: 4px 0 0; }
    h2 { color: #374151; font-size: 14px; text-transform: uppercase; letter-spacing: 0.05em; margin: 24px 0 8px; }
    .warning { background: #fef3c7; border: 1px solid #fde68a; padding: 12px; border-radius: 8px; margin: 16px 0; color: #92400e; font-size: 14px; }
    .footer { color: #9ca3af; font-size: 11px; margin-top: 32px; border-top: 1px solid #e5e7eb; padding-top: 12px; }
  </style>
</head>
<body>
  <div class="container">
    <h1>📊 Daily summary — FaktWay</h1>
    <p class="period">${periodLabel}</p>

    <h2>Acquisition</h2>
    <div class="grid">
      <div class="stat"><p class="stat-label">Nowi userzy</p><p class="stat-value"${missingStyle(metrics.signups)}>${fmtOrMissing(metrics.signups)}</p></div>
      <div class="stat"><p class="stat-label">Nowe organizacje</p><p class="stat-value"${missingStyle(metrics.newTenants)}>${fmtOrMissing(metrics.newTenants)}</p></div>
    </div>

    <h2>Operations</h2>
    <div class="grid">
      <div class="stat"><p class="stat-label">Faktury wystawione</p><p class="stat-value"${missingStyle(metrics.invoicesIssued)}>${fmtOrMissing(metrics.invoicesIssued)}</p></div>
      <div class="stat"><p class="stat-label">Zaakceptowane przez KSeF</p><p class="stat-value"${missingStyle(metrics.invoicesAccepted)}>${acceptedValue(metrics)}</p></div>
      <div class="stat"><p class="stat-label">Faktury z błędem</p><p class="stat-value" style="color:${thresholdColor(metrics.invoicesFailed, 0, '#dc2626')}">${fmtOrMissing(metrics.invoicesFailed)}</p></div>
      <div class="stat"><p class="stat-label">Offline24 queue</p><p class="stat-value" style="color:${thresholdColor(metrics.invoicesOfflineQueued, 0, '#f59e0b')}">${fmtOrMissing(metrics.invoicesOfflineQueued)}</p></div>
      <div class="stat"><p class="stat-label">OCR udane</p><p class="stat-value" style="color:${ocrCompletedColor}">${fmtOrMissing(metrics.ocrJobsCompleted)}</p></div>
      <div class="stat"><p class="stat-label">KSeF status</p><p class="stat-value" style="font-size:14px">${ksefStatus}</p></div>
    </div>

    <h2>Billing</h2>
    <div class="grid">
      <div class="stat"><p class="stat-label">Płatności OK</p><p class="stat-value"${missingStyle(metrics.paymentsSucceeded)}>${fmtOrMissing(metrics.paymentsSucceeded)}</p></div>
      <div class="stat"><p class="stat-label">Suma brutto</p><p class="stat-value"${missingStyle(metrics.paymentsTotalGrossPln)}>${fmtPlnOrMissing(metrics.paymentsTotalGrossPln)}</p></div>
      ${
        metrics.paymentsFailed === null || metrics.paymentsFailed > 0
          ? `<div class="stat" style="grid-column: span 2; border-color: #fde68a; background: #fef3c7"><p class="stat-label" style="color:#92400e">Płatności nieudane (⚠️)</p><p class="stat-value" style="color:${metrics.paymentsFailed === null ? '#f59e0b' : '#dc2626'}">${fmtOrMissing(metrics.paymentsFailed)}</p></div>`
          : ''
      }
    </div>

    <h2>Errors</h2>
    <div class="grid">
      <div class="stat"><p class="stat-label">Inngest job failures</p><p class="stat-value" style="color:${thresholdColor(metrics.totalInngestFailures, 10, '#dc2626')}">${fmtOrMissing(metrics.totalInngestFailures)}</p></div>
      <div class="stat"><p class="stat-label">Max consecutive KSeF fails</p><p class="stat-value" style="color:${thresholdColor(metrics.ksefMaxConsecutiveFailures, 3, '#dc2626')}">${fmtOrMissing(metrics.ksefMaxConsecutiveFailures)}</p></div>
      <div class="stat"><p class="stat-label">OCR nieudane</p><p class="stat-value" style="color:${ocrFailedColor}">${fmtOrMissing(metrics.ocrJobsFailed)}</p></div>
      <div class="stat"><p class="stat-label">OCR nieudane: limit czasu</p><p class="stat-value" style="color:${ocrTimedOutColor}">${fmtOrMissing(metrics.ocrJobsTimedOut)}</p></div>
    </div>

    ${
      needsAttention
        ? `<div class="warning">⚠️ Coś wymaga uwagi — sprawdź /admin/system + /admin/support w panelu.</div>`
        : ''
    }

    <p class="footer">FaktWay operations dashboard · Generowany ${new Date().toLocaleString('pl-PL')}</p>
  </div>
</body>
</html>`;
}

/**
 * Runner joba (worker pg-boss).
 * Rejestracja pg-boss: lib/jobs/handlers/package-b.ts
 */
export async function runDailySummaryEmail({ step, logger }: JobContext) {
    const recipients = parseAdminEmails();
    const telegram = isTelegramConfigured();
    if (recipients.length === 0 && !telegram) {
      logger.warn('ADMIN_EMAILS pusty i brak Telegrama — daily summary skipped');
      return { skipped: true, reason: 'no-recipients' };
    }

    const metrics = await step.run('aggregate', () => getDailyMetrics(24));

    // Telegram: te same liczby co w mailu, bez dźwięku — to raport, nie alarm.
    // Fail-soft: brak dostarczenia nie blokuje maila.
    const telegramDelivered = telegram
      ? await step.run('send-telegram', async () =>
          sendTelegramMessage(buildTelegramReport(metrics, await readDbHealth()), { silent: true }),
        )
      : 0;

    if (recipients.length === 0) {
      return { recipients: 0, sent: 0, failed: 0, telegramDelivered };
    }

    const html = buildHtml(metrics);
    // Brak danych w temacie wprost: „0 faktur” przy błędzie bazy wyglądałoby na spokojną dobę.
    const invoicesPart =
      metrics.invoicesIssued === null ? '⚠️ brak danych o fakturach' : `${metrics.invoicesIssued} faktur`;
    const paymentsPart =
      metrics.paymentsSucceeded === null ? '⚠️ brak danych o płatnościach' : `${metrics.paymentsSucceeded} płatności`;
    const subject = `📊 FaktWay daily: ${invoicesPart}, ${paymentsPart}`;

    const results = await step.run('send-emails', async () => {
      const sent: Array<{ email: string; ok: boolean }> = [];
      for (const email of recipients) {
        try {
          const result = await sendEmail({
            to: email,
            subject,
            html,
            category: 'transactional',
          });
          sent.push({ email, ok: result.sent });
        } catch (e) {
          Sentry.captureException(e, {
            tags: { area: 'observability.daily-summary' },
            extra: { recipient: email },
          });
          sent.push({ email, ok: false });
        }
      }
      return sent;
    });

    return {
      recipients: recipients.length,
      sent: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      telegramDelivered,
    };
}

/**
 * Raport dzienny dla Telegrama — wyłącznie agregaty (bez nazw firm, e-maili,
 * NIP-ów), bo wiadomość trafia na serwery Telegrama.
 */
/** Kopia starsza niż doba z zapasem: ten sam próg co bramka (`/status`). */
const BACKUP_STALE_HOURS = 26;
/** WAL trzymany przez jeden slot: powyżej tego dysk db-1 (40 GB) zaczyna być zagrożony. */
const SLOT_WAL_WARN_BYTES = 2 * 1024 ** 3;

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toLocaleString('pl-PL', { maximumFractionDigits: 1 })} GB`;
  return `${Math.round(bytes / 1024 ** 2).toLocaleString('pl-PL')} MB`;
}

/** Linie o kopii i bazie; `null` = odczyt stanu bazy się nie udał. */
function dbHealthLines(health: DbHealth | null, nowMs: number): string[] {
  if (!health) return ['Baza: ⚠️ odczyt stanu nieudany'];
  const failed = health.backupFailed24h > 0 ? `, porażki 24 h: ${fmtNum(health.backupFailed24h)}` : '';
  let backup: string;
  if (!health.backupAt) {
    backup = `Kopia bazy: ⚠️ brak udanej kopii${failed}`;
  } else {
    const hours = Math.floor((nowMs - Date.parse(health.backupAt)) / 3_600_000);
    backup = `Kopia bazy: ${fmtNum(hours)} h temu${hours > BACKUP_STALE_HOURS ? ' ⚠️ nieaktualna' : ''}${failed}`;
  }
  const wal = health.slotName
    ? `WAL trzymany przez slot ${health.slotName}: ${fmtBytes(health.slotWalBytes)}${health.slotWalBytes > SLOT_WAL_WARN_BYTES ? ' ⚠️' : ''}`
    : 'bez slotów replikacji trzymających WAL';
  return [backup, `Baza: ${fmtBytes(health.databaseBytes)}, ${wal}`];
}

export function buildTelegramReport(
  metrics: DailyMetrics,
  health?: DbHealth | null,
  nowMs: number = Date.now(),
): string {
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString('pl-PL', { day: '2-digit', month: '2-digit' });
  const ksef =
    metrics.ksefDowntimeMinutes === null || metrics.ksefMaxConsecutiveFailures === null
      ? MISSING_WARN
      : metrics.ksefDowntimeMinutes > 0
        ? `⚠️ ${fmtNum(metrics.ksefDowntimeMinutes)} min niedostępności (maks. ${fmtNum(metrics.ksefMaxConsecutiveFailures)} nieudanych prób z rzędu)`
        : '✅ dostępny przez całą dobę';
  // Kwota tylko przy znanej liczbie udanych: obie biorą się z tych samych wierszy.
  const paid =
    metrics.paymentsSucceeded === null || metrics.paymentsTotalGrossPln === null
      ? MISSING_WARN
      : `${fmtNum(metrics.paymentsSucceeded)} (${fmtPln(metrics.paymentsTotalGrossPln)})`;
  // Ostrzeżenie OCR przy limicie czasu i przy przewadze porażek nad udanymi
  // (brak danych ostrzega już `countOrWarn`).
  const ocrWarn =
    (metrics.ocrJobsTimedOut !== null && metrics.ocrJobsTimedOut > 0) || ocrMostlyFailed(metrics) ? ' ⚠️' : '';
  const header = `📊 <b>FaktWay — raport dzienny</b> (${day(metrics.period.from)} → ${day(metrics.period.to)})`;
  const body = [
    `Rejestracje: ${countOrWarn(metrics.signups)} · nowe firmy: ${countOrWarn(metrics.newTenants)} · pierwsza faktura: ${fmtNum(metrics.firstInvoiceCount)}`,
    `Faktury: wystawione ${countOrWarn(metrics.invoicesIssued)}, przyjęte ${countOrWarn(metrics.invoicesAccepted)}, nieudane ${countOrWarn(metrics.invoicesFailed)}, offline ${countOrWarn(metrics.invoicesOfflineQueued)}`,
    `Odczyty OCR: udane ${countOrWarn(metrics.ocrJobsCompleted)}, nieudane ${countOrWarn(metrics.ocrJobsFailed)}, w tym limit czasu ${countOrWarn(metrics.ocrJobsTimedOut)}${ocrWarn}`,
    `KSeF: ${ksef}`,
    `Płatności: udane ${paid}, nieudane ${countOrWarn(metrics.paymentsFailed)}`,
    `Błędy: audyt ${fmtNum(metrics.totalAuditErrors)}, joby ${countOrWarn(metrics.totalInngestFailures)}`,
    // Stan bazy tylko z joba (health przekazany); stare wywołania bez niego bez zmian.
    ...(health === undefined ? [] : dbHealthLines(health, nowMs)),
  ];
  // Nagłówek składamy z liczb i dat, więc nie ma w nim treści do escapowania.
  return [header, '', ...body.map(escapeTelegramHtml)].join('\n');
}

