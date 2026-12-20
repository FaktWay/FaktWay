// Testy bramki „Mutacje (pliki pieniędzy)” (B5 etapu 0, docs/budowa/etap-0.md):
// wynik Strykera dla zmienionego pliku pieniędzy nie może spaść poniżej zapadki.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { ocen, plikiPieniedzy, sterowanieStrykerem, wynikPliku } from './mutacje-przyrostowo.mjs';

const ZAPADKA = JSON.parse(readFileSync(new URL('./mutacje-zapadka.json', import.meta.url), 'utf8'));
const STRYKER = JSON.parse(readFileSync(new URL('../../stryker.config.json', import.meta.url), 'utf8'));
const WORKFLOW = readFileSync(new URL('../../.github/workflows/mutacje-pr.yml', import.meta.url), 'utf8');

const mutanty = (zabite, przezyte, bezPokrycia = 0, czas = 0) => [
  ...Array(zabite).fill({ status: 'Killed' }),
  ...Array(czas).fill({ status: 'Timeout' }),
  ...Array(przezyte).fill({ status: 'Survived' }),
  ...Array(bezPokrycia).fill({ status: 'NoCoverage' }),
  { status: 'Ignored' },
  { status: 'CompileError' },
];

test('wynik pliku jak w tabeli Strykera: (zabite + czas) / (zabite + czas + przeżyte + bez pokrycia)', () => {
  assert.equal(wynikPliku(mutanty(22, 4, 4)), 73.33);
  assert.equal(wynikPliku(mutanty(46, 1)), 97.87);
  assert.equal(wynikPliku(mutanty(10, 0, 0, 2)), 100);
  assert.equal(wynikPliku([]), null);
});

test('zapadka obejmuje dokładnie pliki mutowane w stryker.config.json, z wynikiem z nocnego przebiegu', () => {
  assert.deepEqual(Object.keys(ZAPADKA.pliki).sort(), [...STRYKER.mutate].sort());
  for (const w of Object.values(ZAPADKA.pliki)) assert.ok(w > 0 && w <= 100);
});

test('pliki pieniędzy w PR: tylko z listy Strykera; usunięcie albo przeniesienie pliku z listy zatrzymuje PR', () => {
  const z = (status, plik, zrodlo) => ({ status, plik, zrodlo });
  assert.deepEqual(plikiPieniedzy([z('M', 'lib/ksiegowosc/vat.ts'), z('M', 'docs/a.md'), z('A', 'lib/ksiegowosc/inne.ts')], STRYKER.mutate), {
    pliki: ['lib/ksiegowosc/vat.ts'],
    bledy: [],
  });
  assert.deepEqual(plikiPieniedzy([z('M', 'docs/a.md')], STRYKER.mutate), { pliki: [], bledy: [] });
  assert.match(plikiPieniedzy([z('D', 'lib/ksiegowosc/vat.ts')], STRYKER.mutate).bledy.join('\n'), /vat\.ts: plik pieniędzy usunięty albo przeniesiony/);
  assert.match(plikiPieniedzy([z('R', 'lib/ksiegowosc/vat2.ts', 'lib/ksiegowosc/vat.ts')], STRYKER.mutate).bledy.join('\n'), /vat\.ts: plik pieniędzy usunięty albo przeniesiony/);
});

