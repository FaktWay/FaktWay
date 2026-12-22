// Testy „Automatu scalania” (B4 etapu 0, docs/budowa/etap-0.md). Każdy test
// pokazuje PR, którego automat NIE może wpisać do kolejki (szkic, fork, gałąź
// nocna albo Renovate, wstrzymaj, konflikt, kontrola w toku albo czerwona,
// brak wymaganej), oraz przypadek #1104: stary czerwony przebieg przykryty
// nowszym zielonym nie blokuje.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { anulowaneKontrole, anulowaneZOdmowy, BladApi, CHRONIONE, decyzja, DOZWOLONE_PRZY_STOP, gh, stopNaMain, komentarzAnulowanej, komentarzWyrzucenia, main, ocenWyrzucenie, ostatniePrzebiegi, powodKontroli, powodPR, powodZmian, wyrzuceniaZKomentarzy, zdarzeniaZOsiCzasu, ZAWSZE_WYMAGANE } from './automat-scalania.mjs';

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

test('automat pomija budzik z e2e-noc.yml (w toku, gdy go budzi), ale czeka na „Zapis STOP” i nie ufa budzikowi z innego pliku', () => {
  const reszta = [przebieg('Agent guard', 'success'), przebieg('Next build', 'success'), przebieg('Recenzja AI 1', 'success'), przebieg('Recenzja AI 2', 'success')];
  const noc = { event: 'pull_request', path: '.github/workflows/e2e-noc.yml' };
  const wToku = przebieg('Automat scalania: obudź po pełnym E2E', null, '2026-12-22T07:38:00Z', 'in_progress', noc);
  assert.equal(powodKontroli([wToku, ...reszta], [], WYMAGANE, runy()), null);
  // #1172: o 8:38 trwał jeszcze „Zapis STOP”, więc automat obudzony po CI pominął PR.
  const zapisStop = przebieg('Zapis STOP', null, '2026-12-22T07:38:00Z', 'in_progress', noc);
  assert.match(powodKontroli([zapisStop, ...reszta], [], WYMAGANE, runy()) ?? '', /w toku: Zapis STOP/);
  const obcy = przebieg('Automat scalania: obudź po pełnym E2E', 'failure', '2026-12-22T07:38:00Z', 'completed', { event: 'pull_request', path: '.github/workflows/x.yml' });
  assert.match(powodKontroli([obcy, ...reszta], [], WYMAGANE, runy()) ?? '', /obudź po pełnym E2E \(failure\)/);
});

// ── U9: PR wyrzucony z kolejki bez nowego pushu ─────────────────────────
// Prawdziwe osie czasu z GitHuba (GraphQL timelineItems): #1142 (failed_checks)
// i #1146 (merge_conflict), 20 grudnia 2026. Etykieta `scal` została, a automat
// po cichu pomijał PR. Push zawsze zdejmuje `scal` (scalanie-etykieta.mjs), więc
// `scal` na PR znaczy: od etykiety nie było pushu.
const wezly1142 = [
  { __typename: 'AddedToMergeQueueEvent', createdAt: '2026-12-20T20:15:50Z' },
  { __typename: 'LabeledEvent', createdAt: '2026-12-20T20:15:50Z', label: { name: 'scal' } },
  { __typename: 'RemovedFromMergeQueueEvent', createdAt: '2026-12-20T20:25:11Z', reason: 'failed_checks' },
];
const wezly1146 = [
  { __typename: 'LabeledEvent', createdAt: '2026-12-20T21:04:59Z', label: { name: 'zgoda:zmiana-filtra' } },
  { __typename: 'LabeledEvent', createdAt: '2026-12-20T21:05:40Z', label: { name: 'scal' } },
  { __typename: 'AddedToMergeQueueEvent', createdAt: '2026-12-20T21:05:42Z' },
  { __typename: 'RemovedFromMergeQueueEvent', createdAt: '2026-12-20T21:22:02Z', reason: 'merge_conflict' },
];
const ocena = (wezly, zmiany = {}) => ocenWyrzucenie({ etykiety: ['scal'], wKolejce: false, zdarzenia: zdarzeniaZOsiCzasu(wezly), ...zmiany });
const SHA = 'a'.repeat(40);
const INNY_SHA = 'b'.repeat(40);

