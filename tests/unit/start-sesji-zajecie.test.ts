// @vitest-environment node
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Prawdziwy bash i git: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Zajmowanie zadania (`bash scripts/start-sesji.sh --zajmij`): dwóch budowniczych
 * otwartych w tej samej chwili nie może dostać tego samego zadania. Prawdziwy skrypt
 * na prawdziwym gicie: `origin` (bare), jeden klon i jego worktree, jak na Macu właściciela.
 */

const SKRYPT = resolve(__dirname, '../../scripts/start-sesji.sh');
const WALIDATOR = resolve(__dirname, '../../scripts/ci/zadania.mjs');
const MINUTA = 60;

let dir = '';
let origin = '';
let klon = '';
let ghOtwarte = '';
let ghScalone = '';
let env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };

function git(cwd: string, args: string[], dodatkowe: Record<string, string> = {}): string {
  const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...env, ...dodatkowe },
    timeout: 30_000,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.error?.message ?? r.stderr}`);
  return r.stdout.trim();
}

const zadanie = (id: string, zalezy_od: string[] = []) => ({ id, tytul: `Zadanie ${id}`, status: 'do-zrobienia', zalezy_od, opis: '', kryteria: [] });
const pr = (number: number, headRefName: string, kontrola: Record<string, string>) => ({
  number,
  headRefName,
  mergeable: 'MERGEABLE',
  statusCheckRollup: [{ __typename: 'CheckRun', name: 'Testy', workflowName: 'CI', startedAt: '2026-12-22T10:00:00Z', ...kontrola }],
});
const ZIELONA = { status: 'COMPLETED', conclusion: 'SUCCESS' };
const CZERWONA = { status: 'COMPLETED', conclusion: 'FAILURE' };
const W_TOKU = { status: 'IN_PROGRESS', conclusion: '' };

/** Kopia robocza sesji: osobny worktree tego samego klonu, z bieżącym skryptem. */
function sesja(nazwa: string): string {
  const katalog = join(dir, nazwa);
  git(klon, ['worktree', 'add', '-q', '--detach', katalog, 'origin/main']);
  mkdirSync(join(katalog, 'scripts/ci'), { recursive: true });
  copyFileSync(SKRYPT, join(katalog, 'scripts/start-sesji.sh'));
  copyFileSync(WALIDATOR, join(katalog, 'scripts/ci/zadania.mjs'));
  return katalog;
}

interface Wynik { status: number | null; out: string; zajete: string | null }
const wynik = (status: number | null, out: string): Wynik => ({ status, out, zajete: /Zajęte dla tej sesji: (Z-\d+)/.exec(out)?.[1] ?? null });

function start(katalog: string, args: string[] = ['--zajmij'], dodatkowe: Record<string, string> = {}): Wynik {
  const r = spawnSync('bash', [join(katalog, 'scripts/start-sesji.sh'), ...args], { cwd: katalog, encoding: 'utf8', env: { ...env, ...dodatkowe }, timeout: 60_000 });
  return wynik(r.status, `${r.stdout ?? ''}${r.stderr ?? ''}`);
}

function startWTle(katalog: string, dodatkowe: Record<string, string> = {}): Promise<Wynik> {
  return new Promise((gotowe) => {
    const p = spawn('bash', [join(katalog, 'scripts/start-sesji.sh'), '--zajmij'], { cwd: katalog, env: { ...env, ...dodatkowe } });
    let out = '';
    p.stdout.on('data', (d) => (out += String(d)));
    p.stderr.on('data', (d) => (out += String(d)));
    p.on('close', (kod) => gotowe(wynik(kod, out)));
  });
}

/** Git, który zatrzymuje pierwsze wypchnięcie zajęcia, dopóki `ile` sesji nie dojdzie do tego miejsca. */
function bramkaNaZajeciu(ile: number): Record<string, string> {
  const bin = join(dir, 'bin-bramka');
  const przyszli = join(dir, 'przyszli');
  mkdirSync(bin);
  mkdirSync(przyszli);
  const prawdziwy = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8', env }).stdout.trim();
  writeFileSync(
    join(bin, 'git'),
    `#!/usr/bin/env bash
