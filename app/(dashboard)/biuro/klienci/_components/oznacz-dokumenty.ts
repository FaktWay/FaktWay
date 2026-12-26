'use server';

import * as Sentry from '@sentry/nextjs';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { maDostepDoBiura } from '@/lib/biuro/dostep';
import { miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { closeCompleteMonth } from '@/lib/flo/functions/expense-missing-close';
import { ActionAuthError, requireVerifiedUser } from '@/lib/supabase/auth-context';

const wejscieSchema = z.object({
  tenantId: z.uuid(),
  /** `RRRR-MM`; przyszły albo zły miesiąc to odmowa, nie miesiąc domyślny. */
  miesiac: z.string().refine((m) => miesiacBiura(m) === m),
  komplet: z.boolean(),
});

export type WynikOznaczenia = { success: true } | { success: false; error: string };

const BLAD_ZAPISU = 'Nie udało się zapisać. Spróbuj ponownie za chwilę.';

/**
 * „Dokumenty kompletne” i cofnięcie. O dostępie do firmy decyduje baza
 * (`biuro_oznacz_dokumenty`, 00244), która pisze też dziennik. Ponowienie
 * z tą samą wartością nic nie zmienia.
 *
 * Komplet zamyka też pytanie o brakujący dokument za ten miesiąc (Z-151). Cofnięcie niczego nie otwiera.
 */
export async function oznaczDokumentyAction(wejscie: z.input<typeof wejscieSchema>): Promise<WynikOznaczenia> {
  const dane = wejscieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  const { tenantId, miesiac, komplet } = dane.data;
  try {
    const { supabase } = await requireVerifiedUser();
    if (!(await maDostepDoBiura())) {
      return { success: false, error: 'Panel biura jest niedostępny. Odśwież stronę.' };
    }
    const { error } = await (supabase as unknown as KlientRpc).rpc('biuro_oznacz_dokumenty', {
      p_tenant: tenantId,
      p_miesiac: `${miesiac}-01`,
      p_komplet: komplet,
    });
    if (error) {
      console.error('[biuro] dokumenty kompletne:', error.message);
      const odmowa = (error as { code?: string }).code === '42501';
      return { success: false, error: odmowa ? 'Nie masz już dostępu do tej firmy. Odśwież stronę.' : BLAD_ZAPISU };
    }
    if (komplet) await zamknijPytanie(tenantId, miesiac);
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[biuro] dokumenty kompletne:', e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath('/biuro/klienci');
  revalidatePath(`/biuro/klient/${tenantId}`);
  return { success: true };
}

/**
 * Klucz serwisowy, bo sesja nie zapisuje kart (00061); dostęp do firmy potwierdziła przed chwilą baza.
 * Oznaczenie jest już zapisane, więc błąd idzie do Sentry, a pytanie zamknie poranny przebieg albo jego termin.
 */
async function zamknijPytanie(tenantId: string, miesiac: string): Promise<void> {
  try {
    await closeCompleteMonth(tenantId, miesiac);
  } catch (e) {
    Sentry.captureException(e, { tags: { step: 'close-complete-month', tenant_id: tenantId }, extra: { miesiac } });
  }
}
