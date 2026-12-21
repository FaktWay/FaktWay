// Testy kontroli „Piny akcji” (scripts/ci/piny-akcji.mjs). Każdy test pokazuje
// pin, który kontrola zatrzymuje: SHA spoza historii repo akcji (np. commit
// z forka, „impostor commit”), SHA nowszy niż tag z komentarza, pin bez
// komentarza z tagiem, nieznany tag. GitHub tylko przez atrapę.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { sprawdzPin, sprawdzPiny, zbierzPiny } from './piny-akcji.mjs';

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

test('sprawdzPiny: jedno zapytanie na trójkę, wynik z listą błędów', async () => {
  const { api, zapytania } = atrapa({ [`actions/checkout@v7.0.1@${NOWY}`]: 'identical' });
  const piny = [
    { repo: 'actions/checkout', sha: NOWY, tag: 'v7.0.1', plik: 'a.yml' },
    { repo: 'actions/checkout', sha: OBCY, tag: 'v7.0.1', plik: 'b.yml' },
  ];
  const bledy = await sprawdzPiny(piny, api);
  assert.equal(zapytania.length, 2);
  assert.equal(bledy.length, 1);
  assert.match(bledy[0], /b\.yml/);
});

test('workflow: job „Piny akcji” w ci.yml na każdym PR, tylko odczyt, bez sekretów', () => {
  const start = CI.indexOf('\n  piny-akcji:\n');
  assert.ok(start > 0, 'job piny-akcji');
  const job = CI.slice(start, CI.indexOf('\n  ', start + 15) > 0 ? CI.indexOf('\n\n  ', start + 1) : undefined);
  assert.match(job, /name: Piny akcji\n/);
  assert.match(job, /run: node scripts\/ci\/piny-akcji\.mjs\n/);
  assert.match(job, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(job, /secrets\./);
  assert.doesNotMatch(job, /^\s+if:/m, 'biegnie zawsze');
});