case " $* " in *" push "*refs/zajete/*)
  touch "${przyszli}/$$"
  for _ in $(seq 1 200); do [ "$(ls "${przyszli}" | wc -l)" -ge ${ile} ] && break; sleep 0.05; done ;;
esac
exec "${prawdziwy}" "$@"
`,
  );
  chmodSync(join(bin, 'git'), 0o755);
  return { PATH: `${bin}${delimiter}${env.PATH ?? ''}` };
}

/** Cofa zegar: przepisuje zajęcie na origin na takie samo, ale sprzed `minut`. */
function postarz(id: string, minut: number): void {
  const ref = `refs/zajete/${id}`;
  const opis = git(origin, ['log', '-1', '--format=%B', ref]);
  const czas = `${Math.floor(Date.now() / 1000) - minut * MINUTA} +0000`;
  const daty = { GIT_COMMITTER_DATE: czas, GIT_AUTHOR_DATE: czas };
  const commit = git(origin, ['commit-tree', `${ref}^{tree}`, '-m', opis], daty);
  git(origin, ['update-ref', ref, commit]);
}

/** Gałąź zadania z własnym commitem sprzed `minut`, wypchnięta bez PR. */
function wypchnijGalaz(galaz: string, minut: number): void {
  const czas = `${Math.floor(Date.now() / 1000) - minut * MINUTA} +0000`;
  const commit = git(klon, ['commit-tree', 'origin/main^{tree}', '-p', 'origin/main', '-m', 'praca'], { GIT_COMMITTER_DATE: czas, GIT_AUTHOR_DATE: czas });
  git(klon, ['push', '-q', 'origin', `${commit}:refs/heads/${galaz}`]);
}