test('U9: #1142 i #1146 (wyrzucone, scal został): automat rozpoznaje wyrzucenie i powód', () => {
  assert.deepEqual(ocena(wezly1142), { wyrzucony: true, powod: 'failed_checks', kiedy: '2026-12-20T20:25:11Z' });
  assert.deepEqual(ocena(wezly1146), { wyrzucony: true, powod: 'merge_conflict', kiedy: '2026-12-20T21:22:02Z' });
});

test('U9: bez wyrzucenia nic nie zdejmuje (w kolejce, bez scal, scalony, ponowny wpis, etykieta po wyrzuceniu)', () => {
  assert.equal(ocena(wezly1142, { wKolejce: true }).wyrzucony, false, 'PR jest w kolejce');
  assert.equal(ocena(wezly1142, { etykiety: ['wstrzymaj'] }).wyrzucony, false, 'bez etykiety scal');
  const scalony = [...wezly1142, { __typename: 'RemovedFromMergeQueueEvent', createdAt: '2026-12-20T21:07:49Z', reason: 'merged' }];
  assert.equal(ocena(scalony).wyrzucony, false, 'wyjście z kolejki przez scalenie');
  const ponownie = [...wezly1142, { __typename: 'AddedToMergeQueueEvent', createdAt: '2026-12-20T20:58:40Z' }];
  assert.equal(ocena(ponownie).wyrzucony, false, 'wpisany ponownie (wyścig: jeszcze nie w kolejce)');
  const nowaEtykieta = [...wezly1142, { __typename: 'LabeledEvent', createdAt: '2026-12-20T20:58:40Z', label: { name: 'scal' } }];
  assert.equal(ocena(nowaEtykieta).wyrzucony, false, 'etykieta po wyrzuceniu: „Scalanie na etykietę” właśnie wpisuje');
  assert.equal(ocena([]).wyrzucony, false, 'scal bez żadnego wyjścia z kolejki (wyścig przy wpisie)');
});

const komentarz = (body, author_association = 'OWNER') => ({ body, author_association });
test('U9: licznik wyrzuceń z komentarzy automatu, związany z SHA głowy (push zeruje), bez obcych komentarzy', () => {
  const pierwszy = komentarzWyrzucenia({ powod: 'failed_checks', kiedy: 'k', razy: 1, sha: SHA });
  const reczny = komentarzWyrzucenia({ powod: 'manually_removed', kiedy: 'k', razy: 1, sha: SHA });
  assert.deepEqual(wyrzuceniaZKomentarzy([komentarz(pierwszy)], SHA), { razy: 1, recznie: false });
  assert.deepEqual(wyrzuceniaZKomentarzy([komentarz(pierwszy), komentarz(pierwszy)], SHA), { razy: 2, recznie: false });
  assert.deepEqual(wyrzuceniaZKomentarzy([komentarz(pierwszy)], INNY_SHA), { razy: 0, recznie: false }, 'nowy push (inny SHA głowy) zeruje');
  assert.deepEqual(wyrzuceniaZKomentarzy([komentarz(reczny)], SHA), { razy: 1, recznie: true });
  assert.deepEqual(wyrzuceniaZKomentarzy([komentarz(pierwszy, 'NONE'), komentarz(pierwszy, 'CONTRIBUTOR')], SHA), { razy: 0, recznie: false }, 'znacznik w obcym komentarzu się nie liczy');
});

test('U9: drugie wyrzucenie dla tego samego SHA albo ręczne wyjęcie: automat nie wpisuje PR ponownie', () => {
  const kontrole = (wyrzucenia) => ({ przebiegi: ZIELONE, statusy: [], runy: runy(), wyrzucenia });
  assert.equal(decyzja(pr(), REPO, kontrole({ razy: 1, recznie: false }), WYMAGANE).scal, true, 'jedna ponowna próba (np. niestabilny test)');
  const drugi = decyzja(pr(), REPO, kontrole({ razy: 2, recznie: false }), WYMAGANE);
  assert.equal(drugi.scal, false);
  assert.match(drugi.powod, /kolejka wyrzuciła PR 2 razy na tym commicie/);
  const reczny = decyzja(pr(), REPO, kontrole({ razy: 1, recznie: true }), WYMAGANE);
  assert.equal(reczny.scal, false, 'ręczne wyjęcie z kolejki to decyzja człowieka');
  assert.match(reczny.powod, /wyjęty z kolejki ręcznie/);
});

