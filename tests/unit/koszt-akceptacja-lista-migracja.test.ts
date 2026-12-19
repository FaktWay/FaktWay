import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Migracja 00226 (plan kompletnej aplikacji, krok 6.2, część 5b): stany
 * akceptacji kosztów hurtem, dla listy kosztów (z RLS czytającego) i dla portalu
 * księgowej (tylko service_role, firma z wiersza dostępu). Tekst migracji;
 * zachowanie na bazie sprawdza `tests/rls-akceptacja-lista.test.ts`.
 */

const sql = () => readFileSync(join(process.cwd(), 'supabase/migrations/00226_akceptacja_kosztow_lista.sql'), 'utf8');
const outsideBodies = (text: string) => text.replace(/--[^\n]*/g, '').replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, '');
function body(text: string, name: string): string {
  const start = text.indexOf(`FUNCTION public.${name}(`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const open = text.indexOf('$$', start);
  return text.slice(open + 2, text.indexOf('$$', open + 2));
}

describe('migracja 00226 (tekst)', () => {
  it('nagłówek: PRZED wdrożeniem, po 00214; tylko funkcje, bez DROP, DML i zmian tabel', () => {
    const tekst = sql();
    expect(tekst).toMatch(/KIEDY WGRAĆ: PRZED wdrożeniem, po 00214/);
    expect(outsideBodies(tekst)).not.toMatch(/\b(DROP|TRUNCATE|DELETE\s+FROM|UPDATE\s+public\.|INSERT\s+INTO|ALTER\s+TABLE|CREATE\s+TABLE)\b/i);
  });

  it('wspólna reguła stanu: brak decyzji czeka, nieaktualna decyzja to „zmieniony po …”, nigdy aktualna z domysłu', () => {
    const tekst = sql();
    expect(tekst).toMatch(/FUNCTION public\.expense_acceptance_status\(p_decision TEXT, p_is_current BOOLEAN\)[\s\S]*?IMMUTABLE/);
    const fn = body(tekst, 'expense_acceptance_status');
    expect(fn).toContain("WHEN p_decision IS NULL THEN 'awaiting'");
    expect(fn).toContain('WHEN COALESCE(p_is_current, false) THEN p_decision');
    expect(fn).toContain("WHEN p_decision = 'accepted' THEN 'changed_after_acceptance'");
    expect(fn).toContain("ELSE 'changed_after_needs_changes'");
  });

  it('lista: SECURITY INVOKER (RLS czytającego), tylko aktywna firma, limit 1000 id, EXECUTE tylko authenticated', () => {
    const tekst = sql();
    expect(tekst).toMatch(/FUNCTION public\.expense_acceptance_list_states\(p_expense_ids UUID\[\]\)[\s\S]*?SECURITY INVOKER\s+SET search_path = ''/);
    const fn = body(tekst, 'expense_acceptance_list_states');
    expect(fn).toContain('e.id = ANY (p_expense_ids)');
    expect(fn).toContain('e.tenant_id = public.get_current_tenant_id()');
    expect(fn).toContain('public.expense_acceptance_fingerprint(e)');
    expect(fn).toMatch(/cardinality\(p_expense_ids\) > 1000/);
    expect(tekst).toContain('REVOKE ALL ON FUNCTION public.expense_acceptance_list_states(UUID[]) FROM PUBLIC, anon, authenticated, service_role;');
    expect(tekst).toContain('GRANT EXECUTE ON FUNCTION public.expense_acceptance_list_states(UUID[]) TO authenticated;');
  });

  it('portal: SECURITY DEFINER z pustym search_path, firma z argumentu i tylko jej koszty, EXECUTE tylko service_role', () => {
    const tekst = sql();
    expect(tekst).toMatch(/FUNCTION public\.portal_expense_acceptance_states\(p_tenant_id UUID, p_expense_ids UUID\[\]\)[\s\S]*?SECURITY DEFINER\s+SET search_path = ''/);
    const fn = body(tekst, 'portal_expense_acceptance_states');
    expect(fn).toContain('e.tenant_id = p_tenant_id');
    expect(fn).toContain('e.id = ANY (p_expense_ids)');
    expect(fn).toMatch(/cardinality\(p_expense_ids\) > 1000/);
    const sig = 'portal_expense_acceptance_states(UUID, UUID[])';
    expect(tekst).toContain(`REVOKE ALL ON FUNCTION public.${sig} FROM PUBLIC, anon, authenticated, service_role;`);
    expect(tekst).toContain(`GRANT EXECUTE ON FUNCTION public.${sig} TO service_role;`);
    expect(tekst).not.toMatch(/GRANT[^;]*portal_expense_acceptance_states[^;]*TO[^;]*(authenticated|anon)/);
    expect(tekst).toContain("NOTIFY pgrst, 'reload schema';");
  });
});
