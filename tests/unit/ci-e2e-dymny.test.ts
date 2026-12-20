import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Etap 0, B8: zestaw dymny Playwright na każdym PR. Job nie może po cichu
 * zniknąć z CI ani zacząć biec bez scenariuszy `@dymny`.
 */
const ci = readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const script = readFileSync(join(process.cwd(), 'scripts/ci/e2e-dymny.sh'), 'utf8');
const spec = readFileSync(join(process.cwd(), 'e2e/tests/00-dymny.spec.ts'), 'utf8');

describe('CI: zestaw dymny E2E', () => {
  it('workflow CI ma job „E2E: zestaw dymny” uruchamiający skrypt', () => {
    expect(ci).toMatch(/^ {2}e2e-dymny:\n {4}name: 'E2E: zestaw dymny'\n/m);
    expect(ci).toContain('run: scripts/ci/e2e-dymny.sh');
    expect(ci).toContain('playwright install --with-deps chromium');
  });

  it('skrypt: schemat pg-boss przed migracjami, build po starcie Supabase, potem tylko @dymny w Chromium', () => {
    expect(script.indexOf("schema: 'pgboss'")).toBeLessThan(script.indexOf('supabase migration up --local'));
    expect(script.indexOf('supabase status -o env')).toBeLessThan(script.indexOf('pnpm build'));
    expect(script).toContain('playwright test --project=chromium --grep @dymny');
    // Lokalny stos, nie produkcja ani sekrety repozytorium.
    expect(script).not.toMatch(/secrets\.|faktway\.pl|faktflow\.pl/);
  });

  it('scenariusze dymne mają tag @dymny i fikcyjny NIP', () => {
    expect(spec).toContain("tag: '@dymny'");
    expect(spec).toContain('nip: TEST_NIP_SELLER');
    for (const krok of ['/login', '/dashboard', '/invoices', 'Wyloguj']) expect(spec).toContain(krok);
  });
});