test('U9: komentarz z powodem po polsku, z drogą wyjścia, znacznikiem SHA i bez znaków sterujących', () => {
  const pierwszy = komentarzWyrzucenia({ powod: 'failed_checks', kiedy: '2026-12-20T20:25:11Z', razy: 1, sha: SHA });
  assert.match(pierwszy, /czerwona kontrola w grupie kolejki/);
  assert.match(pierwszy, /Etykieta `scal` zdjęta/);
  assert.match(pierwszy, /wpiszę go jeszcze raz/);
  assert.ok(pierwszy.includes(`<!-- automat-scalania: wyrzucony ${SHA} failed_checks -->`));
  const konflikt = komentarzWyrzucenia({ powod: 'merge_conflict', kiedy: '2026-12-20T21:22:02Z', razy: 1, sha: SHA });
  assert.match(konflikt, /konflikt z main/);
  const drugi = komentarzWyrzucenia({ powod: 'failed_checks', kiedy: '2026-12-20T20:50:00Z', razy: 2, sha: SHA });
  assert.match(drugi, /nie wpiszę go ponownie/);
  assert.match(drugi, /push na tej samej gałęzi/);
  const reczny = komentarzWyrzucenia({ powod: 'manually_removed', kiedy: 'k', razy: 1, sha: SHA });
  assert.match(reczny, /nie wpiszę go ponownie/);
  assert.doesNotMatch(reczny, /wpiszę go jeszcze raz/);
  const nocny = komentarzWyrzucenia({ powod: 'failed_checks', kiedy: '2026-12-20T20:25:11Z', razy: 1, zAutomatu: false, sha: SHA });
  assert.match(nocny, /nie automat/);
  assert.doesNotMatch(nocny, /wpiszę go jeszcze raz/, 'PR maszynerii, nocny albo Renovate: automat go nie wpisze');
  const obcy = komentarzWyrzucenia({ powod: 'x\u001b[2J::error::y', kiedy: 'z', razy: 1, sha: SHA });
  assert.doesNotMatch(obcy, /[\u0000-\u0009\u000b-\u001f]/, 'tylko nowe linie markdownu');
  assert.doesNotMatch(obcy, /<!-- automat-scalania: wyrzucony \S+ [^-\w]/, 'znacznik bez cudzego tekstu');
});

