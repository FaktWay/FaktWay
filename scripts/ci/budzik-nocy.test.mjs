// Testy „Budzika nocy” (U14). Każdy przypadek mówi, kiedy budzik uruchamia noc
// (brak nocy, noc starsza niż 24 h, jedyna świeża anulowana albo z PR), a kiedy
// nie (świeża noc z harmonogramu albo ręczna, noc w toku), oraz pilnuje
// workflowu: push do main, uprawnienia tylko actions: write, bez sekretów.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { LIMIT_GODZIN, ocenBudzik, toNoc } from './budzik-nocy.mjs';

const WORKFLOW = readFileSync(new URL('../../.github/workflows/budzik-nocy.yml', import.meta.url), 'utf8');
const TERAZ = Date.parse('2026-12-21T20:00:00Z');
const godzinTemu = (h) => new Date(TERAZ - h * 3_600_000).toISOString();

const przebieg = (zmiany = {}) => ({
  id: 1,
  run_number: 5,
  head_branch: 'main',
  event: 'schedule',
  status: 'completed',
  conclusion: 'success',
  created_at: godzinTemu(15),
  ...zmiany,
});

test('brak jakiejkolwiek nocy: budzik uruchamia', () => {
  const d = ocenBudzik({ przebiegi: [], teraz: TERAZ });
  assert.equal(d.uruchom, true);
  assert.match(d.powod, /brak przebiegu nocy/);
});

test('noc z harmonogramu sprzed 15 h: nic nie robi', () => {
  const d = ocenBudzik({ przebiegi: [przebieg()], teraz: TERAZ });
  assert.equal(d.uruchom, false);
});

test('ostatnia noc ma ponad 24 h: budzik uruchamia', () => {
  const d = ocenBudzik({ przebiegi: [przebieg({ created_at: godzinTemu(24.5) })], teraz: TERAZ });
  assert.equal(d.uruchom, true);
  assert.match(d.powod, /ponad 24 h/);
  assert.equal(LIMIT_GODZIN, 24);
});

test('czerwona noc też jest nocą: nie uruchamia drugi raz (STOP zapisuje job nocy)', () => {
  const d = ocenBudzik({ przebiegi: [przebieg({ conclusion: 'failure', created_at: godzinTemu(3) })], teraz: TERAZ });
  assert.equal(d.uruchom, false);
});

test('noc w toku albo w kolejce liczy się jako świeża', () => {
  for (const status of ['queued', 'in_progress', 'waiting']) {
    const d = ocenBudzik({ przebiegi: [przebieg({ status, conclusion: null, created_at: godzinTemu(0.1) })], teraz: TERAZ });
    assert.equal(d.uruchom, false, status);
  }
});

test('świeża noc anulowana albo niewystartowana nie zastępuje nocy', () => {
  for (const conclusion of ['cancelled', 'startup_failure', 'skipped']) {
    const przebiegi = [przebieg({ conclusion, created_at: godzinTemu(1) }), przebieg({ created_at: godzinTemu(30) })];
    const d = ocenBudzik({ przebiegi, teraz: TERAZ });
    assert.equal(d.uruchom, true, conclusion);
  }
});

test('przebieg z PR albo z innej gałęzi nie jest nocą na main', () => {
  assert.equal(toNoc(przebieg({ event: 'pull_request' })), false);
  assert.equal(toNoc(przebieg({ head_branch: 'naprawa/e2e' })), false);
  const d = ocenBudzik({ przebiegi: [przebieg({ event: 'pull_request', created_at: godzinTemu(1) })], teraz: TERAZ });
  assert.equal(d.uruchom, true);
});

test('ręczna noc (workflow_dispatch) liczy się tak samo jak z harmonogramu', () => {
  const przebiegi = [przebieg({ created_at: godzinTemu(40) }), przebieg({ event: 'workflow_dispatch', created_at: godzinTemu(2) })];
  assert.equal(ocenBudzik({ przebiegi, teraz: TERAZ }).uruchom, false);
});

test('liczy się najnowsza noc, bez względu na kolejność z API', () => {
  const przebiegi = [przebieg({ created_at: godzinTemu(50) }), przebieg({ created_at: godzinTemu(5) }), przebieg({ created_at: godzinTemu(30) })];
  const d = ocenBudzik({ przebiegi, teraz: TERAZ });
  assert.equal(d.uruchom, false);
  assert.equal(d.ostatni.created_at, godzinTemu(5));
});

test('workflow: push do main, harmonogram, ręcznie; tylko actions: write, bez sekretów i kodu z PR', () => {
  assert.match(WORKFLOW, /push:\n\s+branches: \[main\]/);
  assert.match(WORKFLOW, /schedule:/);
  assert.match(WORKFLOW, /workflow_dispatch:/);
  assert.doesNotMatch(WORKFLOW, /pull_request/);
  assert.doesNotMatch(WORKFLOW, /secrets\./);
  assert.match(WORKFLOW, /actions: write/);
  assert.doesNotMatch(WORKFLOW, /contents: write|pull-requests: write/);
  assert.match(WORKFLOW, /cancel-in-progress: false/);
  assert.match(WORKFLOW, /node scripts\/ci\/budzik-nocy\.mjs/);
});
