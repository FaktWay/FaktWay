// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { SLOWO_PROBNE } from '../../scripts/ci/skaner-strategii.mjs';

// Skaner idzie jako osobny proces node: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000 });

/**
 * Dwa przebiegi na tym samym commicie nie mogą zostawić anulowanej wymaganej
 * kontroli (#1197, 22.12.2026): push i edycja opisu PR przyszły w tej samej
 * sekundzie, `concurrency` anulowało jeden z dwóch przebiegów „Integralność
 * testów”, a GitHub wziął anulowany za wynik i nie wpuścił PR do kolejki.
 *
 * Test liczy prawdziwe wyrażenia `concurrency` z plików dla zdarzeń, które mogą
 * trafić na ten sam commit. Wspólna grupa wystarcza do anulowania także przy
 * `cancel-in-progress: false`: trzeci przebieg anuluje drugi, który czeka.
 */
const KATALOG = join(process.cwd(), '.github/workflows');

// Wymagane kontrole z rulesetu „main - ochrona podstawowa” (nazwa zadania w workflow).
const WYMAGANE = [
  'Agent guard', 'CodeQL (${{ matrix.language }})', 'Filtr: straż', 'Filtr: testy prawne', 'Mobile (typy i eslint)',
  'Next build', 'Offline security inventory', 'RLS isolation (lokalny Supabase)', 'Secret scan', 'Test-first (agent)',
  'Typecheck + Lint + Unit tests', 'dependency-review', 'Recenzja AI 1', 'Recenzja AI 2', 'Skaner strategii',
  'E2E: zestaw dymny', 'Integralność testów', 'Mutacje (pliki pieniędzy)', 'Zadania: tylko planista', 'Wpis księgowej AI',
];

interface Github {
  event_name: string;
  ref: string;
  run_id: number;
  workflow: string;
  event: { action?: string; number?: number; pull_request?: { number: number } };
}

/** Wyrażenie Actions (`==`, `!=`, `&&`, `||`, contains, fromJSON) policzone dla kontekstu `github`. */
function policz(wyrazenie: string, github: Github): unknown {
  const js = wyrazenie.replace(/\bgithub((?:\.\w+)+)/g, (_c, sciezka: string) => `github${sciezka.replaceAll('.', '?.')}`);
  const contains = (lista: unknown[], x: unknown) => lista.includes(x);
  return new Function('github', 'contains', 'fromJSON', `return (${js});`)(github, contains, JSON.parse);
}
const podstaw = (tekst: string, github: Github) => tekst.replace(/\$\{\{(.*?)\}\}/g, (_c, w: string) => String(policz(w, github) ?? ''));

