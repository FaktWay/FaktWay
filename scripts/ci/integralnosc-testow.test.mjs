// Testy bramki „Integralność testów” (B5 etapu 0, docs/budowa/etap-0.md).
// Każdy test pokazuje złą zmianę, którą bramka zatrzymuje: usunięty test,
// usunięta asercja, usunięty plik testu, przeniesienie poza testy, treść,
// której nie da się pobrać.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { ocen, policz, raport } from './integralnosc-testow.mjs';

const WORKFLOW = readFileSync(new URL('../../.github/workflows/integralnosc-testow.yml', import.meta.url), 'utf8');

const DWA = `import { expect, it } from 'vitest';
it('a', () => { expect(1).toBe(1); expect(2).toBe(2); });
it.each([1, 2])('b %i', (x) => { expect(x).toBeGreaterThan(0); });
`;
const JEDEN = `import { expect, it } from 'vitest';
it('a', () => { expect(1).toBe(1); expect(2).toBe(2); });
`;
const plik = (zmiany) => ({ plik: 'tests/unit/a.test.ts', status: 'modified', przed: DWA, po: DWA, ...zmiany });

test('liczenie: it, test, .each, .skipIf(…), node:test i asercje; komentarze się nie liczą', () => {
  assert.deepEqual(policz(DWA), { testy: 2, asercje: 3 });
  assert.deepEqual(policz("test('x', () => { assert.equal(1, 1); assert(true); });"), { testy: 1, asercje: 2 });
  assert.deepEqual(policz("it.skipIf(!ok)('x', () => { expect.soft(1).toBe(1); });"), { testy: 1, asercje: 1 });
  assert.deepEqual(policz("// it('x', () => { expect(1).toBe(1); });\n/* it('y', () => {}) */\nconst url = 'https://a.pl';"), { testy: 0, asercje: 0 });
  assert.deepEqual(policz("splitIt('x'); obj.it('y'); myexpect(1);"), { testy: 0, asercje: 0 });
  assert.deepEqual(policz("it.each<[string, number]>([['a', 1]])('x %s', (a, n) => { expect(n).toBe(1); });"), { testy: 1, asercje: 1 });
});

test('bez zmian liczby i z nowymi testami: przechodzi', () => {
  assert.equal(ocen({ pliki: [plik()], galaz: 'claude/x' }).ok, true);
  assert.equal(ocen({ pliki: [plik({ przed: JEDEN, po: DWA })], galaz: 'claude/x' }).ok, true);
  assert.equal(ocen({ pliki: [{ plik: 'tests/unit/nowy.test.ts', status: 'added', po: JEDEN }], galaz: 'claude/x' }).ok, true);
  assert.equal(ocen({ pliki: [{ plik: 'lib/a.ts', status: 'removed' }], galaz: 'claude/x' }).ok, true, 'plik spoza testów');
});

test('usunięty test albo asercja: zatrzymany', () => {
  const t = ocen({ pliki: [plik({ po: JEDEN })], galaz: 'claude/x' });
  assert.equal(t.ok, false);
  assert.match(t.bledy.join('\n'), /liczba testów spada: 2 → 1/);
  assert.match(t.bledy.join('\n'), /liczba asercji spada: 3 → 2/);
  const a = ocen({ pliki: [plik({ po: DWA.replace('expect(2).toBe(2); ', '') })], galaz: 'claude/x' });
  assert.equal(a.ok, false);
  assert.match(a.bledy.join('\n'), /asercji spada: 3 → 2/);
});

test('przeniesienie testów między plikami w jednym PR: przechodzi (liczy się suma)', () => {
  const pliki = [plik({ po: JEDEN }), { plik: 'tests/unit/b.test.ts', status: 'added', po: "import { expect, it } from 'vitest';\nit('b', () => { expect(3).toBe(3); });\n" }];
  assert.equal(ocen({ pliki, galaz: 'claude/x' }).ok, true);
});

test('usunięty plik testu albo przeniesiony poza testy: zatrzymany poza gałęzią wzorce/*', () => {
  for (const p of [
    { plik: 'tests/unit/a.test.ts', status: 'removed', przed: JEDEN },
    { plik: 'tests/unit/a.ts', poprzedni: 'tests/unit/a.test.ts', status: 'renamed', przed: JEDEN, po: JEDEN },
  ]) {
    for (const galaz of ['claude/x', 'ustawienia/x', 'wzorce', undefined]) {
      const w = ocen({ pliki: [p], galaz });
      assert.equal(w.ok, false, `${p.status} ${galaz}`);
      assert.match(w.bledy.join('\n'), /plik testu usunięty/);
    }
    assert.equal(ocen({ pliki: [p], galaz: 'wzorce/stary-wzorzec' }).ok, true, 'wzorce/* może usuwać');
  }
});

test('treść, której nie dało się pobrać: zatrzymany (fail-closed)', () => {
  const w = ocen({ pliki: [plik({ po: null })], galaz: 'claude/x' });
  assert.equal(w.ok, false);
  assert.match(w.bledy.join('\n'), /nie udało się pobrać/);
});

test('raport: co zrobić i bez znaków sterujących z nazw plików', () => {
  const w = ocen({ pliki: [{ plik: 'tests/x\n::warning::a.test.ts', status: 'removed', przed: JEDEN }], galaz: 'claude/x' });
  const tekst = raport(w);
  assert.match(tekst, /Co zrobić/);
  assert.doesNotMatch(tekst, /\n::warning::/);
});

test('workflow: pull_request_target, kod z bazy, bez sekretów', () => {
  assert.match(WORKFLOW, /pull_request_target:\n\s+types: \[opened, synchronize, reopened, ready_for_review\]/);
  assert.match(WORKFLOW, /name: Integralność testów/);
  assert.match(WORKFLOW, /merge_group:/);
  assert.doesNotMatch(WORKFLOW, /ref: \$\{\{ github\.event\.pull_request\.head/);
  assert.doesNotMatch(WORKFLOW, /secrets\./);
});
