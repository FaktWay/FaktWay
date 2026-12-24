/**
 * Odcisk danych i re-walidacja przy wykonaniu (krok 10 planu agenta FLO).
 *
 * PROBLEM, KTÓRY TO ROZWIĄZUJE: propozycja powstaje o 9:02, a człowiek klika
 * o 14:30. Przez te pięć godzin świat mógł się zmienić — kontrahent zapłacił,
 * faktura została skorygowana, koszt przejrzany ręcznie. Wykonanie
 * propozycji na nieaktualnych danych to najgorsza klasa awarii w całym
 * agencie: ponaglenie do kogoś, kto zapłacił wczoraj, kompromituje klienta
 * przed jego własnym kontrahentem.
 *
 * JAK: przy tworzeniu propozycji zapisujemy FAKTY, na których się opiera,
 * i ich skrót. Przy kliknięciu czytamy te same fakty jeszcze raz i liczymy
 * skrót ponownie. Różnica = brak wykonania i konkretne zdanie o tym, co się
 * zmieniło. Nie „coś poszło nie tak”, tylko „Nowak zapłacił wczoraj”.
 *
 * PODZIAŁ NA FAKTY I KONTEKST jest celowy. Do skrótu wchodzą wyłącznie
 * rzeczy, których zmiana ma unieważnić propozycję (kwoty, statusy, terminy).
 * Nazwa kontrahenta czy numer faktury to kontekst — służy do napisania
 * komunikatu, ale jej zmiana nie ma blokować wysyłki, bo nie zmienia sensu
 * decyzji.
 */

import { createHash } from 'node:crypto';

import type { FloProposalRow } from '@/lib/flo/db-types';
import { normalizeSellerName, readNameRules } from '@/lib/categorization/name-rule';
import { normalizeNip } from '@/lib/categorization/rule-engine';
import { createAdminClient } from '@/lib/supabase/admin';
import { toGrosze } from '@/lib/xml/invoice-calculator';
import { amountDueOf } from '@/lib/invoices/amount-due';
import type { FloProposalKind } from '@/types/flo';

// ═══════════════════════════════════════════════════════════════
// Typy
// ═══════════════════════════════════════════════════════════════

/** Fakty wchodzące do skrótu — ich zmiana unieważnia propozycję. */
export type FloFacts = Record<string, string | number | null>;

/** Kontekst do komunikatów — jego zmiana niczego nie unieważnia. */
export type FloContext = Record<string, string>;

export interface FloState {
  facts: FloFacts;
  context: FloContext;
  /** Skutek zgody jest już w bazie (np. wykonanie przerwane po zapisie). Nie wchodzi do odcisku. */
  alreadyApplied?: boolean;
}

export class FloStaleError extends Error {
  readonly changes: string;

  constructor(changes: string) {
    super(changes);
    this.name = 'FloStaleError';
    this.changes = changes;
  }
}

// ═══════════════════════════════════════════════════════════════
// Skrót (funkcja czysta)
// ═══════════════════════════════════════════════════════════════

/**
 * Deterministyczny skrót faktów.
 *
 * Klucze sortujemy, bo kolejność pól w obiekcie nie jest faktem o świecie —
 * bez sortowania ten sam stan dawałby różne skróty w zależności od tego,
 * w jakiej kolejności ktoś akurat zbudował obiekt.
 */
export function fingerprintOf(facts: FloFacts): string {
  const material = Object.keys(facts)
    .sort()
    .map((key) => `${key}=${facts[key] ?? ''}`)
    .join('|');
  return createHash('sha256').update(material).digest('hex').slice(0, 32);
}

/** Fakty, które się zmieniły — podstawa komunikatu dla człowieka. */
export function diffFacts(
  before: FloFacts,
  after: FloFacts,
): Array<{ key: string; before: string | number | null; after: string | number | null }> {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: Array<{
    key: string;
    before: string | number | null;
    after: string | number | null;
  }> = [];
  for (const key of [...keys].sort()) {
    const a = before[key] ?? null;
    const b = after[key] ?? null;
    if (a !== b) changed.push({ key, before: a, after: b });
  }
  return changed;
}

