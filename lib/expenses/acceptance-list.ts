import { z } from 'zod';

import type { ExpenseAcceptanceStatus } from './acceptance';

/**
 * Akceptacja kosztu na liście kosztów i w portalu księgowej (plan kompletnej
 * aplikacji, krok 6.2, część 5b; funkcje bazy z 00226). Moduł bez importów
 * serwerowych: biorą go ładowarki, tabela listy i widok portalu.
 *
 * Stan jest ten sam co na ekranie kosztu (`acceptanceStatus`, 00214): decyzja
 * dotyczy tylko treści, którą księgowa widziała. Reguła stanu leży w bazie
 * (`expense_acceptance_status`), a tu tylko odczyt odpowiedzi: zły kształt albo
 * nieznany stan to brak odpowiedzi, nigdy „zaakceptowany” z domysłu.
 */

const STATUSES = ['awaiting', 'accepted', 'needs_changes', 'changed_after_acceptance', 'changed_after_needs_changes'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const rowsSchema = z.array(z.object({ expense_id: z.string().regex(UUID_RE), status: z.enum(STATUSES) }));

/** Odpowiedź `expense_acceptance_list_states` albo `portal_expense_acceptance_states`; zły kształt to `null`. */
export function parseAcceptanceListStates(raw: unknown): Map<string, ExpenseAcceptanceStatus> | null {
  const parsed = rowsSchema.safeParse(raw);
  if (!parsed.success) return null;
  return new Map(parsed.data.map((row) => [row.expense_id, row.status]));
}

/** Krótkie nazwy stanów w kolumnie listy (pełne zdania są na ekranie kosztu: `ACCEPTANCE_STATUS_LABELS`). */
export const ACCEPTANCE_LIST_LABELS: Record<ExpenseAcceptanceStatus, string> = {
  awaiting: 'Czeka na akceptację',
  accepted: 'Zaakceptowany',
  needs_changes: 'Do poprawy',
  changed_after_acceptance: 'Zmieniony po akceptacji',
  changed_after_needs_changes: 'Zmieniony po uwagach',
};

/** Wartość kolumny, gdy stanu nie udało się odczytać (lista pokazuje wtedy też komunikat nad tabelą). */
export const ACCEPTANCE_LIST_UNKNOWN_LABEL = 'Nie sprawdzono';
export const ACCEPTANCE_LIST_UNKNOWN = 'unknown';

/** Stan niedostępny w portalu księgowej (bez nazwy żadnej decyzji). */
export const PORTAL_ACCEPTANCE_UNAVAILABLE_LABEL = 'Stan akceptacji niedostępny';

export const ACCEPTANCE_LIST_LOAD_ERROR =
  'Nie udało się sprawdzić akceptacji kosztów. Lista poniżej jest bez kolumny akceptacji. Odśwież stronę za chwilę; jeśli to się powtarza, napisz do pomocy FaktWay.';

/**
 * Kolumna i filtr akceptacji pojawiają się dopiero, gdy któryś koszt ma decyzję
 * księgowej (także nieaktualną). Firma bez księgowej w FaktWay nie dostaje
 * na każdym koszcie „Czeka na akceptację”, tak jak na ekranie kosztu (5a).
 */
export function showAcceptanceColumn(rows: ReadonlyArray<{ acceptance?: ExpenseAcceptanceStatus | undefined }>): boolean {
  return rows.some((row) => row.acceptance !== undefined && row.acceptance !== 'awaiting');
}