test('PR, który steruje Strykerem w kodzie albo teście (wyłączenie mutantów, wykrycie aktywnego mutanta), zatrzymany', () => {
  for (const linia of ['// Stryker disable next-line all', '/* Stryker disable all */', 'if (globalThis.__stryker__) throw 1;', "process.env.STRYKER_ACTIVE_MUTANT"]) {
    const diff = `diff --git a/lib/a.ts b/lib/a.ts\n+++ b/lib/a.ts\n@@ -1 +1,2 @@\n kontekst\n+${linia}\n`;
    assert.match(sterowanieStrykerem(diff).join('\n'), /lib\/a\.ts/, linia);
  }
  assert.deepEqual(sterowanieStrykerem('diff --git a/lib/a.ts b/lib/a.ts\n+++ b/lib/a.ts\n@@ -1,2 +1 @@\n-// Stryker disable all\n kontekst\n'), [], 'usunięcie wyłączenia jest w porządku');
  // Maszyneria filtra (ta bramka, workflowy) zmienia się tylko za zgodą właściciela w „Filtr: straż”.
  assert.deepEqual(sterowanieStrykerem('+++ b/scripts/ci/mutacje-przyrostowo.mjs\n+const X = /__stryker__/;\n'), []);
  assert.match(sterowanieStrykerem('diff --git a/tests/setup.ts b/tests/setup.ts\n+++ b/tests/setup.ts\n@@ -0,0 +1 @@\n+if (globalThis.__stryker__) process.exit(1);\n').join(''), /tests\/setup\.ts/);
  // Linia treści „++ b/scripts/ci/x” w hunku wygląda jak nagłówek „+++ b/…”: nie może przełączyć pliku na maszynerię.
  const podstep = 'diff --git a/lib/a.ts b/lib/a.ts\n+++ b/lib/a.ts\n@@ -0,0 +1,2 @@\n+++ b/scripts/ci/x.mjs\n+// Stryker disable all\n';
  assert.match(sterowanieStrykerem(podstep).join(''), /lib\/a\.ts/);
});

test('spadek wyniku zmienionego pliku pieniędzy zatrzymuje PR; równy albo wyższy przechodzi', () => {
  const raport = (zabite, przezyte) => ({ files: { 'lib/ksiegowosc/vat.ts': { mutants: mutanty(zabite, przezyte) } } });
  const zapadka = { pliki: { 'lib/ksiegowosc/vat.ts': 80 } };
  assert.equal(ocen(raport(8, 2), zapadka, ['lib/ksiegowosc/vat.ts']).ok, true, '80 = 80');
  assert.equal(ocen(raport(9, 1), zapadka, ['lib/ksiegowosc/vat.ts']).ok, true, '90 > 80');
  const spadek = ocen(raport(7, 3), zapadka, ['lib/ksiegowosc/vat.ts']);
  assert.equal(spadek.ok, false);
  assert.match(spadek.bledy.join('\n'), /vat\.ts: wynik mutacji spada: 80 → 70/);
  assert.match(ocen(raport(9, 1), zapadka, ['lib/ksiegowosc/vat.ts']).wiersze.join('\n'), /wyżej o 10: podnieś zapadkę/);
});

test('plik bez wyniku w raporcie albo bez wpisu w zapadce: zatrzymany (fail-closed)', () => {
  const zapadka = { pliki: { 'lib/ksiegowosc/vat.ts': 80 } };
  assert.equal(ocen({ files: {} }, zapadka, ['lib/ksiegowosc/vat.ts']).ok, false);
  assert.equal(ocen({ files: { 'lib/ksiegowosc/pit.ts': { mutants: mutanty(1, 0) } } }, zapadka, ['lib/ksiegowosc/pit.ts']).ok, false);
});

test('workflow: każdy PR (wymagana kontrola bez filtra ścieżek), punkt odniesienia z main', () => {
  assert.match(WORKFLOW, /name: Mutacje \(pliki pieniędzy\)/);
  assert.doesNotMatch(WORKFLOW, /paths:/, 'filtr ścieżek zostawiłby wymaganą kontrolę bez przebiegu');
  assert.match(WORKFLOW, /git show "origin\/\$BAZA:scripts\/ci\/mutacje-zapadka\.json"/);
  assert.match(WORKFLOW, /git show "origin\/\$BAZA:stryker\.config\.json"/, "lista plików pieniędzy też z bazy");
  assert.match(WORKFLOW, /merge_group:/);
  assert.match(WORKFLOW, /if: github\.event_name != 'merge_group'/, 'w kolejce BAZA byłaby pusta');
  assert.match(WORKFLOW, /git show "origin\/\$BAZA:stryker\.config\.json" > stryker\.config\.json/, 'Stryker z konfiguracją z bazy, nie z PR');
});
