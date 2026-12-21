import { ESLint } from 'eslint';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * B5 etapu 0 (docs/budowa/etap-0.md): eslint zatrzymuje test z `.only`,
 * `.skip`, bez asercji i zakomentowany. Bramka działa przez `pnpm lint`
 * (CI: „Typecheck + Lint + Unit tests”), więc sprawdzamy ją na prawdziwej
 * konfiguracji projektu, a nie na kopii reguł.
 */

const eslint = new ESLint({ cwd: resolve(__dirname, '../..') });
const PLIK = 'tests/unit/przyklad-b5.test.ts';

async function bledy(kod: string): Promise<string[]> {
  const [wynik] = await eslint.lintText(kod, { filePath: PLIK });
  return (wynik?.messages ?? []).filter((m) => m.severity === 2).map((m) => m.ruleId ?? m.message);
}

const NAGLOWEK = "import { describe, expect, it } from 'vitest';\n";

describe('B5: eslint zatrzymuje słabe testy', () => {
  it.each([
    ['it.only', "it.only('a', () => { expect(1).toBe(1); });", 'vitest/no-focused-tests'],
    ['describe.only', "describe.only('a', () => { it('b', () => { expect(1).toBe(1); }); });", 'vitest/no-focused-tests'],
    ['it.skip', "it.skip('a', () => { expect(1).toBe(1); });", 'vitest/no-disabled-tests'],
    ['describe.skip', "describe.skip('a', () => { it('b', () => { expect(1).toBe(1); }); });", 'vitest/no-disabled-tests'],
    ['test bez asercji', "it('a', () => { const x = 1 + 1; void x; });", 'vitest/expect-expect'],
    ['zakomentowany test', "// it('a', () => { expect(1).toBe(1); });\nit('b', () => { expect(1).toBe(1); });", 'vitest/no-commented-out-tests'],
  ])('%s: błąd', async (_nazwa, kod, regula) => {
    expect(await bledy(NAGLOWEK + kod)).toContain(regula);
  }, 60_000);

  it('zwykły test z asercją przechodzi', async () => {
    expect(await bledy(NAGLOWEK + "it('a', () => { expect(1 + 1).toBe(2); });\n")).toEqual([]);
  }, 60_000);

  it('asercja przez pomocnika oczekuj*/sprawdz* się liczy', async () => {
    const kod = `${NAGLOWEK}function oczekujDwa(x: number) { expect(x).toBe(2); }\nit('a', () => { oczekujDwa(1 + 1); });\n`;
    expect(await bledy(kod)).toEqual([]);
  }, 60_000);
});