const zajeciaNaOrigin = () => git(origin, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/zajete']).split('\n').filter(Boolean);

function plan(...zadania: unknown[]): void {
  const plik = join(klon, 'docs/budowa/zadania.json');
  mkdirSync(dirname(plik), { recursive: true });
  writeFileSync(plik, JSON.stringify({ wersja: 1, zadania }));
  git(klon, ['add', '-A']);
  git(klon, ['commit', '-q', '-m', 'plan']);
  git(klon, ['push', '-q', 'origin', 'HEAD:main']);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'start-sesji-zajecie-')));
  const gitconfig = join(dir, 'gitconfig');
  writeFileSync(gitconfig, '');
  // Bez zmiennych gita z otoczenia: hook przed pushem daje GIT_DIR prawdziwego repo.
  env = { NODE_ENV: 'test' };
  for (const [klucz, wartosc] of Object.entries(process.env)) if (!klucz.toUpperCase().startsWith('GIT_')) env[klucz] = wartosc;
  env.GIT_CONFIG_GLOBAL = gitconfig;
  env.GIT_CONFIG_NOSYSTEM = '1';
  ghOtwarte = join(dir, 'gh-otwarte.json');
  ghScalone = join(dir, 'gh-scalone.json');
  writeFileSync(ghOtwarte, '[]');
  writeFileSync(ghScalone, '[]');
  const gh = join(dir, 'gh');
  writeFileSync(gh, `#!/usr/bin/env bash\ncase " $* " in *" --state open "*) cat "${ghOtwarte}" ;; *) cat "${ghScalone}" ;; esac\n`);
  chmodSync(gh, 0o755);
  env.START_SESJI_GH = gh;
  origin = join(dir, 'origin.git');
  klon = join(dir, 'klon');
  git(dir, ['init', '-q', '--bare', '-b', 'main', origin]);
  git(dir, ['clone', '-q', origin, klon]);
  git(klon, ['checkout', '-q', '-b', 'main']);
  plan(zadanie('Z-001'), zadanie('Z-002'), zadanie('Z-003'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('dwa starty naraz', () => {
  it('oba dochodzą do zajęcia w tej samej chwili: jedno zadanie dostaje jedna sesja, druga następne', async () => {
    const bramka = bramkaNaZajeciu(2);
    const [a, b] = await Promise.all([startWTle(sesja('a'), bramka), startWTle(sesja('b'), bramka)]);
    expect([a.status, b.status], a.out + b.out).toEqual([0, 0]);
    expect([a.zajete, b.zajete].sort(), a.out + b.out).toEqual(['Z-001', 'Z-002']);
    // Każda sesja widzi pod „Następne zadanie” to, co zajęła.
    for (const w of [a, b]) expect(w.out).toContain(`${w.zajete}: Zadanie ${w.zajete}`);
    expect(zajeciaNaOrigin()).toEqual(['Z-001', 'Z-002']);
  });

  it('cztery starty, trzy zadania: każde raz, czwarta sesja dostaje „nie ma zadania do wzięcia”', async () => {
    const wyniki = await Promise.all(['a', 'b', 'c', 'd'].map(sesja).map((s) => startWTle(s)));
    expect(wyniki.map((w) => w.status), wyniki.map((w) => w.out).join('\n')).toEqual([0, 0, 0, 0]);
    expect(wyniki.map((w) => w.zajete).filter(Boolean).sort()).toEqual(['Z-001', 'Z-002', 'Z-003']);
    const bez = wyniki.find((w) => !w.zajete);
    expect(bez?.out).toContain('nie ma zadania do wzięcia');
    expect(bez?.out).toMatch(/Zajęte przez inne sesje: Z-001 \(do \d\d:\d\d\)/);
  });

  it('dwie sesje przejmują naraz wygasłe zajęcie: udaje się jednej', async () => {
    start(sesja('padla'));
    postarz('Z-001', 120);
    const bramka = bramkaNaZajeciu(2);
    const [a, b] = await Promise.all([startWTle(sesja('a'), bramka), startWTle(sesja('b'), bramka)]);
    expect([a.zajete, b.zajete].sort(), a.out + b.out).toEqual(['Z-001', 'Z-002']);
  });

  it('czerwony PR do naprawy bierze jedna sesja, druga nowe zadanie', async () => {
    writeFileSync(ghOtwarte, JSON.stringify([pr(1160, 'budowa/Z-002-koszt', CZERWONA)]));
    const bramka = bramkaNaZajeciu(2);
    const [a, b] = await Promise.all([startWTle(sesja('a'), bramka), startWTle(sesja('b'), bramka)]);
    expect([a.zajete, b.zajete].sort(), a.out + b.out).toEqual(['Z-001', 'Z-002']);
    const naprawa = a.zajete === 'Z-002' ? a : b;
    expect(naprawa.out).toContain('Z-002 (PR #1160): Testy');
    expect(naprawa.out).toContain('git switch budowa/Z-002-koszt');
    expect(naprawa.out).not.toContain('Następne zadanie');
  });
});

describe('ta sama sesja', () => {
  it('po ponownym starcie dostaje swoje zadanie, nie następne, a zajęcie się odnawia', () => {
    const a = sesja('a');
    expect(start(a).zajete).toBe('Z-001');
    postarz('Z-001', 60);
    expect(start(a).zajete).toBe('Z-001');
    expect(Number(git(origin, ['log', '-1', '--format=%ct', 'refs/zajete/Z-001']))).toBeGreaterThan(Date.now() / 1000 - 5 * MINUTA);
    expect(zajeciaNaOrigin()).toEqual(['Z-001']);
  });

  it('po przerwie dłuższej niż ważność nadal swoje, jeżeli nikt go nie przejął', () => {
    const a = sesja('a');
    start(a);
    postarz('Z-001', 300);
    expect(start(a).zajete).toBe('Z-001');
  });

  it('gdy zadanie przejęła inna sesja: dostaje inne', () => {
    const a = sesja('a');
    start(a);
    postarz('Z-001', 120);
    expect(start(sesja('b')).zajete).toBe('Z-001');
    expect(start(a).zajete).toBe('Z-002');
  });

  it('własna gałąź już wypchnięta: dalej to zadanie, z poleceniem przejścia na nią', () => {
    const a = sesja('a');
    start(a);
    wypchnijGalaz('budowa/Z-001-lista', 1);
    const w = start(a);
    expect(w.zajete).toBe('Z-001');
    expect(w.out).toContain('git switch budowa/Z-001-lista');
  });

  it('własny PR: kontrole w toku i czerwony trzymają sesję przy zadaniu, zielony puszcza dalej', () => {
    const a = sesja('a');
    start(a);
    writeFileSync(ghOtwarte, JSON.stringify([pr(1200, 'budowa/Z-001-lista', W_TOKU)]));
    const wToku = start(a);
    expect(wToku.zajete).toBe('Z-001');
    expect(wToku.out).toContain('#1200');
    expect(wToku.out).not.toContain('Następne zadanie');
    writeFileSync(ghOtwarte, JSON.stringify([pr(1200, 'budowa/Z-001-lista', CZERWONA)]));
    expect(start(a).zajete).toBe('Z-001');
    writeFileSync(ghOtwarte, JSON.stringify([pr(1200, 'budowa/Z-001-lista', ZIELONA)]));
    expect(start(a).zajete).toBe('Z-002');
  });

  it('PR w kolejce (otwarty, zielony, `scal`) zwalnia sesję: następne zadanie, ale nie to, które od niego zależy', () => {
    plan(zadanie('Z-001'), zadanie('Z-002', ['Z-001']), zadanie('Z-003'));
    const a = sesja('a');
    expect(start(a).zajete).toBe('Z-001');
    writeFileSync(ghOtwarte, JSON.stringify([{ ...pr(1200, 'budowa/Z-001-lista', ZIELONA), labels: [{ name: 'scal' }] }]));
    const w = start(a);
    expect(w.zajete, w.out).toBe('Z-003');
    expect(w.out).not.toContain('Z-002: Zadanie Z-002');
  });

  it('po scalonym PR kolejny start daje następne zadanie, nie to samo', () => {
    const a = sesja('a');
    start(a);
    writeFileSync(ghScalone, JSON.stringify([pr(1200, 'budowa/Z-001-lista', ZIELONA)]));
    expect(start(a).zajete).toBe('Z-002');
  });

  it('--pomin: odkłada zadanie i zajmuje następne; odłożone nie wraca przy kolejnym starcie', () => {
    const a = sesja('a');
    start(a);
    expect(start(a, ['--zajmij', '--pomin', 'Z-001']).zajete).toBe('Z-002');
    expect(start(a).zajete).toBe('Z-002');
    expect(start(a, ['--zajmij', '--pomin', 'x']).status).toBe(2);
  });
});

describe('uwagi drugiego czytelnika', () => {
  it('podgląd przy własnym PR nie mówi, że sesja trzyma następne zadanie', () => {
    const a = sesja('a');
    start(a);
    writeFileSync(ghOtwarte, JSON.stringify([pr(1200, 'budowa/Z-001-lista', W_TOKU)]));
    const podglad = start(a, []).out;
    expect(podglad).toContain('Z-002: Zadanie Z-002');
    expect(podglad).not.toContain('trzyma ta sesja');
    expect(podglad).toContain('To podgląd');
  });

  it('dwa PR czekające na zgodę: podpowiedź pamięta odłożone i doprowadza do nowego zadania', () => {
    writeFileSync(ghOtwarte, JSON.stringify([pr(1160, 'budowa/Z-001-a', CZERWONA), pr(1161, 'budowa/Z-002-b', CZERWONA)]));
    const a = sesja('a');
    let w = start(a);
    const kolejne = [w.zajete];
    for (let i = 0; i < 2; i++) {
      const args = /start-sesji\.sh (--zajmij( --pomin Z-\d+)+)/.exec(w.out)?.[1];
      expect(args, w.out).toBeDefined();
      w = start(a, args?.split(' '));
      kolejne.push(w.zajete);
    }
    expect(kolejne).toEqual(['Z-001', 'Z-002', 'Z-003']);
  });

  it('podgląd odróżnia wygasłe własne zajęcie od ważnego', () => {
    const a = sesja('a');
    start(a);
    postarz('Z-001', 200);
    const wygasle = start(a, []).out;
    expect(wygasle).toContain('Zajęcie Z-001 tej sesji wygasło');
    expect(wygasle).not.toContain('trzyma ta sesja');
    start(a);
    expect(start(a, []).out).toContain('Zadanie Z-001 trzyma ta sesja');
  });

  it('gałąź otwarta w worktree poprzedniej sesji: polecenie, które działa', () => {
    const padla = sesja('padla');
    wypchnijGalaz('budowa/Z-001-lista', 120);
    git(padla, ['fetch', '-q', 'origin', 'budowa/Z-001-lista:refs/heads/budowa/Z-001-lista']);
    git(padla, ['switch', '-q', 'budowa/Z-001-lista']);
    const b = sesja('b');
    const w = start(b);
    expect(w.zajete).toBe('Z-001');
    expect(w.out).not.toContain('git switch budowa/Z-001-lista');
    const polecenie = /git fetch origin budowa\/Z-001-lista && git switch --detach FETCH_HEAD/.exec(w.out)?.[0];
    expect(polecenie, w.out).toBeDefined();
    expect(spawnSync('bash', ['-c', polecenie ?? 'false'], { cwd: b, env }).status).toBe(0);
    expect(w.out).toContain('git push origin HEAD:refs/heads/budowa/Z-001-lista');
  });

  it('bez znacznika kopii (nie da się go zapisać) nic nie zajmuje: kod 2', () => {
    const a = sesja('a');
    mkdirSync(join(git(a, ['rev-parse', '--absolute-git-dir']), 'faktway-kopia'));
    expect(start(a).status).toBe(2);
    expect(zajeciaNaOrigin()).toEqual([]);
  });

  it('nowy commit na gałęzi odłożonego zadania nie zabiera sesji od bieżącego', () => {
    const a = sesja('a');
    start(a);
    start(a, ['--zajmij', '--pomin', 'Z-001']);
    postarz('Z-001', 40);
    postarz('Z-002', 20);
    wypchnijGalaz('budowa/Z-001-lista', 0);
    expect(start(a).zajete).toBe('Z-002');
  });

  it('--zajmij w sesji naprawy odmawia, a ref o złej nazwie nikogo nie zatrzymuje', () => {
    const a = sesja('a');
    expect(start(a, ['--naprawa', '--zajmij']).status).toBe(2);
    git(klon, ['push', '-q', 'origin', 'HEAD:refs/zajete/Z-1']);
    expect(start(a).zajete).toBe('Z-001');
  });
});

describe('sesja, która padła', () => {
  it('przed upływem ważności jej zadanie i gałąź są zajęte, po upływie gałąź wraca do kontynuacji', () => {
    start(sesja('padla'));
    wypchnijGalaz('budowa/Z-001-lista', 120);
    postarz('Z-001', 80);
    expect(start(sesja('b')).zajete).toBe('Z-002');
    postarz('Z-001', 100);
    const c = start(sesja('c'));
    expect(c.zajete).toBe('Z-001');
    expect(c.out).toContain('git switch budowa/Z-001-lista');
  });

  it('świeży commit na gałęzi zadania to znak życia: zajęcie sprzed 100 minut jeszcze trzyma', () => {
    start(sesja('dluga'));
    postarz('Z-001', 100);
    wypchnijGalaz('budowa/Z-001-lista', 20);
    expect(start(sesja('b')).zajete).toBe('Z-002');
  });
});

describe('kto zajmuje', () => {
  it('start bez --zajmij (hook, ustawiacz, planista) niczego nie zajmuje, ale widzi cudze zajęcia', () => {
    const podglad = start(sesja('ustawiacz'), []);
    expect(podglad.status, podglad.out).toBe(0);
    expect(podglad.out).toContain('Z-001: Zadanie Z-001');
    expect(podglad.out).toContain('--zajmij');
    expect(zajeciaNaOrigin()).toEqual([]);
    const b = sesja('b');
    start(b);
    expect(start(sesja('planista'), []).out).toContain('Z-002: Zadanie Z-002');
    const swoje = start(b, []).out;
    expect(swoje).toContain('Zadanie Z-001 trzyma ta sesja');
    expect(swoje).not.toContain('To podgląd');
  });

  it('origin odrzuca zajęcie z innego powodu niż wyścig: kod 2, bez zadania', () => {
    writeFileSync(join(origin, 'hooks/pre-receive'), '#!/bin/sh\necho "brak prawa zapisu" >&2\nexit 1\n');
    chmodSync(join(origin, 'hooks/pre-receive'), 0o755);
    const w = start(sesja('a'));
    expect(w.status, w.out).toBe(2);
    expect(w.out).toContain('brak prawa zapisu');
    expect(w.zajete).toBeNull();
  });
});
