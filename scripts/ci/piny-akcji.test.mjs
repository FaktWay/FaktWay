// Testy kontroli „Piny akcji” (scripts/ci/piny-akcji.mjs). Każdy test pokazuje
// pin, który kontrola zatrzymuje: SHA spoza historii repo akcji (np. commit
// z forka, „impostor commit”), SHA nowszy niż tag z komentarza, pin bez
// komentarza z tagiem, nieznany tag. GitHub tylko przez atrapę.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { plikiDoSprawdzenia, sprawdzPin, sprawdzPiny, zbierzPiny } from './piny-akcji.mjs';

const CI = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const NOWY = '3d3c42e5aac5ba805825da76410c181273ba90b1';
const STARY = '11d5960a326750d5838078e36cf38b85af677262';
const OBCY = 'f'.repeat(40);

/** Atrapa `compare/{tag}...{sha}`: stan z mapy, nieznane → null (404). */
const atrapa = (stany) => {
  const zapytania = [];
  const api = async (sciezka) => {
    zapytania.push(sciezka);
    const m = /^\/repos\/([^/]+\/[^/]+)\/compare\/(.+)\.\.\.([0-9a-f]{40})$/.exec(sciezka);
    if (!m) throw new Error(`nieoczekiwane zapytanie ${sciezka}`);
    const stan = stany[`${m[1]}@${decodeURIComponent(m[2])}@${m[3]}`];
    return stan ? { status: stan } : null;
  };
  return { api, zapytania };
};

test('zbierzPiny: akcje z SHA i tagiem z komentarza; ścieżka w repo akcji, lokalne i docker pomijane', () => {
  const piny = zbierzPiny([
    {
      plik: '.github/workflows/a.yml',
      tresc: [
        `      - uses: actions/checkout@${NOWY} # v7.0.1`,
        `        uses: github/codeql-action/init@${STARY} # v3.29.0`,
        '      - uses: ./.github/actions/lokalna',
        '      - uses: docker://alpine:3',
        `      - uses: actions/checkout@${NOWY} # v7.0.1`,
      ].join('\n'),
    },
  ]);
  assert.deepEqual(
    piny.map((p) => [p.repo, p.sha, p.tag]),
    [
      ['actions/checkout', NOWY, 'v7.0.1'],
      ['github/codeql-action', STARY, 'v3.29.0'],
    ],
    'bez powtórzeń tej samej trójki',
  );
});

test('zbierzPiny: pin bez komentarza z tagiem albo po tagu (nie SHA) to błąd', () => {
  const bledy = [];
  zbierzPiny(
    [
      { plik: 'b.yml', tresc: `      - uses: actions/checkout@${NOWY}\n      - uses: actions/setup-node@v4\n` },
    ],
    bledy,
  );
  assert.equal(bledy.length, 2);
  assert.match(bledy[0], /b\.yml.*bez komentarza z tagiem/);
  assert.match(bledy[1], /b\.yml.*nie jest przypięta do SHA/);
});

test('sprawdzPin: SHA równy tagowi albo jego przodek w repo akcji przechodzi', async () => {
  const { api } = atrapa({ [`actions/checkout@v7.0.1@${NOWY}`]: 'identical', [`actions/checkout@v4@${STARY}`]: 'behind' });
  assert.equal(await sprawdzPin({ repo: 'actions/checkout', sha: NOWY, tag: 'v7.0.1', plik: 'a.yml' }, api), null);
  assert.equal(await sprawdzPin({ repo: 'actions/checkout', sha: STARY, tag: 'v4', plik: 'a.yml' }, api), null, 'ruchomy tag główny przesunięty dalej');
});

test('sprawdzPin: commit spoza historii tagu (fork, impostor), nowszy niż tag albo nieznany tag zatrzymuje', async () => {
  const { api } = atrapa({ [`actions/checkout@v7.0.1@${OBCY}`]: 'diverged', [`actions/checkout@v7.0.0@${NOWY}`]: 'ahead' });
  assert.match(await sprawdzPin({ repo: 'actions/checkout', sha: OBCY, tag: 'v7.0.1', plik: 'a.yml' }, api), /nie należy do historii tagu v7\.0\.1.*diverged/);
  assert.match(await sprawdzPin({ repo: 'actions/checkout', sha: NOWY, tag: 'v7.0.0', plik: 'a.yml' }, api), /ahead/);
  assert.match(await sprawdzPin({ repo: 'actions/checkout', sha: NOWY, tag: 'v9', plik: 'a.yml' }, api), /nie ma tagu v9 albo commitu/);
});

