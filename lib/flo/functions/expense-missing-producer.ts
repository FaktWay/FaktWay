/**
 * W-04 — producent w pulsie (plan FLO 2, K1.9).
 *
 * Funkcje czyste („co miesiąc ten sam hosting, w tym miesiącu dokumentu nie
 * ma") istniały od kroku 21, ale nikt ich nie wołał. Ten plik jest tym kimś.
 *
 * Osobno od `expense-missing.ts`, bo tamten moduł jest czysty i ma pilnować
 * zasady językowej: mówimy o DOKUMENCIE, nigdy o kwocie do dopisania. Tutaj
 * mieszka wyłącznie odczyt i decyzja, kiedy pytać.
 *
 * PIĘĆ ZASAD:
 *
 * 1. NIE PRZED DZIESIĄTYM. Faktura za hosting potrafi przyjść piątego;
 *    pytanie pierwszego dnia miesiąca to nagabywanie o coś, co jest w drodze.
 *    Warunek jest PIERWSZY, przed bramkami — przez dziewięć dni miesiąca puls
 *    nie kosztuje nawet odczytu flag.
 *
 * 2. JEDNA KARTA NA MIESIĄC. Klucz tematu to `expense.missing:RRRR-MM`, więc
 *    kolejne przebiegi aktualizują tę samą kartę zamiast stawiać nowe. Karta
 *    odrzucona albo po terminie zamyka miesiąc: pytanie wraca w następnym.
 *
 * 3. KARTA ZNIKA, GDY DOKUMENT SIĘ ZNAJDZIE. Klient wgrywa fakturę, cykl jest
 *    kompletny — otwarte pytanie zamykamy przy najbliższym przebiegu.
 *    Pytanie o coś, co system już widzi, traktuje klienta jak niekompetentnego.
 *
 * 4. KONTO WYŁĄCZONE NIE KOSZTUJE ODCZYTU KOSZTÓW — chyba że jedyną
 *    przeszkodą jest kanarek; wtedy liczymy do trybu cichego
 *    (`shouldCompute`). `createProposal` sprawdza bramki jeszcze raz.
 *
 * 5. „NIE MAM TYCH DOKUMENTÓW” OBOWIĄZUJE TAKŻE W NASTĘPNYCH MIESIĄCACH,
 *    dopóki sprzedawca nie przyśle nowego kosztu. Pamięcią są same karty.
 *    Wpis w `flo_decisions` liczyłby się jak kolejna odrzucona sprawa
 *    i uciszałby cały rodzaj.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { unlimitedCap, type DailyCap } from '@/lib/flo/daily-cap';
import { floDb, type FloDbClient, type FloProposalRow } from '@/lib/flo/db-types';
import { isMuted } from '@/lib/flo/decisions';
import {
  buildMissingDocsProposal,
  detectRecurringCycles,
  findMissingThisMonth,
  monthsBefore,
  withoutForgotten,
  type ExpenseRecord,
} from '@/lib/flo/functions/expense-missing';
import { isKindEnabledForTenant, shouldCompute } from '@/lib/flo/kind-switch';
import { createProposal } from '@/lib/flo/proposals';
import { emptySweep, runSweep, type FloSweepResult } from '@/lib/flo/sweep';
import type { JobLogger } from '@/lib/jobs/logger';
import { documentCurrency, HOME_CURRENCY, STORED_GROSS_COLUMNS, storedGrossPln } from '@/lib/ocr/currency';
import { createAdminClient } from '@/lib/supabase/admin';
import type { Database } from '@/types/database';

const KIND = 'expense.missing' as const;

/** Od którego dnia miesiąca wolno pytać o brakujący dokument. */
export const ASK_FROM_DAY = 10;

/**
 * Ile miesięcy wstecz czytamy koszty (żeby rozpoznać rytm) i karty (żeby
 * wiedzieć, których dokumentów klient już nie ma).
 */
export const HISTORY_MONTHS = 12;

export interface ExpenseMissingSources {
  /** Koszty konta z ostatnich `HISTORY_MONTHS` miesięcy. */
  readRecentExpenses: (tenantId: string, now: Date) => Promise<ExpenseRecord[]>;
  /** Globalny wyłącznik — wstrzykiwany tylko w testach. */
  readGlobalKill?: () => Promise<boolean>;
}

export function productionExpenseMissingSources(): ExpenseMissingSources {
  return { readRecentExpenses };
}

