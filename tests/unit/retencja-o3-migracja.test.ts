import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { GLOBAL_FLAGS } from '@/lib/feature-flags/global-flags';

/**
 * O3 (D42 i D60): migracja 00238 i wyłączniki. Zachowanie na bazie sprawdza
 * `tests/rls-retencja-o3.test.ts`; tu to, co widać w pliku: nagłówek dla
 * kontroli migracji, wyłączniki domyślnie wyłączone, brak uprawnień klienta.
 */
const sql = readFileSync(join(__dirname, '../../supabase/migrations/00238_retencja_wyslane_i_spoza_ksef.sql'), 'utf8');

describe('migracja 00238', () => {
  it('ma nagłówek „KIEDY WGRAĆ” i nie robi niczego, czego kontrola odmawia', () => {
    expect(sql).toMatch(/^-- KIEDY WGRAĆ: PRZED wdrożeniem/m);
  });

  it('dodaje dwa wyłączniki domyślnie wyłączone, bez nadpisywania istniejących', () => {
    for (const flag of ['retentionKsefInvoicesEnabled', 'retentionOutsideKsefDocsEnabled']) {
      expect(sql).toMatch(new RegExp(`'${flag}',\\s*false`));
      expect(GLOBAL_FLAGS).toContain(flag);
    }
    expect(sql).toMatch(/ON CONFLICT \(flag\) DO NOTHING/);
  });

  it('poluzowuje strażnika KSeF tylko dla service_role po terminie i dalej blokuje kolejkę i wysyłkę', () => {
    expect(sql).toMatch(/current_user = 'service_role'/);
    expect(sql).toMatch(/OLD\.scheduled_deletion_at < pg_catalog\.now\(\)/);
    expect(sql).toMatch(/OLD\.ksef_status IN \('queued', 'offline_queued', 'sending'\)/);
  });

  it('funkcja usuwająca dokumenty spoza KSeF jest tylko dla service_role i sprawdza wyłącznik w bazie', () => {
    expect(sql).toMatch(/retention_delete_outside_ksef_documents/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.retention_delete_outside_ksef_documents\(integer\)\s+FROM PUBLIC, anon, authenticated/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.retention_delete_outside_ksef_documents\(integer\) TO service_role/);
    expect(sql).toMatch(/g\.flag = 'retentionOutsideKsefDocsEnabled' AND g\.enabled/);
  });

  it('terminem jest koniec dziesiątego roku po roku wystawienia, liczony w Polsce', () => {
    expect(sql).toMatch(/Europe\/Warsaw/);
    expect(sql).toMatch(/\+ 10 < v_year/);
  });
});
