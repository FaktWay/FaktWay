// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { summarizeChecks } from '../../ops/bramka/src/clients.mjs';

/**
 * Kolejka scalania sprawdza commit (`merge_group`) i dopiero ten sam SHA wypycha na `main`.
 * Do 24.12.2026 CI i filtr szły na nim drugi raz, a następne scalenie przerywało powtórkę:
 * na 30 pushów przerwanych było 27 przebiegów CI. `ci_stan` z nocnego wdrożenia liczy
 * „cancelled” jako czerwone, więc noc odmówiłaby wdrożenia dobrego wydania.
 *
 * Test liczy prawdziwe wyrażenia `if` i `concurrency` z plików, składa z nich listę kontroli
 * commitu i podaje ją prawdziwemu `ci_stan`.
 */
const KOLEJKA = 'github-merge-queue[bot]';
const SKRYPT = join(process.cwd(), 'scripts/ops/nocne-wdrozenie.sh');
const czytaj = (plik: string) => readFileSync(join(process.cwd(), '.github/workflows', plik), 'utf8').replace(/\r\n/g, '\n');

interface Github {
  event_name: string;
  actor: string;
  ref: string;
  sha: string;
  run_id: number;
  workflow: string;
  repository: string;
  event: { action?: string; pull_request?: { number: number; head: { repo: { full_name: string } } } };
}

function policz(wyrazenie: string, github: Github): unknown {
  const js = wyrazenie.replace(/\bgithub((?:\.\w+)+)/g, (_c, sciezka: string) => `github${sciezka.replaceAll('.', '?.')}`);
  const contains = (lista: unknown[], x: unknown) => lista.includes(x);
  return new Function('github', 'contains', 'fromJSON', 'always', `return (${js});`)(github, contains, JSON.parse, () => true);
}
const podstaw = (tekst: string, github: Github) => tekst.replace(/\$\{\{(.*?)\}\}/g, (_c, w: string) => String(policz(w, github) ?? ''));

