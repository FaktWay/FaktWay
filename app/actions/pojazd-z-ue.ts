'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { ActionAuthError, requireOrgRole } from '@/lib/supabase/auth-context';

const wejscieSchema = z.object({
  /** Firma, której koszt widać na ekranie: po zmianie firmy w innej karcie zapis odmawia. */
  tenantId: z.uuid(),
  expenseId: z.uuid(),
  stan: z.enum(['czeka', 'zalatwione', 'zwykly']),
});

export type WynikPojazdu = { success: true } | { success: false; error: string };

const BLAD_ZAPISU = 'Nie udało się zapisać. Spróbuj ponownie za chwilę.';
const ODMOWY: Readonly<Record<string, string>> = {
  tylko_biuro: 'Tę sprawę zamyka, otwiera ponownie i wyłącza tylko Twoje biuro rachunkowe.',
  nie_czeka: 'Stan sprawy zmienił się w międzyczasie. Odśwież stronę.',
};

/**
 * Przełącznik „Samochód z innego kraju UE” i „Sprawa załatwiona” przy koszcie (Z-093).
 * O roli, firmie i biurze decyduje baza (`pojazd_z_ue_zapisz`, 00258), która w tej samej
 * transakcji pisze dziennik. Ponowienie tego samego stanu nic nie zmienia.
 */
export async function zapiszPojazdZUeAction(wejscie: z.input<typeof wejscieSchema>): Promise<WynikPojazdu> {
  const dane = wejscieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  const { tenantId, expenseId, stan } = dane.data;
  try {
    const { supabase } = await requireOrgRole(['owner', 'admin', 'accountant'], { expectedTenantId: tenantId });
    const { data, error } = await (supabase as unknown as KlientRpc).rpc('pojazd_z_ue_zapisz', {
      p_expense_id: expenseId,
      p_stan: stan,
    });
    if (error) {
      console.error('[koszty] samochód z UE:', error.message);
      const odmowa = (error as { code?: string }).code === '42501';
      return { success: false, error: odmowa ? 'Nie masz uprawnień do tego kosztu. Odśwież stronę.' : BLAD_ZAPISU };
    }
    if (data !== 'zapisano' && data !== 'bez_zmian') {
      return { success: false, error: ODMOWY[String(data)] ?? BLAD_ZAPISU };
    }
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[koszty] samochód z UE:', e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath(`/expenses/${expenseId}`);
  revalidatePath('/biuro');
  return { success: true };
}