/**
 * Wszystkie koszty z okna, stronami. Przy stałym limicie firma z setkami
 * kosztów miesięcznie nie miała trzech miesięcy z rzędu i nie dostawała pytania
 * nigdy (Z-105). Niepełny odczyt rzuca: z części kosztów wyszłoby pytanie
 * o dokument, który klient już wgrał.
 */
async function readRecentExpenses(
  tenantId: string,
  now: Date,
): Promise<ExpenseRecord[]> {
  const since = new Date(now);
  since.setUTCMonth(since.getUTCMonth() - HISTORY_MONTHS);

  const client: SupabaseClient<Database> = createAdminClient();
  const rows = await readCompletePagesByKey('Koszty do pytania o brakujący dokument', (page) => {
    const query = client
      .from('expenses')
      .select(
        `id, seller_name, issue_date, ${STORED_GROSS_COLUMNS}` as const,
        page.count ? { count: 'exact', head: page.head } : undefined,
      )
      .eq('tenant_id', tenantId)
      .gte('issue_date', since.toISOString().slice(0, 10));
    return (page.afterId === null ? query : query.gt('id', page.afterId))
      .order('id', { ascending: true })
      .limit(page.limit);
  });

  return rows
    .map((row) => {
      const pln = storedGrossPln(row);
      return {
        id: row.id,
        sellerName: row.seller_name,
        grossAmount: pln ?? Number(row.gross_amount ?? 0),
        currency: pln === null ? documentCurrency({ currency: row.currency }) : HOME_CURRENCY,
        issueDate: row.issue_date,
      };
    })
    // Od najnowszego: nazwa sprzedawcy na karcie jest z ostatniego dokumentu.
    .sort((a, b) => (a.issueDate < b.issueDate ? 1 : a.issueDate > b.issueDate ? -1 : 0));
}

// ═══════════════════════════════════════════════════════════════
// Jedno konto
// ═══════════════════════════════════════════════════════════════

export type MissingDocsOutcome =
  /** Przed dziesiątym dniem miesiąca — nie pytamy i nic nie czytamy. */
  | 'too_early'
  /** Wyłącznik, blokada, kanarek albo wyciszenie. */
  | 'disabled'
  | 'created'
  /** Karta z tego miesiąca zaktualizowana w miejscu. */
  | 'refreshed'
  /** Dokumenty się znalazły — otwarte pytanie zamknięte. */
  | 'closed'
  | 'nothing';

export interface MissingDocsResult {
  outcome: MissingDocsOutcome;
  /** Ile otwartych kart zamknięto, bo dokumenty się znalazły. */
  closed: number;
}

export async function produceMissingDocs(
  tenantId: string,
  now: Date,
  db: FloDbClient,
  sources: ExpenseMissingSources,
  /** Dzienny limit nowych kart na konto — patrz `daily-cap.ts`. */
  cap: DailyCap = unlimitedCap(),
): Promise<MissingDocsResult> {
  if (now.getUTCDate() < ASK_FROM_DAY) {
    return { outcome: 'too_early', closed: 0 };
  }

  const verdict = await isKindEnabledForTenant(
    KIND,
    tenantId,
    db,
    sources.readGlobalKill,
  );
  if (!shouldCompute(verdict)) return { outcome: 'disabled', closed: 0 };
  if (await isMuted(tenantId, KIND, now, db)) {
    return { outcome: 'disabled', closed: 0 };
  }

  const month = now.toISOString().slice(0, 7);
  const expenses = await sources.readRecentExpenses(tenantId, now);
  const cards = await readCards(tenantId, month, db);
  const missing = withoutForgotten(
    findMissingThisMonth(detectRecurringCycles(expenses), now, ASK_FROM_DAY),
    cards.filter((card) => card.status === 'dismissed' && card.dismissed_reason === 'never_subject'),
    expenses,
  );

  const thisMonth = cards.filter((card) => card.month === month);
  const live = thisMonth.find((card) => card.status === 'open' || card.status === 'approved');

  if (missing.length === 0) {
    // Dokument się znalazł (albo cykl się skończył). Otwarte pytanie o coś,
    // co system już widzi, jest gorsze niż brak pytania.
    if (live?.status === 'open' && (await closeFound(live.id, db))) {
      return { outcome: 'closed', closed: 1 };
    }
    return { outcome: 'nothing', closed: 0 };
  }

  // O ten miesiąc już pytaliśmy: klient odmówił albo przemilczał kartę.
  if (!live && thisMonth.some(closesMonth)) return { outcome: 'nothing', closed: 0 };

  const proposal = buildMissingDocsProposal({ tenantId, missing, month, now });
  if (!proposal) return { outcome: 'nothing', closed: 0 };

  // Limit obejmuje NOWĄ kartę; odświeżenie istniejącej już nie — to ta sama
  // sprawa, o którą raz już zapytaliśmy, a cisza w połowie rozmowy byłaby
  // gorsza niż jedna karta ponad limit.
  if (!live && !cap.canAsk(tenantId)) return { outcome: 'nothing', closed: 0 };

  const result = await createProposal(
    // Termin ważności ustala karta przy pierwszym przebiegu. Odświeżanie go
    // co dzień sprawiłoby, że przemilczane pytanie nie wygaśnie nigdy.
    live ? { ...proposal, expiresAt: new Date(live.expires_at) } : proposal,
    db,
    sources.readGlobalKill,
  );

  switch (result.status) {
    case 'created':
      // Klient odpowiedział na kartę między naszym odczytem a zapisem, więc
      // `createProposal` nie znalazł jej już żywej. Nowej ma nie zobaczyć.
      if (live) {
        await closeFound(result.id, db);
        return { outcome: 'nothing', closed: 0 };
      }
      cap.spend(tenantId);
      return { outcome: 'created', closed: 0 };
    case 'updated':
      return { outcome: 'refreshed', closed: 0 };
    default:
      return { outcome: 'disabled', closed: 0 };
  }
}

