// Testy „Automatu scalania” (B4 etapu 0, docs/budowa/etap-0.md). Każdy test
// pokazuje PR, którego automat NIE może wpisać do kolejki (szkic, fork, gałąź
// nocna albo Renovate, wstrzymaj, konflikt, kontrola w toku albo czerwona,
// brak wymaganej), oraz przypadek #1104: stary czerwony przebieg przykryty
// nowszym zielonym nie blokuje.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { decyzja, ostatniePrzebiegi, powodKontroli, powodPR, ZAWSZE_WYMAGANE } from './automat-scalania.mjs';

const WORKFLOW = readFileSync(new URL('../../.github/workflows/automat-scalania.yml', import.meta.url), 'utf8');
const REPO = 'FaktWay/FaktWay';
const WYMAGANE = ['Agent guard', 'Next build'];

const pr = (zmiany = {}) => ({
  number: 7,
  state: 'open',
  draft: false,
  base: { ref: 'main' },
  head: { ref: 'ustawienia/b4-x', sha: 'a'.repeat(40), repo: { full_name: REPO } },
  labels: [],
  mergeable_state: 'clean',
  ...zmiany,
});
let id = 0;
const przebieg = (name, conclusion, started_at = '2026-12-20T05:00:00Z', status = 'completed') => ({ id: ++id, name, status, conclusion, started_at });
const ZIELONE = [przebieg('Agent guard', 'success'), przebieg('Next build', 'success'), przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];

test('komplet zielonych kontroli na PR z gałęzi repo: scal', () => {
  const d = decyzja(pr(), REPO, { przebiegi: ZIELONE, statusy: [] }, WYMAGANE);
  assert.deepEqual([d.scal, d.numer], [true, 7]);
});

test('PR poza automatem: szkic, fork, inna baza, nocny, Renovate, wstrzymaj, scal, nocny:stop, konflikt, zamknięty', () => {
  const przypadki = [
    [{ draft: true }, /szkic/],
    [{ head: { ref: 'x', sha: 'a', repo: { full_name: 'obcy/FaktWay' } } }, /fork/],
    [{ head: { ref: 'x', sha: 'a', repo: null } }, /fork/],
    [{ base: { ref: 'claude/stos' } }, /baza/],
    [{ head: { ref: 'agent/nocny-12', sha: 'a', repo: { full_name: REPO } } }, /agent\/nocny-/],
    [{ head: { ref: 'renovate/next', sha: 'a', repo: { full_name: REPO } } }, /renovate\//],
    [{ labels: [{ name: 'wstrzymaj' }] }, /wstrzymaj/],
    [{ labels: [{ name: 'scal' }] }, /scal/],
    [{ labels: [{ name: 'nocny:stop' }] }, /nocny:stop/],
    [{ mergeable_state: 'dirty' }, /konflikt/],
    [{ state: 'closed' }, /otwarty/],
  ];
  for (const [zmiany, powod] of przypadki) {
    assert.match(powodPR(pr(zmiany), REPO) ?? '', powod, JSON.stringify(zmiany));
    assert.equal(decyzja(pr(zmiany), REPO, { przebiegi: ZIELONE, statusy: [] }, WYMAGANE).scal, false);
  }
});

test('kontrole: w toku, czerwona, anulowana, brak wymaganej, wymagana pominięta, status commitu', () => {
  const przypadki = [
    [[...ZIELONE, przebieg('CodeQL', null, undefined, 'in_progress')], [], /w toku: CodeQL/],
    [[...ZIELONE, przebieg('Vitest', 'failure')], [], /Vitest \(failure\)/],
    [[...ZIELONE, przebieg('Vitest', 'cancelled')], [], /Vitest \(cancelled\)/],
    [[przebieg('Agent guard', 'success')], [], /brak wymaganej kontroli: Next build/],
    [[przebieg('Agent guard', 'success'), przebieg('Next build', 'skipped')], [], /wymagana kontrola nie jest zaliczona: Next build/],
    [ZIELONE, [{ context: 'stare', state: 'pending' }], /status commitu: stare/],
  ];
  for (const [przebiegi, statusy, powod] of przypadki) {
    assert.match(powodKontroli(przebiegi, statusy, WYMAGANE) ?? '', powod);
  }
});

test('Recenzja AI 1 i 2 wymagane zawsze, także gdy ruleset ich nie wymaga (#1069: wszystko zielone, a uwaga blokująca człowieka)', () => {
  assert.deepEqual(ZAWSZE_WYMAGANE, ['Recenzja AI 1', 'Recenzja AI 2']);
  const bezRecenzji = [przebieg('Agent guard', 'success'), przebieg('Next build', 'success')];
  const d = decyzja(pr(), REPO, { przebiegi: bezRecenzji, statusy: [] }, WYMAGANE);
  assert.equal(d.scal, false);
  assert.match(d.powod, /brak wymaganej kontroli: Recenzja AI 1/);
  const nieDotyczy = [...bezRecenzji, przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];
  assert.equal(decyzja(pr(), REPO, { przebiegi: nieDotyczy, statusy: [] }, WYMAGANE).scal, true);
});

test('#1104: stary czerwony przebieg przykryty nowszym zielonym tej samej kontroli nie blokuje; odwrotnie blokuje', () => {
  const stary = przebieg('Agent guard', 'failure', '2026-12-20T01:57:11Z');
  const nowy = przebieg('Agent guard', 'success', '2026-12-20T02:02:32Z');
  const reszta = [przebieg('Next build', 'success'), przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];
  assert.equal(powodKontroli([stary, nowy, ...reszta], [], WYMAGANE), null);
  assert.equal(ostatniePrzebiegi([nowy, stary]).get('Agent guard').conclusion, 'success', 'kolejność z API bez znaczenia');
  const czerwonyPoZielonym = przebieg('Agent guard', 'failure', '2026-12-20T03:00:00Z');
  assert.match(powodKontroli([stary, nowy, czerwonyPoZielonym, ...reszta], [], WYMAGANE), /Agent guard \(failure\)/);
});

test('workflow: harmonogram i ręczne uruchomienie, bez kodu z PR, token zapisu tylko z sekretu', () => {
  assert.match(WORKFLOW, /schedule:\n\s+- cron: '\*\/10 \* \* \* \*'/);
  assert.match(WORKFLOW, /workflow_dispatch:/);
  assert.doesNotMatch(WORKFLOW, /pull_request/);
  assert.match(WORKFLOW, /AUTOMAT_SCALANIA_TOKEN: \$\{\{ secrets\.AUTOMAT_SCALANIA_TOKEN \}\}/);
  assert.equal((WORKFLOW.match(/secrets\./g) ?? []).length, 1);
  assert.match(WORKFLOW, /concurrency:\n\s+group: automat-scalania\n\s+cancel-in-progress: false/);
});
