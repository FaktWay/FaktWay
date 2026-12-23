import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * 00244 bez bazy (Z-017): skąd funkcje biorą firmy i kto może je wołać.
 * Zachowanie na prawdziwej bazie: tests/rls-biuro-miesiac.test.ts.
 */
const PLIK = 'supabase/migrations/00244_biuro_miesiace.sql';
const kod = existsSync(PLIK) ? readFileSync(PLIK, 'utf8').replace(/--.*$/gm, '') : '';

const FUNKCJE = {
  moi_klienci_biura: '',
  biuro_stan_miesiaca: 'DATE',
  biuro_oznacz_dokumenty: 'UUID, DATE, BOOLEAN',
  biuro_sprawdz_wyjatek: 'UUID, DATE, TEXT',
};

function cialo(nazwa: string): string {
  const m = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${nazwa}\\([\\s\\S]*?AS \\$\\$([\\s\\S]*?)\\$\\$;`).exec(kod);
  return m?.[0] ?? '';
}

describe('00244: stan miesiąca klientów biura, treść migracji', () => {
  it.each(Object.entries(FUNKCJE))('%s: SECURITY DEFINER, pusty search_path, tylko dla zalogowanych', (nazwa, argumenty) => {
    expect(cialo(nazwa)).toMatch(/SECURITY DEFINER\s+SET search_path = ''/);
    const podpis = `public.${nazwa}(${argumenty})`;
    expect(kod).toContain(`REVOKE ALL ON FUNCTION ${podpis} FROM PUBLIC, anon, authenticated, service_role;`);
    expect(kod).toContain(`GRANT EXECUTE ON FUNCTION ${podpis} TO authenticated;`);
  });

  it('firmy pochodzą tylko z moi_klienci_biura: biuro zalogowanego i jego aktywne membership', () => {
    const zrodlo = cialo('moi_klienci_biura');
    expect(zrodlo).toMatch(/p\.user_id = auth\.uid\(\)/);
    expect(zrodlo).toMatch(/m\.user_id = p\.user_id AND m\.status = 'active'/);
    for (const nazwa of ['biuro_stan_miesiaca', 'biuro_oznacz_dokumenty', 'biuro_sprawdz_wyjatek']) {
      expect(cialo(nazwa), nazwa).toMatch(/FROM public\.moi_klienci_biura\(\)/);
      expect(cialo(nazwa), nazwa).not.toMatch(/public\.(biuro_klienci|biuro_pracownicy|memberships)\b/);
    }
    // Każda tabela z danymi firm łączy się z tą listą.
    for (const tabela of ['flo_proposals', 'expenses', 'invoices']) {
      expect(cialo('biuro_stan_miesiaca')).toMatch(
        new RegExp(`FROM public\\.${tabela} AS (\\w+)\\s+JOIN firmy AS f ON f\\.tenant_id = \\1\\.tenant_id`),
      );
    }
  });

  it('pytania do klienta to dokładnie pięć rodzajów kart', () => {
    const lista = /q\.kind IN \(([^)]*)\)/.exec(kod)?.[1] ?? '';
    expect([...lista.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual([
      'expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle',
    ]);
  });

  it('sesja użytkownika dostaje do tabeli tylko odczyt', () => {
    expect(kod).toMatch(/ALTER TABLE public\.biuro_miesiace ENABLE ROW LEVEL SECURITY;/);
    expect(kod).toMatch(/REVOKE ALL ON public\.biuro_miesiace FROM PUBLIC, anon, authenticated;/);
    expect(kod.match(/GRANT [A-Z, ]+ ON public\.biuro_miesiace[^;]*;/g)).toEqual([
      'GRANT SELECT ON public.biuro_miesiace TO authenticated;',
    ]);
    expect(kod.match(/CREATE POLICY \w+ ON public\.biuro_miesiace\s+FOR \w+/g)).toHaveLength(1);
  });
});
