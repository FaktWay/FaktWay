'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { maDostepDoBiura } from '@/lib/biuro/dostep';
import { miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { faktySchema } from '@/lib/ksiegowosc/pojazd-z-ue-fakty';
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

const faktyWejscieSchema = z.object({
  tenantId: z.uuid(),
  expenseId: z.uuid(),
  fakty: faktySchema,
  /** `SprawaPojazdu.zmienionoO` z chwili otwarcia formularza. */
  zmienionoO: z.string().max(64).nullable(),
});

/** `zmienione`: ktoś zapisał wcześniej i strona ma pobrać jego odpowiedzi. */
export type WynikFaktow = { success: true; zmienionoO: string | null } | { success: false; error: string; zmienione?: true };

const ODMOWY_FAKTOW: Readonly<Record<string, string>> = {
  zmienione: 'Ktoś zapisał te fakty w międzyczasie, więc Twoje zmiany nie są jeszcze zapisane. Zostały w formularzu, a w polach, których nie zmieniasz, są teraz tamte odpowiedzi. Następny zapis zastąpi tamte w polach zmienionych przez Ciebie.',
  nie_ma_sprawy: 'Ten koszt nie jest już oznaczony jako samochód z innego kraju UE. Odśwież stronę.',
};

/**
 * Fakty o samochodzie z innego kraju UE (Z-095). O tym, czy to pracownik biura tego klienta, decyduje
 * baza (`biuro_pojazd_z_ue_zapisz_fakty`, 00262) i ona pisze dziennik. Ponowienie tych samych
 * faktów nic nie zmienia. Zapis nie zamyka sprawy i nie rusza ksiąg.
 */
export async function zapiszFaktyPojazduAction(wejscie: z.input<typeof faktyWejscieSchema>): Promise<WynikFaktow> {
  const dane = faktyWejscieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Któraś odpowiedź ma zły format, np. datę albo liczbę. Nic nie zapisaliśmy.' };
  const { tenantId, expenseId, fakty, zmienionoO } = dane.data;
  let zapisano: string | null;
  try {
    const { supabase } = await requireVerifiedUser();
    if (!(await maDostepDoBiura())) return { success: false, error: 'Panel biura jest niedostępny. Odśwież stronę.' };
    const { data, error } = await (supabase as unknown as KlientRpc).rpc('biuro_pojazd_z_ue_zapisz_fakty', {
      p_tenant: tenantId,
      p_expense_id: expenseId,
      p_fakty: fakty,
      p_znane: zmienionoO,
    });
    if (error) {
      console.error('[biuro] fakty o samochodzie z UE:', error.message);
      const odmowa = (error as { code?: string }).code === '42501';
      return { success: false, error: odmowa ? 'Nie masz uprawnień do zapisu w tej firmie. Potrzebna jest rola księgowej, administratora albo właściciela.' : BLAD_ZAPISU };
    }
    const wynik = data as { status?: string; zmieniono_o?: string | null } | null;
    if (wynik?.status !== 'zapisano' && wynik?.status !== 'bez_zmian') {
      const error = ODMOWY_FAKTOW[wynik?.status ?? ''] ?? BLAD_ZAPISU;
      return wynik?.status === 'zmienione' ? { success: false, error, zmienione: true } : { success: false, error };
    }
    zapisano = wynik.zmieniono_o ?? null;
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[biuro] fakty o samochodzie z UE:', e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath(`/biuro/klient/${tenantId}`);
  return { success: true, zmienionoO: zapisano };
}
