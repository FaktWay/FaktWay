import * as Sentry from '@sentry/nextjs';

import { createAdminClient } from '@/lib/supabase/admin';

/**
 * Opisany koszt odpowiada na pytanie biura o ten koszt, więc karta `expense.review`
 * gaśnie tak samo jak `closeFailedCard` w `process-ocr.ts` (`stale`). Także `approved`:
 * taka karta po nieudanym wykonaniu czeka na ponowną zgodę, a od Z-117 biuro też liczy
 * ją jako pytanie. Wykonywanej i zamkniętej nie ruszamy.
 *
 * Koszt jest już zapisany, więc błąd idzie do Sentry i nie zmienia wyniku.
 * Kartę zgasi wtedy następny zapis tego kosztu, odpowiedź klienta na nią albo jej termin.
 *
 * Klucz serwisowy: klient z sesji nie ma prawa zapisu do `flo_proposals` (00061).
 */
export async function closeReviewCard(tenantId: string, expenseId: string): Promise<void> {
  try {
    const { error } = await createAdminClient()
      .from('flo_proposals')
      .update({ status: 'expired', dismissed_reason: 'stale' })
      .eq('tenant_id', tenantId)
      // Klucz tematu z `buildExpenseReviewProposal`: jeden koszt, jedna karta.
      .eq('topic_key', `expense.review:${expenseId}`)
      .in('status', ['open', 'approved']);
    if (error) throw new Error(`Nie można zamknąć karty opisanego kosztu: ${error.message}`);
  } catch (e) {
    Sentry.captureException(e, { tags: { step: 'close-review-card', tenant_id: tenantId }, extra: { expenseId } });
  }
}
