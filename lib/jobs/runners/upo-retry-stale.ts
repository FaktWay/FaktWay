// Cron job: re-trigger UPO download dla faktur akceptowanych w KSeF, dla których
// UPO nie pojawiło się w ciągu 24h (Faza 23 sekcja 3). Obejmuje także
// zaakceptowane faktury wychodzące bez rekordu UPO po utracie zdarzenia (te od 22 h, Z-163).
//
// Typowy scenariusz: KSeF zaakceptował fakturę (`ksef_status='accepted'`),
// emitowaliśmy `invoice/upo.requested`, ale `downloadUpoJob` padł 5× z 5xx
// po stronie MF (system raportów obciążony) i status `upo_receipts` utknął
// na `pending` lub `failed`. UPO to dokument prawny — bez niego klient nie
// ma dowodu w razie kontroli skarbowej, więc nie odpuszczamy.
//
// Trigger: co godzinę o pełnej minucie (dawniej synchronicznie z `refresh-materialized-views`,
// żeby operator widział obie aktywności w jednym oknie monitoringu).
//
// Rate limit: max 100 retry per uruchomienie, żeby cron nie zatkał kolejki
// Inngest gdy zaległości urosną do tysięcy (np. po długiej awarii MF).
// Firmy w pauzie po 429 z KSeF (L1a, `lib/ksef/rate-limit-pause.ts`) cron
// pomija do pierwszego przebiegu po końcu pauzy.
//
// Limit prób na wpis (Z-010, `lib/ksef/upo-limits.ts`): najpierw wpisy przed
// limitem, potem przyjęte faktury bez wpisu, a na końcu, w wolne miejsca, wpisy
// po limicie (np. po długiej awarii KSeF), każdy najwyżej raz na dobę (Z-011). Wpisów z błędem trwałym nie bierze.

import { NonRetriableError } from '../errors';
import type { JobContext } from '@/lib/jobs/registry';
import * as Sentry from '@sentry/nextjs';

import { createAdminClient } from '@/lib/supabase/admin';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { ksefPausedUntil } from '@/lib/ksef/rate-limit-pause';
import { exhaustedUpoDueFilter, isExhaustedUpoDue, UPO_MAX_DOWNLOAD_ATTEMPTS } from '@/lib/ksef/upo-limits';
import { assertJobIdentity } from './tenant-boundary';
import { assertUpoIdentity, assertUpoReceipt, matchesUpoInvoice, requireAcceptedUpoInvoice, UpoIdentityMismatchError, UPO_IDENTITY_MISMATCH, UPO_RETRYABLE_RECEIPT } from './upo-identity';

const STALE_HOURS = 24;
/**
 * Faktura bez wpisu UPO (Z-163): 2 h przed progiem I3 (24 h, `ksef_lifecycle_violations`). Cron działa
 * co godzinę, więc przed alarmem jest co najmniej jeden pełny przebieg i godzina na założenie wpisu.
 */
const MISSING_HOURS = 22;
const MAX_RETRIES_PER_RUN = 100;
// A full page of pending/failed receipts must not hide invoices without a
// receipt. At least 50 event slots remain for the two missing-receipt scans.
const STALE_RETRY_BUDGET = 50;
// Budżet liczy zlecenia, nie przejrzane wpisy: pełna strona wpisów firmy w pauzie
// po 429 (licznik jej nie rośnie) nie może zatrzymać pozostałych firm.
const STALE_SCAN_LIMIT = 200;
const LEGACY_MISSING_RESERVE = 25;
const MISSING_PAGE_SIZE = 50;
const MAX_MISSING_SCAN_PAGES = 4;

interface StaleUpoRow {
  id: string;
  invoice_id: string;
  tenant_id: string;
  ksef_number: string;
  ksef_environment: string | null;
  status: 'pending' | 'failed';
  download_attempts: number;
  last_attempt_at: string | null;
  invoices: {
    id: string;
    tenant_id: string;
    ksef_number: string | null;
    ksef_status: string | null;
    ksef_environment: string | null;
  } | null;
}

