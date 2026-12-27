/**
 * W-03 — nauka reguł z jednego pytania (krok 20 planu).
 *
 * Drugi raz ten sam sprzedawca: „Adobe drugi raz. Zawsze księgować jako
 * oprogramowanie i już nie pytać?” Jedno „tak” i klient nigdy więcej nie
 * przypisuje kategorii u tego sprzedawcy.
 *
 * TRZY AWARIE, KTÓRE TU ZAMYKAMY:
 *
 * 1. REGUŁA NAUCZONA NA WYJĄTKU. Raz zakup w Media Markt był towarem
 *    handlowym, a potem są to laptopy dla pracowników. Reguła bez widełek
 *    kwotowych księgowałaby wszystko tak samo — cicho, przez wiele miesięcy.
 *    Dlatego reguła zapamiętuje sprzedawcę I zakres kwot, a wydatek poza
 *    zakresem pyta MIMO jej istnienia.
 *
 * 2. „KTO TO ZAKSIĘGOWAŁ?”. Reguła powstała z jednego kliknięcia trzy
 *    miesiące temu i klient dawno o niej zapomniał. Każda pozycja przypisana
 *    regułą niesie znacznik źródła: nazwę reguły, datę powstania i drogę do
 *    jej wyłączenia. Żadna decyzja agenta nie jest anonimowa.
 *
 * 3. ZMIANA STANU FAKTYCZNEGO. Klient zmienia formę opodatkowania albo traci
 *    prawo do odliczenia w danej kategorii. Reguły dotknięte zmianą tracą
 *    ważność, zamiast dalej robić swoje na nieaktualnym założeniu.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { normalizeSellerName } from '@/lib/categorization/name-rule';
import { renderCopy } from '@/lib/flo/copy';
import type { FloApprovalRow, FloDbClient, FloProposalRow } from '@/lib/flo/db-types';
import { isMuted } from '@/lib/flo/decisions';
import { factsFromPayload, fingerprintOf, readState, ruleKeyOf, sellerRules } from '@/lib/flo/fingerprint';
import { daneZgody, zgodaZChwili } from '@/lib/flo/functions/pytanie-klienta';
import { registerFloHandler } from '@/lib/flo/handlers';
import { isKindEnabledForTenant, shouldCompute } from '@/lib/flo/kind-switch';
import { formatPlnPlain } from '@/lib/flo/money';
import { createProposal, type CreateProposalInput } from '@/lib/flo/proposals';
import { STORED_GROSS_COLUMNS, storedGrossPln } from '@/lib/ocr/currency';
import { readAllById } from '@/lib/pagination/keyset';
import { createAdminClient } from '@/lib/supabase/admin';
import { roundToDecimals, toGrosze } from '@/lib/xml/invoice-calculator';
import type { Database } from '@/types/database';

// ═══════════════════════════════════════════════════════════════
// Widełki
// ═══════════════════════════════════════════════════════════════

/**
 * O ile w górę i w dół od dotychczasowych kwot reguła obowiązuje bez pytania.
 *
 * Dwa i pół raza to kompromis: normalne wahania rachunku za prąd czy paliwo
 * mieszczą się spokojnie, a zakup innej klasy (laptop zamiast myszki) już nie.
 */
const BOUND_FACTOR = 2.5;

export interface RuleBounds {
  minAmount: number;
  maxAmount: number;
}

/**
 * Widełki z dotychczasowych kwot u tego sprzedawcy, w pełnych groszach: karta,
 * ładunek i wiersz w bazie (NUMERIC 12,2) mają mówić tę samą kwotę.
 */
export function computeBounds(amounts: readonly number[]): RuleBounds {
  const positive = amounts.filter((a) => Number.isFinite(a) && a > 0);
  if (positive.length === 0) return { minAmount: 0, maxAmount: 0 };

  const min = Math.min(...positive);
  const max = Math.max(...positive);

  return {
    minAmount: roundToDecimals(toGrosze(min) / BOUND_FACTOR, 0) / 100,
    maxAmount: roundToDecimals(toGrosze(max) * BOUND_FACTOR, 0) / 100,
  };
}

export interface StoredRule {
  id: string;
  matchValue: string;
  kpirColumn: string;
  categoryLabel: string;
  minAmount: number | null;
  maxAmount: number | null;
  createdAt: string;
}