// ═══════════════════════════════════════════════════════════════
// Komunikat (funkcja czysta)
// ═══════════════════════════════════════════════════════════════

/** Sprzedawca z kosztu albo z ładunku karty. */
type RuleSeller = { sellerName?: unknown; sellerNip?: unknown };

/**
 * Klucz reguły sprzedawcy: ten sam przy pytaniu, przy sprawdzeniu przed zgodą
 * i przy zapisie. NIP tylko pełny, w tej samej postaci, w jakiej szuka go
 * kategoryzacja; reguła pod numerem „526” nigdy by nie zadziałała (Z-081).
 */
export function ruleKeyOf(payload: RuleSeller) {
  const nip = typeof payload.sellerNip === 'string' ? normalizeNip(payload.sellerNip) : null;
  return nip
    ? { match_type: 'nip' as const, match_value: nip }
    : { match_type: 'name_exact' as const, match_value: String(payload.sellerName ?? '') };
}

interface SellerRule {
  id: string;
  kpir_column: string | null;
  category_label: string | null;
  min_amount: number | string | null;
  max_amount: number | string | null;
}

/**
 * Reguły tego sprzedawcy: po NIP-ie z karty i po nazwie, porównywanej tak samo
 * jak przy kategoryzacji (bez wielkości liter i nadmiarowych spacji). Dosłowne
 * porównanie przepuszczało dwie sprzeczne reguły dla jednej firmy. Pyta tędy
 * i producent karty, i wykonawca; błąd odczytu rzuca.
 */
export async function sellerRules(payload: RuleSeller, tenantId: string): Promise<SellerRule[]> {
  const key = ruleKeyOf(payload);
  const wanted = normalizeSellerName(String(payload.sellerName ?? ''));
  const byName = wanted
    ? (await readNameRules(tenantId)).filter((rule) => normalizeSellerName(rule.match_value) === wanted)
    : [];
  if (key.match_type !== 'nip') return byName;

  const { data, error } = await createAdminClient()
    .from('categorization_rules')
    .select('id, kpir_column, category_label, min_amount, max_amount')
    .eq('tenant_id', tenantId)
    .eq('match_type', 'nip')
    .eq('match_value', key.match_value)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? [data, ...byName] : byName;
}

/**
 * Czy firma ma jeszcze koszt z tym NIP. Karta pamięta numer z chwili powstania,
 * a klient mógł go potem skasować albo poprawić (Z-105). Wzorzec dopuszcza
 * dowolny zapis (kreski, odstępy, „PL”) i odpowiada dokładnie `normalizeNip`.
 * `nip` to dziesięć cyfr z `ruleKeyOf`; inna wartość dałaby wzorzec pasujący do
 * cudzych numerów, więc rzuca. Pytanie pada raz, przy kliknięciu zgody, a filtr
 * po firmie ma indeks, dlatego nie ma osobnej kolumny na znormalizowany NIP.
 */
async function hasExpenseWithNip(tenantId: string, nip: string): Promise<boolean> {
  if (!/^\d{10}$/.test(nip)) throw new Error('NIP do sprawdzenia nie ma dziesięciu cyfr');
  const { data, error } = await createAdminClient()
    .from('expenses')
    .select('id')
    .eq('tenant_id', tenantId)
    .filter('seller_nip', 'match', `^[^0-9]*${[...nip].join('[^0-9]*')}[^0-9]*$`)
    .limit(1);
  if (error) throw new Error(error.message);
  return (data ?? []).length > 0;
}

/**
 * Czy zapisana reguła mówi to samo, co karta: kolumna, kategoria i widełki.
 * Reguła bez widełek albo z innymi obejmuje kwoty, o które klient nie był pytany.
 */
