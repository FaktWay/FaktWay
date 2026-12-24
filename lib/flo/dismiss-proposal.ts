import 'server-only';

import { revalidatePath } from 'next/cache';

import { mayApproveProposal, type ApprovalActor } from '@/lib/flo/approve-proposal';
import { floDb, type FloCardDecision } from '@/lib/flo/db-types';
import { closeProposal } from '@/lib/flo/decisions';
import type { FloDismissMode, FloDismissResult } from '@/types/flo';

/**
 * Odrzucenie propozycji. Wspólne dla akcji strony (`dismissProposal` w
 * `app/actions/flo.ts`) i odpowiedzi klienta z telefonu (Z-052, następny PR).
 * Rolę sprawdza ta funkcja, dla obu dróg. Tryby z przeglądarki zawęża wcześniej
 * `isDismissMode`; `silence_subject` podaje tylko kod serwera.
 *
 * `not_now` odkłada sprawę, `never` wycisza rodzaj NATYCHMIAST. To drugie
 * nie jest kolejnym odrzuceniem w liczniku, tylko jasną prośbą — czekanie
 * z ciszą do następnego razu byłoby ignorowaniem tego, co człowiek
 * właśnie powiedział.
 *
 * JEDNA KARTA = JEDNA DECYZJA. Zamykamy tylko kartę otwartą, a zamknięcie
 * i zapis decyzji to jedna transakcja (`closeProposal`). Zatwierdzona ma już
 * decyzję, a przerwane wykonanie mogło zapisać skutek: wyjściem jest ponowna
 * zgoda albo, gdy skutku nie ma, „Wstrzymaj” (`cancelScheduled`).
 *
 * Bez tego warunku drugie kliknięcie zamieniało wykonaną sprawę
 * w odrzuconą, a podwójne „Nie teraz” liczyło się jako dwa odrzucenia
 * i uciszało sprawę na 90 dni.
 */

/** Odpowiedzi, które wolno przysłać z ekranu. */
const DISMISS_MODES: readonly FloDismissMode[] = ['not_now', 'never', 'never_subject'];

export function isDismissMode(mode: unknown): mode is FloDismissMode {
  return (DISMISS_MODES as readonly unknown[]).includes(mode);
}

export const UNKNOWN_ANSWER: FloDismissResult = { ok: false, reason: 'unknown_answer', message: 'Nieznana odpowiedź.' };

/** Ta sama zasada co przy zgodzie (AUD-113): o sprawach firmy decyduje właściciel albo administrator. */
const FORBIDDEN: FloDismissResult = {
  ok: false,
  reason: 'forbidden',
  message: 'Na te sprawy odpowiada właściciel albo administrator firmy.',
};

/**
 * `ok: false` znaczy, że nic się nie zapisało. Błąd bazy to wyjątek, a karta
 * zostaje wtedy otwarta, więc odpowiedź można powtórzyć.
 */
export async function dismissFloProposal(
  actor: ApprovalActor,
  id: string,
  decision: Exclude<FloCardDecision, 'accepted'>,
): Promise<FloDismissResult> {
  const { tenantId, userId, role } = actor;
  if (!mayApproveProposal(role)) return FORBIDDEN;

  const closed = await closeProposal({
    proposalId: id,
    tenantId,
    userId,
    decision: decision === 'not_now' && (await isRuleQuestion(id, tenantId)) ? 'silence_subject' : decision,
  });

  revalidatePath('/flo');
  revalidatePath('/dashboard');

  return closed
    ? { ok: true }
    : { ok: false, reason: 'closed', message: 'Ta sprawa ma już odpowiedź albo jest nieaktualna.' };
}

/**
 * Pytanie o regułę ma na stronie jeden przycisk poza zgodą: „Pytaj za każdym
 * razem”. To wybór, a nie odmowa, więc ucisza tylko tego sprzedawcę i nie liczy
 * się do czterech odrzuconych spraw, po których milknie cały rodzaj.
 */
async function isRuleQuestion(id: string, tenantId: string): Promise<boolean> {
  const { data, error } = await floDb()
    .from('flo_proposals')
    .select('kind')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data?.kind === 'expense.rule';
}

/**
 * Koszt opisany w formularzu: jego pytanie „Zgadza się?” jest nieaktualne. Zamyka
 * je tak, jak producenci zamykają sprawy rozwiązane poza kartą, bez zapisu decyzji.
 */
export async function closeReviewQuestion(tenantId: string, expenseId: string): Promise<void> {
  const { error } = await floDb()
    .from('flo_proposals')
    .update({ status: 'expired', dismissed_reason: 'stale' })
    .eq('tenant_id', tenantId)
    .eq('kind', 'expense.review')
    .eq('payload->>expenseId', expenseId)
    .eq('status', 'open');
  if (error) throw new Error(error.message);
}