const joby = (yml: string) =>
  yml.slice(yml.indexOf('\njobs:\n') + 7).split(/^ {2}(?=[\w-]+:$)/m).filter((blok) => /^[\w-]+:\n/.test(blok)).map((blok) => ({
    id: /^([\w-]+):/.exec(blok)![1],
    nazwa: /^ {4}name: (['"]?)(.+)\1$/m.exec(blok)?.[2] ?? /^([\w-]+):/.exec(blok)![1],
    warunek: /^ {4}if: (.+)$/m.exec(blok)?.[1].replace(/^\$\{\{(.*)\}\}$/, '$1') ?? 'true',
  }));

const zdarzenie = (event_name: string, actor: string, run_id = 1, sha = 'a'): Github => {
  const pr = event_name === 'pull_request';
  return {
    event_name, actor, run_id, sha, workflow: 'W', repository: 'FaktWay/FaktWay',
    ref: pr ? 'refs/pull/7/merge' : event_name === 'push' ? 'refs/heads/main' : `refs/heads/gh-readonly-queue/main/pr-7-${sha}`,
    event: pr ? { action: 'synchronize', pull_request: { number: 7, head: { repo: { full_name: 'FaktWay/FaktWay' } } } } : event_name === 'merge_group' ? { action: 'checks_requested' } : {},
  };
};
const ruszaja = (plik: string, github: Github) => joby(czytaj(plik)).filter((j) => policz(j.warunek, github)).map((j) => j.id);

function wspolbieznosc(plik: string, github: Github) {
  const yml = czytaj(plik);
  const pole = (nazwa: string) => podstaw(new RegExp(`^concurrency:\\n(?: {2}.*\\n)*? {2}${nazwa}: (.+)$`, 'm').exec(yml)![1], github);
  return { grupa: pole('group'), anuluj: pole('cancel-in-progress') === 'true' };
}

const WSZYSTKIE = ['ci.yml', 'filtr.yml', 'security.yml', 'mobile.yml'];
const TYLKO_PR = ['test-first', 'dependency-review', 'automat-po-ci'];

describe('push na main zrobiony przez kolejkę nie powtarza sprawdzenia tego samego SHA', () => {
  // `static` zapisuje na main pamięć tsc i ESLinta, z której czytają PR. „Piny akcji” nie są wymagane
  // do scalenia, a bramka Telegrama (`summarizeChecks`) bierze najnowszy wynik danej nazwy.
  it('ci.yml: zostają tylko `static` i `piny-akcji`', () => {
    expect(ruszaja('ci.yml', zdarzenie('push', KOLEJKA))).toEqual(['static', 'piny-akcji']);
  });

  it('bramka Telegrama nie gubi czerwonych „Piny akcji” z tego commitu', () => {
    const kontrole = kontroleCommitu().map((k, i) => ({ ...k, id: i + 1 }));
    const wymagane = ['Typecheck + Lint + Unit tests', 'Next build'];
    expect(summarizeChecks(kontrole, wymagane).ok).toBe(true);
    // Przypięte SHA nie zmienia się między kolejką a main, więc czerwone jest w obu przebiegach.
    for (const k of kontrole) if (k.name === 'Piny akcji' && k.conclusion !== 'skipped') k.conclusion = 'failure';
    expect(summarizeChecks(kontrole, wymagane)).toMatchObject({ ok: false, failed: ['Piny akcji'] });
  });

  it('filtr.yml: nie rusza nic', () => {
    expect(ruszaja('filtr.yml', zdarzenie('push', KOLEJKA))).toEqual([]);
  });

  it('mobile.yml: idzie w całości (pamięć pnpm dla mobile/), tylko po zmianie w mobile/', () => {
    expect(ruszaja('mobile.yml', zdarzenie('push', KOLEJKA))).toEqual(joby(czytaj('mobile.yml')).map((j) => j.id));
    expect(czytaj('mobile.yml')).toMatch(/^ {2}push:\n {4}branches: \[main\]\n {4}paths:\n {6}- 'mobile\/\*\*'$/m);
  });

  it('security.yml: idzie w całości, bo GitHub porównuje alerty CodeQL z wynikiem na main', () => {
    expect(ruszaja('security.yml', zdarzenie('push', KOLEJKA))).toEqual(joby(czytaj('security.yml')).map((j) => j.id));
  });

  it.each(['ezior8888-cpu', 'github-actions[bot]', 'renovate[bot]'])('push na main od %s uruchamia pełny zestaw', (autor) => {
    for (const plik of WSZYSTKIE) {
      const pelny = joby(czytaj(plik)).map((j) => j.id).filter((id) => !TYLKO_PR.includes(id));
      expect(pelny.length, plik).toBeGreaterThan(0);
      expect(ruszaja(plik, zdarzenie('push', autor)), plik).toEqual(pelny);
    }
  });

  it('PR i kolejka scalania dalej uruchamiają pełny zestaw, bez względu na autora', () => {
    for (const plik of WSZYSTKIE) {
      const wszystkie = joby(czytaj(plik)).map((j) => j.id);
      for (const autor of ['ezior8888-cpu', KOLEJKA]) {
        expect(ruszaja(plik, zdarzenie('pull_request', autor)), plik).toEqual(wszystkie);
        expect(ruszaja(plik, zdarzenie('merge_group', autor)), plik).toEqual(wszystkie.filter((id) => !TYLKO_PR.includes(id)));
      }
    }
  });
});

type Kontrola = { name: string; status: string; conclusion: string };

/** Kontrole commitu: komplet z kolejki i przebiegi po pushu, gdy zaraz po nim weszły dwa następne. */
function kontroleCommitu(): Kontrola[] {
  return WSZYSTKIE.flatMap((plik) => {
    const push = zdarzenie('push', KOLEJKA, 10, 'a');
    const swoja = wspolbieznosc(plik, push);
    const przerwany = [zdarzenie('push', KOLEJKA, 11, 'b'), zdarzenie('push', KOLEJKA, 12, 'c')]
      .map((g) => wspolbieznosc(plik, g))
      .some((g) => g.grupa === swoja.grupa);
    const lista = (github: Github, wynik: string) =>
      joby(czytaj(plik)).map((j) => ({ name: j.nazwa, status: 'completed', conclusion: policz(j.warunek, github) ? wynik : 'skipped' }));
    return [...lista(zdarzenie('merge_group', 'ezior8888-cpu', 9), 'success'), ...lista(push, przerwany ? 'cancelled' : 'success')];
  });
}

const maJq = spawnSync('jq', ['--version']).status === 0;
function ciStan(check_runs: Kontrola[]): string {
  const r = spawnSync('bash', ['-c', `curl() { printf '%s' "$LISTA"; }; source '${SKRYPT}'; ci_stan ${'a'.repeat(40)}`], {
    encoding: 'utf8',
    env: { ...process.env, NOCNE_BIBLIOTEKA: '1', LISTA: JSON.stringify({ check_runs }) },
  });
  return r.stdout.trim() || r.stderr;
}

describe.skipIf(!maJq && !process.env.CI)('ci_stan dla commitu z kolejki, po którym od razu weszły dwa następne', () => {
  it('komplet z kolejki daje „zielone”', () => {
    expect(ciStan(kontroleCommitu())).toBe('zielone');
  });

  it.each(['Next build', 'Typy, lint, testy tsx i node', 'Filtr: testy prawne', 'Secret scan'])('czerwona kontrola „%s” dalej daje „czerwone”', (nazwa) => {
    const lista = kontroleCommitu();
    lista.find((k) => k.name === nazwa)!.conclusion = 'failure';
    expect(ciStan(lista)).toBe(`czerwone:${nazwa}`);
  });

  it('czerwony `static` już po pushu na main też daje „czerwone”', () => {
    const lista = kontroleCommitu();
    lista.findLast((k) => k.name === 'Typy, lint, testy tsx i node')!.conclusion = 'failure';
    expect(ciStan(lista)).toBe('czerwone:Typy, lint, testy tsx i node');
  });

  it('bez kompletu z kolejki pominięte joby na main nie wystarczą', () => {
    const push = joby(czytaj('ci.yml')).map((j) => ({ name: j.nazwa, status: 'completed', conclusion: policz(j.warunek, zdarzenie('push', KOLEJKA)) ? 'success' : 'skipped' }));
    expect(ciStan(push)).toMatch(/^brak-wymaganych:/);
  });
});

it.each(WSZYSTKIE)('%s: kolejny push na main nie anuluje poprzedniego ani nie wchodzi na jego miejsce w kolejce', (plik) => {
  const [a, b, c] = [1, 2, 3].map((n) => wspolbieznosc(plik, zdarzenie('push', KOLEJKA, n, `s${n}`)));
  expect(new Set([a.grupa, b.grupa, c.grupa]).size).toBe(3);
  expect(a.anuluj || b.anuluj || c.anuluj).toBe(false);
});
