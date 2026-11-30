import * as Sentry from '@sentry/nextjs';

import { alertCritical } from '@/lib/alerts/slack';
import { sendInvoiceUnsentEmail } from '@/lib/email/send';
import { addDaysToIsoDate, todayInWarsaw } from '@/lib/format/warsaw-date';
import type { JobContext } from '@/lib/jobs/registry';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { OPEN_DEADLINE_DAY } from '@/lib/ksef/offline-awarie';
import { loadKsefOutages } from '@/lib/ksef/offline-awarie-odczyt';
import {
  unsentDeadlineDay,
  unsentTexts,
  unsentVariant,
  type UnsentFacts,
  type UnsentVariant,
} from '@/lib/ksef/unsent-invoice';
import { applyCursorFilter, type CursorPayload } from '@/lib/pagination/cursor';
import { sendPushToUser } from '@/lib/push/sender';
import { createAdminClient } from '@/lib/supabase/admin';
import { readTenantOwnerContact } from '@/lib/supabase/admin-queries';

/**
 * B2b-2 (RP-TERM-05): faktura, która nie poszła do KSeF, daje klientowi mail
 * i push tego samego dnia, a operatorowi alarm — także po minięciu terminu.
 *
 * Dwa wejścia, jeden ślad:
 *   - zdarzenie `invoice/submit.failed` (`runNotifyFailure`): awaria albo brak
 *     certyfikatu, od razu po wyczerpaniu zadania wysyłki;
 *   - cron `cron.ksef-unsent-alarm`: wszystko, o czym zdarzenie nie mówi
 *     klientowi (blokady, stan niepewny, zgubione zlecenie, faktura stojąca
 *     w kolejce), oraz alarmy operatora. Chodzi także przy włączonym hamulcu.
 *
 * PONOWIENIE OD ZERA:
 *   - odczyty bez efektów; błąd rzuca;
 *   - mail: klucz Resend `ksef-unsent/{faktura}/{termin}/{wariant}`, potem ślad
 *     w `audit_logs`; ze śladem mail dla tego terminu nie wraca. Padnięty zapis
 *     śladu = ponowienie z tym samym kluczem (Resend deduplikuje 24 h);
 *   - push: osobny ślad; tag `invoice-{faktura}` zastępuje poprzedni. Padnięty
 *     zapis śladu może powtórzyć dzwonek;
 *   - operator: ślad dopiero po potwierdzonym alarmie; padnięty zapis powtarza
 *     alarm w następnym przebiegu (lepiej dwa niż żaden).
 */

export const UNSENT_NOTICE_ACTION = 'invoice.unsent_notice';
export const UNSENT_OPERATOR_ACTION = 'invoice.unsent_operator_alert';
/**
 * `queued`/`sending` bez zmiany tak długo = wysyłka stoi. Dłużej niż najdłuższe
 * czekanie na kolejną próbę (1 h z `retry-schedule.ts` i z `Retry-After`):
 * zwykłe ponowienia kończą się zdarzeniem, nie alarmem z crona.
 */
export const UNSENT_STALE_MS = 2 * 60 * 60 * 1000;
/** Od 23:00 czasu polskiego próg jest krótki, żeby alarm nie przeszedł na następny dzień. */
export const UNSENT_LATE_STALE_MS = 5 * 60 * 1000;
/** Starsze faktury to historia sprzed alarmu — zostają w `/admin/ksef`. */
export const UNSENT_LOOKBACK_DAYS = 30;
export const UNSENT_PAGE = 100;
export const UNSENT_MAX_PAGES = 20;
/** Prób maila w jednym przebiegu crona; reszta w następnym (co 15 min). */
export const UNSENT_MAIL_LIMIT = 200;
/** Faktur wymienionych w jednym alarmie operatora (na etap); ślad dostają tylko wymienione. */
export const UNSENT_OPERATOR_BATCH = 40;

export interface UnsentInvoiceRow extends UnsentFacts {
  id: string;
  tenant_id: string;
  internal_number: string | null;
  updated_at: string | null;
}
export const UNSENT_COLUMNS =
  'id, tenant_id, internal_number, invoice_kind, issue_date, ksef_status, last_error_code, updated_at';

type Stage = 'pending' | 'missed';
interface Marker {
  tenant_id: string | null;
  entity_id: string | null;
  action: string;
  metadata: unknown;
}

async function readMarkers(invoiceIds: string[]): Promise<Marker[]> {
  const { data, error } = await createAdminClient()
    .from('audit_logs')
    .select('tenant_id, entity_id, action, metadata')
    .eq('entity_type', 'invoice')
    .in('action', [UNSENT_NOTICE_ACTION, UNSENT_OPERATOR_ACTION])
    .in('entity_id', invoiceIds)
    .limit(1000);
  if (error) throw new Error(`Alarm o niewysłanej fakturze: nie można odczytać śladów: ${error.message}`);
  return (data ?? []) as Marker[];
}

