'use server';

import type { z } from 'zod';

import { EKRAN_NIEDOSTEPNY, daneDemoSchema } from '@/lib/biuro/dane-demo';
import { biuroDemo } from '@/lib/biuro/dostep';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { ActionAuthError, requireVerifiedUser } from '@/lib/supabase/auth-context';

export type WynikNazwyDemo = { success: true } | { success: false; error: string };

const BLAD_ZAPISU = 'Nie udało się zapisać nazwy. Spróbuj ponownie za chwilę.';

/**
 * Nazwa biura demo (Z-040). Dostęp sprawdza sama (`biuroDemo`), a rolę jeszcze
 * raz baza (`biuro_zmien_dane`, 00243), która pisze też dziennik. Ponowienie
 * z tą samą nazwą nic nie zmienia. Logo ma osobną trasę
 * (`/api/biuro/dane-demo/logo`), bo akcja przyjmuje najwyżej 1 MiB.
 */
export async function zapiszNazweDemoAction(wejscie: z.input<typeof daneDemoSchema>): Promise<WynikNazwyDemo> {
  try {
    const { supabase } = await requireVerifiedUser();
    const biuro = await biuroDemo();
    if (!biuro) return { success: false, error: EKRAN_NIEDOSTEPNY };

    const dane = daneDemoSchema.safeParse(wejscie);
    if (!dane.success) return { success: false, error: dane.error.issues[0]?.message ?? BLAD_ZAPISU };

    const { error } = await (supabase as unknown as KlientRpc).rpc('biuro_zmien_dane', {
      p_biuro: biuro.id,
      p_nazwa: dane.data.nazwa,
      p_logo_storage_key: biuro.logo_storage_key,
    });
    if (error) throw new Error(error.message);
    return { success: true };
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[biuro] nazwa demo:', e instanceof Error ? e.message : 'nieznany błąd');
    return { success: false, error: BLAD_ZAPISU };
  }
}
