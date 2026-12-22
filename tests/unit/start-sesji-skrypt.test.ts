// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Prawdziwy bash i git: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * `scripts/start-sesji.sh` (etap 0, C3): plik `STOP` na `origin/main` zatrzymuje
 * nowe zadania, dopóki naprawa nie zdejmie go PR-em. Prawdziwy skrypt na
 * prawdziwym gicie: repozytorium `origin` (bare), kopia robocza sesji i druga
 * kopia, z której „ktoś inny” wypycha albo zdejmuje `STOP`.
 */

const SKRYPT = resolve(__dirname, '../../scripts/start-sesji.sh');
const WALIDATOR = resolve(__dirname, '../../scripts/ci/zadania.mjs');
const PLAN = 'docs/budowa/zadania.json';
const RUNBOOK = 'docs/runbooks/stop-srodowiska-prob.md';
const POWOD = 'Pełny zestaw w przeglądarce czerwony po wdrożeniu abc1234';

let dir = '';
let origin = '';
let sesja = '';
let inny = '';
let ghOtwarte = '';
let ghScalone = '';
let env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };

/** Bez zmiennych gita z otoczenia (hook przed pushem daje GIT_DIR prawdziwego repo) i bez konfiguracji komputera. */
function srodowisko(gitconfig: string): NodeJS.ProcessEnv {
  const wynik: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
  for (const [klucz, wartosc] of Object.entries(process.env)) {
    if (klucz.toUpperCase().startsWith('GIT_')) continue;
    wynik[klucz] = wartosc;
  }
  wynik.GIT_CONFIG_GLOBAL = gitconfig;
  wynik.GIT_CONFIG_NOSYSTEM = '1';
  return wynik;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    env,
    timeout: 30_000,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.error?.message ?? r.stderr}`);
  return r.stdout.trim();
}

function zapiszIWypchnij(kopia: string, pliki: Record<string, string | null>, opis: string): void {
  for (const [nazwa, tresc] of Object.entries(pliki)) {
    if (tresc === null) git(kopia, 'rm', '-q', nazwa);
    else {
      mkdirSync(dirname(join(kopia, nazwa)), { recursive: true });
      writeFileSync(join(kopia, nazwa), tresc);
    }
  }
  git(kopia, 'add', '-A');
  git(kopia, 'commit', '-q', '-m', opis);
  git(kopia, 'push', '-q', 'origin', 'HEAD:main');
}

function uruchom(args: string[] = [], dodatkowe: Record<string, string> = {}) {
  const r = spawnSync('bash', [join(sesja, 'scripts/start-sesji.sh'), ...args], {
    cwd: sesja,
    encoding: 'utf8',
    env: { ...env, ...dodatkowe },
    timeout: 60_000,
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

const stopZPowodem = (powod: string) => `${powod}\nPrzebieg: https://github.com/przyklad/repo/actions/runs/1\nData: 2026-12-20\n`;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'start-sesji-')));
  const gitconfig = join(dir, 'gitconfig');
  writeFileSync(gitconfig, '');
  env = srodowisko(gitconfig);
  // Atrapa gh (U13): listy PR z plików; domyślnie puste. Prawdziwy gh pytałby GitHuba.
  const bin = join(dir, 'gh-atrapa');
  mkdirSync(bin);
  ghOtwarte = join(dir, 'gh-otwarte.json');
  ghScalone = join(dir, 'gh-scalone.json');
  writeFileSync(ghOtwarte, '[]');
  writeFileSync(ghScalone, '[]');
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash\n[ -n "\${GH_ATRAPA_BLAD:-}" ] && { echo "gh: brak logowania" >&2; exit 4; }\ncase " $* " in *" --state open "*) cat "${ghOtwarte}" ;; *" --state merged "*) cat "${ghScalone}" ;; *) echo "atrapa: $*" >&2; exit 9 ;; esac\n`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  env.START_SESJI_GH = join(bin, 'gh');
  origin = join(dir, 'origin.git');
  sesja = join(dir, 'sesja');
  inny = join(dir, 'inny');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, inny);
  git(inny, 'checkout', '-q', '-b', 'main');
  zapiszIWypchnij(inny, { 'README.md': 'repo testowe\n' }, 'start');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Kopia robocza sesji z bieżącym skryptem (sklonowana w chwili wywołania). */
function sklonujSesje(galaz = 'main'): void {
  git(dir, 'clone', '-q', origin, sesja);
  if (galaz !== 'main') git(sesja, 'checkout', '-q', '-b', galaz);
  mkdirSync(join(sesja, 'scripts/ci'), { recursive: true });
  copyFileSync(SKRYPT, join(sesja, 'scripts/start-sesji.sh'));
  copyFileSync(WALIDATOR, join(sesja, 'scripts/ci/zadania.mjs'));
}

describe('start-sesji.sh: plik STOP na origin/main', () => {
  it('bez STOP: kod 0, można brać nowe zadanie', () => {
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('nie ma pliku STOP');
  });

  it('STOP wypchnięty po starcie kopii: skrypt pobiera origin i kończy kodem 3 z powodem', () => {
    sklonujSesje();
    zapiszIWypchnij(inny, { STOP: stopZPowodem(POWOD) }, 'środowisko prób czerwone');
    const r = uruchom();
    expect(r.status, r.out).toBe(3);
    expect(r.out).toContain(`Nocny pełny zestaw E2E jest czerwony (plik STOP): ${POWOD}`);
    expect(r.out).not.toMatch(/środowisk\w* prób/i);
    expect(r.out).toContain('Nowe zadania stoją');
    expect(r.out).toContain('https://github.com/przyklad/repo/actions/runs/1');
    expect(r.out).toContain('--naprawa');
    expect(r.out).toContain(RUNBOOK);
  });

  it('STOP bez treści: nadal kod 3, z informacją, że powodu nie podano', () => {
    zapiszIWypchnij(inny, { STOP: '' }, 'pusty STOP');
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(3);
    expect(r.out).toContain('powód nie podany');
  });

  it('STOP zdjęty na origin/main: nieaktualna kopia nie zatrzymuje (liczy się świeży origin/main)', () => {
    zapiszIWypchnij(inny, { STOP: stopZPowodem(POWOD) }, 'czerwone');
    sklonujSesje();
    zapiszIWypchnij(inny, { STOP: null }, 'naprawa: zestaw zielony');
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
  });

  it('--naprawa przy STOP: kod 0 i instrukcja zdjęcia STOP', () => {
    zapiszIWypchnij(inny, { STOP: stopZPowodem(POWOD) }, 'czerwone');
    sklonujSesje();
    const r = uruchom(['--naprawa']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(POWOD);
    expect(r.out).toContain('Sesja naprawy');
    expect(r.out).toMatch(/usuwa plik STOP/);
  });

  it('gałąź naprawa/* przy STOP: kod 0 bez flagi', () => {
    zapiszIWypchnij(inny, { STOP: stopZPowodem(POWOD) }, 'czerwone');
    sklonujSesje('naprawa/zestaw-czerwony');
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Sesja naprawy');
  });

  it('gałąź o podobnej nazwie (naprawa-x) nie jest sesją naprawy', () => {
    zapiszIWypchnij(inny, { STOP: stopZPowodem(POWOD) }, 'czerwone');
    sklonujSesje('naprawa-x');
    expect(uruchom().status).toBe(3);
  });

  it('nieudane pobranie origin: kod 2 z komunikatem, nawet gdy stara kopia nie widzi STOP', () => {
    sklonujSesje();
    git(sesja, 'remote', 'set-url', 'origin', join(dir, 'nie-ma-takiego.git'));
    const r = uruchom();
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('Nie udało się pobrać origin/main');
    expect(r.out).toContain('nie-ma-takiego.git'); // komunikat gita, nie tylko nasz
    expect(r.out).toContain(RUNBOOK);
  });

  it('nieudane pobranie przy --naprawa: też kod 2 (bez świeżego main nie wiadomo, co naprawiać)', () => {
    sklonujSesje();
    git(sesja, 'remote', 'set-url', 'origin', join(dir, 'nie-ma-takiego.git'));
    expect(uruchom(['--naprawa']).status).toBe(2);
  });

  it('znacznik albo gałąź lokalna o nazwie origin/main nie przesłania prawdziwego origin/main', () => {
    sklonujSesje();
    git(sesja, 'tag', 'origin/main');
    git(sesja, 'branch', 'origin/main');
    zapiszIWypchnij(inny, { STOP: stopZPowodem(POWOD) }, 'czerwone');
    const r = uruchom();
    expect(r.status, r.out).toBe(3);
    expect(r.out).toContain(POWOD);
  });

  it('błąd odczytu drzewa origin/main to nie „brak STOP”: kod 2', () => {
    sklonujSesje();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const prawdziwy = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8', env }).stdout.trim();
    // Atrapa gita: każde polecenie idzie do prawdziwego, tylko odczyt drzewa (ls-tree, cat-file) pada.
    writeFileSync(
      join(bin, 'git'),
      `#!/usr/bin/env bash\nfor a in "$@"; do case "$a" in ls-tree|cat-file) echo "fatal: zepsute repo" >&2; exit 128 ;; esac; done\nexec "${prawdziwy}" "$@"\n`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    const r = uruchom([], { PATH: `${bin}${delimiter}${env.PATH ?? ''}` });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('zepsute repo');
  });

  it('treść STOP bez znaków sterujących i z przyciętymi liniami', () => {
    const dluga = 'x'.repeat(1000);
    zapiszIWypchnij(inny, { STOP: `\u001b[2J\u001b]0;tytul\u0007Powód z ESC\n${dluga}\n` }, 'czerwone');
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(3);
    expect(r.out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
    expect(r.out).toContain('Powód z ESC');
    expect(r.out).not.toContain('x'.repeat(301));
  });

  it('nieznany argument: kod 2 i sposób użycia', () => {
    sklonujSesje();
    const r = uruchom(['--cos']);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('Użycie');
  });
});