function marked(markers: Marker[], row: UnsentInvoiceRow, action: string, expected: Record<string, string>): boolean {
  return markers.some(
    (m) =>
      m.action === action &&
      m.entity_id === row.id &&
      m.tenant_id === row.tenant_id &&
      Object.entries(expected).every(([key, value]) => (m.metadata as Record<string, unknown> | null)?.[key] === value),
  );
}

async function record(
  entries: Array<{ row: UnsentInvoiceRow; action: string; metadata: Record<string, string> }>,
): Promise<void> {
  const { error } = await createAdminClient()
    .from('audit_logs')
    .insert(
      entries.map(({ row, action, metadata }) => ({
        tenant_id: row.tenant_id,
        user_id: null,
        action,
        entity_type: 'invoice',
        entity_id: row.id,
        metadata: { ...metadata, source: 'system' },
        ip_address: null,
        user_agent: 'worker',
      })),
    );
  if (error) throw new Error(`Alarm o niewysłanej fakturze: nie można zapisać śladu: ${error.message}`);
}

export interface UnsentNotice {
  /** Mail wyszedł w tym wywołaniu. */
  emailed: boolean;
  /** Push wyszedł w tym wywołaniu. */
  pushed: boolean;
  /** Nic nie doszło do klienta, ani teraz, ani wcześniej. */
  undelivered: boolean;
}

/**
 * Mail i push do właściciela — najwyżej raz na fakturę i termin (osobno każdy
 * kanał). Błąd Resend nie zatrzymuje pusha; rzucamy go na końcu.
 */
export async function notifyUnsentInvoice(
  row: UnsentInvoiceRow,
  variant: UnsentVariant,
  deadline: string,
  markers?: Marker[],
): Promise<UnsentNotice> {
  const known = markers ?? (await readMarkers([row.id]));
  const emailDone = marked(known, row, UNSENT_NOTICE_ACTION, { deadline, channel: 'email' });
  const pushDone = marked(known, row, UNSENT_NOTICE_ACTION, { deadline, channel: 'push' });
  if (emailDone && pushDone) return { emailed: false, pushed: false, undelivered: false };

  const { ownerUserId, email } = await readTenantOwnerContact(row.tenant_id);
  const invoiceNumber = row.internal_number?.trim() || row.id.slice(0, 8);
  const trace = (channel: 'email' | 'push') =>
    record([{ row, action: UNSENT_NOTICE_ACTION, metadata: { deadline, channel, variant } }]);

  let emailed = false;
  const mailFailure: { error?: unknown } = {};
  if (!emailDone && email) {
    try {
      const result = await sendInvoiceUnsentEmail(
        email,
        { invoiceId: row.id, invoiceNumber, deadline, variant },
        { idempotencyKey: `ksef-unsent/${row.id}/${deadline}/${variant}` },
      );
      emailed = result.sent === true;
    } catch (e) {
      mailFailure.error = e;
    }
    if (emailed) await trace('email');
  }

  let pushed = false;
  if (!pushDone && ownerUserId) {
    const texts = unsentTexts(variant, invoiceNumber, deadline);
    const push = await sendPushToUser(ownerUserId, 'invoice_rejected', {
      title: texts.pushTitle,
      body: [`${invoiceNumber}: ${texts.what}`, texts.deadlineNote ?? ''].filter(Boolean).join(' '),
      url: `/invoices/${row.id}`,
      tag: `invoice-${row.id}`,
    });
    pushed = push.sent > 0;
    if (pushed) await trace('push');
  }

  if ('error' in mailFailure) throw mailFailure.error;
  return { emailed, pushed, undelivered: !(emailDone || pushDone || emailed || pushed) };
}

export interface UnsentAlarmReport {
  scanned: number;
  emailed: number;
  undelivered: number;
  /** Faktury przed terminem bez alarmu operatora (w alarmie wymienia najwyżej partię). */
  pending: number;
  /** Faktury po terminie, nadal niewysłane, bez alarmu operatora. */
  missed: number;
  errors: number;
  /** Odczyt przerwany na bezpieczniku stron. */
  scanCapped: boolean;
}

interface OperatorEntry {
  row: UnsentInvoiceRow;
  deadline: string;
}

function staleThresholdMs(now: Date): number {
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Warsaw',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  return hour === '23' ? UNSENT_LATE_STALE_MS : UNSENT_STALE_MS;
}

/**
 * Runner joba (worker pg-boss).
 * Rejestracja pg-boss: lib/jobs/handlers/package-a.ts (kolejka cron.ksef-unsent-alarm).
 */