function isSameRule(
  saved: Pick<SellerRule, 'kpir_column' | 'category_label' | 'min_amount' | 'max_amount'>,
  payload: Record<string, unknown>,
): boolean {
  const sameAmount = (a: SellerRule['min_amount'], b: unknown) =>
    a !== null && typeof b === 'number' && toGrosze(Number(a)) === toGrosze(b);
  return (
    saved.kpir_column === payload.kpirColumn &&
    saved.category_label === payload.categoryLabel &&
    sameAmount(saved.min_amount, payload.minAmount) &&
    sameAmount(saved.max_amount, payload.maxAmount)
  );
}

/**
 * Zdanie po polsku o tym, co się zmieniło.
 *
 * Kolejność sprawdzeń nie jest przypadkowa: najpierw to, co dla człowieka
 * najważniejsze („zapłacił”), potem reszta. Komunikat ma odpowiadać na
 * pytanie „dlaczego nic nie wysłałeś”, a nie opisywać stan bazy.
 */
export function describeChange(
  kind: FloProposalKind,
  before: FloFacts,
  after: FloFacts,
  context: FloContext = {},
  now: Date = new Date(),
): string {
  const who = context.contractorName ?? 'Kontrahent';

  // Reguła dopisana po pokazaniu karty: zgoda na drugą, inną nie ma sensu.
  if (kind === 'expense.rule' && after.otherRule) {
    return 'Ten sprzedawca ma już inną regułę, więc niczego nie zmieniłem.';
  }
  if (kind === 'expense.rule' && after.nipGone) {
    return 'Dane się zmieniły: żaden Twój koszt nie ma już tego NIP. Reguła nie powstała, nic nie musisz robić.';
  }

  if (kind === 'expense.vehicle') {
    return after.missing
      ? 'Tego kosztu już nie ma, więc odpowiedź nie jest potrzebna.'
      : 'Kwota tego kosztu zmieniła się, więc pytanie jest nieaktualne.';
  }

  const paidBefore = toNumber(before.paidAmount);
  const paidAfter = toNumber(after.paidAmount);
  const gross = toNumber(after.grossTotal);
  // ROZ: „zapłacił w całości” znaczy paid >= amountDue (reszta po
  // zaliczkach), nie paid >= grossTotal — inaczej ROZ nigdy nie dostałaby
  // zdania „zapłacił”, tylko zawsze „wpłacił część” (C-16, 00145).
  const due = Object.hasOwn(after, 'amountDue') ? toNumber(after.amountDue) : gross;

  if (
    (kind === 'payment.chase' ||
      kind === 'payment.confirm' ||
      kind === 'payment.interest') &&
    paidAfter > paidBefore
  ) {
    const when = relativeDay(after.lastPaymentAt, now);
    if (due > 0 && paidAfter >= due) {
      return `${who} zapłacił${when ? ` ${when}` : ''} — anulowałem.`;
    }
    return `${who} wpłacił część należności${when ? ` ${when}` : ''} — treść była już nieaktualna.`;
  }

  if (before.status !== after.status) {
    return `Status zmienił się w międzyczasie (${before.status ?? '—'} → ${after.status ?? '—'}), więc nic nie zrobiłem.`;
  }

  if (before.remindersPaused !== after.remindersPaused) {
    return after.remindersPaused
      ? 'Przypomnienia dla tej faktury zostały wstrzymane.'
      : 'Przypomnienia dla tej faktury zostały wznowione — przygotuję treść od nowa.';
  }

  if (before.grossTotal !== after.grossTotal) {
    return 'Kwota na fakturze zmieniła się od czasu, gdy to przygotowałem.';
  }

  if (before.dueDate !== after.dueDate) {
    return 'Termin płatności został zmieniony — przeliczę to od nowa.';
  }

  if (before.reviewedAt !== after.reviewedAt) {
    return 'Ten dokument został już przejrzany ręcznie.';
  }

  // Koszt w KPiR albo poza nią (`expenses.is_deductible`) inaczej niż na
  // karcie. Bez tej gałęzi człowiek dostałby nazwę pola z bazy zamiast zdania.
  // Zdanie mówi, JAK JEST, a nie, że ktoś to zmienił: karta mogła od początku
  // zakładać KPiR przy koszcie, który zapisaliśmy poza nią (waluta bez kursu).
  if (
    kind === 'expense.review' &&
    (before.deductible ?? null) !== (after.deductible ?? null)
  ) {
    return after.deductible === 1
      ? 'Ten koszt jest w KPiR, a karta zakładała inaczej — sprawdź go w formularzu.'
      : 'Ten koszt jest poza KPiR, więc niczego nie potwierdziłem — sprawdź go w formularzu.';
  }

  const changed = diffFacts(before, after);
  if (changed.length === 0) {
    return 'Dane zmieniły się od czasu przygotowania tej propozycji.';
  }
  return `Dane zmieniły się od czasu przygotowania tej propozycji (${changed
    .map((c) => c.key)
    .join(', ')}).`;
}