export type RuleVerdict =
  | { applies: true; rule: StoredRule }
  | { applies: false; reason: 'no_rule' | 'out_of_bounds' };

/**
 * Czy reguła obowiązuje dla tej kwoty — funkcja czysta, sedno awarii nr 1.
 *
 * Reguła bez widełek (wszystkie sprzed migracji 00063) obowiązuje zawsze;
 * nie zmieniamy zachowania rzeczy, które już działają.
 */
export function ruleApplies(
  rule: StoredRule | null,
  grossAmount: number,
): RuleVerdict {
  if (!rule) return { applies: false, reason: 'no_rule' };

  const belowMin = rule.minAmount !== null && grossAmount < rule.minAmount;
  const aboveMax = rule.maxAmount !== null && grossAmount > rule.maxAmount;

  if (belowMin || aboveMax) {
    return { applies: false, reason: 'out_of_bounds' };
  }

  return { applies: true, rule };
}

/**
 * Znacznik źródła do ładunku propozycji i do interfejsu.
 *
 * To jest odpowiedź na pytanie „kto to zaksięgował". Bez daty i bez drogi do
 * wyłączenia znacznik byłby ozdobą, a nie wyjaśnieniem.
 */
export function ruleSourceMarker(rule: StoredRule): {
  label: string;
  ruleId: string;
  createdAt: string;
  href: string;
} {
  return {
    label: `reguła: ${rule.matchValue} → ${rule.categoryLabel}`,
    ruleId: rule.id,
    createdAt: rule.createdAt,
    href: `/settings/flo#reguly-${rule.id}`,
  };
}

// ═══════════════════════════════════════════════════════════════
// Propozycja nauki reguły
// ═══════════════════════════════════════════════════════════════

/** Ile razy sprzedawca musi wystąpić, żeby pytanie o regułę miało sens. */
export const LEARN_AFTER_OCCURRENCES = 2;

export interface BuildRuleProposalInput {
  tenantId: string;
  sellerName: string;
  sellerNip: string | null;
  categoryLabel: string;
  kpirColumn: string;
  /** Kwoty dotychczasowych dokumentów tego sprzedawcy. */
  amounts: readonly number[];
  now?: Date;
}

export function buildRuleProposal(
  input: BuildRuleProposalInput,
): CreateProposalInput | null {
  if (input.amounts.length < LEARN_AFTER_OCCURRENCES) return null;

  const now = input.now ?? new Date();
  const bounds = computeBounds(input.amounts);

  const copy = renderCopy('expense.rule', {
    sprzedawca: input.sellerName,
    kategoria: input.categoryLabel,
  });

  const payload = {
    sellerName: input.sellerName,
    sellerNip: input.sellerNip,
    categoryLabel: input.categoryLabel,
    kpirColumn: input.kpirColumn,
    minAmount: bounds.minAmount,
    maxAmount: bounds.maxAmount,
    // Wariant `choice` bez własnych etykiet dałby „Tak" i „Nie teraz" —
    // a to pytanie o trwałą decyzję, nie o odłożenie sprawy. Komentarz
    // w `kind-variant.ts` zapowiada dokładnie te dwie odpowiedzi.
    primaryLabel: 'Tak, zawsze tak księguj',
    secondary: [{ label: 'Pytaj za każdym razem', intent: 'dismiss' }],
  };

  return {
    tenantId: input.tenantId,
    kind: 'expense.rule',
    topicKey: `expense.rule:${ruleKeyOf(input).match_value}`,
    title: copy.title,
    body: `${copy.body} Reguła obejmie kwoty od ${formatPlnPlain(bounds.minAmount)} do ${formatPlnPlain(bounds.maxAmount)} — przy większych i tak zapytam.`,
    // Z ładunku, bo z niego liczy go też wykonawca przy kliknięciu. Osobna lista
    // pól sprawiała, że każda zgoda na regułę kończyła się „dane się zmieniły”.
    fingerprint: fingerprintOf(factsFromPayload(payload)),
    expiresAt: new Date(now.getTime() + 30 * 86_400_000),
    priority: 70,
    payload,
    evidence: [
      { label: 'Wydatki tego sprzedawcy', href: '/expenses' },
      { label: 'Twoje reguły', href: '/settings/flo#reguly' },
    ],
  };
}