export async function runKsefUnsentAlarm({ logger }: JobContext): Promise<UnsentAlarmReport> {
  const env = requireConfiguredKsefEnvironment();
  const now = new Date();
  const today = todayInWarsaw(now);
  const staleBefore = now.getTime() - staleThresholdMs(now);
  const issuedFrom = addDaysToIsoDate(today, -UNSENT_LOOKBACK_DAYS)!;
  const outages = await loadKsefOutages(env, now);
  const report: UnsentAlarmReport = {
    scanned: 0, emailed: 0, undelivered: 0, pending: 0, missed: 0, errors: 0, scanCapped: false,
  };
  const operator: Record<Stage, OperatorEntry[]> = { pending: [], missed: [] };
  let mailAttempts = 0;

  let cursor: CursorPayload | null = null;
  for (let page = 1; ; page++) {
    if (page > UNSENT_MAX_PAGES) {
      report.scanCapped = true;
      logger.warn('Alarm o niewysłanej fakturze: bezpiecznik odczytu — dalsze faktury nie weszły do przebiegu');
      break;
    }
    const query = createAdminClient()
      .from('invoices')
      .select(UNSENT_COLUMNS)
      .eq('direction', 'outgoing')
      .in('ksef_status', ['failed', 'queued', 'sending'])
      .gte('issue_date', issuedFrom);
    // Najnowsze zmiany najpierw: przy bezpieczniku stron odpadają stare, już zgłoszone.
    const { data, error } = await applyCursorFilter(query, 'updated_at', cursor, 'desc')
      .order('updated_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(UNSENT_PAGE);
    if (error) throw new Error(`Alarm o niewysłanej fakturze: nie można odczytać faktur: ${error.message}`);
    const rows = (data ?? []) as unknown as UnsentInvoiceRow[];
    if (rows.length === 0) break;
    const markers = await readMarkers(rows.map((row) => row.id));

    for (const row of rows) {
      const inFlight = row.ksef_status !== 'failed';
      if (inFlight && !(Date.parse(row.updated_at ?? '') <= staleBefore)) continue;
      report.scanned += 1;
      const day = unsentDeadlineDay(row, outages);
      const deadline = day ?? 'brak';
      const stage: Stage = day !== null && today <= day ? 'pending' : 'missed';

      const variant = stage === 'pending' ? unsentVariant(row, env) : null;
      if (
        variant &&
        mailAttempts < UNSENT_MAIL_LIMIT &&
        !marked(markers, row, UNSENT_NOTICE_ACTION, { deadline, channel: 'email' })
      ) {
        try {
          const notice = await notifyUnsentInvoice(row, variant, deadline, markers);
          // Adres na liście odbić albo brak konfiguracji nie zjada limitu.
          if (notice.emailed) {
            mailAttempts += 1;
            report.emailed += 1;
          }
          if (notice.undelivered) report.undelivered += 1;
        } catch (e) {
          mailAttempts += 1;
          report.errors += 1;
          logger.error('Alarm o niewysłanej fakturze: klient niepowiadomiony', {
            invoiceId: row.id,
            error: e instanceof Error ? e.message : String(e),
          });
          Sentry.captureException(e, { tags: { job: 'ksef-unsent-alarm' }, extra: { invoiceId: row.id } });
        }
      }

      if (!marked(markers, row, UNSENT_OPERATOR_ACTION, { deadline, stage })) {
        report[stage] += 1;
        if (operator[stage].length < UNSENT_OPERATOR_BATCH) operator[stage].push({ row, deadline });
      }
    }

    const last = rows[rows.length - 1]!;
    if (rows.length < UNSENT_PAGE || typeof last.updated_at !== 'string') break;
    cursor = { sortValue: last.updated_at, id: last.id };
  }

  if (report.pending + report.missed > 0) {
    const list = (items: OperatorEntry[]) =>
      items
        .map((e) => {
          const term = e.deadline === OPEN_DEADLINE_DAY ? 'po awarii KSeF, jeszcze bez daty' : e.deadline;
          return `${e.row.id} (${e.row.last_error_code ?? e.row.ksef_status}, termin ${term})`;
        })
        .join('\n');
    const body = [
      report.missed > 0 ? `Po terminie, nadal niewysłane:\n${list(operator.missed)}` : '',
      report.pending > 0 ? `Przed terminem, nie wyszły:\n${list(operator.pending)}` : '',
      'Sprawdź każdą w /admin/ksef/<id>. Po terminie najpierw potwierdź w KSeF, czy faktura tam jest (runbook ksef-error-codes.md).',
    ]
      .filter(Boolean)
      .join('\n\n');
    await alertCritical('Faktury, które nie poszły do KSeF', body, {
      fields: [
        { label: 'Po terminie', value: String(report.missed) },
        { label: 'Przed terminem', value: String(report.pending) },
        { label: 'Klient bez powiadomienia', value: String(report.undelivered + report.errors) },
      ],
      link: { label: 'Otwórz /admin/ksef', url: (process.env.NEXT_PUBLIC_APP_URL ?? '') + '/admin/ksef' },
    });
    await record(
      (['missed', 'pending'] as const).flatMap((stage) =>
        operator[stage].map(({ row, deadline }) => ({
          row,
          action: UNSENT_OPERATOR_ACTION,
          metadata: { deadline, stage },
        })),
      ),
    );
  }

  logger.info('Alarm o niewysłanej fakturze: przebieg zakończony', { ...report });
  return report;
}
