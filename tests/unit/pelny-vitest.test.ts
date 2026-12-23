// @vitest-environment node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * `scripts/dev/pelny-vitest.sh`: pełny vitest w trzech częściach naraz, w pasie `testy` kolejki.
 * Prawdziwy bash, git i kolejka; podstawiony tylko `pnpm`, który zapisuje wynik części tak jak vitest.
 */
const SKRYPT = resolve(__dirname, '../../scripts/dev/pelny-vitest.sh');

let dir = '';
let env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };

type Plik = { name: string; status: string; message?: string; assertionResults: { status: string; fullName: string }[] };
const plik = (nazwa: string, statusy: string[], message = ''): Plik => ({
  name: join(dir, 'tests', nazwa),
  status: statusy.includes('failed') || message ? 'failed' : 'passed',
  message,
  assertionResults: statusy.map((status, i) => ({ status, fullName: `${nazwa} przypadek ${i + 1}` })),
});
/** Wynik części: kod wyjścia i raport (null: część padła, zanim go zapisała). */
const czesc = (nr: number, kod: number, pliki: Plik[] | null) => {
  writeFileSync(join(dir, `kod-${nr}`), String(kod));
  if (pliki) writeFileSync(join(dir, `raport-${nr}`), JSON.stringify({ testResults: pliki }));
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'pelny-vitest-')));
  // Bez zmiennych gita i bez kolejki, w której biegnie sam test.
  env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && !k.startsWith('PO_KOLEI'))) as NodeJS.ProcessEnv;
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // Czeka, aż ruszą wszystkie trzy części: puszczone po kolei nigdy by się nie doczekały.
  writeFileSync(
    join(bin, 'pnpm'),
    `#!/bin/bash
echo "$*" >>"${dir}/wywolania"
for a in "$@"; do case "$a" in --shard=*) nr="\${a#--shard=}"; nr="\${nr%/3}" ;; --outputFile.json=*) wynik="\${a#*=}" ;; esac; done
: >"${dir}/ruszyla-$nr"
for _ in $(seq 1 100); do [ "$(ls "${dir}" | grep -c '^ruszyla-')" = 3 ] && break; sleep 0.1; done
[ "$(ls "${dir}" | grep -c '^ruszyla-')" = 3 ] || exit 99
echo "dziennik części $nr, pas $PO_KOLEI_PAS"
if [ -e "${dir}/trzymaj" ]; then sleep 30 & echo "$PPID $$ $!" >"${dir}/procesy-$nr"; wait; fi
[ ! -e "${dir}/raport-$nr" ] || cp "${dir}/raport-$nr" "$wynik"
exit "$(cat "${dir}/kod-$nr")"
`,
    { mode: 0o755 },
  );
  env.PATH = `${bin}${delimiter}${env.PATH}`;
  const r = spawnSync('git', ['init', '-q', dir], { env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  czesc(1, 0, [plik('a.test.ts', ['passed', 'passed']), plik('b.test.ts', ['passed'])]);
  czesc(2, 0, [plik('c.test.ts', ['passed', 'todo', 'pending'])]);
  czesc(3, 0, [plik('d.test.ts', ['passed', 'passed', 'passed'])]);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const uruchom = () =>
  new Promise<{ kod: number | null; out: string }>((gotowe) => {
    const p = spawn('bash', [SKRYPT], { cwd: dir, env });
    let out = '';
    p.stdout.on('data', (d) => (out += String(d)));
    p.stderr.on('data', (d) => (out += String(d)));
    p.on('close', (kod) => gotowe({ kod, out }));
  });
const zostalo = () => (existsSync(join(dir, '.tmp')) ? readdirSync(join(dir, '.tmp')) : []);

describe('pelny-vitest.sh', () => {
  it('trzy części naraz, każda raz, w pasie testy; suma plików i testów, kod 0 i nic po sobie nie zostawia', async () => {
    const w = await uruchom();
    expect(w.out).toContain('Pliki: 4, czerwone: 0');
    expect(w.out).toContain('Testy: 9, zielone: 7, czerwone: 0, pominięte: 2');
    expect(w.kod).toBe(0);
    const wywolania = readFileSync(join(dir, 'wywolania'), 'utf8').trim().split('\n').sort();
    expect(wywolania.map((x) => x.match(/^exec vitest run --shard=(\d\/\d) /)?.[1])).toEqual(['1/3', '2/3', '3/3']);
    expect(readFileSync(join(dir, '.git/ciezkie-testy-1.lock'), 'utf8')).toContain('pelny-vitest.sh');
    expect(zostalo()).toEqual([]);
  });

  it('czerwony test w jednej części: nazwa testu i pliku, kod 1, dziennik części zostaje', async () => {
    czesc(2, 1, [plik('c.test.ts', ['passed', 'failed'])]);
    const w = await uruchom();
    expect(w.kod).toBe(1);
    expect(w.out).toContain('Testy: 8, zielone: 7, czerwone: 1');
    expect(w.out).toContain('tests/c.test.ts: c.test.ts przypadek 2');
    const [folder] = zostalo();
    expect(w.out).toContain(`.tmp/${folder}/2.log`);
    expect(readFileSync(join(dir, '.tmp', folder, '2.log'), 'utf8')).toContain('dziennik części 2, pas testy');
  });

  it('plik, który się nie wczytał (zero testów): czerwony, z nazwą i powodem', async () => {
    czesc(1, 1, [plik('a.test.ts', [], 'Cannot find module x\nślad')]);
    const w = await uruchom();
    expect(w.kod).toBe(1);
    expect(w.out).toContain('Pliki: 3, czerwone: 1');
    expect(w.out).toContain('tests/a.test.ts: plik się nie wczytał: Cannot find module x');
  });

  it.each([
    ['kod 0 bez raportu', 0],
    ['zabita (137)', 137],
  ])('część się nie uruchomiła (%s): kod 1 i mówi która', async (_opis, kod) => {
    rmSync(join(dir, 'raport-3'));
    czesc(3, kod, null);
    const w = await uruchom();
    expect(w.kod).toBe(1);
    expect(w.out).toContain('Część 3 nie dała wyniku');
    expect(w.out).toContain('Suma jest niepełna');
  });

  it('raport zielony, a część skończyła błędem (np. nieobsłużony wyjątek): kod 1', async () => {
    writeFileSync(join(dir, 'kod-1'), '1');
    const w = await uruchom();
    expect(w.kod).toBe(1);
    expect(w.out).toContain('Część 1 skończyła kodem 1');
  });

  it('trzy tysiące czerwonych testów przez potok: suma na końcu nie ginie', async () => {
    czesc(2, 1, [plik('c.test.ts', Array<string>(3000).fill('failed'))]);
    const w = await uruchom();
    expect(w.kod).toBe(1);
    expect(w.out.match(/ {2}tests\/c\.test\.ts: /g)).toHaveLength(3000);
    expect(w.out).toContain('czerwone: 3000');
  });

  it('sygnał na sam skrypt w kolejce zatrzymuje wszystkie części razem z potomkami', async () => {
    writeFileSync(join(dir, 'trzymaj'), '');
    const w = uruchom();
    const procesy = () => [1, 2, 3].map((nr) => join(dir, `procesy-${nr}`)).flatMap((p) => (existsSync(p) ? readFileSync(p, 'utf8').trim().split(' ').filter(Boolean).map(Number) : []));
    await vi.waitFor(() => expect(procesy()).toHaveLength(9), { timeout: 15_000 });
    const wszystkie = procesy();
    process.kill(wszystkie[0], 'SIGTERM');
    expect((await w).kod).toBe(143);
    const zywe = wszystkie.filter((pid) => spawnSync('ps', ['-o', 'pid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
    expect(zywe).toEqual([]);
  });

  it('nie działa poza repo', async () => {
    rmSync(join(dir, '.git'), { recursive: true });
    env.GIT_CEILING_DIRECTORIES = dir;
    expect((await uruchom()).kod).not.toBe(0);
    expect(existsSync(join(dir, 'wywolania'))).toBe(false);
  });
});
