import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * 00256 (Z-104) czytana jako tekst: nowa treść jednej funkcji, z kontrolami i prawami z 00189. Zachowanie na
 * prawdziwej bazie sprawdza tests/rls-wyciag-dwa-formaty.test.ts.
 */
const czytaj = (plik: string) => readFileSync(`supabase/migrations/${plik}`, 'utf8');
const nowa = czytaj('00256_bank_same_credit_two_formats.sql');
const dawna = czytaj('00189_bank_tax_payments.sql');

function funkcja(sql: string): string {
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.import_bank_operations(');
  return sql.slice(start, sql.indexOf('$$;', sql.indexOf('AS $$', start)) + 3);
}
const linie = (sql: string) => sql.replace(/--[^\n]*/g, '').split('\n').map((l) => l.trim()).filter(Boolean);

describe('00256: ten sam wpływ z dwóch formatów wyciągu', () => {
  it('nic poza jedną funkcją, jej opisem i prawami; żadna instrukcja nie zmienia ani nie usuwa wierszy', () => {
    const poza = linie(nowa.replace(funkcja(nowa), '')).join('\n');
    expect(poza.split(';').map((i) => i.trim().split(' ON ')[0]).filter(Boolean)).toEqual(['COMMENT', 'REVOKE ALL', 'GRANT EXECUTE']);
    expect(linie(nowa).join('\n')).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|DROP|ALTER)\b/);
    expect(nowa).toContain('-- KIEDY WGRAĆ: PRZED wdrożeniem');
  });

  it('te same prawa co w 00189', () => {
    for (const prawo of [
      'REVOKE ALL ON FUNCTION public.import_bank_operations(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;',
      'GRANT EXECUTE ON FUNCTION public.import_bank_operations(text, jsonb) TO authenticated;',
    ]) {
      expect(dawna).toContain(prawo);
      expect(nowa).toContain(prawo);
    }
  });

  it('każda instrukcja z 00189 zostaje w tej samej kolejności, poza dwiema liniami zapisu', () => {
    const nowe = linie(funkcja(nowa));
    const brakujace: string[] = [];
    let od = 0;
    for (const linia of linie(funkcja(dawna))) {
      const i = nowe.indexOf(linia, od);
      if (i < 0) brakujace.push(linia);
      else od = i + 1;
    }
    // Klucz zapisu wpływu i źródło wierszy (bez wpływów, które już są w bazie).
    expect(brakujace).toEqual([
      "SELECT v_tenant_id, 'bank_file', o ->> 'account', 'PLN', o ->> 'key',",
      'FROM jsonb_array_elements(p_operations) AS e(o)',
    ]);
  });
});
