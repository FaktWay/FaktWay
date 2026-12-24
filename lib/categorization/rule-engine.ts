// Warstwa 1: dopasowanie po NIP lub keyword (najszybsze, najpewniejsze)

import type { ExtractedInvoice } from '@/lib/ocr/schema';
import { createAdminClient } from '@/lib/supabase/admin';
import type { Database } from '@/types/database';

import { maPaliwoObok, pasujeSlowo } from './dopasowanie-slowa';
import { classifyByHeuristics } from './heuristics';
import type { CategorizationMethod } from './methods';

export type { CategorizationMethod } from './methods';

export type KpirColumn = Database['public']['Enums']['kpir_column'];

export interface CategorizationResult {
  kpir_column: KpirColumn;
  category_label: string;
  confidence: number;
  method: CategorizationMethod;
}

/** NIP jako klucz reguły: pełne 10 cyfr bez kresek i odstępów albo `null`. */
export function normalizeNip(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  return digits.length === 10 ? digits : null;
}

/**
 * Próbuj sklasyfikować po NIP. Sprawdza najpierw per-tenant rules (uczone),
 * potem globalną bazę. Zwraca null jeśli żadna reguła nie pasuje.
 */
export async function classifyByNip(
  tenantId: string,
  nip: string,
  /**
   * Kwota brutto dokumentu w złotych. Reguły agenta FLO mają widełki kwotowe
   * (migracja 00063): reguła nauczona na zakupie za 200 zł nie ma prawa
   * księgować sama laptopa za 8000. Wydatek poza widełkami zwraca `null`,
   * czyli spada do kolejnej warstwy i kończy się pytaniem do człowieka.
   * `null` to kwota w złotych nieznana (dokument w walucie obcej bez kursu
   * NBP): reguła z widełkami się wtedy nie stosuje, reguła bez widełek tak.
   */
  grossAmount?: number | null,
): Promise<CategorizationResult | null> {
  const normalized = normalizeNip(nip);
  if (!normalized) return null;

  const supabase = createAdminClient();

  const { data: tenantRule } = await supabase
    .from('categorization_rules')
    .select('id, hit_count, kpir_column, category_label, min_amount, max_amount')
    .eq('tenant_id', tenantId)
    .eq('match_type', 'nip')
    .eq('match_value', normalized)
    .maybeSingle();

  if (tenantRule && grossAmount !== undefined && !withinBounds(tenantRule, grossAmount)) {
    return null;
  }

  if (tenantRule) {
    await supabase
      .from('categorization_rules')
      .update({
        hit_count: (tenantRule.hit_count ?? 0) + 1,
        last_used_at: new Date().toISOString(),
      })
      .eq('id', tenantRule.id);

    return {
      kpir_column: tenantRule.kpir_column,
      category_label: tenantRule.category_label,
      confidence: 0.98,
      method: 'learned',
    };
  }

  const { data: globalRule } = await supabase
    .from('kpir_global_rules')
    .select('kpir_column, category_label')
    .eq('nip', normalized)
    .maybeSingle();

  if (globalRule) {
    return {
      kpir_column: globalRule.kpir_column,
      category_label: globalRule.category_label,
      confidence: 0.95,
      method: 'rule_global_nip',
    };
  }

  return null;
}

/**
 * Próbuj sklasyfikować po keyword w nazwie sprzedawcy. Słowo musi być całym
 * wyrazem nazwy („Uber” nie pasuje do „Huber”), patrz `pasujeSlowo`.
 *
 * Reguła firmy wygrywa zawsze, każdą formą i bez warunku paliwa: firma wpisała
 * ją świadomie. Z listy globalnej najpierw idą dawne słowa i formy, na końcu
 * `NOWE_FORMY_SLOW`. Nowa forma ustępuje też dawnym słowom heurystyk w nazwie
 * sprzedawcy, a „restauracje” także w pozycjach, bo KPiR pomija reprezentację:
 * „Restauracje Testowe” z pozycją „Nocleg” to podróż. Hurtowni i stacji paliw
 * pozycja nie zmienia: „Hurtownie” z pizzą to dalej zakup towarów.
 */
export async function classifyByKeyword(
  tenantId: string,
  sellerName: string,
  lineItems: ExtractedInvoice['line_items'] = [],
): Promise<CategorizationResult | null> {
  if (!sellerName.trim()) return null;

  const supabase = createAdminClient();

  const { data: tenantRules } = await supabase
    .from('categorization_rules')
    .select('match_value, kpir_column, category_label')
    .eq('tenant_id', tenantId)
    .eq('match_type', 'keyword');

  type Regula = CategorizationResult & { slowo: string };
  const dluzszePierwsze = (a: Regula, b: Regula) => b.slowo.length - a.slowo.length;
  const znajdz = (reguly: Regula[], formy: 'dawne' | 'nowe'): CategorizationResult | null => {
    const trafiona = reguly.find((r) => pasujeSlowo(sellerName, r.slowo, formy));
    if (!trafiona) return null;
    const { kpir_column, category_label, confidence, method } = trafiona;
    return { kpir_column, category_label, confidence, method };
  };

  const firmowe = (tenantRules ?? [])
    .map((r): Regula => ({ ...r, slowo: r.match_value, confidence: 0.92, method: 'rule_keyword' }))
    .sort(dluzszePierwsze);
  const firmowa = znajdz(firmowe, 'dawne') ?? znajdz(firmowe, 'nowe');
  if (firmowa) return firmowa;

  const { data: globalRules } = await supabase
    .from('kpir_global_rules')
    .select('keyword, kpir_column, category_label')
    .not('keyword', 'is', null);

  const stacjaBezPaliwa = !maPaliwoObok(sellerName, (lineItems ?? []).map((l) => l.name ?? ''));
  const globalne = (globalRules ?? [])
    .map((r): Regula => ({ ...r, slowo: r.keyword ?? '', confidence: 0.88, method: 'rule_global_keyword' }))
    .filter((r) => !(stacjaBezPaliwa && r.slowo.toLowerCase() === 'stacja'))
    .sort(dluzszePierwsze);

  const dawna = znajdz(globalne, 'dawne');
  if (dawna) return dawna;
  const nowa = znajdz(globalne, 'nowe');
  if (!nowa) return null;
  const pozycje = nowa.category_label === 'Reprezentacja' ? lineItems : [];
  return classifyByHeuristics({ seller_name: sellerName, line_items: pozycje }, { tylkoDawne: true }) ?? nowa;
}

/**
 * Czy kwota mieści się w widełkach reguły.
 *
 * Reguły sprzed migracji 00063 nie mają widełek (NULL po obu stronach)
 * i obowiązują jak dotąd — nie zmieniamy zachowania rzeczy, które działają.
 * Kwota nieznana (`null`) mieści się tylko w regule bez widełek.
 */
function withinBounds(
  rule: { min_amount?: number | null; max_amount?: number | null },
  grossAmount: number | null,
): boolean {
  const min = rule.min_amount ?? null;
  const max = rule.max_amount ?? null;
  if (grossAmount === null) return min === null && max === null;
  if (min !== null && grossAmount < Number(min)) return false;
  if (max !== null && grossAmount > Number(max)) return false;
  return true;
}
