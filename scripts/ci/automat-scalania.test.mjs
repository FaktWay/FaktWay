// Testy „Automatu scalania” (B4 etapu 0, docs/budowa/etap-0.md). Każdy test
// pokazuje PR, którego automat NIE może wpisać do kolejki (szkic, fork, gałąź
// nocna albo Renovate, wstrzymaj, konflikt, kontrola w toku albo czerwona,
// brak wymaganej), oraz przypadek #1104: stary czerwony przebieg przykryty
// nowszym zielonym nie blokuje.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { CHRONIONE, decyzja, ostatniePrzebiegi, powodKontroli, powodPR, powodZmian, ZAWSZE_WYMAGANE } from './automat-scalania.mjs';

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
// Źródło przebiegu: workflow (zdarzenie i plik) z /actions/runs, przez check_suite.id.
const zrodla = new Map();
const zrodlo = (name) => (CHRONIONE[name] ? { event: 'pull_request_target', path: CHRONIONE[name] } : { event: 'pull_request', path: '.github/workflows/ci.yml' });
const przebieg = (name, conclusion, started_at = '2026-12-20T05:00:00Z', status = 'completed', z = zrodlo(name)) => {
  const suite = ++id;
  zrodla.set(suite, z);
  return { id: suite, name, status, conclusion, started_at, check_suite: { id: suite }, app: { slug: 'github-actions' } };
};
const runy = () => [...zrodla].map(([check_suite_id, z]) => ({ check_suite_id, ...z }));
const ZIELONE = [przebieg('Agent guard', 'success'), przebieg('Next build', 'success'), przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];

test('komplet zielonych kontroli na PR z gałęzi repo: scal', () => {
  const d = decyzja(pr(), REPO, { przebiegi: ZIELONE, statusy: [], runy: runy() }, WYMAGANE);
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
    assert.equal(decyzja(pr(zmiany), REPO, { przebiegi: ZIELONE, statusy: [], runy: runy() }, WYMAGANE).scal, false);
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
    assert.match(powodKontroli(przebiegi, statusy, WYMAGANE, runy()) ?? '', powod);
  }
});

test('Recenzja AI 1 i 2 wymagane zawsze, także gdy ruleset ich nie wymaga (#1069: wszystko zielone, a uwaga blokująca człowieka)', () => {
  assert.deepEqual(ZAWSZE_WYMAGANE, ['Recenzja AI 1', 'Recenzja AI 2']);
  const bezRecenzji = [przebieg('Agent guard', 'success'), przebieg('Next build', 'success')];
  const d = decyzja(pr(), REPO, { przebiegi: bezRecenzji, statusy: [], runy: runy() }, WYMAGANE);
  assert.equal(d.scal, false);
  assert.match(d.powod, /brak wymaganej kontroli: Recenzja AI 1/);
  const nieDotyczy = [...bezRecenzji, przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];
  assert.equal(decyzja(pr(), REPO, { przebiegi: nieDotyczy, statusy: [], runy: runy() }, WYMAGANE).scal, true);
});

test('#1104: stary czerwony przebieg przykryty nowszym zielonym tej samej kontroli nie blokuje; odwrotnie blokuje', () => {
  const stary = przebieg('Agent guard', 'failure', '2026-12-20T01:57:11Z');
  const nowy = przebieg('Agent guard', 'success', '2026-12-20T02:02:32Z');
  const reszta = [przebieg('Next build', 'success'), przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];
  assert.equal(powodKontroli([stary, nowy, ...reszta], [], WYMAGANE, runy()), null);
  assert.equal(ostatniePrzebiegi([nowy, stary]).get('Agent guard').conclusion, 'success', 'kolejność z API bez znaczenia');
  const czerwonyPoZielonym = przebieg('Agent guard', 'failure', '2026-12-20T03:00:00Z');
  assert.match(powodKontroli([stary, nowy, czerwonyPoZielonym, ...reszta], [], WYMAGANE, runy()), /Agent guard \(failure\)/);
});