const RETRY_COLUMNS = 'id, invoice_id, tenant_id, ksef_number, ksef_environment, status, download_attempts, last_attempt_at, invoices(id, tenant_id, ksef_number, ksef_status, ksef_environment)' as const;
/**
 * Skan zaległych UPO: osadzenie `invoices!inner` z polem wyliczanym
 * `ksef_upo_expected` (00155, decyzja Bartosza 22.10.2026) — UPO istnieje tylko
 * dla faktur wysłanych sesją FaktWay; faktura z historii KSeF bez związku
 * z naszą wysyłką go nie ma i nie może być ponawiana co godzinę.
 * PostgREST przyjmuje filtr pola wyliczanego na osadzeniu (dowód:
 * tests/rls-historia-ksef.test.ts).
 */
const STALE_SCAN_COLUMNS = 'id, invoice_id, tenant_id, ksef_number, ksef_environment, status, download_attempts, last_attempt_at, invoices!inner(id, tenant_id, ksef_number, ksef_status, ksef_environment)' as const;
/** Jedno źródło odpowiedzi „ta faktura powinna mieć UPO” (00155). */
const UPO_EXPECTED = 'ksef_upo_expected';

interface MissingUpoInvoice {
  id: string;
  tenant_id: string;
  direction: string;
  ksef_number: string | null;
  ksef_status: string | null;
  ksef_environment: string | null;
  ksef_accepted_at: string | null;
  submitted_to_ksef_at: string | null;
  updated_at: string | null;
  created_at: string | null;
  seller_nip: string | null;
  tenants: { id: string; nip: string | null } | { id: string; nip: string | null }[] | null;
}

const MISSING_COLUMNS = 'id, tenant_id, direction, ksef_number, ksef_status, ksef_environment, ksef_accepted_at, submitted_to_ksef_at, updated_at, created_at, seller_nip, tenants(id, nip)' as const;

function oldEnoughForUpoRecovery(invoice: MissingUpoInvoice, cutoffIso: string): boolean {
  // Accepted-at is authoritative. For legacy NULL rows the actual submit
  // timestamp wins over later payment/reminder updates. With no submit stamp,
  // updated-at is only a conservative fallback; its continuous changes need
  // manual reconciliation instead of guessing when KSeF accepted the invoice.
  const date = invoice.ksef_accepted_at ?? invoice.submitted_to_ksef_at ??
    invoice.updated_at ?? invoice.created_at;
  const cutoff = Date.parse(cutoffIso);
  const timestamp = date ? Date.parse(date) : Number.NaN;
  return Number.isFinite(timestamp) && timestamp < cutoff;
}

/** Recheck an anti-join result outside durable step caches before producing an event. */
async function readEligibleMissingInvoice(
  identity: { invoiceId: string; tenantId: string; ksefNumber: string },
  environment: 'test' | 'demo' | 'production',
  cutoffIso: string,
): Promise<MissingUpoInvoice | null> {
  const { data, error } = await createAdminClient().from('invoices')
    .select(MISSING_COLUMNS)
    .eq('id', identity.invoiceId).eq('tenant_id', identity.tenantId)
    .eq('direction', 'outgoing').eq('ksef_status', 'accepted')
    .eq('ksef_number', identity.ksefNumber).eq('ksef_environment', environment)
    .filter(UPO_EXPECTED, 'eq', 'true')
    .maybeSingle();
  if (error) throw new Error('Nie można sprawdzić zaakceptowanej faktury bez UPO');
  const invoice = data as unknown as MissingUpoInvoice | null;
  if (!invoice || !matchesUpoInvoice(invoice, identity) ||
      invoice.direction !== 'outgoing' || !oldEnoughForUpoRecovery(invoice, cutoffIso)) return null;
  const tenant = Array.isArray(invoice.tenants) ? invoice.tenants[0] : invoice.tenants;
  if (tenant && tenant.id !== identity.tenantId) {
    Sentry.captureMessage('UPO retry skipped — inconsistent invoice tenant relation', { level: 'warning' });
    return null;
  }
  return invoice;
}

