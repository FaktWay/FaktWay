// Testy bramki „Mutacje (pliki pieniędzy)” (B5 etapu 0, docs/budowa/etap-0.md):
// wynik Strykera dla zmienionego pliku pieniędzy nie może spaść poniżej zapadki.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { ocen, plikiPieniedzy, wynikPliku } from './mutacje-przyrostowo.mjs';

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

test('pliki pieniędzy w PR: tylko z listy Strykera, bez usuniętych', () => {
  assert.deepEqual(plikiPieniedzy(['lib/ksiegowosc/vat.ts', 'docs/a.md', 'lib/ksiegowosc/inne.ts'], STRYKER.mutate), ['lib/ksiegowosc/vat.ts']);
  assert.deepEqual(plikiPieniedzy(['docs/a.md'], STRYKER.mutate), []);
});

test('spadek wyniku zmienionego pliku pieniędzy zatrzymuje PR; równy albo wyższy przechodzi', () => {
  const raport = (zabite, przezyte) => ({ files: { 'lib/ksiegowosc/vat.ts': { mutants: mutanty(zabite, przezyte) } } });
  const zapadka = { pliki: { 'lib/ksiegowosc/vat.ts': 80 } };
  assert.equal(ocen(raport(8, 2), zapadka, ['lib/ksiegowosc/vat.ts']).ok, true, '80 = 80');
  assert.equal(ocen(raport(9, 1), zapadka, ['lib/ksiegowosc/vat.ts']).ok, true, '90 > 80');
  const spadek = ocen(raport(7, 3), zapadka, ['lib/ksiegowosc/vat.ts']);
  assert.equal(spadek.ok, false);
  assert.match(spadek.bledy.join('\n'), /vat\.ts: wynik mutacji spada: 80 → 70/);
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
});