test('fałszywa kontrola z workflowu dodanego w PR nie zastępuje prawdziwej bramki', () => {
  const prawdziwy = przebieg('Agent guard', 'failure', '2026-12-20T05:00:00Z');
  const falszywy = przebieg('Agent guard', 'success', '2026-12-20T05:10:00Z', 'completed', { event: 'pull_request', path: '.github/workflows/x.yml' });
  const reszta = [przebieg('Next build', 'success'), przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];
  assert.match(powodKontroli([prawdziwy, falszywy, ...reszta], [], WYMAGANE, runy()), /Agent guard.*spoza .github\/workflows\/agent-guard.yml/);
  const samFalszywy = przebieg('Recenzja AI 1', 'success', '2026-12-20T05:10:00Z', 'completed', { event: 'pull_request_target', path: '.github/workflows/inny.yml' });
  assert.match(powodKontroli([przebieg('Agent guard', 'success'), przebieg('Next build', 'success'), samFalszywy, przebieg('Recenzja AI 2', 'success')], [], WYMAGANE, runy()), /Recenzja AI 1/);
  const bezZrodla = { id: 999, name: 'Agent guard', status: 'completed', conclusion: 'success', started_at: '2026-12-20T06:00:00Z', check_suite: { id: 999 }, app: { slug: 'github-actions' } };
  assert.match(powodKontroli([bezZrodla, ...reszta], [], WYMAGANE, runy()), /Agent guard/);
});

test('ta sama nazwa kontroli z dwóch różnych workflowów: zatrzymany', () => {
  const a = przebieg('Next build', 'success');
  const b = przebieg('Next build', 'success', '2026-12-20T05:10:00Z', 'completed', { event: 'pull_request', path: '.github/workflows/x.yml' });
  const reszta = [przebieg('Agent guard', 'success'), przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];
  assert.match(powodKontroli([a, b, ...reszta], [], WYMAGANE, runy()), /Next build.*z dwóch workflowów/);
});

test('każdy nieskończony przebieg kontroli oznacza „w toku”, nawet starszy albo bez czasu startu', () => {
  const zielony = przebieg('Next build', 'success', '2026-12-20T05:10:00Z');
  const wToku = przebieg('Next build', null, null, 'queued');
  const reszta = [przebieg('Agent guard', 'success'), przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];
  assert.match(powodKontroli([zielony, wToku, ...reszta], [], WYMAGANE, runy()), /w toku: Next build/);
});

test('zmiany: PR z maszynerią filtra (workflowy, skrypty CI) albo z prośbą o zmiany poza automatem', () => {
  for (const plik of ['.github/workflows/x.yml', 'scripts/ci/automat-scalania.mjs', 'scripts/filtr/straz.mjs', '.claude/settings.json', 'filtr/zgody.json']) {
    assert.match(powodZmian([{ filename: plik }], []) ?? '', /maszyneria/, plik);
  }
  assert.match(powodZmian([{ filename: 'docs/a.md', previous_filename: '.github/workflows/x.yml' }], []) ?? '', /maszyneria/);
  assert.match(powodZmian([{ filename: 'lib/a.ts' }], [{ user: { login: 'x' }, state: 'CHANGES_REQUESTED' }]) ?? '', /prośba o zmiany/);
  assert.equal(powodZmian([{ filename: 'lib/a.ts' }], [{ user: { login: 'x' }, state: 'CHANGES_REQUESTED' }, { user: { login: 'x' }, state: 'APPROVED' }]), null);
  assert.equal(powodZmian([{ filename: 'lib/a.ts' }, { filename: 'docs/a.md' }], []), null);
});

test('workflow: harmonogram i ręczne uruchomienie, bez kodu z PR, token zapisu tylko z sekretu', () => {
  assert.match(WORKFLOW, /schedule:\n\s+- cron: '\*\/10 \* \* \* \*'/);
  assert.match(WORKFLOW, /workflow_dispatch:/);
  assert.doesNotMatch(WORKFLOW, /pull_request/);
  assert.match(WORKFLOW, /AUTOMAT_SCALANIA_TOKEN: \$\{\{ secrets\.AUTOMAT_SCALANIA_TOKEN \}\}/);
  assert.equal((WORKFLOW.match(/secrets\./g) ?? []).length, 1);
  assert.match(WORKFLOW, /concurrency:\n\s+group: automat-scalania\n\s+cancel-in-progress: false/);
});

