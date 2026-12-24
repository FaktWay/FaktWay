'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { maDostepDoBiura } from '@/lib/biuro/dostep';
import { miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { ActionAuthError, requireVerifiedUser } from '@/lib/supabase/auth-context';

const wejscieSchema = z.object({
  tenantId: z.uuid(),
  /** `RRRR-MM`; przyszły albo zły miesiąc to odmowa, nie miesiąc domyślny. */
  miesiac: z.string().refine((m) => miesiacBiura(m) === m),
  /** `Wyjatek.klucz`; granice jak w `biuro_sprawdz_wyjatek` (00244). */
  klucz: z.string().max(200).refine((k) => k.trim() !== ''),
});

export type WynikSprawdzenia = { success: true } | { success: false; error: string };

const BLAD_ZAPISU = 'Nie udało się zapisać. Spróbuj ponownie za chwilę.';

/**
 * „Sprawdzone” przy wyjątku w „Miesiącu klienta”. O dostępie do firmy decyduje baza
 * (`biuro_sprawdz_wyjatek`, 00244), która pisze też dziennik. Ten sam klucz
 * zapisany drugi raz nic nie zmienia.
 */
export async function sprawdzWyjatekAction(wejscie: z.input<typeof wejscieSchema>): Promise<WynikSprawdzenia> {
  const dane = wejscieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  const { tenantId, miesiac, klucz } = dane.data;
  try {
    const { supabase } = await requireVerifiedUser();
    if (!(await maDostepDoBiura())) return { success: false, error: 'Panel biura jest niedostępny. Odśwież stronę.' };
    const { error } = await (supabase as unknown as KlientRpc).rpc('biuro_sprawdz_wyjatek', {
      p_tenant: tenantId,
      p_miesiac: `${miesiac}-01`,
      p_klucz: klucz,
    });
    if (error) {
      console.error('[biuro] sprawdzony wyjątek:', error.message);
      const odmowa = (error as { code?: string }).code === '42501';
      return { success: false, error: odmowa ? 'Nie masz już dostępu do tej firmy. Odśwież stronę.' : BLAD_ZAPISU };
    }
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[biuro] sprawdzony wyjątek:', e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath(`/biuro/klient/${tenantId}`);
  return { success: true };
}
