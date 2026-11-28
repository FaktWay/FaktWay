import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { GLOBAL_FLAGS } from '@/lib/feature-flags/global-flags';

/** Migracja 00234: wyłącznik noty odsetkowej (krok 2.9, D37), domyślnie wyłączony. */
describe('wyłącznik noty odsetkowej interestNotesEnabled', () => {
  const sql = readFileSync(join(process.cwd(), 'supabase/migrations/00234_interest_notes_flag.sql'), 'utf8');

  it('wiersz wyłączony, ON CONFLICT DO NOTHING, nagłówek z terminem wgrania', () => {
    expect(sql).toMatch(/-- KIEDY WGRAĆ: PRZED wdrożeniem/);
    expect(sql).toMatch(/INSERT INTO public\.global_feature_flags \(flag, enabled, note\)\s+VALUES \(\s*'interestNotesEnabled',\s*false,[\s\S]*?\)\s+ON CONFLICT \(flag\) DO NOTHING;/);
    expect(sql.replace(/--[^\n]*/g, '')).not.toMatch(/\b(DROP|TRUNCATE|DELETE\s+FROM|RENAME)\b/i);
  });

  it('flaga jest na liście flag globalnych', () => {
    expect(GLOBAL_FLAGS).toContain('interestNotesEnabled');
  });
});