// ═══════════════════════════════════════════════════════════════
// Producent: pytanie po potwierdzeniu kategorii (plan FLO 2, K1.8)
// ═══════════════════════════════════════════════════════════════

/**
 * KTO I KIEDY PYTA O REGUŁĘ.
 *
 * Nie puls, tylko moment, w którym człowiek WŁAŚNIE potwierdził kategorię
 * u tego sprzedawcy (wykonawca W-01). Reguła nauczona z pytania jest oparta
 * na decyzji człowieka, a nie na zgadywaniu odczytu — i pada w chwili, gdy
 * klient ma tę sprawę w głowie, a nie tydzień później.
 *
 * PIĘĆ POWODÓW, DLA KTÓRYCH AGENT MILCZY MIMO DRUGIEGO WYSTĄPIENIA:
 *
 * 1. Koszt bez kategorii (`kpir_column` puste) — nie ma czego utrwalać.
 * 2. Historia niespójna: ten sam sprzedawca był już księgowany inaczej.
 *    Reguła z takiej historii byłaby zgadywaniem, które z dwóch księgowań
 *    jest tym właściwym — a pomyłka szłaby dalej cicho, miesiącami.
 * 3. Reguła dla tego sprzedawcy już istnieje.
 * 4. Klient odpowiedział już „Zawsze tak” o tego sprzedawcę i tę kategorię.
 *    Reguły z tej odpowiedzi nie ma (Z-052), ale pytać drugi raz nie ma o co.
 * 5. Bramki agenta (wyłącznik, kanarek, wyciszenie) — sprawdzane PRZED
 *    odczytem kosztów, żeby wyłączona funkcja nie kosztowała zapytań.
 */

const KIND = 'expense.rule' as const;

/** Koszt, który klient właśnie potwierdził. */
export interface ReviewedExpense {
  sellerName: string;
  sellerNip: string | null;
  kpirColumn: string;
  categoryLabel: string;
}

/** Dokument tego samego sprzedawcy — do widełek i do kontroli spójności. */
export interface SellerExpense {
  /** Brutto w złotych; `null`, gdy złotych nie znamy (waluta bez kursu). */
  grossAmount: number | null;
  kpirColumn: string | null;
}

export interface RuleLearningSources {
  readReviewedExpense: (
    tenantId: string,
    expenseId: string,
  ) => Promise<ReviewedExpense | null>;
  /** Koszty tego sprzedawcy, bez kosztów innego o tej samej nazwie (`inniSprzedawcy`). */
  readSellerExpenses: (
    tenantId: string,
    seller: Pick<ReviewedExpense, 'sellerName' | 'sellerNip'>,
  ) => Promise<SellerExpense[]>;
  /** Czy klient ma już regułę dla tego sprzedawcy (po NIP-ie albo nazwie). */
  hasRuleFor: (
    tenantId: string,
    seller: Pick<ReviewedExpense, 'sellerName' | 'sellerNip'>,
  ) => Promise<boolean>;
  /** Globalny wyłącznik — wstrzykiwany tylko w testach. */
  readGlobalKill?: () => Promise<boolean>;
}

export type RuleLearningOutcome =
  | 'created'
  /** Wyłącznik, blokada w kodzie, kanarek albo wyciszenie rodzaju. */
  | 'disabled'
  /** Kosztu nie ma albo nie należy do tego konta. */
  | 'missing'
  | 'no_category'
  /** Mniej niż `LEARN_AFTER_OCCURRENCES` dokumentów tego sprzedawcy. */
  | 'too_few'
  /** Ten sprzedawca bywał księgowany różnie — reguła byłaby zgadywaniem. */
  | 'mixed_history'
  | 'rule_exists'
  /** „Zawsze tak” z telefonu o tego sprzedawcę i tę samą kategorię (Z-151). */
  | 'answered';

/**
 * Kwoty sprzedawcy i wyrok o spójności — funkcja czysta.
 *
 * Kwoty biorą się ze WSZYSTKICH dokumentów sprzedawcy, bo widełki mają
 * opisywać to, ile u niego zwykle płacimy. Spójność liczy się tylko
 * z dokumentów, które mają już kolumnę księgi — koszt jeszcze nieprzejrzany
 * niczemu nie przeczy.
 */
