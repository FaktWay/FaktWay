// Główny orkiestrator — kaskadowo woła 3 warstwy

import { z } from 'zod';

import type { ExtractedInvoice } from '@/lib/ocr/schema';
import { createAdminClient } from '@/lib/supabase/admin';

import { checkTenantAiBudget, recordTenantAiUsage } from '@/lib/ai/tenant-ai-budget';

import { classifyByAI } from './ai-classifier';
import { classifyByHeuristics } from './heuristics';
import { classifyByExactName, nameRulesFor } from './name-rule';
import {
  classifyByKeyword,
  classifyByNip,
  type CategorizationResult,
  type KpirColumn,
} from './rule-engine';

const kpirColumnSchema = z.enum([
  'col_7',
  'col_8',
  'col_10',
  'col_11',
  'col_12',
  'col_13',
  'col_15',
  'col_16',
]);

function parseKpirColumn(raw: string): KpirColumn | null {
  const r = kpirColumnSchema.safeParse(raw);
  return r.success ? r.data : null;
}

function normalizeNipDigits(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  return digits.length === 10 ? digits : null;
}

/**
 * Kategoria domyślna: żadna warstwa nie rozstrzygnęła albo model był
 * niedostępny. Pewność 0,3 daje tylko ona. Po tym podpisie zapis kosztu
 * (`lib/expenses/review.ts`) odróżnia `manual` z klasyfikatora od kategorii
 * wybranej przez klienta, a przy przeliczeniu od złotych brak rozstrzygnięcia
 * od nowej kategorii.
 */
export const DEFAULT_CATEGORIZATION: Readonly<CategorizationResult> = Object.freeze({
  kpir_column: 'col_13',
  category_label: 'Pozostałe wydatki',
  confidence: 0.3,
  method: 'manual',
});

/**
 * Czy koszt ma kategorię (Z-162). Domyślna, którą klasyfikator wpisuje, gdy niczego nie rozpoznał, i cofnięta (bez kolumny KPiR)
 * to jej brak. „Pozostałe wydatki” od modelu albo reguły to kategoria. Pytaj o koszt nieopisany: człowiek, który zmienia samą
 * kolumnę, zostawia podpis kategorii domyślnej.
 */
export function hasCategory(row: {
  kpir_column: string | null;
  category_label: string | null;
  categorization_method: string | null;
  categorization_confidence: number | string | null;
}): boolean {
  if (!row.kpir_column || !row.category_label?.trim()) return false;
  return !(
    row.categorization_method === DEFAULT_CATEGORIZATION.method &&
    // Bez pewności nie wiadomo, kto wpisał tę nazwę, więc koszt ogląda człowiek.
    (row.categorization_confidence === null || Number(row.categorization_confidence) === DEFAULT_CATEGORIZATION.confidence) &&
    row.category_label === DEFAULT_CATEGORIZATION.category_label
  );
}

/** Jak klasyfikator ma traktować kwoty z `data`. */
export interface CategorizeOptions {
  /**
   * Kwoty w `data` są w walucie dokumentu, a kwoty w złotych nie ma (koszt
   * z OCR w walucie obcej bez kursu NBP). Widełki reguł firmy i prompt modelu
   * (`kwota_brutto_pln`) są w złotych, więc reguła z widełkami się nie
   * stosuje, a modelu klasyfikator nie pyta. Rozstrzygają warstwy niezależne
   * od kwoty: reguły bez widełek, globalna reguła NIP, słowa kluczowe
   * i heurystyki. Gdy żadna nie pasuje, zostaje kategoria domyślna.
   */
  plnAmountUnknown?: boolean;
  /**
   * Kategoryzacja w żądaniu klienta (zapis kosztu na stronie albo w telefonie,
   * `lib/expenses/review.ts`), nie w jobie: model ma krótsze limity czasu
   * (`classifyByAI`), bo telefon przerywa żądanie po 15 s.
   */
  interactive?: boolean;
}