test('sprawdzPiny: wynik z listą błędów; zbierzPiny usuwa powtórzenia, więc jedno zapytanie na pin', async () => {
  const { api, zapytania } = atrapa({ [`actions/checkout@v7.0.1@${NOWY}`]: 'identical' });
  const piny = zbierzPiny([
    { plik: 'a.yml', tresc: `      - uses: actions/checkout@${NOWY} # v7.0.1\n      - uses: actions/checkout@${NOWY} # v7.0.1\n` },
    { plik: 'b.yml', tresc: `      - uses: actions/checkout@${NOWY} # v7.0.1\n      - uses: actions/checkout@${OBCY} # v7.0.1\n` },
  ]);
  assert.equal(piny.length, 2, 'trzy razy ten sam pin to jeden wpis');
  const bledy = await sprawdzPiny(piny, api);
  assert.equal(zapytania.length, 2);
  assert.equal(bledy.length, 1);
  assert.match(bledy[0], /b\.yml:2/);
});

test('zbierzPiny bez furtek: komentarz wielowyrazowy, wartość w cudzysłowie, forma {uses: …} i nierozpoznana linia', () => {
  const bledy = [];
  const piny = zbierzPiny(
    [
      {
        plik: 'c.yml',
        tresc: [
          `      - uses: actions/checkout@${NOWY} # v7.0.1 checkout`,
          `      - uses: "actions/setup-node@${STARY}" # v4`,
          `      - { uses: actions/cache@${NOWY}, with: { path: x } } # v6.1.0`,
          '      - uses: obcy/akcja@main # v1 opis',
          '        uses: ${{ matrix.akcja }}',
        ].join('\n'),
      },
    ],
    bledy,
  );
  assert.deepEqual(
    piny.map((p) => [p.repo, p.tag]),
    [
      ['actions/checkout', 'v7.0.1'],
      ['actions/setup-node', 'v4'],
      ['actions/cache', 'v6.1.0'],
    ],
  );
  assert.equal(bledy.length, 2, bledy.join('\n'));
  assert.match(bledy[0], /c\.yml:4: akcja obcy\/akcja@main nie jest przypięta do SHA/);
  assert.match(bledy[1], /c\.yml:5: nierozpoznana linia uses/);
});

test('sprawdzPin: pełny tag X.Y.Z wymaga tego samego commitu; starszy commit z komentarzem nowej wersji zatrzymuje', async () => {
  const { api } = atrapa({ [`actions/checkout@v7.0.1@${STARY}`]: 'behind', [`actions/checkout@v7@${STARY}`]: 'behind' });
  assert.match(await sprawdzPin({ repo: 'actions/checkout', sha: STARY, tag: 'v7.0.1', plik: 'a.yml' }, api), /to nie commit tagu v7\.0\.1/);
  assert.equal(await sprawdzPin({ repo: 'actions/checkout', sha: STARY, tag: 'v7', plik: 'a.yml' }, api), null, 'ruchomy tag główny: przodek przechodzi');
});

test('pliki do sprawdzenia: workflowy i lokalne akcje złożone (.github/actions/**/action.yml)', () => {
  const lista = plikiDoSprawdzenia();
  assert.ok(lista.some((p) => p.startsWith('.github/workflows/') && p.endsWith('ci.yml')));
  assert.ok(lista.every((p) => /^\.github\/(workflows\/[^/]+\.ya?ml|actions\/.+\/action\.ya?ml)$/.test(p)), lista.join(', '));
});

test('workflow: job „Piny akcji” w ci.yml na każdym PR, tylko odczyt, bez sekretów', () => {
  const start = CI.indexOf('\n  piny-akcji:\n');
  assert.ok(start > 0, 'job piny-akcji');
  const reszta = CI.slice(start + 1);
  const nastepny = reszta.search(/\n {2}[a-z][\w-]*:\n/);
  const job = nastepny === -1 ? reszta : reszta.slice(0, nastepny);
  assert.match(job, /name: Piny akcji\n/);
  assert.match(job, /run: node scripts\/ci\/piny-akcji\.mjs\n/);
  assert.match(job, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(job, /secrets\./);
  // Jedyny wyjątek: push kolejki na main, bo ten sam SHA przeszedł już `merge_group`.
  assert.deepEqual(job.match(/^\s+if:.*$/gm), ["    if: github.event_name != 'push' || github.actor != 'github-merge-queue[bot]'"], 'biegnie zawsze');
});
