'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { ODPOWIEDZI } from '@/lib/expenses/zakup-z-zagranicy';
import { ActionAuthError, requireOrgRole } from '@/lib/supabase/auth-context';

const wejscieSchema = z.object({
  /** Firma, której koszt widać na ekranie: po zmianie firmy w innej karcie zapis odmawia. */
  tenantId: z.uuid(),
  expenseId: z.uuid(),
  odpowiedz: z.enum(ODPOWIEDZI).nullable(),
  dzienUslugi: z.iso.date().nullable(),
});

export type WynikZakupu = { success: true } | { success: false; error: string };

const BLAD_ZAPISU = 'Nie udało się zapisać. Spróbuj ponownie za chwilę.';

/**
 * „Sprzedawca spoza Polski” i dzień usługi przy koszcie (Z-101). O roli, firmie i biurze decyduje baza
 * (`zakup_z_zagranicy_zapisz`, 00262), która w tej samej transakcji pisze dziennik. Ponowienie nic nie zmienia.
 */
export async function zapiszZakupZZagranicyAction(wejscie: z.input<typeof wejscieSchema>): Promise<WynikZakupu> {
  const dane = wejscieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  const { tenantId, expenseId, odpowiedz, dzienUslugi } = dane.data;
  try {
    const { supabase } = await requireOrgRole(['owner', 'admin', 'accountant'], { expectedTenantId: tenantId });
    const { data, error } = await (supabase as unknown as KlientRpc).rpc('zakup_z_zagranicy_zapisz', {
      p_expense_id: expenseId, p_odpowiedz: odpowiedz, p_dzien_uslugi: dzienUslugi,
    });
    if (error) {
      console.error('[koszty] zakup z zagranicy:', error.message);
      const odmowa = (error as { code?: string }).code === '42501';
      return { success: false, error: odmowa ? 'Nie masz uprawnień do tej zmiany. W firmie z biurem robi ją pracownik biura.' : BLAD_ZAPISU };
    }
    if (data === 'samochod') return { success: false, error: 'Ten koszt jest oznaczony jako samochód z innego kraju UE. Odśwież stronę.' };
    if (data !== 'zapisano' && data !== 'bez_zmian') return { success: false, error: BLAD_ZAPISU };
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[koszty] zakup z zagranicy:', e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath(`/expenses/${expenseId}`);
  revalidatePath('/reports/vat');
  return { success: true };
}