// ═══════════════════════════════════════════════════════════════
// Odczyt stanu z bazy
// ═══════════════════════════════════════════════════════════════

interface StateQuery {
  eq(column: string, value: string): StateQuery;
  maybeSingle(): Promise<{
    data: Record<string, unknown> | null;
    error: { message: string } | null;
  }>;
}
interface StateClient {
  from(table: 'invoices' | 'expenses'): { select(columns: string): StateQuery };
}

/**
 * Czyta fakty, na których opiera się propozycja danego rodzaju.
 *
 * Rodzaj bez własnego odczytu dostaje fakty z samego ładunku. To nie jest
 * niedbałość: propozycja, która nie zależy od niczego poza tym, co sama
 * w sobie niesie (np. podsumowanie roku), nie ma jak się zdezaktualizować.
 */
export async function readState(
  kind: FloProposalKind,
  payload: Record<string, unknown>,
  tenantId: string,
): Promise<FloState> {
  if (!tenantId) throw new Error("Brak kontekstu organizacji");
  const invoiceId = readString(payload.invoiceId);
  const expenseId = readString(payload.expenseId);

  if (invoiceId && isInvoiceKind(kind)) {
    // Klient bazy powstaje dopiero tutaj: propozycja, która nie zależy od
    // żadnego rekordu (np. podsumowanie roku), nie ma powodu otwierać
    // połączenia — ani wymagać zmiennych środowiskowych w testach.
    const db = createAdminClient() as unknown as StateClient;
    const { data, error } = await db
      .from('invoices')
      .select(
        'id, ksef_status, gross_total, paid_amount, payment_due_date, reminders_paused, buyer_data, internal_number, updated_at, invoice_kind, payment_data',
      )
      .eq('id', invoiceId)
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!data) {
      // Faktura zniknęła — propozycja jest bezprzedmiotowa i musi paść.
      return { facts: { missing: 'invoice' }, context: {} };
    }

    return {
      facts: {
        status: readString(data.ksef_status),
        grossTotal: toNumber(data.gross_total),
        // ROZ: do zapłaty jest reszta po zaliczkach (payment_data.amountDue),
        // nie całe grossTotal (C-16, 00145) — patrz lib/invoices/amount-due.ts.
        // Wchodzi do odcisku, więc rozliczenie zaliczki po utworzeniu karty
        // też unieważnia propozycję, tak jak zmiana paidAmount.
        amountDue: toNumber(
          amountDueOf({
            invoice_kind: data.invoice_kind,
            gross_total: data.gross_total,
            payment_data: data.payment_data,
          }),
        ),
        paidAmount: toNumber(data.paid_amount),
        dueDate: readString(data.payment_due_date),
        remindersPaused: data.reminders_paused === true ? 1 : 0,
        stage: readString(payload.stage),
      },
      context: {
        contractorName: buyerName(data.buyer_data) ?? 'Kontrahent',
        invoiceNumber: readString(data.internal_number) ?? 'bez numeru',
      },
    };
  }

  if (expenseId) {
    const db = createAdminClient() as unknown as StateClient;
    const { data, error } = await db
      .from('expenses')
      .select('id, gross_amount, kpir_column, is_reviewed, is_deductible')
      .eq('id', expenseId)
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!data) return { facts: { missing: 'expense' }, context: {} };
    if (kind === 'expense.vehicle') return { facts: vehicleFacts(data), context: {} };

    return {
      facts: {
        grossTotal: toNumber(data.gross_amount),
        kpirColumn: readString(data.kpir_column),
        reviewedAt: data.is_reviewed === true ? 1 : 0,
        deductible: data.is_deductible === true ? 1 : 0,
      },
      context: {},
      alreadyApplied: kind === 'expense.review' && data.is_reviewed === true,
    };
  }

  if (kind === 'expense.rule') {
    // Taka sama reguła nie przeszkadza (wykonawca uzna ją za zapisaną);
    // inna kolumna, kategoria albo widełki unieważniają pytanie.
    const rules = await sellerRules(payload, tenantId);
    const other = rules.find((rule) => !isSameRule(rule, payload));
    const alreadyApplied = rules.some((rule) => isSameRule(rule, payload));
    // Zapisanej reguły zmiana NIP nie cofa: przerwane wykonanie ma się dokończyć.
    const key = ruleKeyOf(payload);
    const nipGone =
      !alreadyApplied && key.match_type === 'nip' && !(await hasExpenseWithNip(tenantId, key.match_value));
    return {
      facts: {
        ...factsFromPayload(payload),
        ...(other ? { otherRule: other.id } : {}),
        ...(nipGone ? { nipGone: 1 } : {}),
      },
      context: {},
      alreadyApplied,
    };
  }

  return { facts: factsFromPayload(payload), context: {} };
}