type MonthCard = Pick<
  FloProposalRow,
  'id' | 'status' | 'expires_at' | 'dismissed_reason' | 'payload'
> & {
  /** Miesiąc, o który karta pyta (YYYY-MM). */
  month: string;
};

/** Karty konta za ten miesiąc i `HISTORY_MONTHS` poprzednich, w każdym stanie. */
async function readCards(
  tenantId: string,
  month: string,
  db: FloDbClient,
): Promise<MonthCard[]> {
  const topics = Array.from(
    { length: HISTORY_MONTHS + 1 },
    (_, back) => `${KIND}:${monthsBefore(month, back)}`,
  );
  const { data, error } = await db
    .from('flo_proposals')
    .select('id, topic_key, status, expires_at, dismissed_reason, payload')
    .eq('tenant_id', tenantId)
    .in('topic_key', topics);

  if (error) throw new Error(error.message);
  return ((data ?? []) as (Omit<MonthCard, 'month'> & { topic_key: string })[]).map((row) => ({
    ...row,
    payload: row.payload ?? {},
    month: row.topic_key.slice(KIND.length + 1),
  }));
}

/**
 * Czy zamknięta karta kończy pytania o swój miesiąc.
 *
 * Tak, gdy klient ją odrzucił (z dowolnym powodem) albo minął jej termin.
 * Karta zamknięta jako `stale` nie: tam odpowiedział dokument, a nie klient,
 * więc nowy brak jest nową sprawą.
 */
function closesMonth(card: MonthCard): boolean {
  return (
    card.status === 'dismissed' ||
    (card.status === 'expired' && card.dismissed_reason !== 'stale')
  );
}

/**
 * Zamyka pytanie, na które klient nie ma już po co odpowiadać.
 *
 * Powód `stale` — dane zmieniły się po pokazaniu karty. Warunek
 * `status = 'open'` chroni przed wyścigiem z klientem, który klika w tej
 * samej sekundzie.
 */
async function closeFound(id: string, db: FloDbClient): Promise<boolean> {
  const { data, error } = await db
    .from('flo_proposals')
    .update({ status: 'expired', dismissed_reason: 'stale' })
    .eq('id', id)
    .eq('status', 'open')
    .select('id');

  if (error) throw new Error(error.message);
  return (data ?? []).length > 0;
}

// ═══════════════════════════════════════════════════════════════
// Wszystkie konta
// ═══════════════════════════════════════════════════════════════


export async function runMissingDocsSweep(
  tenantIds: readonly string[],
  now: Date = new Date(),
  db: FloDbClient = floDb(),
  sources: ExpenseMissingSources = productionExpenseMissingSources(),
  logger?: Pick<JobLogger, 'error'>,
  cap: DailyCap = unlimitedCap(),
): Promise<FloSweepResult> {
  // Przed dziesiątym dniem miesiąca nie ma po co wchodzić w pętlę po kontach.
  if (now.getUTCDate() < ASK_FROM_DAY) return emptySweep();

  return runSweep(
    KIND,
    tenantIds,
    async (tenantId) => {
      const { outcome, closed } = await produceMissingDocs(
        tenantId,
        now,
        db,
        sources,
        cap,
      );
      return { asked: outcome === 'created' ? 1 : 0, closed };
    },
    logger,
  );
}
