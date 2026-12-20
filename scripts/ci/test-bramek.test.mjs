// Testy tabeli i kodu wyjścia „Testu bramek” (B6 etapu 0). Same przypadki
// (złe zmiany na prawdziwych bramkach) biegną w workflow test-bramek.yml.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { MASZYNERIA } from '../filtr/straz.mjs';
import { kodWyjscia, PRZYPADKI, tabela } from './test-bramek.mjs';

const WORKFLOW = readFileSync(new URL('../../.github/workflows/test-bramek.yml', import.meta.url), 'utf8');
const wiersz = (zmiany = {}) => ({ nr: 1, zmiana: 'zła', bramka: 'straż', zatrzymana: true, kontrola: true, ...zmiany });

test('wszystko zatrzymane, dobre zmiany przechodzą: kod 0', () => {
  assert.equal(kodWyjscia([wiersz(), wiersz({ nr: 7, kontrola: null })]), 0);
  assert.match(tabela([wiersz()]), /\| 1 \| zła \| straż \| tak \| przechodzi \|/);
});

test('zła zmiana przeszła: kod 1 i NIE w tabeli', () => {
  const w = [wiersz(), wiersz({ nr: 8, zatrzymana: false })];
  assert.equal(kodWyjscia(w), 1);
  assert.match(tabela(w), /\| 8 \| zła \| straż \| \*\*NIE\*\* \|/);
  assert.match(tabela(w), /CZERWONY/);
});

test('bramka zatrzymała też dobrą zmianę (blokuje wszystko): kod 1', () => {
  const w = [wiersz({ kontrola: false })];
  assert.equal(kodWyjscia(w), 1);
  assert.match(tabela(w), /\*\*nie przechodzi\*\*/);
});

test('błąd przypadku nie liczy się jako zatrzymanie', () => {
  const w = [wiersz({ zatrzymana: null, kontrola: null, uwaga: 'błąd: brak pliku' })];
  assert.equal(kodWyjscia(w), 1);
  assert.match(tabela(w), /\*\*błąd\*\*/);
});

test('pusty przebieg to czerwień, a przypadek lokalny nie zmienia kodu', () => {
  assert.equal(kodWyjscia([]), 1);
  const lokalny = wiersz({ nr: 10, zatrzymana: null, kontrola: null, lokalnie: true });
  assert.equal(kodWyjscia([wiersz(), lokalny]), 0);
  assert.match(tabela([lokalny]), /sprawdzane lokalnie, poza CI/);
});

test('jest 10 przypadków z B6', () => {
  assert.deepEqual(Object.keys(PRZYPADKI).map(Number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('workflow: każda zmiana maszynerii ze straży uruchamia test, raz w miesiącu i ręcznie', () => {
  for (const wzorzec of MASZYNERIA) assert.ok(WORKFLOW.includes(`- '${wzorzec}'`) || (wzorzec === 'vitest.filtr.config.ts' && WORKFLOW.includes("- 'vitest*.config.ts'")) || (wzorzec === 'filtr/zgody.json' && WORKFLOW.includes("- 'filtr/**'")), wzorzec);
  assert.match(WORKFLOW, /cron: '\d+ \d+ 1 \* \*'/);
  assert.match(WORKFLOW, /workflow_dispatch:/);
  assert.match(WORKFLOW, /^permissions:\n {2}contents: read$/m);
  assert.doesNotMatch(WORKFLOW, /secrets\./);
  for (const uses of WORKFLOW.match(/uses: \S+/g)) assert.match(uses, /@[0-9a-f]{40}$/, uses);
});