/**
 * Pytanie „do którego auta” zależy tylko od kwoty na karcie. Opisanie kosztu go
 * nie unieważnia: biuro dalej nie wie, które to auto (Z-020).
 */
export function vehicleFacts(expense: Record<string, unknown>): FloFacts {
  return { grossTotal: toNumber(expense.gross_amount) };
}

export async function computeFingerprint(
  kind: FloProposalKind,
  payload: Record<string, unknown>,
  tenantId: string,
): Promise<{ fingerprint: string; state: FloState }> {
  const state = await readState(kind, payload, tenantId);
  return { fingerprint: fingerprintOf(state.facts), state };
}

/**
 * Sprawdza, czy propozycję nadal wolno wykonać.
 *
 * Wołane przez wykonawcę (krok 11) jako PIERWSZY krok — przed zużyciem
 * żetonu zgody i przed jakimkolwiek działaniem. Rzuca `FloStaleError`
 * z gotowym zdaniem dla człowieka.
 */
export async function assertFresh(
  row: Pick<FloProposalRow, 'kind' | 'payload' | 'fingerprint' | 'tenant_id'> & Partial<Pick<FloProposalRow, 'status'>>,
  now: Date = new Date(),
): Promise<void> {
  const kind = row.kind as FloProposalKind;
  const { fingerprint, state } = await computeFingerprint(kind, row.payload, row.tenant_id);

  if (fingerprint === row.fingerprint) return;

  // Zatwierdzona karta kosztu, który jest już przejrzany: wykonanie przerwane
  // po zapisie. Gdy reszta faktów się zgadza, ponowna zgoda ma ją dokończyć.
  if (
    kind === 'expense.review' &&
    row.status === 'approved' &&
    fingerprintOf({ ...state.facts, reviewedAt: 0 }) === row.fingerprint
  ) {
    return;
  }

  const before = readFacts(row.payload.facts) ?? {};
  throw new FloStaleError(
    describeChange(kind, before, state.facts, state.context, now),
  );
}