export function collectSellerAmounts(
  expenses: readonly SellerExpense[],
  kpirColumn: string,
): { amounts: number[]; mixed: boolean } {
  const amounts = expenses
    .map((e) => e.grossAmount)
    .filter((a): a is number => a !== null && Number.isFinite(a) && a > 0);

  const mixed = expenses.some(
    (e) => e.kpirColumn !== null && e.kpirColumn !== kpirColumn,
  );

  return { amounts, mixed };
}

/**
 * Dwa różne NIP to dwaj sprzedawcy, choćby nazywali się tak samo („Apteka”, Z-175). Gdy któryś koszt nie ma NIP, tego nie wiadomo
 * i decyduje nazwa. Numer, którego `ruleKeyOf` nie uznaje za NIP, to brak NIP.
 */
function inniSprzedawcy(a: { sellerNip?: unknown }, b: { sellerNip?: unknown }): boolean {
  const [x, y] = [ruleKeyOf(a), ruleKeyOf(b)];
  return x.match_type === 'nip' && y.match_type === 'nip' && x.match_value !== y.match_value;
}

/**
 * Czy klient odpowiedział już „Zawsze tak” o tego sprzedawcę i tę samą kategorię. Sprzedawcę poznajemy po NIP-ie albo po nazwie,
 * bo NIP bywa odczytany dopiero przy następnym koszcie. Ta sama nazwa z innym NIP to inny sprzedawca, więc pytanie powstaje.
 * Zgoda dana na stronie się tu nie liczy: tworzy regułę, więc o niej mówi `hasRuleFor`. Reguła od kosztu z NIP jest zapisana pod samym
 * NIP (`ruleKeyOf`), więc innego sprzedawcy o tej nazwie nie obejmuje.
 */
async function answeredAlways(tenantId: string, expense: ReviewedExpense, db: FloDbClient): Promise<boolean> {
  type Card = Pick<FloProposalRow, 'id' | 'payload' | 'executed_at'>;
  const cards = await readAllById<Card>('odpowiedzi o stałym opisie', (afterId, limit) => {
    let query = db.from('flo_proposals').select('id, payload, executed_at').eq('tenant_id', tenantId).eq('kind', KIND).eq('status', 'done');
    if (afterId) query = query.gt('id', afterId);
    return query.order('id', { ascending: true }).limit(limit);
  });
  const nip = ruleKeyOf(expense);
  const name = normalizeSellerName(expense.sellerName);
  const same = cards.filter(({ payload }) => {
    if (payload?.kpirColumn !== expense.kpirColumn || payload.categoryLabel !== expense.categoryLabel) return false;
    if (inniSprzedawcy(payload, expense)) return false;
    const key = ruleKeyOf(payload);
    return (
      (nip.match_type === 'nip' && key.match_type === 'nip' && key.match_value === nip.match_value) ||
      normalizeSellerName(String(payload.sellerName ?? '')) === name
    );
  });
  for (const card of same) {
    const { data, error } = await db
      .from('flo_approvals')
      .select('consumed_at, snapshot')
      .eq('tenant_id', tenantId)
      .eq('proposal_id', card.id);
    if (error) throw new Error(error.message);
    const approval = zgodaZChwili((data ?? []) as Pick<FloApprovalRow, 'consumed_at' | 'snapshot'>[], card.executed_at);
    if (approval && daneZgody(approval).value === ZAWSZE_TAK.id) return true;
  }
  return false;
}

