import 'server-only';

/**
 * Koszt opisany przez pracownika biura jest od razu sprawdzony (Z-147). „Koszt do opisania, nietypowa kwota” to jedna
 * pozycja „Do obejrzenia”: po samym opisie wracałaby z drugim powodem i trzeba by ją kliknąć jeszcze raz, choć biuro
 * właśnie ten koszt oglądało. Zapis jest ten sam co z przycisku „Sprawdzone”, więc da się go cofnąć.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';

import { dostepDoBiura } from '@/lib/biuro/dostep';
import { kluczOpisanegoKosztu } from '@/lib/biuro/wyjatki';
import { groszeZBazy } from '@/lib/import/bank/ekran';

/**
 * `supabase`: klient z sesji osoby, która zapisała opis. O tym, czy prowadzi tę firmę w biurze, decyduje baza
 * (`biuro_sprawdz_wyjatek`, 00244): własna firma pracownika biura to odmowa 42501, a nie błąd. Klient odpada wcześniej,
 * bo nie pracuje w żadnym biurze (przy wyłączonej fladze panelu bez pytania bazy).
 * Woła ją tylko `reviewExpense`, czyli formularz strony i trasa telefonu, zawsze z sesją osoby. Koszt jest już zapisany, więc błąd idzie do Sentry, a pozycja zostaje na liście.
 *
 * Kwota i dzień są z tego zapisu, przeliczone tak samo jak na liście (`groszeZBazy` i miesiąc z `issue_date` w `czytajKoszty`):
 * gdy ktoś zmieni potem kwotę, klucz nie pasuje i koszt wraca. Ponowienie nic nie zmienia.
 * W zatwierdzonym miesiącu działa jak przycisk: koszt, który doszedł po zatwierdzeniu, też trzeba obejrzeć.
 */
export async function oznaczOpisanyKoszt(
  { supabase, userId }: { supabase: unknown; /** Bez osoby z sesji nie ma kogo sprawdzić w biurze. */ userId: string | null },
  tenantId: string,
  koszt: { id: string; dataWystawienia: string; brutto: unknown },
): Promise<void> {
  if (!userId) return;
  try {
    if (!(await dostepDoBiura(supabase as Parameters<typeof dostepDoBiura>[0]))) return;
    const { error } = await (supabase as SupabaseClient).rpc('biuro_sprawdz_wyjatek', {
      p_tenant: tenantId,
      p_miesiac: `${koszt.dataWystawienia.slice(0, 7)}-01`,
      p_klucz: kluczOpisanegoKosztu({ id: koszt.id, bruttoGr: groszeZBazy(koszt.brutto) }),
    });
    // Sam kod mają też brakujące uprawnienia do funkcji, a to już błąd.
    if (error?.code === '42501' && error.message === 'insufficient_role') return;
    if (error) throw new Error(`Nie można oznaczyć opisanego kosztu jako sprawdzonego: ${error.message}`);
    revalidatePath(`/biuro/klient/${tenantId}`);
  } catch (e) {
    Sentry.captureException(e, { tags: { step: 'mark-described-expense', tenant_id: tenantId }, extra: { expenseId: koszt.id } });
  }
}
