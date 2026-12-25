'use server';

import type { z } from 'zod';

import { BIURO_DEMO_ID, EKRAN_NIEDOSTEPNY, daneDemoSchema, miesiaceDemo } from '@/lib/biuro/dane-demo';
import { biuroDemo } from '@/lib/biuro/dostep';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { stanResetuDemo, zlecResetDemo, type StanResetu } from '@/lib/jobs/biuro-demo-reset';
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

export type WynikStanuResetu = { success: true; stan: StanResetu } | { success: false; error: string };
/** `dodano: false`: poprzedni reset jeszcze czeka albo trwa, więc drugi nie trafił do kolejki. */
export type WynikZleceniaResetu = { success: true; dodano: boolean; stan: StanResetu } | { success: false; error: string };

/**
 * Reset ma tylko biuro, które zakłada skrypt. `biuroDemo` oddaje biuro demo tej osoby
 * (rola wlasciciel, demo = true, poza produkcją), a to może być inne.
 */
async function mozeResetowac(): Promise<boolean> {
  await requireVerifiedUser();
  return (await biuroDemo())?.id === BIURO_DEMO_ID;
}

function bladResetu(e: unknown, komunikat: string): { success: false; error: string } {
  if (e instanceof ActionAuthError) return { success: false, error: e.message };
  console.error('[biuro] reset demo:', e instanceof Error ? e.message : 'nieznany błąd');
  return { success: false, error: komunikat };
}

/** Uruchamia reset danych demo (Z-055). Najwyżej jeden naraz pilnuje `zlecResetDemo`, więc ponowienie jest bezpieczne. */
export async function zresetujDaneDemoAction(miesiac: string): Promise<WynikZleceniaResetu> {
  try {
    if (!(await mozeResetowac())) return { success: false, error: EKRAN_NIEDOSTEPNY };
    if (!miesiaceDemo().includes(miesiac)) return { success: false, error: 'Wybierz miesiąc z listy.' };

    const dodano = (await zlecResetDemo(miesiac)) === 'zlecony';
    // Zadanie jest już w kolejce: nieudany odczyt stanu nie może wyglądać jak nieudane uruchomienie.
    const stan = await stanResetuDemo().catch((): StanResetu => ({ stan: 'trwa', od: new Date().toISOString() }));
    return { success: true, dodano, stan };
  } catch (e) {
    return bladResetu(e, 'Nie udało się uruchomić resetu. Spróbuj ponownie za chwilę.');
  }
}

/** Stan ostatniego resetu; ekran pyta o niego co kilka sekund, dopóki reset trwa. */
export async function stanResetuDemoAction(): Promise<WynikStanuResetu> {
  try {
    if (!(await mozeResetowac())) return { success: false, error: EKRAN_NIEDOSTEPNY };
    return { success: true, stan: await stanResetuDemo() };
  } catch (e) {
    return bladResetu(e, 'Nie udało się sprawdzić stanu resetu. Spróbujemy jeszcze raz za chwilę.');
  }
}
