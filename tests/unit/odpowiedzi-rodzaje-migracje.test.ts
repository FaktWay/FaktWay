import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * Lista rodzajów w `odpowiedzi_ksiegowe_rodzaj_check` jest wpisywana od nowa w każdej migracji, która dodaje pytanie.
 * Krótsza lista skreśliłaby cudzy rodzaj, a przy zapisanych już odpowiedziach zatrzymałaby wgrywanie migracji (Z-077).
 */
describe('odpowiedzi_ksiegowe: lista rodzajów w migracjach', () => {
  it('każda następna migracja ma wszystkie rodzaje poprzednich', () => {
    const listy = readdirSync('supabase/migrations').sort().flatMap((plik) => {
      const sql = readFileSync(`supabase/migrations/${plik}`, 'utf8');
      return [...sql.matchAll(/CONSTRAINT\s+odpowiedzi_ksiegowe_rodzaj_check\s+CHECK\s*\(\s*rodzaj\s+IN\s*\(([^)]*)\)/gi)]
        .map((m) => ({ plik, rodzaje: [...m[1]!.matchAll(/'([^']+)'/g)].map((r) => r[1]!) }));
    });
    expect(listy.length).toBeGreaterThanOrEqual(4);
    listy.slice(1).forEach(({ plik, rodzaje }, i) => {
      expect(listy[i]!.rodzaje.filter((r) => !rodzaje.includes(r)), `${plik} skreśla rodzaje z ${listy[i]!.plik}`).toEqual([]);
    });
  });
});
