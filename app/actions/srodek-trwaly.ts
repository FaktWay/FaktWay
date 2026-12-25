'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { DECYZJE, SRODKI_TRWALE_WLACZONE } from '@/lib/expenses/srodek-trwaly';
import { ActionAuthError, requireOrgRole } from '@/lib/supabase/auth-context';

const wejscieSchema = z.object({
  /** Firma, której koszt widać na ekranie: po zmianie firmy w innej karcie zapis odmawia. */
  tenantId: z.uuid(),
  expenseId: z.uuid(),
  decyzja: z.enum(DECYZJE),
  /** Kwota brutto, którą widać przy decyzji. */
  brutto: z.number(),
});

export type WynikDecyzji = { success: true } | { success: false; error: string };

const BLAD_ZAPISU = 'Nie udało się zapisać. Spróbuj ponownie za chwilę.';

/**
 * „Zwykły koszt” albo „Środek trwały” przy zakupie powyżej 10 000 zł (Z-106). Kto decyduje, sprawdza baza
 * (`srodek_trwaly_zapisz`, 00268), która w tej samej transakcji pisze dziennik. Ponowienie nic nie zapisuje.
 */
export async function zapiszSrodekTrwalyAction(wejscie: z.input<typeof wejscieSchema>): Promise<WynikDecyzji> {
  const dane = wejscieSchema.safeParse(wejscie);
  if (!SRODKI_TRWALE_WLACZONE || !dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  const { tenantId, expenseId, decyzja, brutto } = dane.data;
  try {
    const { supabase } = await requireOrgRole(['owner', 'admin', 'accountant'], { expectedTenantId: tenantId });
    const { data, error } = await (supabase as unknown as KlientRpc).rpc('srodek_trwaly_zapisz', { p_expense_id: expenseId, p_decyzja: decyzja, p_brutto: brutto });
    if (!error && data === 'zmienione') {
      revalidatePath(`/expenses/${expenseId}`);
      return { success: false, error: 'Kwota kosztu zmieniła się w międzyczasie. Sprawdź ją i zdecyduj jeszcze raz.' };
    }
    if (error || (data !== 'zapisano' && data !== 'bez_zmian')) {
      console.error('[koszty] środek trwały:', error?.message ?? 'zła odpowiedź');
      const odmowa = (error as { code?: string } | null)?.code === '42501';
      return { success: false, error: odmowa ? 'Nie możesz podjąć tej decyzji. Odśwież stronę.' : BLAD_ZAPISU };
    }
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[koszty] środek trwały:', e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath(`/expenses/${expenseId}`);
  revalidatePath(`/biuro/klient/${tenantId}`);
  return { success: true };
}
