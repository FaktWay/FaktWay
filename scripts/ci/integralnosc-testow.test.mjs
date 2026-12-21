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
  assert.match(t.bledy.join('\n'), /vitest: liczba testów spada: 2 → 1/);
  assert.match(t.bledy.join('\n'), /vitest: liczba asercji spada: 3 → 2/);
  const a = ocen({ pliki: [plik({ po: DWA.replace('expect(2).toBe(2); ', '') })], galaz: 'claude/x' });
  assert.equal(a.ok, false);
  assert.match(a.bledy.join('\n'), /asercji spada: 3 → 2/);
});

test('przeniesienie testów między plikami w jednym PR: przechodzi (liczy się suma)', () => {
  const pliki = [plik({ po: JEDEN }), { plik: 'tests/unit/b.test.ts', status: 'added', po: "import { expect, it } from 'vitest';\nit('b', () => { expect(3).toBe(3); });\n" }];
  assert.equal(ocen({ pliki, galaz: 'claude/x' }).ok, true);
});

test('usunięty plik testu, przeniesiony poza testy albo tam, gdzie nic go nie uruchamia: zatrzymany', () => {
  for (const p of [
    { plik: 'tests/unit/a.test.ts', status: 'removed', przed: JEDEN },
    { plik: 'tests/unit/a.ts', poprzedni: 'tests/unit/a.test.ts', status: 'renamed', przed: JEDEN, po: JEDEN },
    { plik: 'lib/a.test.ts', poprzedni: 'tests/unit/a.test.ts', status: 'renamed', przed: JEDEN, po: JEDEN },
    { plik: 'tests/unit/a.test.js', poprzedni: 'tests/unit/a.test.ts', status: 'renamed', przed: JEDEN, po: JEDEN },
  ]) {
    for (const galaz of ['claude/x', 'ustawienia/x', 'wzorce', undefined]) {
      const w = ocen({ pliki: [p], galaz });
      assert.equal(w.ok, false, `${p.plik} ${galaz}`);
      assert.match(w.bledy.join('\n'), /liczba testów spada/);
    }
  }
});

test('B5 po drugim czytelniku: rozbicie pliku testu na dwa (usunięty + dodane) przechodzi, gdy suma nie spada', () => {
  const pliki = [
    { plik: 'tests/unit/a.test.ts', status: 'removed', przed: DWA },
    { plik: 'tests/unit/a1.test.ts', status: 'added', po: JEDEN },
    { plik: 'tests/unit/a2.test.ts', status: 'added', po: "import { expect, it } from 'vitest';\nit('b', () => { expect(3).toBe(3); });\n" },
  ];
  assert.equal(ocen({ pliki, galaz: 'claude/x' }).ok, true);
});

test('B5 po drugim czytelniku: gałąź wzorce/* zwalnia tylko PR bez zmian poza testami i wzorcami', () => {
  const usuniety = { plik: 'tests/unit/a.test.ts', status: 'removed', przed: JEDEN };
  assert.equal(ocen({ pliki: [usuniety], galaz: 'wzorce/stary-wzorzec' }).ok, true, 'same testy');
  assert.equal(ocen({ pliki: [usuniety, { plik: 'tests/fixtures/ksiegowosc/zlote/a.json', status: 'removed' }], galaz: 'wzorce/x' }).ok, true);
  const zKodem = ocen({ pliki: [usuniety, { plik: 'lib/podatki/ryczalt.ts', status: 'modified' }], galaz: 'wzorce/x' });
  assert.equal(zKodem.ok, false, 'wzorce/* ze zmianą kodu nie zwalnia');
  assert.match(zKodem.bledy.join('\n'), /liczba testów spada/);
});

test('B5 po drugim czytelniku: napisy z /* i // nie psują liczenia; napisy się nie liczą', () => {
  const kod = `import { expect, it } from 'vitest';
const glob = '**/*.test.ts';
it('a', () => { expect(glob).toBe('**/*.test.ts'); });
const url = 'a//b';
it('b', () => { expect(url).toContain('//'); });
const s = 'it( expect(';
it(\`c \${'x'}\`, () => { expect('app/**/*.tsx').toBeTruthy(); });
`;
  assert.deepEqual(policz(kod), { testy: 3, asercje: 3 });
  const regex = "const POZA = [/^app\\/admin\\//, /'/]; it('a', () => { expect(POZA.length).toBe(2); });\nconst x = a / b / c; it('b', () => { expect(x).toBe(1); });\n";
  assert.deepEqual(policz(regex), { testy: 2, asercje: 2 }, 'literał wyrażenia regularnego i dzielenie');
});

test('B5 po drugim czytelniku: przeniesienie testu z vitest do e2e (którego PR nie uruchamia) zatrzymane: osobne sumy rodzin', () => {
  const p = { plik: 'e2e/a.spec.ts', poprzedni: 'tests/unit/a.test.ts', status: 'renamed', przed: JEDEN, po: JEDEN };
  const w = ocen({ pliki: [p], galaz: 'claude/x' });
  assert.equal(w.ok, false);
  assert.match(w.bledy.join('\n'), /vitest: liczba testów spada/);
  const e2eZmiana = { plik: 'e2e/b.spec.ts', status: 'modified', przed: JEDEN, po: DWA };
  assert.equal(ocen({ pliki: [e2eZmiana], galaz: 'claude/x' }).ok, true, 'zwykła zmiana e2e przechodzi');
});

test('B5 po drugim czytelniku: it.each<typ z nawiasem> i expectTypeOf<T>() się liczą', () => {
  assert.deepEqual(policz("it.each<[(d: X) => string]>([[f]])('x', (f) => { expectTypeOf<X>().toBeObject(); });"), { testy: 1, asercje: 1 });
});

test('B5 po drugim czytelniku: e2e Playwright liczony; PR z bazą inną niż main zatrzymany', () => {
  const e2e = { plik: 'e2e/dymne.spec.ts', status: 'removed', przed: "import { test, expect } from '@playwright/test';\ntest('x', async () => { expect(1).toBe(1); });" };
  assert.equal(ocen({ pliki: [e2e], galaz: 'claude/x' }).ok, false);
  const w = ocen({ pliki: [plik()], galaz: 'claude/x', baza: 'claude/stos' });
  assert.equal(w.ok, false);
  assert.match(w.bledy.join('\n'), /tylko PR do main/);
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
  assert.match(WORKFLOW, /pull_request_target:\n\s+types: \[opened, synchronize, reopened, edited, ready_for_review\]/);
  assert.match(WORKFLOW, /name: Integralność testów/);
  assert.match(WORKFLOW, /merge_group:/);
  assert.doesNotMatch(WORKFLOW, /ref: \$\{\{ github\.event\.pull_request\.head/);
  assert.doesNotMatch(WORKFLOW, /secrets\./);
});