export async function categorizeExpense(
  tenantId: string,
  data: ExtractedInvoice,
  options: CategorizeOptions = {},
): Promise<CategorizationResult> {
  // Kwota brutto w złotych do widełek reguł; `null` = nieznana.
  const grossPln = options.plnAmountUnknown ? null : (data.gross_amount ?? undefined);

  if (data.seller_nip) {
    const nipResult = await classifyByNip(
      tenantId,
      data.seller_nip,
      grossPln,
    );
    if (nipResult) return nipResult;
  }

  // Reguła nauczona po nazwie (poprawka kategorii paragonu bez NIP, F-084)
  // ma pierwszeństwo przed słowami kluczowymi i heurystyką.
  const nameResult = await classifyByExactName(
    tenantId,
    data.seller_name,
    grossPln,
  );
  if (nameResult) return nameResult;

  const keywordResult = await classifyByKeyword(tenantId, data.seller_name, data.line_items);
  if (keywordResult) return keywordResult;

  const heuristicResult = classifyByHeuristics(data);
  if (heuristicResult) return heuristicResult;

  // Bez kwoty w złotych modelu nie pytamy: dostałby liczbę w walucie
  // dokumentu jako `kwota_brutto_pln` (`ai-classifier.ts`).
  if (!options.plnAmountUnknown) {
    // AUD-107: model tylko w budżecie AI firmy; po odmowie kategoria domyślna
    // do ręcznej poprawki (koszt i tak wymaga przeglądu).
    const budget = await checkTenantAiBudget(tenantId, 'classify');
    if (budget.allowed) {
      let usage: { inputTokens: number; outputTokens: number } | null = null;
      const aiResult = await classifyByAI(data, (u) => { usage = u; }, { interactive: options.interactive });
      if (usage) await recordTenantAiUsage(tenantId, usage);
      if (aiResult) return aiResult;
    }
  }

  return { ...DEFAULT_CATEGORIZATION };
}

/**
 * Zapisz nową regułę, gdy użytkownik ręcznie poprawił kategorię (uczenie preferencji).
 *
 * Reguła, która już jest, dostaje nową kategorię bez widełek kwot, jak reguła
 * dopiero powstająca. Widełki z karty FLO dotyczyły starej kategorii: zostawione
 * kierowały nową do kosztów z dawnego przedziału, a poprawiony koszt spoza niego
 * pomijały (Z-069).
 *
 * Po nazwie poprawka zmienia każdą regułę tego sprzedawcy, znalezioną tym samym
 * porównaniem co przy kategoryzacji, a nową dodaje tylko wtedy, gdy żadnej nie ma.
 * Szukanie co do znaku dopisywało drugą, sprzeczną regułę (Z-114).
 */
export async function learnFromCorrection(
  tenantId: string,
  expense: {
    seller_nip: string | null;
    seller_name: string;
    kpir_column: string;
    category_label: string;
  }
): Promise<void> {
  const kpir = parseKpirColumn(expense.kpir_column);
  if (!kpir) {
    throw new Error(`Nieprawidłowa kolumna KPiR: ${expense.kpir_column}`);
  }

  const supabase = createAdminClient();
  const now = new Date().toISOString();

  const correction = {
    kpir_column: kpir,
    category_label: expense.category_label,
    min_amount: null,
    max_amount: null,
    hit_count: 1,
    last_used_at: now,
  };

  const normalizedNip = expense.seller_nip
    ? normalizeNipDigits(expense.seller_nip)
    : null;

  if (normalizedNip) {
    const { error } = await supabase.from('categorization_rules').upsert(
      {
        tenant_id: tenantId,
        match_type: 'nip',
        match_value: normalizedNip,
        ...correction,
      },
      { onConflict: 'tenant_id,match_type,match_value' }
    );
    if (error) throw new Error(error.message);
    return;
  }

  const sameSeller = await nameRulesFor(tenantId, expense.seller_name);
  const { error } = sameSeller.length > 0
    ? await supabase
        .from('categorization_rules')
        .update(correction)
        .eq('tenant_id', tenantId)
        .in('id', sameSeller.map((rule) => rule.id))
    : await supabase.from('categorization_rules').upsert(
        {
          tenant_id: tenantId,
          match_type: 'name_exact',
          match_value: expense.seller_name,
          ...correction,
        },
        { onConflict: 'tenant_id,match_type,match_value' }
      );
  if (error) throw new Error(error.message);
}

export type { CategorizationResult, KpirColumn } from './rule-engine';