const workflowy = readdirSync(KATALOG)
  .filter((plik) => plik.endsWith('.yml'))
  .map((plik) => ({ plik, yml: readFileSync(join(KATALOG, plik), 'utf8').replace(/\r\n/g, '\n') }))
  .map((w) => ({
    ...w,
    nazwy: [...w.yml.matchAll(/^ {4}name: (['"]?)(.+)\1$/gm)].map((m) => m[2]).concat([...w.yml.matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1])),
  }))
  .map((w) => ({ ...w, wymagane: WYMAGANE.filter((n) => w.nazwy.includes(n)) }))
  .filter((w) => w.wymagane.length > 0 && /^ {2}pull_request(_target)?:/m.test(w.yml));

function przebieg(yml: string, action: string | undefined, run_id: number, zdarzenie?: string) {
  const event_name = zdarzenie ?? (/^ {2}pull_request_target:/m.test(yml) ? 'pull_request_target' : 'pull_request');
  const pr = event_name.startsWith('pull_request');
  const github: Github = {
    event_name,
    ref: pr ? 'refs/pull/1197/merge' : 'refs/heads/main',
    run_id,
    workflow: 'W',
    event: pr ? { action, number: 1197, pull_request: { number: 1197 } } : {},
  };
  const grupa = /^concurrency:\n(?: {2}.*\n)*? {2}group: (.+)$/m.exec(yml)?.[1];
  const anuluj = /^concurrency:\n(?: {2}.*\n)*? {2}cancel-in-progress: (.+)$/m.exec(yml)?.[1];
  if (!grupa || !anuluj) throw new Error('brak concurrency');
  return { grupa: podstaw(grupa, github), anuluj: podstaw(anuluj, github) === 'true' };
}

function zdarzeniaPR(yml: string): string[] {
  const blok = /^ {2}pull_request(?:_target)?:\n((?:(?: {4}.*|\s*#.*)\n)*)/m.exec(yml)?.[1] ?? '';
  const typy = /^ {4}types: \[(.+)\]$/m.exec(blok)?.[1].split(',').map((t) => t.trim());
  // Lista zapisana inaczej: test ma paść, a nie po cichu przyjąć typy domyślne.
  if (!typy && /^ {4}types:/m.test(blok)) throw new Error('`types:` w nieobsługiwanym zapisie: użyj listy w jednej linii');
  return typy ?? ['opened', 'synchronize', 'reopened'];
}

describe('wymagane kontrole: dwa przebiegi na tym samym commicie nie anulują się nawzajem', () => {
  it('każda wymagana kontrola ma swój workflow w tym sprawdzeniu', () => {
    expect(new Set(workflowy.flatMap((w) => w.wymagane))).toEqual(new Set(WYMAGANE));
  });

  it.each(workflowy)('$plik', ({ yml }) => {
    const typy = zdarzeniaPR(yml);
    expect(typy).toContain('synchronize');
    for (const pierwszy of typy) {
      for (const drugi of typy) {
        // `opened` i `synchronize` to zawsze różne commity: `synchronize` przychodzi dopiero po nowym pushu.
        const nowyCommit = ['opened', 'synchronize'].includes(pierwszy) && ['opened', 'synchronize'].includes(drugi);
        if (nowyCommit) continue;
        expect(przebieg(yml, pierwszy, 1).grupa, `${pierwszy} i ${drugi}`).not.toBe(przebieg(yml, drugi, 2).grupa);
      }
    }
  });

  it.each(['ci.yml', 'filtr.yml', 'mobile.yml', 'security.yml', 'mutacje-pr.yml', 'integralnosc-testow.yml', 'wpis-ksiegowej.yml'])('%s: nowy push dalej anuluje przebieg starego commitu', (plik) => {
    const yml = workflowy.find((w) => w.plik === plik)?.yml ?? '';
    const push = przebieg(yml, 'synchronize', 3);
    expect(push.anuluj).toBe(true);
    for (const stary of ['opened', 'synchronize']) expect(przebieg(yml, stary, 1).grupa, stary).toBe(push.grupa);
  });

  // Do 24.12.2026 push na main zastępował poprzedni, a noc brała anulowaną kontrolę wydania za czerwoną.
  it.each(['ci.yml', 'filtr.yml', 'mobile.yml', 'security.yml'])('%s: push na main nie anuluje poprzedniego pushu na main ani przebiegu PR', (plik) => {
    const yml = workflowy.find((w) => w.plik === plik)?.yml ?? '';
    const push = przebieg(yml, undefined, 3, 'push');
    expect(push.anuluj).toBe(false);
    expect(przebieg(yml, undefined, 1, 'push').grupa).not.toBe(push.grupa);
    expect(przebieg(yml, 'synchronize', 2).grupa).not.toBe(push.grupa);
  });
});

/**
 * Przebiegi po edycji opisu idą równolegle, a anulowany wolno ponowić (`gh run rerun` ma
 * stary zapis zdarzenia). Wynik jest dobry tylko wtedy, gdy kontrola czyta PR z API
 * w chwili biegu: każdy przebieg widzi wtedy najnowszy opis i kończy tym samym wynikiem.
 */
describe('kontrole uruchamiane po edycji opisu czytają aktualny PR z API, nie zapis zdarzenia', () => {
  const poEdycji = workflowy.filter((w) => zdarzeniaPR(w.yml).includes('edited'));

  it('sprawdza wszystkie takie workflow', () => {
    expect(poEdycji.map((w) => w.plik).sort()).toEqual(
      ['filtr-straz.yml', 'integralnosc-testow.yml', 'skaner-strategii.yml', 'wpis-ksiegowej.yml', 'zadania-planista.yml'],
    );
  });

  it.each(poEdycji)('$plik: ze zdarzenia bierze najwyżej numer, głowę i etykiety, nigdy tytułu ani opisu', ({ yml }) => {
    expect(yml).not.toMatch(/github\.event\.pull_request\.(?:body|title)/);
    const skrypty = [...new Set([...yml.matchAll(/node (scripts\/\S+\.mjs)/g)].map((m) => m[1]))];
    expect(skrypty.length).toBeGreaterThan(0);
    for (const skrypt of skrypty) {
      const kod = readFileSync(join(process.cwd(), skrypt), 'utf8');
      expect(kod, skrypt).toMatch(/\/pulls\/\$\{numer\}/);
      const pola = [...kod.matchAll(/zdarzenie\??\.pull_request(?:\??\.(\w+))?/g)].map((m) => m[1] ?? 'całe zdarzenie');
      expect(pola.filter((pole) => !['number', 'head', 'labels'].includes(pole)), skrypt).toEqual([]);
    }
  });

  it.each([
    ['stary opis z zakazanym słowem, aktualny czysty: przechodzi', SLOWO_PROBNE, 'Czysty opis', 0],
    ['stary opis czysty, aktualny z zakazanym słowem: zatrzymany', 'Czysty opis', SLOWO_PROBNE, 1],
  ])('skaner strategii, ponowiony przebieg ze starym zapisem zdarzenia: %s', (_opis, wZdarzeniu, wApi, kod) => {
    const dir = mkdtempSync(join(tmpdir(), 'skaner-'));
    try {
      const pr = { number: 1197, title: 'Tytuł', head: { sha: 'a', ref: 'budowa/Z-1', repo: { full_name: 'FaktWay/FaktWay' } }, changed_files: 0, commits: 0 };
      writeFileSync(join(dir, 'zdarzenie.json'), JSON.stringify({ action: 'edited', repository: { full_name: 'FaktWay/FaktWay' }, pull_request: { ...pr, body: wZdarzeniu } }));
      const atrapa = `globalThis.fetch = async (url) => new Response(${JSON.stringify(JSON.stringify({ ...pr, body: wApi }))}.replace(/^.*$/s, (t) => (/\\/pulls\\/1197$/.test(new URL(url).pathname) ? t : '[]')));`;
      writeFileSync(join(dir, 'atrapa.mjs'), atrapa);
      const w = spawnSync(process.execPath, ['--import', join(dir, 'atrapa.mjs'), 'scripts/ci/skaner-strategii.mjs'], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, NODE_ENV: 'test', GITHUB_EVENT_PATH: join(dir, 'zdarzenie.json'), GITHUB_TOKEN: 't', STRATEGIA_WZORCE: '' },
      });
      expect(w.status, w.stdout + w.stderr).toBe(kod);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
