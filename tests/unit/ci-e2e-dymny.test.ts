import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { fictionalNip, TEST_NIP_SELLER } from '../../e2e/helpers/test-data';

/**
 * Etap 0, B8: zestaw dymny Playwright na każdym PR. Job nie może po cichu
 * zniknąć z CI, stać się opcjonalny ani zacząć biec bez scenariuszy `@dymny`.
 */
const ci = readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const script = readFileSync(join(process.cwd(), 'scripts/ci/e2e-dymny.sh'), 'utf8');
const spec = readFileSync(join(process.cwd(), 'e2e/tests/00-dymny.spec.ts'), 'utf8');

/** Blok joba od jego klucza do następnego joba (klucz z dwiema spacjami). */
function jobBlock(name: string): string {
  const start = ci.search(new RegExp(`^ {2}${name}:\\n`, 'm'));
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const rest = ci.slice(start + 1);
  const next = rest.search(/^ {2}[a-z][\w-]*:\n/m);
  return next === -1 ? rest : rest.slice(0, next);
}

describe('CI: zestaw dymny E2E', () => {
  it('workflow CI ma job „E2E: zestaw dymny” uruchamiający skrypt', () => {
    expect(ci).toMatch(/^ {2}e2e-dymny:\n {4}name: 'E2E: zestaw dymny'\n/m);
    const job = jobBlock('e2e-dymny');
    expect(job).toContain('run: scripts/ci/e2e-dymny.sh');
    expect(job).toContain('run: scripts/ci/przegladarka.sh');
  });

  it('job biegnie na każdym PR i w kolejce, a jego porażka jest porażką (kontrola wymagana)', () => {
    const job = jobBlock('e2e-dymny');
    // Jedyny wyjątek: push kolejki na main, bo ten sam SHA przeszedł już `merge_group`.
    expect(job.match(/^\s+if:.*$/gm)).toEqual(["    if: github.event_name != 'push' || github.actor != 'github-merge-queue[bot]'"]);
    expect(job).not.toContain('continue-on-error');
    // Kolejka scalania uruchamia wymagane kontrole na commicie grupy.
    const on = ci.slice(ci.indexOf('\non:\n'), ci.indexOf('\njobs:\n'));
    expect(on).toMatch(/^ {2}pull_request:/m);
    expect(on).toMatch(/^ {2}merge_group:/m);
  });

  it('skrypt: schemat pg-boss przed migracjami, build po starcie Supabase, potem tylko @dymny w Chromium bez ponowień', () => {
    expect(script.indexOf("schema: 'pgboss'")).toBeLessThan(script.indexOf('supabase migration up --local'));
    expect(script.indexOf('supabase status -o env')).toBeLessThan(script.indexOf('pnpm build'));
    expect(script).toContain('playwright test --project=chromium --grep @dymny --retries=0');
    // Lokalny stos, nie produkcja ani sekrety repozytorium.
    expect(script).not.toMatch(/secrets\.|faktway\.pl|faktflow\.pl/);
  });

  it('scenariusze dymne mają tag @dymny i nie sieją firmy na NIP lokalnej firmy dev', () => {
    expect(spec).toContain("tag: '@dymny'");
    expect(spec).toContain('nip: fictionalNip()');
    expect(spec).not.toContain('TEST_NIP_SELLER');
    // Sprzątanie po adresie, nie po wyniku siania (częściowe sianie też znika).
    expect(spec).toContain('if (email) await cleanupUser(email);');
    for (const krok of ['/login', '/dashboard', '/invoices', 'Wyloguj']) expect(spec).toContain(krok);
  });

  it('fictionalNip: 10 cyfr, suma kontrolna, której urząd nie nadaje, nigdy NIP firmy dev', () => {
    const wagi = [6, 5, 7, 2, 3, 4, 5, 6, 7];
    for (let i = 0; i < 500; i++) {
      const nip = fictionalNip();
      expect(nip).toMatch(/^[1-9]\d{9}$/);
      expect(nip).not.toBe(TEST_NIP_SELLER);
      const suma = wagi.reduce((acc, w, j) => acc + w * Number(nip[j]), 0);
      expect(suma % 11).toBe(10);
    }
  });
});