/** Shared runner for Inngest and pg-boss; no authorization is trusted from step caches. */
export async function runUpoRetryStale({ step, logger }: JobContext) {
  const environment = requireConfiguredKsefEnvironment();
  const cutoffIso = new Date(Date.now() - STALE_HOURS * 60 * 60 * 1000).toISOString();
  const missingCutoffIso = new Date(Date.now() - MISSING_HOURS * 60 * 60 * 1000).toISOString();
  // Najpierw wpisy z najmniejszą liczbą prób: nieudany schodzi na koniec.
  const staleReceipts = () => createAdminClient().from('upo_receipts')
    .select(STALE_SCAN_COLUMNS).in('status', ['pending', 'failed'])
    .eq('ksef_environment', environment)
    .filter(`invoices.${UPO_EXPECTED}`, 'eq', 'true')
    .or(UPO_RETRYABLE_RECEIPT)
    .lt('created_at', cutoffIso)
    .order('download_attempts', { ascending: true }).order('created_at', { ascending: true });
  const stale = await step.run('find-stale-upo', async () => {
    const { data, error } = await staleReceipts().lt('download_attempts', UPO_MAX_DOWNLOAD_ATTEMPTS)
      .limit(STALE_SCAN_LIMIT);
    if (error) throw new Error('Nie można sprawdzić zaległych UPO');
    return (data ?? []) as unknown as StaleUpoRow[];
  });
  if (stale.length) logger.info('UPO retry: znaleziono zaległości', { count: stale.length, cutoffIso });

  const events: Array<{ name: 'invoice/upo.requested'; groupId: string; data: {
    invoiceId: string; tenantId: string; ksefNumber: string; nip: string;
    environment: 'test' | 'demo' | 'production'; attemptsBefore?: number;
  } }> = [];
  let quarantined = 0;
  // L1a: firma w pauzie po 429 z KSeF. Nowy job tylko czekałby w runnerze na
  // koniec pauzy, a cron co godzinę dokładałby kolejny dubel. Wpis firmy
  // zostaje bez zmian do następnego przebiegu po pauzie. Jeden odczyt pauzy
  // na NIP w przebiegu (pamięć tylko na ten przebieg).
  const pausedByNip = new Map<string, boolean>();
  let pausedSkipped = 0;
  async function firmPaused(nip: string): Promise<boolean> {
    let paused = pausedByNip.get(nip);
    if (paused === undefined) {
      paused = (await ksefPausedUntil(environment, nip)) !== null;
      pausedByNip.set(nip, paused);
    }
    if (paused) pausedSkipped++;
    return paused;
  }
  /** Zlecenie dla istniejącego wpisu, o ile świeży odczyt je potwierdza. */
  async function addReceiptEvent(candidate: StaleUpoRow): Promise<void> {
    const identity = { invoiceId: candidate.invoice_id, tenantId: candidate.tenant_id, ksefNumber: candidate.ksef_number };
    // UUID columns cannot contain malformed IDs, but old/cached results are untrusted.
    // A malformed reference CAN be stored in the text column: quarantine it below
    // only after reading the same receipt freshly, without aborting the batch.
    try {
      assertJobIdentity(candidate.id, candidate.tenant_id);
      assertJobIdentity(candidate.invoice_id, candidate.tenant_id);
      if (typeof candidate.ksef_number !== 'string') return;
    } catch (error) {
      if (!(error instanceof NonRetriableError)) throw error;
      Sentry.captureMessage('UPO retry skipped — malformed candidate identity', { level: 'warning' });
      return;
    }
    if (candidate.ksef_environment !== environment ||
        candidate.invoices?.ksef_environment !== environment) {
      Sentry.captureMessage('UPO retry blocked — invoice environment requires reconciliation', { level: 'warning' });
      return;
    }
    // A cached candidate can have been repaired, removed, completed or quarantined.
    const { data, error } = await createAdminClient().from('upo_receipts')
      .select(RETRY_COLUMNS).eq('id', candidate.id).eq('tenant_id', identity.tenantId)
      .eq('invoice_id', identity.invoiceId).eq('ksef_number', identity.ksefNumber)
      .in('status', ['pending', 'failed'])
      .or(UPO_RETRYABLE_RECEIPT).maybeSingle();
    if (error) throw new Error('Nie można ponownie sprawdzić zaległego UPO');
    if (!data) return;
    const row = data as unknown as StaleUpoRow;
    assertUpoReceipt(row, identity, candidate.id);
    // Między skanem a tym odczytem inne zlecenie mogło zapisać próbę.
    if (row.download_attempts >= UPO_MAX_DOWNLOAD_ATTEMPTS && !isExhaustedUpoDue(row.last_attempt_at, Date.now())) return;
    const joinedMatches = matchesUpoInvoice(row.invoices, identity);
    let invoice;
    try {
      // Separate fresh lookup also distinguishes a confirmed mismatch from a DB outage.
      invoice = await requireAcceptedUpoInvoice(identity);
    } catch (error) {
      if (!(error instanceof UpoIdentityMismatchError)) throw error;
      const { data: changed, error: updateError } = await createAdminClient().from('upo_receipts')
        .update({ status: 'failed', last_error: UPO_IDENTITY_MISMATCH })
        .eq('id', row.id).eq('tenant_id', row.tenant_id).eq('invoice_id', row.invoice_id)
        .eq('ksef_number', row.ksef_number).eq('status', row.status)
        .select('id');
      if (updateError) throw new Error('Nie można odseparować niespójnego UPO');
      quarantined += changed?.length ?? 0;
      Sentry.captureMessage('UPO retry skipped — inconsistent invoice relation', { level: 'warning' });
      return;
    }
    if (!joinedMatches) {
      // Relation changed between the joined read and the independent lookup.
      // Leave it for the next fresh run instead of dispatching mixed snapshots.
      return;
    }
    const tenant = Array.isArray(invoice.tenants) ? invoice.tenants[0] : invoice.tenants;
    const nip = tenant?.nip ?? invoice.seller_nip;
    if (!nip) {
      Sentry.captureMessage('UPO retry skipped — brak NIP-u dla invoice', { level: 'warning' });
      return;
    }
    if (await firmPaused(nip)) return;
    // groupId = NIP: limit „3 naraz per NIP” w pg-boss działa tylko z grupą (AUD-92).
    events.push({ name: 'invoice/upo.requested', groupId: nip,
      data: { ...identity, nip, environment, attemptsBefore: row.download_attempts } });
  }
  /** Najwyżej do `maxEvents` zleceń w całym przebiegu. Zwraca, ile wpisów przejrzał. */
  async function addReceiptEvents(candidates: StaleUpoRow[], maxEvents: number): Promise<number> {
    let scanned = 0;
    for (const candidate of candidates) {
      if (events.length >= maxEvents) break;
      scanned++;
      await addReceiptEvent(candidate);
    }
    return scanned;
  }
  const staleScanned = await addReceiptEvents(stale, STALE_RETRY_BUDGET);
  const pausedReceipts = pausedSkipped;
  type MissingCandidate = { id: string; tenant_id: string; ksef_number: string };
  // PostgREST's null filter on an empty embed is an anti-join. Known
  // acceptance timestamps and legacy NULL timestamps use separate pages so
  // recently accepted legacy rows cannot hide old accepted invoices.
  async function findMissing(legacy: boolean, cursor: string | null): Promise<MissingCandidate[]> {
    const query = createAdminClient().from('invoices')
      .select('id, tenant_id, ksef_number, upo_receipts()')
      .eq('direction', 'outgoing').eq('ksef_status', 'accepted')
      .eq('ksef_environment', environment)
      .not('ksef_number', 'is', null)
      .filter(UPO_EXPECTED, 'eq', 'true')
      .is('upo_receipts', null);
    const filtered = legacy
      ? query.is('ksef_accepted_at', null).lt('created_at', missingCutoffIso)
        .or(`submitted_to_ksef_at.lt.${missingCutoffIso},and(submitted_to_ksef_at.is.null,or(updated_at.lt.${missingCutoffIso},updated_at.is.null))`)
      : query.lt('ksef_accepted_at', missingCutoffIso);
    if (cursor) filtered.gt('id', cursor);
    const { data, error } = await filtered.order('id', { ascending: true }).limit(MISSING_PAGE_SIZE);
    if (error) throw new Error('Nie można znaleźć zaakceptowanych faktur bez UPO');
    return (data ?? []) as MissingCandidate[];
  }
  let missingNipRejected = 0;
  async function addMissingEvents(candidates: MissingCandidate[], maxEvents: number): Promise<void> {
    for (const candidate of candidates) {
      // Step results can be cached from an earlier run with a larger budget.
      if (events.length >= maxEvents) break;
      const identity = {
        invoiceId: candidate.id,
        tenantId: candidate.tenant_id,
        ksefNumber: candidate.ksef_number,
      };
      try {
        assertUpoIdentity(identity);
      } catch (error) {
        if (!(error instanceof NonRetriableError)) throw error;
        Sentry.captureMessage('UPO retry skipped — malformed missing-receipt identity', { level: 'warning' });
        continue;
      }
      const invoice = await readEligibleMissingInvoice(identity, environment, missingCutoffIso);
      if (!invoice) continue;
      // UNIQUE(invoice_id) means *any* receipt for this invoice must stop this
      // path, even one carrying a different tenant, number or environment.
      const { data: receipt, error } = await createAdminClient().from('upo_receipts')
        .select('id').eq('invoice_id', identity.invoiceId).maybeSingle();
      if (error) throw new Error('Nie można sprawdzić rekordu UPO faktury');
      if (receipt) continue;
      const tenant = Array.isArray(invoice.tenants) ? invoice.tenants[0] : invoice.tenants;
      // The event NIP controls Inngest throttling. The actual KSeF session
      // comes from tenant credentials, so a changed tenant NIP must be
      // reconciled instead of silently grouping the old invoice under it.
      const nip = invoice.seller_nip?.trim();
      if (!nip || tenant?.nip?.trim() !== nip) {
        missingNipRejected++;
        continue;
      }
      if (await firmPaused(nip)) continue;
      // groupId = NIP: limit „3 naraz per NIP” w pg-boss działa tylko z grupą (AUD-92).
      events.push({ name: 'invoice/upo.requested', groupId: nip, data: { ...identity, nip, environment } });
    }
  }
  async function scanMissing(legacy: boolean, maxEvents: number): Promise<{ scanned: number; truncated: boolean }> {
    let cursor: string | null = null;
    let scanned = 0;
    for (let page = 0; page < MAX_MISSING_SCAN_PAGES && events.length < maxEvents; page++) {
      const stepName = `find-accepted-without-upo${legacy ? '-legacy' : ''}${page ? `-${page}` : ''}`;
      const candidates = await step.run(stepName, () => findMissing(legacy, cursor));
      if (!candidates.length) return { scanned, truncated: false };
      await addMissingEvents(candidates, maxEvents);
      scanned += candidates.length;
      if (events.length >= maxEvents || candidates.length < MISSING_PAGE_SIZE) {
        return { scanned, truncated: false };
      }
      const last = candidates[candidates.length - 1];
      // Cached step results are data, never a safe cursor by themselves.
      try {
        assertJobIdentity(last.id, last.tenant_id);
      } catch (error) {
        if (!(error instanceof NonRetriableError)) throw error;
        return { scanned, truncated: true };
      }
      if (cursor && last.id <= cursor) return { scanned, truncated: true };
      cursor = last.id;
    }
    return { scanned, truncated: events.length < maxEvents };
  }
  const known = await scanMissing(false, MAX_RETRIES_PER_RUN - LEGACY_MISSING_RESERVE);
  const legacy = await scanMissing(true, MAX_RETRIES_PER_RUN);
  const missingCount = known.scanned + legacy.scanned;
  const pausedMissing = pausedSkipped - pausedReceipts;

  // Wpisy po limicie prób: tylko miejsca, które zostały. Każda próba podnosi licznik,
  // a pierwsze idą najniższe, więc każdy wpis doczeka się próby.
  const exhausted = events.length >= MAX_RETRIES_PER_RUN ? [] : await step.run('find-exhausted-upo', async () => {
    const { data, error } = await staleReceipts().gte('download_attempts', UPO_MAX_DOWNLOAD_ATTEMPTS)
      .or(exhaustedUpoDueFilter(Date.now()))
      .limit(STALE_SCAN_LIMIT);
    if (error) throw new Error('Nie można sprawdzić UPO po limicie prób');
    return (data ?? []) as unknown as StaleUpoRow[];
  });
  const exhaustedScanned = await addReceiptEvents(exhausted, Math.min(MAX_RETRIES_PER_RUN, events.length + STALE_RETRY_BUDGET));
  const receiptCount = staleScanned + exhaustedScanned;
  const scanTruncated = known.truncated || legacy.truncated;
  if (missingNipRejected) Sentry.captureMessage('UPO retry skipped — invoice seller NIP requires reconciliation', {
    level: 'warning', extra: { count: missingNipRejected },
  });
  // L1a: strony pełne faktur firm w pauzie po 429 też „obcinają” skan, ale to
  // nie wymaga operatora — następny przebieg po końcu pauzy je dokończy.
  if (scanTruncated && pausedMissing > 0) {
    logger.info('UPO retry: skan brakujących UPO przerwany przez faktury firm w pauzie po 429 — dokończy następny przebieg', {
      knownScanned: known.scanned, legacyScanned: legacy.scanned, pausedMissing,
    });
  } else if (scanTruncated) Sentry.captureMessage('UPO retry missing scan truncated — manual reconciliation required', {
    level: 'warning', extra: { knownScanned: known.scanned, legacyScanned: legacy.scanned },
  });
  if (pausedSkipped) {
    logger.info('UPO retry: pominięte wpisy firm w pauzie po 429 z KSeF (KSEF_RATE_LIMIT_PAUSE)', {
      count: pausedSkipped,
      firms: [...pausedByNip.values()].filter(Boolean).length,
    });
  }
  if (events.length) await step.sendEvent('re-request-upo', events);
  // Z-011: doba po limicie liczy się od zlecenia. Zadanie zapisze swój czas dopiero po pytaniu
  // do KSeF, a do tego czasu (kolejka, pauza firmy) godzinny cron dokładałby kolejne zlecenia.
  // Po wysłaniu, nie przed: gdy zlecenie nie wyjdzie, wpis nie traci doby.
  const exhaustedIds = events.filter((e) => (e.data.attemptsBefore ?? 0) >= UPO_MAX_DOWNLOAD_ATTEMPTS).map((e) => e.data.invoiceId);
  if (exhaustedIds.length) await step.run('mark-exhausted-dispatched', async () => {
    const { error } = await createAdminClient().from('upo_receipts')
      .update({ last_attempt_at: new Date().toISOString() })
      .in('invoice_id', exhaustedIds).in('status', ['pending', 'failed'])
      .gte('download_attempts', UPO_MAX_DOWNLOAD_ATTEMPTS);
    // Bez wyjątku: ponowiony cron zleciłby wszystko drugi raz. Najwyżej wyjdzie jedno zlecenie więcej.
    if (error) Sentry.captureMessage('UPO retry: brak zapisu czasu próby po limicie', { level: 'warning', extra: { count: exhaustedIds.length } });
  });
  Sentry.addBreadcrumb({ category: 'ksef.upo', level: 'info', message: 'UPO retry batch dispatched',
    data: { stale: staleScanned, exhausted: exhaustedScanned, missing: missingCount, dispatched: events.length,
      quarantined, missingNipRejected, pausedSkipped, scanTruncated } });
  return { processed: receiptCount + missingCount, missing: missingCount,
    dispatched: events.length, quarantined, missingNipRejected, pausedSkipped, scanTruncated, cutoffIso };
}

