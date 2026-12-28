'use server';

import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { WIDOKI } from '@/lib/biuro/adresy';
import { maDostepDoBiura } from '@/lib/biuro/dostep';
import type { WynikFirmy } from '@/lib/biuro/osoby';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { ActionAuthError, requireVerifiedUser } from '@/lib/supabase/auth-context';

const wejscieSchema = z.object({
  /** Granica jak w `biuro_przypisz_osobe` (00300). */
  firmy: z.array(z.object({
    tenantId: z.uuid(),
    /** Kto prowadził ją na ekranie; gdy w międzyczasie wziął ją ktoś inny, zostaje przy nim. */
    zastana: z.uuid().nullable(),
  })).min(1).max(1000),
  /** `null`: klient zostaje bez osoby. */
  osoba: z.uuid().nullable(),
});

export type WynikPrzypisania = { success: true; wyniki: WynikFirmy[] } | { success: false; error: string };

const BLAD_ZAPISU = 'Nie udało się zapisać. Spróbuj ponownie za chwilę.';
const ODMOWA = 'Nie zapisano. Nie masz już dostępu do któregoś z tych klientów albo Twoja rola w biurze się zmieniła. Odśwież stronę.';

/**
 * Kto prowadzi klientów (Z-180). Kto kogo może przypisać, decyduje baza (`biuro_przypisz_osobe`, 00300, już na `main`):
 * każda firma musi być w `moi_klienci_biura()` zalogowanego, pracownik przypisuje i zwalnia tylko siebie, a wskazana
 * osoba musi pracować w biurze tej firmy i mieć do niej dostęp. Baza pisze też dziennik biura, a ponowienie nic nie zmienia.
 * Tę akcję z podrobionymi żądaniami na prawdziwej bazie sprawdza `tests/rls-biuro-osoba.test.ts`.
 */
export async function przypiszOsobeAction(wejscie: z.input<typeof wejscieSchema>): Promise<WynikPrzypisania> {
  const dane = wejscieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  let wyniki: WynikFirmy[];
  try {
    const { supabase } = await requireVerifiedUser();
    if (!(await maDostepDoBiura())) return { success: false, error: 'Panel biura jest niedostępny. Odśwież stronę.' };
    const { data, error } = await (supabase as unknown as KlientRpc).rpc('biuro_przypisz_osobe', {
      p_firmy: dane.data.firmy.map((f) => f.tenantId),
      p_zastane: dane.data.firmy.map((f) => f.zastana),
      p_osoba: dane.data.osoba,
    });
    if (error) {
      console.error('[biuro] osoba prowadząca:', error.message);
      return { success: false, error: (error as { code?: string }).code === '42501' ? ODMOWA : BLAD_ZAPISU };
    }
    wyniki = (data as { tenant_id: string; wynik: WynikFirmy['wynik']; osoba: string | null }[]).map((w) => ({
      tenantId: w.tenant_id, wynik: w.wynik, osoba: w.osoba,
    }));
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[biuro] osoba prowadząca:', e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath('/biuro');
  revalidatePath('/biuro/klienci');
  revalidatePath('/biuro/klient/[tenantId]', 'page');
  return { success: true, wyniki };
}

const widokSchema = z.enum(WIDOKI.map((w) => w.value));

/**
 * Zapamiętuje wybrany widok „Dziś” i „Klientów” przy koncie (`users.biuro_widok`, 00300), jak ostatnią firmę w `last-active.ts`.
 * Zmienia tylko własny wiersz. Widok niesie i tak adres, więc nieudany zapis nic nie psuje: następnym razem otworzy się poprzedni.
 */
export async function zapiszWidokAction(widok: z.input<typeof widokSchema>): Promise<void> {
  const dane = widokSchema.safeParse(widok);
  if (!dane.success) return;
  try {
    const { supabase, user } = await requireVerifiedUser();
    const { error } = await (supabase as unknown as SupabaseClient).from('users').update({ biuro_widok: dane.data }).eq('id', user.id);
    if (error) throw new Error(error.message);
  } catch (e) {
    if (!(e instanceof ActionAuthError)) console.error('[biuro] zapis widoku:', e instanceof Error ? e.message : e);
  }
}
