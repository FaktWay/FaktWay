'use server';

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import {
  RachunekOdmowaError,
  utworzKorekteRachunku,
  zapiszSzkicRachunku,
  zatwierdzRachunek,
  type WejscieSzkicu,
} from '@/lib/kadry/rachunki';
import type { Rachunek } from '@/lib/kadry/rachunek/typy';
import { ActionAuthError, requireOrgRole } from '@/lib/supabase/auth-context';

/**
 * Akcje ekranu rachunków do umów zlecenia i o dzieło (plan kadr i płac, K4).
 * Zapis tylko dla właściciela i administratora (księgowa czyta ekran). Całą
 * logikę, wyłącznik `kadry` (I-17), odmowy z wyjściem (I-9), niezmienność
 * (I-6) i ponowienia opisuje `lib/kadry/rachunki.ts`; tu są tylko uprawnienia,
 * walidacja kształtu danych i tłumaczenie odmów na komunikat dla klienta.
 * Kwoty w groszach jako liczby całkowite (I-1).
 */

export type WynikRachunkuAkcji =
  | { success: true; rachunekId: string; rachunek: Rachunek; juzZatwierdzony?: boolean }
  | { success: false; error: string };

const grosze = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const dzien = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const szkicSchema = z.object({
  umowaId: z.string().uuid(),
  rachunekId: z.string().uuid().optional(),
  dataWyplaty: dzien,
  dataPostawieniaDoDyspozycji: dzien.nullable(),
  przychodGr: grosze,
  naRzeczWlasnegoPracodawcy: z.boolean().nullable(),
  chorobowe: z.boolean().nullable(),
  ulgaDlaMlodych: z.boolean().nullable(),
  podstawaInnegoTytuluGr: grosze.nullable(),
  minuty: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  dotychczasPrzed: z.object({
    podstawaLimituSpolecznychGr: grosze,
    kosztyAutorskieGr: grosze,
    podstawaZaliczkiGr: grosze,
    przychodZwolnionyGr: grosze,
  }),
});

const BLAD_DANYCH = 'Rachunek nie został zapisany: formularz zawiera niepoprawne dane. Sprawdź daty i kwoty i spróbuj jeszcze raz.';

async function uprawnienia() {
  try {
    return await requireOrgRole(['owner', 'admin']);
  } catch (e) {
    if (e instanceof ActionAuthError) return e.message;
    throw e;
  }
}

function jakoWynik(e: unknown): WynikRachunkuAkcji {
  if (e instanceof RachunekOdmowaError) {
    if (e.kod === 'blad_bazy') Sentry.captureException(e);
    return { success: false, error: e.komunikat };
  }
  throw e;
}

export async function zapiszSzkicRachunkuAction(wejscie: z.input<typeof szkicSchema>): Promise<WynikRachunkuAkcji> {
  const ctx = await uprawnienia();
  if (typeof ctx === 'string') return { success: false, error: ctx };
  const parsed = szkicSchema.safeParse(wejscie);
  if (!parsed.success) return { success: false, error: BLAD_DANYCH };
  try {
    const w = await zapiszSzkicRachunku(ctx.supabase as unknown as SupabaseClient, { tenantId: ctx.tenantId }, parsed.data as WejscieSzkicu);
    revalidatePath('/kadry/rachunki');
    return { success: true, ...w };
  } catch (e) {
    return jakoWynik(e);
  }
}

export async function zatwierdzRachunekAction(rachunekId: string): Promise<WynikRachunkuAkcji> {
  const ctx = await uprawnienia();
  if (typeof ctx === 'string') return { success: false, error: ctx };
  if (!z.string().uuid().safeParse(rachunekId).success) return { success: false, error: BLAD_DANYCH };
  try {
    const w = await zatwierdzRachunek(ctx.supabase as unknown as SupabaseClient, { tenantId: ctx.tenantId }, rachunekId);
    revalidatePath('/kadry/rachunki');
    return { success: true, ...w };
  } catch (e) {
    return jakoWynik(e);
  }
}

export async function utworzKorekteRachunkuAction(
  korygowanyId: string,
  wejscie: Omit<z.input<typeof szkicSchema>, 'rachunekId'>,
): Promise<WynikRachunkuAkcji> {
  const ctx = await uprawnienia();
  if (typeof ctx === 'string') return { success: false, error: ctx };
  const parsed = szkicSchema.omit({ rachunekId: true }).safeParse(wejscie);
  if (!parsed.success || !z.string().uuid().safeParse(korygowanyId).success) return { success: false, error: BLAD_DANYCH };
  try {
    const w = await utworzKorekteRachunku(ctx.supabase as unknown as SupabaseClient, { tenantId: ctx.tenantId }, korygowanyId, parsed.data);
    revalidatePath('/kadry/rachunki');
    return { success: true, ...w };
  } catch (e) {
    return jakoWynik(e);
  }
}