const zadanie = (id: string, status: string, zalezy_od: string[] = [], tytul = `Zadanie ${id}`) => ({
  id,
  tytul,
  status,
  zalezy_od,
  opis: `Opis ${id}`,
  kryteria: [`Kryterium ${id}`],
});
const planZ = (...zadania: unknown[]) => `${JSON.stringify({ wersja: 1, zadania }, null, 2)}\n`;

describe('start-sesji.sh: następne zadanie z origin/main:docs/budowa/zadania.json (D2)', () => {
  it('bez pliku planu: kod 0 i prośba do planisty', () => {
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Brak zadań w planie: poproś planistę (gałąź planista/*)');
  });

  it('pusta lista zadań: kod 0 i prośba do planisty', () => {
    zapiszIWypchnij(inny, { [PLAN]: planZ() }, 'pusty plan');
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Brak zadań w planie: poproś planistę (gałąź planista/*)');
  });

  it('plan wypchnięty po starcie kopii: pokazuje pierwsze zadanie z zależnościami zrobionymi', () => {
    sklonujSesje();
    zapiszIWypchnij(
      inny,
      { [PLAN]: planZ(zadanie('Z-001', 'zrobione'), zadanie('Z-002', 'do-zrobienia', ['Z-003']), zadanie('Z-003', 'do-zrobienia', ['Z-001'], 'Trzecie')) },
      'plan',
    );
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Następne zadanie');
    expect(r.out).toContain('Z-003: Trzecie');
    expect(r.out).toContain('Kryterium Z-003');
    expect(r.out).not.toContain('Z-002:');
    expect(r.out).toContain('Postępu jeszcze nie ma');
    expect(r.out).not.toContain('jest już');
  });

  it('postęp zadania już jest na origin/main: mówi o tym', () => {
    zapiszIWypchnij(inny, { [PLAN]: planZ(zadanie('Z-001', 'do-zrobienia')), 'docs/budowa/postep/Z-001.md': '# Z-001\n' }, 'postęp');
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('jest już docs/budowa/postep/Z-001.md');
  });

  it('ostrzeżenie node na stderr nie psuje wyniku walidatora', () => {
    zapiszIWypchnij(inny, { [PLAN]: planZ(zadanie('Z-001', 'do-zrobienia')) }, 'plan');
    sklonujSesje();
    const ostrzezenie = join(dir, 'ostrzezenie.cjs');
    writeFileSync(ostrzezenie, "process.stderr.write('Uwaga: ostrzeżenie node\\n');\n");
    const r = uruchom([], { NODE_OPTIONS: `--require ${ostrzezenie}` });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Z-001: Zadanie Z-001');
  });

  it('wszystko zrobione albo wstrzymane: kod 0, brak zadania do wzięcia', () => {
    zapiszIWypchnij(inny, { [PLAN]: planZ(zadanie('Z-001', 'zrobione'), zadanie('Z-002', 'wstrzymane')) }, 'plan');
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('nie ma zadania do wzięcia');
  });

  it('niepoprawny plan: kod 2 z powodem z walidatora i runbookiem', () => {
    zapiszIWypchnij(inny, { [PLAN]: planZ(zadanie('Z-001', 'w-toku', ['Z-404'])) }, 'zły plan');
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('Z-404');
    expect(r.out).toContain(RUNBOOK);
  });

  it('plan, który nie jest JSON-em: kod 2', () => {
    zapiszIWypchnij(inny, { [PLAN]: '{ nie json' }, 'zły plan');
    sklonujSesje();
    expect(uruchom().status).toBe(2);
  });

  it('tytuł zadania bez znaków sterujących', () => {
    zapiszIWypchnij(inny, { [PLAN]: planZ(zadanie('Z-001', 'do-zrobienia', [], '\u001b[2JTytuł z ESC')) }, 'plan');
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Tytuł z ESC');
    expect(r.out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
  });

  it('sesja naprawy i STOP: planu nie pokazuje', () => {
    zapiszIWypchnij(inny, { [PLAN]: planZ(zadanie('Z-001', 'do-zrobienia')) }, 'plan');
    sklonujSesje();
    expect(uruchom(['--naprawa']).out).not.toContain('Z-001');
    zapiszIWypchnij(inny, { STOP: stopZPowodem(POWOD) }, 'czerwone');
    const r = uruchom();
    expect(r.status).toBe(3);
    expect(r.out).not.toContain('Z-001');
  });
});

describe('start-sesji.sh: zadanie z otwartym PR nie jest brane drugi raz (U13)', () => {
  const trzy = () => planZ(zadanie('Z-001', 'do-zrobienia', [], 'Zaślepki'), zadanie('Z-002', 'do-zrobienia', [], 'Koszt'), zadanie('Z-003', 'do-zrobienia', [], 'Trzecie'));
  const pr = (number: number, headRefName: string, wynik = 'SUCCESS', mergeable = 'MERGEABLE') => ({
    number,
    headRefName,
    isDraft: false,
    mergeable,
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'Testy', workflowName: 'CI', status: 'COMPLETED', conclusion: wynik, startedAt: '2026-12-21T01:00:00Z' }],
  });

  it('po PR zadania (jak #1151 dla Z-001) następna sesja bierze następne wolne zadanie', () => {
    zapiszIWypchnij(inny, { [PLAN]: trzy() }, 'plan');
    writeFileSync(ghOtwarte, JSON.stringify([pr(1151, 'budowa/Z-001-zaslepki-uslug')]));
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Z-002: Koszt');
    expect(r.out).not.toContain('Z-001: Zaślepki');
    expect(r.out).toMatch(/Z-001.*#1151/);
  });

  it('scalony PR, a planista jeszcze nie ustawił zrobione: też następne zadanie', () => {
    zapiszIWypchnij(inny, { [PLAN]: trzy() }, 'plan');
    writeFileSync(ghScalone, JSON.stringify([{ number: 1151, headRefName: 'budowa/Z-001-zaslepki-uslug' }]));
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Z-002: Koszt');
  });

  it('zależność scalona, a planista jeszcze nie ustawił zrobione: odblokowuje, gdy jej postęp jest na origin/main', () => {
    const lancuch = planZ(zadanie('Z-002', 'do-zrobienia', [], 'Koszt'), zadanie('Z-006', 'do-zrobienia', ['Z-002'], 'Silnik'));
    zapiszIWypchnij(inny, { [PLAN]: lancuch }, 'plan');
    writeFileSync(ghScalone, JSON.stringify([{ number: 1167, headRefName: 'budowa/Z-002-koszt' }]));
    sklonujSesje();
    const przed = uruchom();
    expect(przed.status, przed.out).toBe(0);
    expect(przed.out).toContain('W planie nie ma zadania do wzięcia');
    zapiszIWypchnij(inny, { 'docs/budowa/postep/Z-002.md': '# Z-002\n' }, 'postęp');
    const po = uruchom();
    expect(po.status, po.out).toBe(0);
    expect(po.out).toContain('Z-006: Silnik');
    expect(po.out).toMatch(/Z-002 \(#1167\).*docs\/budowa\/postep\/Z-002\.md/);
  });

  it('czerwony PR: pokazany osobno i przed następnym zadaniem', () => {
    zapiszIWypchnij(inny, { [PLAN]: trzy() }, 'plan');
    writeFileSync(ghOtwarte, JSON.stringify([pr(1151, 'budowa/Z-001-zaslepki-uslug'), pr(1160, 'budowa/Z-002-koszt', 'FAILURE')]));
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    const naprawa = r.out.indexOf('Najpierw napraw');
    expect(naprawa, r.out).toBeGreaterThanOrEqual(0);
    expect(r.out).toContain('Z-002 (PR #1160): Testy');
    expect(naprawa).toBeLessThan(r.out.indexOf('Z-003: Trzecie'));
  });

  it('wypchnięta gałąź budowa/<id>-* bez PR: to samo zadanie, z poleceniem przejścia na gałąź', () => {
    zapiszIWypchnij(inny, { [PLAN]: trzy() }, 'plan');
    git(inny, 'push', '-q', 'origin', 'HEAD:refs/heads/budowa/Z-001-zaslepki-uslug');
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Z-001: Zaślepki');
    expect(r.out).toContain('git switch budowa/Z-001-zaslepki-uslug');
  });

  it('scalenie zadania w historii origin/main liczy się, choć gh go nie zwrócił', () => {
    zapiszIWypchnij(inny, { [PLAN]: trzy() }, 'plan');
    git(inny, 'commit', '-q', '--allow-empty', '-m', 'Merge pull request #900 from FaktWay/budowa/Z-001-dawno');
    git(inny, 'push', '-q', 'origin', 'HEAD:main');
    sklonujSesje();
    const r = uruchom();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Z-002: Koszt');
    expect(r.out).toMatch(/Z-001 \(#900, scalony/);
  });

  it('gh nie działa: kod 2 (bez listy PR nie wiadomo, czy zadanie nie jest już w toku)', () => {
    zapiszIWypchnij(inny, { [PLAN]: trzy() }, 'plan');
    sklonujSesje();
    const r = uruchom([], { GH_ATRAPA_BLAD: '1' });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('brak logowania');
    expect(r.out).not.toContain('Z-001: Zaślepki');
  });
});
