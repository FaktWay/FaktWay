import type { SupabaseClient } from '@supabase/supabase-js';

import type { ExpenseAcceptanceStatus } from './acceptance';
import { ACCEPTANCE_LIST_LOAD_ERROR, parseAcceptanceListStates } from './acceptance-list';

/**
 * Stany akceptacji kosztów z listy (plan kompletnej aplikacji, krok 6.2, część
 * 5b, 00226) klientem z sesji: `expense_acceptance_list_states` działa z RLS
 * czytającego, tylko dla aktywnej firmy. Koszt, którego baza nie zwróciła
 * (usunięty między zapytaniami), czeka na akceptację. Błąd, wyjątek i zły
 * kształt to `ok: false`: lista nie udaje, że zna stan, i pokazuje komunikat.
 */

type Db = Pick<SupabaseClient, 'rpc'>;

export type AcceptanceStatusesLoad =
  | { ok: true; statuses: Map<string, ExpenseAcceptanceStatus> }
  | { ok: false; error: string };

export async function loadAcceptanceStatuses(db: Db, expenseIds: string[]): Promise<AcceptanceStatusesLoad> {
  if (expenseIds.length === 0) return { ok: true, statuses: new Map() };
  try {
    const { data, error } = await db.rpc('expense_acceptance_list_states', { p_expense_ids: expenseIds });
    if (error) return { ok: false, error: ACCEPTANCE_LIST_LOAD_ERROR };
    const known = parseAcceptanceListStates(data);
    if (!known) return { ok: false, error: ACCEPTANCE_LIST_LOAD_ERROR };
    return { ok: true, statuses: new Map(expenseIds.map((id) => [id, known.get(id) ?? 'awaiting'])) };
  } catch {
    return { ok: false, error: ACCEPTANCE_LIST_LOAD_ERROR };
  }
}