test('B4: po skończonym CI na PR z tego repo CI wywołuje automat (harmonogram */10 GitHub pomija)', () => {
  const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = ci.search(/^ {2}automat-po-ci:\n/m);
  assert.ok(start > -1, 'job automat-po-ci w ci.yml');
  const reszta = ci.slice(start + 1);
  const dalej = reszta.search(/^ {2}[a-z][\w-]*:\n/m);
  const job = dalej === -1 ? reszta : reszta.slice(0, dalej);
  const idJobow = [...ci.slice(ci.indexOf('\njobs:\n')).matchAll(/^ {2}([a-z][\w-]*):\n/gm)].map((m) => m[1]).filter((id) => id !== 'automat-po-ci');
  for (const id of idJobow) assert.match(job, new RegExp(`needs:[^\\n]*\\b${id}\\b`), `czeka na ${id}`);
  assert.match(job, /if: always\(\) && github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(job, /permissions:\n\s+actions: write\n/);
  assert.doesNotMatch(job, /secrets\.|actions\/checkout|contents: write|pull-requests: write/);
  assert.match(job, /gh workflow run automat-scalania\.yml --repo "\$\{\{ github\.repository \}\}" --ref main/);
  assert.match(job, /--ref main \|\| echo "::warning::/, 'porażka budzenia nie barwi PR na czerwono');
  assert.match(WORKFLOW, /workflow_dispatch:/);
});

test('U12: automat pomija też budzik z recenzja-ai.yml (w toku, gdy go budzi), ale nie z innego zdarzenia ani pliku', () => {
  const reszta = [przebieg('Agent guard', 'success'), przebieg('Next build', 'success'), przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];
  const recenzja = { event: 'pull_request_target', path: '.github/workflows/recenzja-ai.yml' };
  const wToku = przebieg('Automat scalania: obudź po recenzji', null, '2026-12-20T05:10:00Z', 'in_progress', recenzja);
  assert.equal(powodKontroli([wToku, ...reszta], [], WYMAGANE, runy()), null);
  const zPr = przebieg('Automat scalania: obudź po recenzji', 'failure', '2026-12-20T05:10:00Z', 'completed', { event: 'pull_request', path: '.github/workflows/recenzja-ai.yml' });
  assert.match(powodKontroli([zPr, ...reszta], [], WYMAGANE, runy()) ?? '', /obudź po recenzji \(failure\)/);
  const zCi = przebieg('Automat scalania: obudź po recenzji', 'failure', '2026-12-20T05:10:00Z', 'completed', { event: 'pull_request', path: '.github/workflows/ci.yml' });
  assert.match(powodKontroli([zCi, ...reszta], [], WYMAGANE, runy()) ?? '', /obudź po recenzji \(failure\)/);
});

test('B4: automat pomija własny budzik z ci.yml (w toku albo czerwony), ale nie budzik z innego workflowu', () => {
  const reszta = [przebieg('Agent guard', 'success'), przebieg('Next build', 'success'), przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];
  const ci = { event: 'pull_request', path: '.github/workflows/ci.yml' };
  const wToku = przebieg('Automat scalania: obudź po CI', null, '2026-12-20T05:10:00Z', 'in_progress', ci);
  assert.equal(powodKontroli([wToku, ...reszta], [], WYMAGANE, runy()), null);
  const czerwony = przebieg('Automat scalania: obudź po CI', 'failure', '2026-12-20T05:10:00Z', 'completed', ci);
  assert.equal(powodKontroli([czerwony, ...reszta], [], WYMAGANE, runy()), null);
  const obcy = przebieg('Automat scalania: obudź po CI', 'failure', '2026-12-20T05:10:00Z', 'completed', { event: 'pull_request', path: '.github/workflows/x.yml' });
  assert.match(powodKontroli([obcy, ...reszta], [], WYMAGANE, runy()) ?? '', /Automat scalania: obudź po CI \(failure\)/);
});