// ═══════════════════════════════════════════════════════════════
// Pomocnicze
// ═══════════════════════════════════════════════════════════════

function isInvoiceKind(kind: FloProposalKind): boolean {
  return (
    kind.startsWith('payment.') ||
    kind.startsWith('invoice.') ||
    kind === 'ksef.fix' ||
    kind === 'ksef.status'
  );
}

/** Strefa, w której liczą się wszystkie terminy w tym produkcie. */
const WARSAW = 'Europe/Warsaw';

const WARSAW_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: WARSAW,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Numer dnia kalendarzowego w polskiej strefie.
 *
 * DLACZEGO NIE `new Date().getDate()`: serwer chodzi w UTC (kontenery
 * domyślnie tak mają), a klient żyje w Warszawie. Wpłata o 23:30 czasu
 * polskiego to dla serwera 21:30 UTC tego samego dnia, ale wpłata o 00:30
 * czasu polskiego to dla serwera 22:30 dnia POPRZEDNIEGO — i agent
 * powiedziałby „wczoraj” o czymś, co dla klienta wydarzyło się dziś.
 * Granicę doby wyznaczamy więc jawnie w strefie Europe/Warsaw.
 */
function warsawDayNumber(ms: number): number {
  const iso = warsawIsoDate(new Date(ms));
  return Math.floor(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);
}

/**
 * Data kalendarzowa w polskiej strefie jako YYYY-MM-DD — do kolumn `DATE`.
 * Z tego samego powodu co wyżej: `toISOString().slice(0, 10)` o 00:30 czasu
 * polskiego zapisałoby wczorajszą datę.
 */
export function warsawIsoDate(date: Date): string {
  return WARSAW_DATE.format(date);
}

/** „dziś”, „wczoraj” albo data — tak, jak powiedziałby to człowiek. */
export function relativeDay(
  value: string | number | null | undefined,
  now: Date = new Date(),
): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const then = Date.parse(value);
  if (Number.isNaN(then)) return null;

  const days = warsawDayNumber(now.getTime()) - warsawDayNumber(then);

  if (days <= 0) return 'dziś';
  if (days === 1) return 'wczoraj';
  if (days < 7) return `${days} dni temu`;
  return new Date(then).toLocaleDateString('pl-PL', { timeZone: WARSAW });
}

/**
 * Fakty karty, która nie zależy od żadnego rekordu. Producent takiej karty
 * z akcją do zatwierdzenia liczy odcisk z TEGO, nie z własnej listy pól: przy
 * kliknięciu `readState` bierze dokładnie te fakty, więc inna lista to zawsze
 * „dane się zmieniły” (Z-006, `expense.rule`).
 */
export function factsFromPayload(payload: Record<string, unknown>): FloFacts {
  const facts: FloFacts = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'facts' || key === 'preview' || key === 'items') continue;
    if (typeof value === 'string' || typeof value === 'number') {
      facts[key] = value;
    }
  }
  return facts;
}

function readFacts(value: unknown): FloFacts | null {
  if (typeof value !== 'object' || value === null) return null;
  const out: FloFacts = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'string' || typeof raw === 'number' || raw === null) {
      out[key] = raw;
    }
  }
  return out;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Nazwa nabywcy z `buyer_data`. Eksportowana dla producentów kart: nazwa na
 * karcie i nazwa w zdaniu re-walidacji muszą pochodzić z jednego miejsca.
 */
export function buyerName(buyerData: unknown): string | null {
  if (typeof buyerData !== 'object' || buyerData === null) return null;
  const record = buyerData as Record<string, unknown>;
  const name = record.name ?? record.nazwa ?? record.buyer_name;
  return typeof name === 'string' && name.trim().length > 0
    ? name.trim()
    : null;
}