test('U9: ścieżka wpisu do kolejki istnieje i po wpisie nakłada `scal` (drugie wyrzucenie da się rozpoznać)', () => {
  const zrodlo = readFileSync(new URL('./automat-scalania.mjs', import.meta.url), 'utf8');
  assert.match(zrodlo, /async function wpiszDoKolejki\(pr, token\) \{\n\s+await graphql\(\n\s+token,\n\s+'mutation\(\$id: ID!, \$sha: GitObjectID!\) \{ enqueuePullRequest\(/);
  const wpis = zrodlo.indexOf('await wpiszDoKolejki(pr, pisz);');
  const etykieta = zrodlo.indexOf("labels`, pisz, { metoda: 'POST', cialo: { labels: [ETYKIETA_SCAL] } }", wpis);
  assert.ok(wpis > 0 && etykieta > wpis, 'po wpisie automat nakłada etykietę scal');
  // Sprzątanie: najpierw DELETE etykiety, potem komentarz (bez powielania komentarza).
  const usun = zrodlo.indexOf("labels/${ETYKIETA_SCAL}`, pisz, { metoda: 'DELETE' }");
  const komentarz = zrodlo.indexOf('comments`, pisz, { metoda: \'POST\'');
  assert.ok(usun > 0 && komentarz > usun, 'etykieta schodzi przed komentarzem');
});

test('U9: ponowny wpis tylko po znanym powodzie technicznym; nieznany, wielkimi literami ręczny i inny = decyzja człowieka', () => {
  const znacznik = (powod) => ({ body: komentarzWyrzucenia({ powod, kiedy: 'k', razy: 1, sha: SHA }), author_association: 'OWNER' });
  for (const powod of ['failed_checks', 'timed_out', 'merge_conflict', 'FAILED_CHECKS']) {
    assert.equal(wyrzuceniaZKomentarzy([znacznik(powod)], SHA).recznie, false, powod);
  }
  for (const powod of ['manually_removed', 'MANUALLY_REMOVED', 'dequeued_by_user', 'cos_nowego', '']) {
    assert.equal(wyrzuceniaZKomentarzy([znacznik(powod)], SHA).recznie, true, powod || 'pusty powód');
  }
  assert.doesNotMatch(komentarzWyrzucenia({ powod: 'cos_nowego', kiedy: 'k', razy: 1, sha: SHA }), /wpiszę go jeszcze raz/);
});

test('U9: wyjście z kolejki młodsze niż 10 minut czeka (wyścig z pushem i zdjęciem scal)', () => {
  const kiedy = Date.parse('2026-12-20T20:25:11Z');
  assert.equal(ocena(wezly1142, { teraz: new Date(kiedy + 5 * 60_000) }).wyrzucony, false, '5 minut po wyjściu');
  assert.equal(ocena(wezly1142, { teraz: new Date(kiedy + 11 * 60_000) }).wyrzucony, true, '11 minut po wyjściu');
});


test('STOP na main: automat wpisuje tylko naprawa/* i stop/*, reszta czeka z powodem', () => {
  assert.deepEqual(DOZWOLONE_PRZY_STOP, ['naprawa/', 'stop/']);
  const zGalezi = (ref) => pr({ head: { ref, sha: 'a', repo: { full_name: REPO } } });
  for (const ref of ['budowa/Z-009-zaslepki', 'claude/fix', 'ustawienia/x', 'planista/y', 'wzorce/z', 'naprawa', 'stopka/x']) {
    assert.match(powodPR(zGalezi(ref), REPO, { stop: true }) ?? '', /STOP na main/, ref);
    assert.equal(decyzja(zGalezi(ref), REPO, { przebiegi: ZIELONE, statusy: [], runy: runy(), stop: true }, WYMAGANE).scal, false, ref);
  }
  for (const ref of ['naprawa/e2e-pulpit', 'stop/e2e-noc-2026-12-21-17']) {
    assert.equal(powodPR(zGalezi(ref), REPO, { stop: true }), null, ref);
    assert.equal(decyzja(zGalezi(ref), REPO, { przebiegi: ZIELONE, statusy: [], runy: runy(), stop: true }, WYMAGANE).scal, true, ref);
  }
  // Bez STOP zwykła gałąź idzie jak dotąd; STOP nie zdejmuje innych powodów (nocne, wstrzymaj).
  assert.equal(decyzja(zGalezi('budowa/Z-009-zaslepki'), REPO, { przebiegi: ZIELONE, statusy: [], runy: runy() }, WYMAGANE).scal, true);
  assert.match(powodPR(pr({ head: { ref: 'naprawa/x', sha: 'a', repo: { full_name: REPO } }, labels: [{ name: 'wstrzymaj' }] }), REPO, { stop: true }) ?? '', /wstrzymaj/);
});

/** Podmienia globalne `fetch` na odpowiedzi według ścieżki; zwraca listę wołanych adresów. */
async function zFetch(odpowiedzi, cialo) {
  const prawdziwy = globalThis.fetch;
  const wolane = [];
  globalThis.fetch = async (url) => {
    const sciezka = new URL(url).pathname + new URL(url).search;
    wolane.push(sciezka);
    const kod = odpowiedzi(sciezka);
    if (kod instanceof Error) throw kod;
    return new Response(kod === 204 ? null : JSON.stringify({ sciezka }), { status: kod });
  };
  try {
    return { wynik: await cialo(), wolane };
  } finally {
    globalThis.fetch = prawdziwy;
  }
}

const STOP_URL = '/repos/FaktWay/FaktWay/contents/STOP?ref=main';
const AGENTS_URL = '/repos/FaktWay/FaktWay/contents/AGENTS.md?ref=main';

test('gh rzuca BladApi z kodem HTTP (ta sama ścieżka, którą czyta stopNaMain)', async () => {
  const { wynik } = await zFetch(() => 404, () => gh(STOP_URL, 't').catch((b) => b));
  assert.ok(wynik instanceof BladApi);
  assert.equal(wynik.status, 404);
});

test('odczyt STOP przez prawdziwe gh i fetch: 200 STOP, 404 + AGENTS.md 200 brak STOP, reszta fail-closed', async () => {
  const jest = await zFetch(() => 200, () => stopNaMain(REPO, 't'));
  assert.deepEqual(jest.wynik, { stop: true, blad: null });
  assert.deepEqual(jest.wolane, [STOP_URL]);

  const brak = await zFetch((u) => (u === STOP_URL ? 404 : 200), () => stopNaMain(REPO, 't'));
  assert.deepEqual(brak.wynik, { stop: false, blad: null });
  assert.deepEqual(brak.wolane, [STOP_URL, AGENTS_URL]);

  // 404 także przy kontrolnym odczycie: token bez dostępu do treści, nie „brak STOP”.
  const bezDostepu = await zFetch(() => 404, () => stopNaMain(REPO, 't'));
  assert.equal(bezDostepu.wynik.stop, true);
  assert.match(bezDostepu.wynik.blad, /kontrolny odczyt AGENTS\.md: GitHub API 404/);

  for (const kod of [401, 403, 500, 502]) {
    const { wynik } = await zFetch(() => kod, () => stopNaMain(REPO, 't'));
    assert.equal(wynik.stop, true, String(kod));
    assert.match(wynik.blad, new RegExp(`GitHub API ${kod}`));
  }
  const kontrolny500 = await zFetch((u) => (u === STOP_URL ? 404 : 500), () => stopNaMain(REPO, 't'));
  assert.equal(kontrolny500.wynik.stop, true);

  const siec = await zFetch(() => new TypeError('fetch failed'), () => stopNaMain(REPO, 't'));
  assert.equal(siec.wynik.stop, true);
  assert.match(siec.wynik.blad, /fetch failed/);
});

test('workflow automatu daje tokenowi odczyt treści repo (contents: read) do odczytu STOP', () => {
  const job = WORKFLOW.slice(WORKFLOW.indexOf('\n  automat:'));
  assert.match(job, /permissions:\n(?:\s+[a-z-]+: (?:read|write)\n)*\s+contents: read/);
});

test('komentarz po wyrzuceniu przy STOP: automat wpisze PR sam po usunięciu STOP', () => {
  const sha = 'a'.repeat(40);
  const przyStop = komentarzWyrzucenia({ powod: 'failed_checks', kiedy: 'teraz', razy: 1, sha, zAutomatu: true, czekaNaStop: true });
  assert.match(przyStop, /po usunięciu STOP/);
  assert.doesNotMatch(przyStop, /nie automat/);
  // Drugie wyrzucenie i powód ręczny dalej wymagają człowieka albo pushu, także przy STOP.
  assert.match(komentarzWyrzucenia({ powod: 'failed_checks', kiedy: 'teraz', razy: 2, sha, zAutomatu: true, czekaNaStop: true }), /push/);
  assert.doesNotMatch(komentarzWyrzucenia({ powod: 'manually_removed', kiedy: 'teraz', razy: 1, sha, zAutomatu: true, czekaNaStop: true }), /po usunięciu STOP/);
});

// ── Anulowana kontrola (#1197, 22.12.2026) ─────────────────────────────

const ODMOWA_1197 = 'Pull request has failing required statuses and Pull request Required status check "Integralność testów" is cancelled.';

test('#1197: odmowa GitHuba z anulowaną wymaganą kontrolą rozpoznana po nazwie, inne odmowy nie', () => {
  assert.deepEqual(anulowaneZOdmowy(`GraphQL: ${ODMOWA_1197}`), ['Integralność testów']);
  assert.deepEqual(anulowaneZOdmowy('GraphQL: Required status check "A" is cancelled. Required status check "B" is cancelled.'), ['A', 'B']);
  // Odmowa mieszana: czerwona kontrola wymaga naprawy, więc to dalej błąd z pełnym tekstem.
  assert.deepEqual(anulowaneZOdmowy('GraphQL: Required status check "A" is cancelled. Required status check "B" is failing.'), []);
  for (const inna of ['GraphQL: Pull request Required status check "A" is failing.', 'GraphQL: Pull request is in clean status', 'GitHub API 502 POST /graphql', '']) {
    assert.deepEqual(anulowaneZOdmowy(inna), [], inna);
  }
});

test('ostatni przebieg anulowany i nic innego nie blokuje: zgłoszenie; w toku, czerwona albo nowsza zielona: nie', () => {
  const komplet = [...WYMAGANE, 'Recenzja AI 1', 'Recenzja AI 2'];
  const anulowana = przebieg('Next build', 'cancelled', '2026-12-20T06:00:00Z');
  const nazwy = (przebiegi, statusy = []) => anulowaneKontrole(przebiegi, statusy, komplet, runy()).map((p) => p.name);
  assert.deepEqual(nazwy([...ZIELONE, anulowana]), ['Next build']);
  assert.deepEqual(nazwy(ZIELONE), []);
  assert.deepEqual(nazwy([...ZIELONE, anulowana, przebieg('Agent guard', null, '2026-12-20T06:01:00Z', 'in_progress')]), [], 'coś jest w toku: jeszcze nie wiadomo');
  assert.deepEqual(nazwy([...ZIELONE, anulowana, przebieg('Agent guard', 'failure', '2026-12-20T06:01:00Z')]), [], 'czerwona kontrola to naprawa, nie ponowienie');
  assert.deepEqual(nazwy([...ZIELONE, anulowana, przebieg('Next build', 'success', '2026-12-20T07:00:00Z')]), []);
  // Anulowany budzik automatu nie mówi nic o PR: ani zgłoszenia, ani zatrzymania.
  const budzik = przebieg('Automat scalania: obudź po CI', 'cancelled', '2026-12-20T06:00:00Z');
  assert.deepEqual(nazwy([...ZIELONE, budzik]), []);
  assert.deepEqual(nazwy([...ZIELONE, budzik, anulowana]), ['Next build']);
  assert.equal(decyzja(pr(), REPO, { przebiegi: [...ZIELONE, budzik], statusy: [], runy: runy() }, WYMAGANE).scal, true);
  // Niewymagana anulowana bez nowszej zielonej: zatrzymywała PR już wcześniej (komplet zielonych
  // to wszystkie kontrole), teraz jest zgłoszona. Przykryta nowszą zieloną: PR wchodzi.
  const raport = przebieg('Raport', 'cancelled', '2026-12-20T06:00:00Z');
  assert.match(powodKontroli([...ZIELONE, raport], [], komplet, runy()), /nie jest zielona: Raport \(cancelled\)/);
  assert.deepEqual(nazwy([...ZIELONE, raport]), ['Raport']);
  const przykryta = [...ZIELONE, raport, przebieg('Raport', 'success', '2026-12-20T07:00:00Z')];
  assert.deepEqual(nazwy(przykryta), []);
  assert.equal(decyzja(pr(), REPO, { przebiegi: przykryta, statusy: [], runy: runy() }, WYMAGANE).scal, true);
  // Decyzja: PR dalej nie wchodzi, a powód poza kontrolami (szkic) nie daje zgłoszenia.
  const kontrole = { przebiegi: [...ZIELONE, anulowana], statusy: [], runy: runy() };
  const d = decyzja(pr(), REPO, kontrole, WYMAGANE);
  assert.equal(d.scal, false);
  assert.deepEqual(d.anulowane.map((p) => p.name), ['Next build']);
  assert.deepEqual(decyzja(pr({ draft: true }), REPO, kontrole, WYMAGANE).anulowane, []);
});

test('komentarz o anulowanej kontroli: nazwa, polecenie ponowienia, znacznik; bez cudzego markdownu', () => {
  const tekst = komentarzAnulowanej({ sha: SHA, kontrole: [{ id: 7, name: 'Integralność testów', runId: 51190848552 }] });
  assert.match(tekst, /„Integralność testów”/);
  assert.match(tekst, /`gh run rerun 51190848552`/);
  assert.ok(tekst.includes(`<!-- automat-scalania: anulowana ${SHA} 7 -->`));
  assert.deepEqual(wyrzuceniaZKomentarzy([komentarz(tekst)], SHA), { razy: 0, recznie: false }, 'nie liczy się jako wyrzucenie');
  const obcy = komentarzAnulowanej({ sha: SHA, kontrole: [{ id: 8, name: 'x`<!-- @ktos [a](b)\u001b', runId: null }] });
  assert.doesNotMatch(obcy, /@ktos|<!-- @|\]\(|\u001b/);
  assert.match(obcy, /Re-run/);
});

/** Cały przebieg automatu na atrapie GitHuba; `odmowa`: numer PR, którego GitHub nie wpuszcza do kolejki. */
async function przebiegAutomatu({ numery, kontrole, odmowa, tresc = ODMOWA_1197, komentarze = [] }) {
  const zapisy = [];
  const prawdziwy = { fetch: globalThis.fetch, log: console.log, kod: process.exitCode, env: { ...process.env } };
  const linie = [];
  const prNr = (n) => ({ ...pr(), number: n, node_id: `PR_${n}`, head: { ref: `budowa/Z-${n}`, sha: SHA, repo: { full_name: REPO } } });
  const odpowiedz = (dane, status = 200) => new Response(status === 204 ? null : JSON.stringify(dane), { status });
  globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
    const u = new URL(url);
    const s = u.pathname;
    const cialo = body ? JSON.parse(body) : null;
    if (s === '/graphql') {
      if (!cialo.query.startsWith('mutation')) return odpowiedz({ data: { node: { mergeQueueEntry: null } } });
      zapisy.push(`wpis ${cialo.variables.id}`);
      return cialo.variables.id === `PR_${odmowa}` ? odpowiedz({ errors: [{ message: tresc }] }) : odpowiedz({ data: {} });
    }
    if (method !== 'GET') {
      zapisy.push(`${method} ${s.replace(`/repos/${REPO}`, '')}${cialo?.body ? ` ${cialo.body}` : ''}`);
      return odpowiedz({});
    }
    if (s.endsWith('/rules/branches/main')) return odpowiedz([{ type: 'required_status_checks', parameters: { required_status_checks: WYMAGANE.map((context) => ({ context })) } }]);
    if (s.endsWith('/contents/STOP')) return odpowiedz({}, 404);
    if (s.endsWith('/contents/AGENTS.md')) return odpowiedz({});
    if (s.endsWith('/pulls')) return odpowiedz(numery.map(prNr));
    if (/\/pulls\/\d+$/.test(s)) return odpowiedz(prNr(Number(s.split('/').at(-1))));
    if (s.endsWith('/check-runs')) return odpowiedz({ check_runs: kontrole });
    if (s.endsWith('/status')) return odpowiedz({ statuses: [] });
    if (s.endsWith('/actions/runs')) return odpowiedz({ workflow_runs: runy().map((r) => ({ ...r, id: 9000 + r.check_suite_id })) });
    if (s.endsWith('/comments')) return odpowiedz(komentarze);
    if (s.endsWith('/files') || s.endsWith('/reviews')) return odpowiedz([]);
    throw new Error(`nieoczekiwany adres ${s}`);
  };
  console.log = (t) => linie.push(String(t));
  Object.assign(process.env, { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: 'czytaj', AUTOMAT_SCALANIA_TOKEN: 'pisz' });
  delete process.env.GITHUB_STEP_SUMMARY;
  process.exitCode = undefined;
  try {
    await main();
    return { kod: process.exitCode ?? 0, zapisy, log: linie.join('\n') };
  } finally {
    globalThis.fetch = prawdziwy.fetch;
    console.log = prawdziwy.log;
    process.env = prawdziwy.env;
    process.exitCode = prawdziwy.kod;
  }
}

test('#1197: odmowa przez anulowaną kontrolę daje komentarz i log, następny PR wchodzi, przebieg nie kończy się błędem', async () => {
  // Starszy anulowany, nowszy zielony: automat widzi komplet zielonych, a GitHub odmawia.
  const kontrole = [...ZIELONE, przebieg('Integralność testów', 'cancelled'), przebieg('Integralność testów', 'success', '2026-12-20T06:00:00Z')];
  const anulowana = kontrole.at(-2);
  // Druga anulowana wymagana kontrola, której odmowa nie wymienia: komentarz podaje obie naraz.
  kontrole.push(przebieg('Next build', 'cancelled', '2026-12-20T04:00:00Z'));
  const druga = kontrole.at(-1);
  // Niewymagana anulowana i przykryta nowszą zieloną nie zatrzymuje wpisu, więc nie ma jej w komentarzu.
  kontrole.push(przebieg('Raport', 'cancelled', '2026-12-20T04:00:00Z'), przebieg('Raport', 'success'));
  const w = await przebiegAutomatu({ numery: [1197, 1198], kontrole, odmowa: 1197 });
  assert.equal(w.kod, 0, w.log);
  assert.match(w.log, /#1197: anulowana kontrola „Integralność testów”, „Next build”.*gh run rerun \d+/);
  const komentarze = w.zapisy.filter((z) => z.startsWith('POST /issues/1197/comments'));
  assert.equal(komentarze.length, 1);
  assert.ok(komentarze[0].includes(`gh run rerun ${9000 + anulowana.check_suite.id}`));
  assert.ok(komentarze[0].includes(`gh run rerun ${9000 + druga.check_suite.id}`), 'druga anulowana wymagana');
  assert.ok(!komentarze[0].includes('Raport'));
  assert.ok(!w.zapisy.includes('POST /issues/1197/labels'), 'bez wpisu nie ma etykiety scal');
  assert.ok(w.zapisy.includes('wpis PR_1198') && w.zapisy.includes('POST /issues/1198/labels'), w.log);

  // Następny przebieg: ten sam anulowany przebieg ma już komentarz, więc drugiego nie ma.
  const body = komentarze[0].replace('POST /issues/1197/comments ', '');
  const drugi = await przebiegAutomatu({ numery: [1197], kontrole, odmowa: 1197, komentarze: [komentarz(body)] });
  assert.equal(drugi.kod, 0);
  assert.deepEqual(drugi.zapisy, ['wpis PR_1197']);
  assert.match(drugi.log, /#1197: anulowana kontrola/);
  // Znacznik w obcym komentarzu nie ucisza automatu.
  const obcy = await przebiegAutomatu({ numery: [1197], kontrole, odmowa: 1197, komentarze: [komentarz(body, 'NONE')] });
  assert.equal(obcy.zapisy.filter((z) => z.includes('/comments')).length, 1);
});

test('anulowany ostatni przebieg: komentarz bez próby wpisu; inna odmowa GitHuba dalej kończy przebieg kodem 1', async () => {
  const w = await przebiegAutomatu({ numery: [1197], kontrole: [...ZIELONE, przebieg('Next build', 'cancelled', '2026-12-20T06:00:00Z')] });
  assert.equal(w.kod, 0, w.log);
  assert.equal(w.zapisy.length, 1);
  assert.match(w.zapisy[0], /^POST \/issues\/1197\/comments .*„Next build”/s);
  // Ktoś ponowił kontrolę między odczytem a wpisem: bez komentarza i bez błędu, następny przebieg spróbuje znowu.
  const ponowiona = await przebiegAutomatu({ numery: [1197], kontrole: ZIELONE, odmowa: 1197 });
  assert.equal(ponowiona.kod, 0);
  assert.deepEqual(ponowiona.zapisy, ['wpis PR_1197']);
  assert.match(ponowiona.log, /spróbuję w następnym przebiegu/);
  const inna = await przebiegAutomatu({ numery: [1197], kontrole: ZIELONE, odmowa: 1197, tresc: 'Pull request Required status check "Next build" is failing.' });
  assert.equal(inna.kod, 1);
  assert.match(inna.log, /#1197: BŁĄD: GraphQL/);
});

test('automat nie dostał nowych uprawnień: Actions i kontrole najwyżej do odczytu', () => {
  assert.doesNotMatch(WORKFLOW, /(?:actions|checks|contents|pull-requests|issues): write/);
});