export async function proposeRuleAfterReview(
  tenantId: string,
  expenseId: string,
  now: Date,
  db: FloDbClient,
  sources: RuleLearningSources,
): Promise<RuleLearningOutcome> {
  const verdict = await isKindEnabledForTenant(
    KIND,
    tenantId,
    db,
    sources.readGlobalKill,
  );
  if (!shouldCompute(verdict)) return 'disabled';
  if (await isMuted(tenantId, KIND, now, db)) return 'disabled';

  const expense = await sources.readReviewedExpense(tenantId, expenseId);
  if (!expense) return 'missing';
  if (!expense.kpirColumn || !expense.sellerName.trim()) return 'no_category';

  if (await sources.hasRuleFor(tenantId, expense)) return 'rule_exists';

  const history = await sources.readSellerExpenses(tenantId, expense);
  const { amounts, mixed } = collectSellerAmounts(history, expense.kpirColumn);

  if (mixed) return 'mixed_history';
  if (amounts.length < LEARN_AFTER_OCCURRENCES) return 'too_few';
  if (await answeredAlways(tenantId, expense, db)) return 'answered';

  const proposal = buildRuleProposal({
    tenantId,
    sellerName: expense.sellerName,
    sellerNip: expense.sellerNip,
    categoryLabel: expense.categoryLabel,
    kpirColumn: expense.kpirColumn,
    amounts,
    now,
  });
  if (!proposal) return 'too_few';

  const result = await createProposal(proposal, db, sources.readGlobalKill);
  return result.status === 'created' || result.status === 'updated'
    ? 'created'
    : 'disabled';
}

export function productionRuleLearningSources(): RuleLearningSources {
  return {
    readReviewedExpense: async (tenantId, expenseId) => {
      const client: SupabaseClient<Database> = createAdminClient();
      const { data, error } = await client
        .from('expenses')
        .select('seller_name, seller_nip, kpir_column, category_label')
        // Klient administracyjny omija RLS — przynależność do konta
        // sprawdzamy jawnie.
        .eq('tenant_id', tenantId)
        .eq('id', expenseId)
        .maybeSingle();

      if (error) throw new Error(error.message);
      if (!data?.seller_name || !data.kpir_column) return null;

      return {
        sellerName: data.seller_name,
        sellerNip: data.seller_nip,
        kpirColumn: data.kpir_column,
        categoryLabel: data.category_label ?? data.kpir_column,
      };
    },

    readSellerExpenses: async (tenantId, seller) => {
      const client: SupabaseClient<Database> = createAdminClient();
      // Stronami, jak `readSellerHistory`: sam limit mógłby oddać wyłącznie koszty innego sprzedawcy o tej nazwie.
      const rows = await readAllById('koszty sprzedawcy do stałego opisu', (afterId, limit) => {
        let query = client
          .from('expenses')
          .select(`id, seller_nip, kpir_column, ${STORED_GROSS_COLUMNS}` as const)
          .eq('tenant_id', tenantId)
          .eq('seller_name', seller.sellerName);
        if (afterId) query = query.gt('id', afterId);
        return query.order('id', { ascending: true }).limit(limit);
      });

      return rows.filter((row) => !inniSprzedawcy({ sellerNip: row.seller_nip }, seller)).map((row) => ({
        // Widełki są w złotych: tysiąc euro bez kursu to nie tysiąc złotych.
        // `null` odpada w `collectSellerAmounts`, a kolumna dalej się liczy.
        grossAmount: storedGrossPln(row),
        kpirColumn: row.kpir_column,
      }));
    },

    // Ta sama funkcja, którą pyta wykonawca: inaczej karta wracałaby po każdym
    // koszcie, a każda zgoda kończyła się „ma już inną regułę” (Z-081).
    hasRuleFor: async (tenantId, seller) => (await sellerRules(seller, tenantId)).length > 0,
  };
}

// ═══════════════════════════════════════════════════════════════
// Unieważnianie po zmianie profilu podatkowego
// ═══════════════════════════════════════════════════════════════

export interface TaxProfileSnapshot {
  form: string;
  vat: boolean;
}

/**
 * Czy zmiana profilu podatkowego unieważnia reguły.
 *
 * Reguły agenta dotyczą WYŁĄCZNIE kolumny księgi — nigdy stawki VAT ani prawa
 * do odliczenia, bo te biorą się z dokumentu. Ale sama kolumna zależy od
 * formy opodatkowania: ryczałtowiec nie prowadzi księgi przychodów
 * i rozchodów, więc jego reguły przestają cokolwiek znaczyć.
 */
export function invalidatesRules(
  before: TaxProfileSnapshot | null,
  after: TaxProfileSnapshot | null,
): boolean {
  if (!before || !after) return false;
  return before.form !== after.form || before.vat !== after.vat;
}

interface RulesClient {
  from: (table: 'categorization_rules') => {
    delete: () => {
      eq: (
        column: string,
        value: string,
      ) => Promise<{ error: { message: string } | null }>;
    };
    insert: (row: Record<string, unknown>) => Promise<{
      error: { message: string; code?: string } | null;
    }>;
  };
}

