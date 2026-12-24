'use server';

import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { maDostepDoBiura } from '@/lib/biuro/dostep';
import { miesiacBiura, miesiacTrwa } from '@/lib/biuro/stan-miesiaca';
import { podsumowanie, skrotPlanu, ulozPlan, wersjeBezZmian, wyslijWedlugPlanu, type Podsumowanie, type WynikWyslania } from '@/lib/biuro/wysylka';
import { ActionAuthError, requireVerifiedUser } from '@/lib/supabase/auth-context';

/** `RRRR-MM`; przyszły albo zły miesiąc to odmowa, nie miesiąc domyślny. */
const miesiacSchema = z.string().refine((m) => miesiacBiura(m) === m);
const podsumowanieSchema = z.object({ miesiac: miesiacSchema });
/** `skrot`: `Podsumowanie.skrot`, które widziało biuro. Firm żądanie nie niesie. */
const wysylkaSchema = z.object({ miesiac: miesiacSchema, skrot: z.string().regex(/^[0-9a-f]{64}$/) });

type Odmowa = { success: false; error: string };
export type WynikPodsumowania = { success: true; podsumowanie: Podsumowanie } | Odmowa;
export type WynikAkcjiWysylki = ({ success: true } & WynikWyslania) | (Odmowa & { podsumowanie?: Podsumowanie });

const ZLE_DANE = 'Nieprawidłowe dane. Odśwież stronę.';
const BLAD_PODSUMOWANIA = 'Nie udało się przygotować podsumowania. Spróbuj ponownie za chwilę.';
const BLAD_WYSYLKI = 'Nie udało się potwierdzić wysłania. Zamknij to okno i kliknij „Wyślij klientom” jeszcze raz: zobaczysz, które kwoty już poszły. Drugi raz się nie wyślą.';
const NOWA_WERSJA = 'Niczego nie wysłano, bo ktoś właśnie zatwierdził nowe kwoty. Zamknij to okno i kliknij „Wyślij klientom” jeszcze raz.';

/** Sesja z 2FA, panel biura (flaga i `moje_biura()`, więc nie klient) i miesiąc, który się skończył; dostęp do firm rozstrzyga baza. */
async function sesjaBiura(miesiac: string): Promise<{ client: SupabaseClient } | Odmowa> {
  const { supabase } = await requireVerifiedUser();
  if (!(await maDostepDoBiura())) return { success: false, error: 'Panel biura jest niedostępny. Odśwież stronę.' };
  if (miesiacTrwa(miesiac)) return { success: false, error: 'Kwoty wysyła się po zakończeniu miesiąca.' };
  return { client: supabase as unknown as SupabaseClient };
}

function odmowaZBledu(e: unknown, komunikat: string): Odmowa {
  if (e instanceof ActionAuthError) return { success: false, error: e.message };
  console.error('[biuro] wysłanie kwot klientom:', e instanceof Error ? e.message : e);
  return { success: false, error: komunikat };
}

/** Ilu klientów dostanie kwoty za miesiąc, a ilu nie i dlaczego (Z-054). Niczego nie zapisuje. Woła ją okno na tablicy klientów (osobna zmiana). */
export async function podsumujWysylkeAction(wejscie: z.input<typeof podsumowanieSchema>): Promise<WynikPodsumowania> {
  const dane = podsumowanieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: ZLE_DANE };
  try {
    const sesja = await sesjaBiura(dane.data.miesiac);
    if (!('client' in sesja)) return sesja;
    const plan = await ulozPlan(sesja.client, dane.data.miesiac);
    return plan ? { success: true, podsumowanie: podsumowanie(plan) } : { success: false, error: BLAD_PODSUMOWANIA };
  } catch (e) {
    return odmowaZBledu(e, BLAD_PODSUMOWANIA);
  }
}

/**
 * Wysyła kwoty zatwierdzonym klientom i zapisuje im powiadomienie. Listę serwer układa jeszcze raz; gdy
 * różni się od potwierdzonej, niczego nie wysyła i oddaje nowe podsumowanie. Każde wysłanie baza zapisuje
 * w dzienniku firmy (`biuro.amounts_sent`). Nieudane powiadomienie nie cofa wysłania.
 */
export async function wyslijKwotyAction(wejscie: z.input<typeof wysylkaSchema>): Promise<WynikAkcjiWysylki> {
  const dane = wysylkaSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: ZLE_DANE };
  const { miesiac, skrot } = dane.data;
  try {
    const sesja = await sesjaBiura(miesiac);
    if (!('client' in sesja)) return sesja;
    const plan = await ulozPlan(sesja.client, miesiac);
    if (!plan) return { success: false, error: 'Niczego nie wysłano, bo nie udało się sprawdzić listy klientów. Spróbuj ponownie za chwilę.' };
    if (skrotPlanu(plan) !== skrot) {
      revalidatePath('/biuro/klienci');
      return { success: false, error: 'Lista się zmieniła, więc niczego teraz nie wysłano. Sprawdź ją jeszcze raz.', podsumowanie: podsumowanie(plan) };
    }
    if (!(await wersjeBezZmian(sesja.client, plan))) return { success: false, error: NOWA_WERSJA };
    const wynik = await wyslijWedlugPlanu(sesja.client, plan);
    revalidatePath('/biuro/klienci');
    return wynik ? { success: true, ...wynik } : { success: false, error: BLAD_WYSYLKI };
  } catch (e) {
    return odmowaZBledu(e, BLAD_WYSYLKI);
  }
}
