import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { UPO_MAX_DOWNLOAD_ATTEMPTS } from '@/lib/ksef/upo-limits';

/** 00286 (Z-011): strażnik I3 / I3W / I3X. Wynik na bazie sprawdza tests/rls-upo-po-limicie.test.ts. */
const read = (file: string) => readFileSync(join(process.cwd(), 'supabase/migrations', file), 'utf8');
const sql = read('00286_upo_po_limicie.sql');

function blocks(source: string): string[] {
  const start = source.indexOf('CREATE OR REPLACE FUNCTION public.ksef_lifecycle_violations()');
  return source.slice(start, source.indexOf('$$;', start)).replace(/--[^\n]*/g, '').replace(/END;\s*$/, '')
    .split(/RETURN\s+QUERY/).map((block) => block.replace(/\s+/g, ' ').trim());
}
const block = (invariant: string) => blocks(sql).find((b) => b.startsWith(`SELECT '${invariant}'::text`)) ?? '';

describe('00286: UPO po limicie prób', () => {
  it('limit w I3X to limit z kodu', () => {
    expect(block('I3X')).toContain(`u.download_attempts >= ${UPO_MAX_DOWNLOAD_ATTEMPTS} `);
  });

  it('wiek braku UPO nie liczy się od updated_at (wpłata odmładzałaby fakturę), a I3 i I3W dzielą go bez luki', () => {
    const age = "COALESCE(i.ksef_accepted_at, i.submitted_to_ksef_at, i.created_at, '-infinity'::timestamptz)";
    expect(block('I3')).toContain(`${age} < now() - interval '24 hours'`);
    expect(block('I3W')).toContain(`${age} >= now() - interval '24 hours'`);
  });

  it('pozostałe bloki strażnika znak w znak jak w 00221', () => {
    const isUpo = (b: string) => /^SELECT 'I3[WX]?'::text/.test(b);
    expect(blocks(sql).filter((b) => !isUpo(b))).toEqual(blocks(read('00221_faktury_spoza_ksef.sql')).filter((b) => !isUpo(b)));
  });

  it('I3W jest ostatnie: limit 1000 wierszy PostgREST ucina najpierw ostrzeżenia', () => {
    expect(blocks(sql).at(-1)).toMatch(/^SELECT 'I3W'::text/);
  });

  it('da się wgrać drugi raz', () => {
    expect(sql.match(/\bCREATE\b(?! OR REPLACE)/g)).toBeNull();
    expect(sql).toMatch(/^-- KIEDY WGRAĆ: PRZED wdrożeniem/m);
  });
});