/**
 * Kasuje reguły po zmianie profilu.
 *
 * Kasujemy, a nie wyłączamy: reguła oparta na nieaktualnym założeniu jest
 * gorsza od jej braku, bo wygląda na przemyślaną. Klient nauczy agenta
 * od nowa jednym kliknięciem, tak jak za pierwszym razem.
 */
export async function invalidateRulesForTenant(
  tenantId: string,
  client: RulesClient = createAdminClient() as unknown as RulesClient,
): Promise<void> {
  const { error } = await client
    .from('categorization_rules')
    .delete()
    .eq('tenant_id', tenantId);

  if (error) throw new Error(error.message);
}

// ═══════════════════════════════════════════════════════════════
// Wykonawca
// ═══════════════════════════════════════════════════════════════

/** Odpowiedź z aplikacji (Z-052). */
export const ZAWSZE_TAK = { id: 'zawsze_tak', label: 'Zawsze tak' } as const;

/**
 * „Tak, zawsze tak księguj” — zapisujemy regułę razem z widełkami.
 *
 * Reguła bez widełek to zgadywanie na podstawie jednego przypadku, więc
 * handler odmawia zapisania takiej, nawet gdyby ładunek jej nie zawierał.
 *
 * PONOWIENIE: kluczem jest UNIQUE (firma, rodzaj dopasowania, wartość) z 00034.
 * Wykonanie przerwane po zapisie albo taka sama reguła dodana obok to sukces,
 * bez drugiego wiersza. Inna reguła tego sprzedawcy (kolumna, kategoria albo
 * widełki, także ich brak) to odmowa bez nadpisania; zwykle zatrzyma ją już `readState`.
 * Tak samo karta z NIP, którego nie ma już żaden koszt firmy (Z-105).
 *
 * „Zawsze tak” z aplikacji (Z-052) jest tylko informacją w szczegółach decyzji:
 * granice tej odpowiedzi czekają na zatwierdzoną kartę reguły.
 */
registerFloHandler('expense.rule', async (ctx) => {
  if (ctx.input?.value === ZAWSZE_TAK.id) {
    return {
      summary: `Odpowiedź klienta: ${ZAWSZE_TAK.label}`,
      details: { odpowiedz: ZAWSZE_TAK.id, odpowiedzEtykieta: ZAWSZE_TAK.label },
    };
  }
  const payload = ctx.proposal.payload ?? {};
  const sellerName = payload.sellerName;
  const kpirColumn = payload.kpirColumn;
  const categoryLabel = payload.categoryLabel;
  const minAmount = payload.minAmount;
  const maxAmount = payload.maxAmount;

  if (
    typeof kpirColumn !== 'string' ||
    typeof categoryLabel !== 'string' ||
    typeof minAmount !== 'number' ||
    typeof maxAmount !== 'number'
  ) {
    throw new Error('Propozycja reguły bez kompletu danych — nie zapisuję');
  }

  // Ta sama reguła bywa zapisana pod innym kluczem (karta z NIP, reguła po nazwie).
  const state = () => readState('expense.rule', payload, ctx.proposal.tenant_id);
  const saved = {
    summary: `reguła już była zapisana: ${String(sellerName)} → ${categoryLabel}`,
    details: { alreadySaved: true },
  };
  const before = await state();
  if (before.alreadyApplied) return saved;
  if (before.facts.nipGone) throw new Error('Żaden koszt nie ma już tego NIP — nie zapisuję reguły');

  const client = createAdminClient() as unknown as RulesClient;
  const { error } = await client.from('categorization_rules').insert({
    tenant_id: ctx.proposal.tenant_id,
    ...ruleKeyOf(payload),
    kpir_column: kpirColumn,
    category_label: categoryLabel,
    min_amount: minAmount,
    max_amount: maxAmount,
  });

  if (error?.code === '23505') {
    if ((await state()).alreadyApplied) return saved;
    throw new Error('Ten sprzedawca ma już inną regułę — nie nadpisuję');
  }
  if (error) throw new Error(error.message);

  return {
    summary: `reguła zapisana: ${String(sellerName)} → ${categoryLabel}`,
    details: { minAmount, maxAmount },
  };
});
