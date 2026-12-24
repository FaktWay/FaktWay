// @vitest-environment node
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ETYKIETY_ZGODY, etykietaWazna } from '@/scripts/filtr/straz.mjs';

// Prawdziwy bash i git: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * `scripts/dev/po-kolei.sh`: ciężkie polecenia (build, lokalny E2E, lokalna baza) z wielu
 * worktree jednego repo idą na tym samym komputerze po kolei, a z `--pas` tylko w swoim pasie.
 * Prawdziwe repo i worktree.
 */
const SKRYPT = resolve(__dirname, '../../scripts/dev/po-kolei.sh');

let dir = '';
let env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
let dziennik = '';
let bin = '';
let wspolne = '';
const narzedzie = (nazwa: string, tresc: string, gdzie = bin) => writeFileSync(join(gdzie, nazwa), `#!/bin/sh\n${tresc}\n`, { mode: 0o755 });
const GB = 1024 * 1024;
const miejsce = (wolne: number, odzysk = 0, system = 'Darwin') =>
  Object.assign(env, { SYSTEM: system, WOLNE: String(Math.round(wolne * GB)), ODZYSK: String(Math.round(odzysk * GB)) });

// Podstawiony odczyt miejsca: wynik nie zależy od dysku tego komputera. ODZYSK dochodzi, gdy zniknie `.next/cache` kopii `a`.
// Raz na cały plik: macOS sprawdza każdy nowy plik wykonywalny przy pierwszym użyciu, czasem ponad 3 s.
beforeAll(() => {
  wspolne = realpathSync(mkdtempSync(join(tmpdir(), 'po-kolei-bin-')));
  narzedzie('uname', 'echo "$SYSTEM"', wspolne);
  narzedzie(
    'df',
    `[ "$WOLNE" = brak ] && { echo "df: awaria" >&2; exit 1; }
w=$WOLNE; [ -e "$CACHE_A" ] || w=$((w + ODZYSK))
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/disk3s5 239362496 1 $w 99% /System/Volumes/Data"`,
    wspolne,
  );
  for (const nazwa of ['uname', 'df']) spawnSync(join(wspolne, nazwa), { env: { ...process.env, SYSTEM: 'Darwin', WOLNE: '1', ODZYSK: '0', CACHE_A: '' } });
});
afterAll(() => rmSync(wspolne, { recursive: true, force: true }));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'po-kolei-')));
  dziennik = join(dir, 'dziennik');
  // Bez zmiennych gita (hook przed pushem daje GIT_DIR prawdziwego repo) i bez blokady, w której biegnie sam test.
  env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && !k.startsWith('PO_KOLEI'))) as NodeJS.ProcessEnv;
  env.DZIENNIK = dziennik;
  env.CACHE_A = join(dir, 'a/.next/cache');
  // Narzędzia podstawione tylko w jednym teście, przed wspólnymi.
  bin = join(dir, 'bin');
  mkdirSync(bin);
  env.PATH = `${bin}${delimiter}${wspolne}${delimiter}${env.PATH}`;
  miejsce(100);
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  git('init', '-q', 'a');
  git('-C', 'a', 'commit', '-q', '--allow-empty', '-m', 'start');
  git('-C', 'a', 'worktree', 'add', '-q', '--detach', join(dir, 'b'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const start = (kopia: string, ...polecenie: string[]) => spawn('bash', [SKRYPT, ...polecenie], { cwd: join(dir, kopia), env, detached: true });
const koniec = (p: ChildProcess) => {
  let out = '';
  p.stdout?.on('data', (d) => (out += String(d)));
  p.stderr?.on('data', (d) => (out += String(d)));
  return new Promise<{ kod: number | null; out: string }>((gotowe) => p.on('close', (kod) => gotowe({ kod, out })));
};
const wpisy = () => (existsSync(dziennik) ? readFileSync(dziennik, 'utf8').trim().split('\n') : []);
const praca = (nazwa: string, sekundy: number) => ['bash', '-c', `echo "${nazwa} start" >>"$DZIENNIK"; sleep ${sekundy}; echo "${nazwa} koniec" >>"$DZIENNIK"`];
async function czekaj(warunek: () => boolean) {
  // Tylko górna granica, na zajętą maszynę.
  for (let i = 0; i < 400 && !warunek(); i++) await new Promise((r) => setTimeout(r, 30));
  expect(warunek()).toBe(true);
}

/**
 * SIGKILL dla skryptu i całej jego grupy. Chwila przerwy, bo proces tworzony dokładnie w tym momencie
 * umyka sygnałowi: `sleep` polecenia żyłby dalej (bez blokady) i trzymał wyjście, na które czeka test.
 */
async function zabijGrupe(p: ChildProcess) {
  await new Promise((r) => setTimeout(r, 200));
  if (p.pid) process.kill(-p.pid, 'SIGKILL');
}

describe('po-kolei.sh', () => {
  it('drugi worktree czeka, aż pierwszy skończy, i mówi, na kogo czeka', async () => {
    const a = koniec(start('a', ...praca('a', 0.6)));
    await czekaj(() => wpisy().includes('a start'));
    const b = await koniec(start('b', ...praca('b', 0)));
    expect((await a).kod).toBe(0);
    expect(b.kod).toBe(0);
    expect(wpisy()).toEqual(['a start', 'a koniec', 'b start', 'b koniec']);
    expect(b.out).toContain('Czekam');
    expect(b.out).toContain(join(dir, 'a'));
  });

  it('właściciel blokady ginie: następny rusza bez sprzątania', async () => {
    const a = start('a', ...praca('a', 30));
    const poA = koniec(a);
    await czekaj(() => wpisy().includes('a start'));
    await zabijGrupe(a);
    await poA;
    expect((await koniec(start('b', ...praca('b', 0)))).kod).toBe(0);
    expect(wpisy()).toEqual(['a start', 'b start', 'b koniec']);
  });

  it('zatrzymanie samego skryptu (limit czasu) zatrzymuje też polecenie, a kolejka czeka, aż ono skończy', async () => {
    // Polecenie sprząta po sygnale 0,5 s, jak build zamykający swoje procesy.
    const a = start('a', 'bash', '-c', 'trap \'sleep 0.5; echo "a posprzątane" >>"$DZIENNIK"; exit 1\' TERM; echo "a start" >>"$DZIENNIK"; sleep 30 & wait');
    const poA = koniec(a);
    await czekaj(() => wpisy().includes('a start'));
    if (a.pid) process.kill(a.pid, 'SIGTERM');
    expect((await koniec(start('b', ...praca('b', 0)))).kod).toBe(0);
    expect((await poA).kod).not.toBe(0);
    expect(wpisy()).toEqual(['a start', 'a posprzątane', 'b start', 'b koniec']);
  });

  it.each([
    ['sam skrypt', 1],
    ['cała grupa procesów', -1],
  ])('sygnał na %s: kolejka czeka także na sprzątającego wnuka, gdy proces pośredni już zginął', async (_opis, znak) => {
    const wnuk = `bash -c 'trap "sleep 0.6; echo posprzątane >>\\"$DZIENNIK\\"; exit 1" TERM; echo "a start" >>"$DZIENNIK"; sleep 30 & wait'; true`;
    const a = start('a', 'bash', '-c', wnuk);
    const poA = koniec(a);
    await czekaj(() => wpisy().includes('a start'));
    // Skrypt odświeża listę potomków co sekundę.
    await new Promise((r) => setTimeout(r, 1300));
    if (a.pid) process.kill(znak * a.pid, 'SIGTERM');
    expect((await koniec(start('b', ...praca('b', 0)))).kod).toBe(0);
    expect((await poA).kod).not.toBe(0);
    expect(wpisy()).toEqual(['a start', 'posprzątane', 'b start', 'b koniec']);
  });

  it('czekający śpi: 3 sekundy w kolejce to mniej niż 0,5 s procesora, a po zwolnieniu blokady rusza w najwyżej 3 s', async () => {
    const a = koniec(start('a', ...praca('a', 3)));
    await czekaj(() => wpisy().includes('a start'));
    // `times` w powłoce nad skryptem: drugi wiersz to procesor skryptu i wszystkich jego potomków.
    env.LC_ALL = 'C';
    const nad = spawn('bash', ['-c', 'bash "$@"; kod=$?; times >"$DZIENNIK.czas"; exit $kod', 'nad', SKRYPT, ...praca('b', 0)], { cwd: join(dir, 'b'), env, detached: true });
    const b = koniec(nad);
    await a;
    const od = Date.now();
    await czekaj(() => wpisy().includes('b start'));
    expect(Date.now() - od).toBeLessThan(3000);
    expect((await b).out).toContain('Czekam');
    const potomkowie = readFileSync(`${dziennik}.czas`, 'utf8').trim().split('\n')[1];
    const czasy = [...potomkowie.matchAll(/(\d+)m([\d.]+)s/g)].map(([, min, sek]) => Number(min) * 60 + Number(sek));
    expect(czasy).toHaveLength(2);
    expect(czasy[0] + czasy[1]).toBeLessThan(0.5);
  });

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('zatrzymanie w kolejce (%s): skrypt kończy, polecenie nigdy nie rusza', async (sygnal) => {
    const a = koniec(start('a', ...praca('a', 1)));
    await czekaj(() => wpisy().includes('a start'));
    const b = start('b', ...praca('b', 0));
    const poB = koniec(b);
    await new Promise((r) => b.stderr?.once('data', r));
    if (b.pid) process.kill(b.pid, sygnal);
    expect((await poB).kod).not.toBe(0);
    await a;
    await new Promise((r) => setTimeout(r, 300));
    expect(wpisy()).toEqual(['a start', 'a koniec']);
  });

  it('narzędzie blokady odmawia z innego powodu niż „zajęte”: jawny błąd, polecenie nie rusza', async () => {
    narzedzie('lockf', 'echo "usage: lockf file command" >&2\nexit 64');
    const w = await koniec(start('a', ...praca('a', 0)));
    expect(w.kod).toBe(2);
    expect(w.out).toContain('usage: lockf');
    expect(wpisy()).toEqual([]);
  });

  it('narzędzie blokady psuje się dopiero w trakcie czekania: jawny błąd, polecenie nie rusza', async () => {
    // Pierwsza próba: zajęte. Każda następna: błąd.
    narzedzie('lockf', '[ -e "$DZIENNIK.proba" ] || { : >"$DZIENNIK.proba"; exit 75; }\necho "lockf: awaria" >&2\nexit 71');
    const w = await koniec(start('a', ...praca('a', 0)));
    expect(w.kod).toBe(2);
    expect(w.out).toContain('lockf: awaria');
    expect(wpisy()).toEqual([]);
  });

  it('oddaje kod i argumenty polecenia bez zmian', async () => {
    expect((await koniec(start('a', 'bash', '-c', 'exit 7'))).kod).toBe(7);
    expect((await koniec(start('a', 'printf', '[%s]', 'dwa słowa', '$HOME'))).out).toContain('[dwa słowa][$HOME]');
    expect((await koniec(start('a'))).kod).toBe(2);
  });

  it('kilka kroków w jednym zajęciu: po-kolei w środku po-kolei nie czeka samo na siebie', async () => {
    const w = await koniec(start('a', 'bash', '-c', `bash "${SKRYPT}" echo pierwszy && bash "${SKRYPT}" echo drugi`));
    expect(w).toMatchObject({ kod: 0 });
    expect(w.out).toMatch(/pierwszy\n[\s\S]*drugi/);
  });

  it('środowisko po skończonym zajęciu (usługa zostawiona w tle) nie omija kolejki', async () => {
    const skonczony = spawnSync('bash', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim();
    const a = koniec(start('a', ...praca('a', 0.5)));
    await czekaj(() => wpisy().includes('a start'));
    env.PO_KOLEI = skonczony;
    await koniec(start('b', ...praca('b', 0)));
    await a;
    expect(wpisy()).toEqual(['a start', 'a koniec', 'b start', 'b koniec']);
    // Stara postać flagi też nie otwiera drogi na skróty.
    env.PO_KOLEI = '1';
    const c = koniec(start('a', ...praca('c', 0.5)));
    await czekaj(() => wpisy().includes('c start'));
    await koniec(start('b', ...praca('d', 0)));
    await c;
    expect(wpisy().slice(4)).toEqual(['c start', 'c koniec', 'd start', 'd koniec']);
  });

  it('usługa zostawiona w tle (np. maszyna z bazą) nie trzyma blokady', async () => {
    expect((await koniec(start('a', 'bash', '-c', 'sleep 20 >/dev/null 2>&1 </dev/null & echo $! >"$DZIENNIK.pid"'))).kod).toBe(0);
    try {
      const od = Date.now();
      expect((await koniec(start('b', 'true'))).kod).toBe(0);
      expect(Date.now() - od).toBeLessThan(4000);
    } finally {
      process.kill(Number(readFileSync(`${dziennik}.pid`, 'utf8')));
    }
  });
});

describe('po-kolei.sh: pasy', () => {
  const pas = (nazwa: string, ...polecenie: string[]) => ['--pas', nazwa, ...polecenie];
  /** Polecenie, które pisze „start” i działa, dopóki test nie każe mu skończyć (albo nie zniknie jego katalog). */
  const trzymaj = (nazwa: string) => ['bash', '-c', `echo "${nazwa} start" >>"$DZIENNIK"; while [ -e "$DZIENNIK" ] && [ ! -e "$DZIENNIK.${nazwa}" ]; do sleep 0.05; done; echo "${nazwa} koniec" >>"$DZIENNIK"`];
  const zwolnij = (nazwa: string) => writeFileSync(`${dziennik}.${nazwa}`, '');
  const ruszyl = (nazwa: string) => czekaj(() => wpisy().includes(`${nazwa} start`));
  /** Startuje i czeka, aż skrypt powie, że stoi w kolejce; potem ma stać dłużej niż jedna próba (1 s). */
  async function staje(p: ChildProcess, nazwa: string) {
    const wynik = koniec(p);
    await new Promise((r) => p.stderr?.once('data', r));
    await new Promise((r) => setTimeout(r, 1300));
    expect(wpisy()).not.toContain(`${nazwa} start`);
    // W obiekcie: sama obietnica zwrócona z `async` kazałaby czekać na koniec procesu.
    return { wynik };
  }

  it('baza, build i testy idą naraz', async () => {
    const prace = ['baza', 'build', 'testy'].map((n, i) => koniec(start(i % 2 ? 'b' : 'a', ...pas(n, ...trzymaj(n)))));
    for (const n of ['baza', 'build', 'testy']) await ruszyl(n);
    expect(wpisy().filter((w) => w.endsWith('koniec'))).toEqual([]);
    for (const n of ['baza', 'build', 'testy']) zwolnij(n);
    for (const w of await Promise.all(prace)) expect(w).toEqual({ kod: 0, out: '' });
  });

  it.each(['baza', 'build'])('dwa razy pas %s: drugi czeka i mówi na kogo', async (nazwa) => {
    const a = koniec(start('a', ...pas(nazwa, ...trzymaj('a'))));
    await ruszyl('a');
    const { wynik: b } = await staje(start('b', ...pas(nazwa, ...praca('b', 0))), 'b');
    zwolnij('a');
    expect((await a).kod).toBe(0);
    const w = await b;
    expect(w.kod).toBe(0);
    expect(w.out).toContain(`pas ${nazwa}`);
    expect(w.out).toContain(join(dir, 'a'));
    expect(wpisy()).toEqual(['a start', 'a koniec', 'b start', 'b koniec']);
  });

  it.each(['t1', 't2'])('testy: dwa zestawy naraz, trzeci czeka i wchodzi po pierwszym zwolnionym miejscu (%s)', async (pierwszy) => {
    const prace = ['t1', 't2'].map((n) => koniec(start('a', ...pas('testy', ...trzymaj(n)))));
    await ruszyl('t1');
    await ruszyl('t2');
    const { wynik: c } = await staje(start('b', ...pas('testy', ...praca('t3', 0))), 't3');
    zwolnij(pierwszy);
    expect((await c).kod).toBe(0);
    expect(wpisy().slice(2)).toEqual([`${pierwszy} koniec`, 't3 start', 't3 koniec']);
    zwolnij('t1');
    zwolnij('t2');
    await Promise.all(prace);
  });

  it.each(['baza', 'build', 'testy'])('bez opcji czeka na pas %s', async (nazwa) => {
    const a = koniec(start('a', ...pas(nazwa, ...trzymaj('a'))));
    await ruszyl('a');
    const { wynik: b } = await staje(start('b', ...praca('b', 0)), 'b');
    zwolnij('a');
    await a;
    expect((await b).kod).toBe(0);
    expect(wpisy()).toEqual(['a start', 'a koniec', 'b start', 'b koniec']);
  });

  it('bez opcji czeka na oba miejsca pasa testy', async () => {
    const prace = ['t1', 't2'].map((n) => koniec(start('a', ...pas('testy', ...trzymaj(n)))));
    await ruszyl('t1');
    await ruszyl('t2');
    const { wynik: b } = await staje(start('b', ...praca('b', 0)), 'b');
    zwolnij('t1');
    await prace[0];
    await new Promise((r) => setTimeout(r, 1300));
    expect(wpisy()).not.toContain('b start');
    zwolnij('t2');
    expect((await b).kod).toBe(0);
  });

  it('obok wywołania bez opcji nie wchodzi żaden pas', async () => {
    const a = koniec(start('a', ...trzymaj('a')));
    await ruszyl('a');
    const czekajacy = await Promise.all(['baza', 'build', 'testy'].map((n) => staje(start('b', ...pas(n, ...praca(n, 0))), n)));
    zwolnij('a');
    await a;
    for (const { wynik } of czekajacy) expect((await wynik).kod).toBe(0);
    expect(wpisy().slice(0, 2)).toEqual(['a start', 'a koniec']);
  });

  it('wywołania bez opcji i z pasami naprzemiennie: nikt się nie zakleszcza', async () => {
    const prace = [[], ['baza'], [], ['build'], ['testy'], []].map((p, i) => koniec(start(i % 2 ? 'b' : 'a', ...(p[0] ? pas(p[0]) : []), ...praca(`p${i}`, 0.1))));
    for (const w of await Promise.all(prace)) expect(w.kod).toBe(0);
    expect(wpisy()).toHaveLength(12);
  });

  it.each([
    ['baza', 1],
    ['build', 1],
    ['testy', 2],
  ])('zabity skrypt zwalnia pas %s', async (nazwa, ile) => {
    for (let i = 0; i < ile; i++) {
      const a = start('a', ...pas(nazwa, ...praca(`a${i}`, 30)));
      const poA = koniec(a);
      await ruszyl(`a${i}`);
      await zabijGrupe(a);
      await poA;
    }
    expect((await koniec(start('b', ...pas(nazwa, ...praca('b', 0))))).out).toBe('');
    expect((await koniec(start('b', ...praca('c', 0)))).out).toBe('');
  });

  it('zatrzymany w kolejce bez opcji oddaje pasy, które już wziął', async () => {
    const a = koniec(start('a', ...pas('build', ...trzymaj('a'))));
    await ruszyl('a');
    const b = start('b', ...praca('b', 0));
    const { wynik: poB } = await staje(b, 'b');
    if (b.pid) process.kill(b.pid, 'SIGTERM');
    expect((await poB).kod).not.toBe(0);
    expect((await koniec(start('b', ...pas('baza', ...praca('c', 0))))).kod).toBe(0);
    zwolnij('a');
    await a;
    expect(wpisy()).not.toContain('b start');
  });

  it('w środku zajęcia: pas, który już mamy, nie czeka; innego nie bierze, tylko odmawia', async () => {
    const wSrodku = (zewn: string[], ...wewn: string[]) => koniec(start('a', ...zewn, 'bash', SKRYPT, ...wewn, ...praca('w', 0)));
    expect(await wSrodku([], '--pas', 'testy')).toEqual({ kod: 0, out: '' });
    expect(await wSrodku(['--pas', 'baza'], '--pas', 'baza')).toEqual({ kod: 0, out: '' });
    expect(wpisy()).toHaveLength(4);
    for (const wewn of [['--pas', 'baza'], []]) {
      const w = await wSrodku(['--pas', 'build'], ...wewn);
      expect(w.kod).toBe(2);
      expect(w.out).toContain('pas build');
    }
    expect(wpisy()).toHaveLength(4);
  });

  // 24.12.2026: `--help` szło jako polecenie, zbierało wszystkie pasy i wstrzymało kilkanaście sesji.
  describe('opis i złe użycie nie wchodzą do kolejki', () => {
    // Pas baza jest zajęty i trzymany do końca testu: wejście do kolejki dałoby „Czekam” i zablokowany proces.
    const przyZajetej = async (...argumenty: string[]) => {
      const a = koniec(start('a', ...pas('baza', ...trzymaj('a'))));
      await ruszyl('a');
      const b = start('b', ...argumenty);
      const poB = koniec(b);
      const w = await Promise.race([poB, new Promise<null>((ok) => setTimeout(ok, 8000, null))]);
      if (!w) b.kill('SIGTERM');
      zwolnij('a');
      await Promise.all([a, poB]);
      return w;
    };
    const opis = (out: string) => {
      expect(out).toContain('bash scripts/dev/po-kolei.sh --pas baza ');
      expect(out).toContain('bash scripts/dev/po-kolei.sh --pas build pnpm build');
      expect(out).toContain('bash scripts/dev/po-kolei.sh --pas testy git push');
      expect(out).not.toContain('Czekam');
    };

    it.each([[['--help']], [['-h']], [['--pas', 'testy', '--help']], [['--pas', 'baza', '-h']]])('%j: opis z przykładami i kod 0', async (argumenty) => {
      const w = await przyZajetej(...argumenty);
      expect(w?.kod).toBe(0);
      opis(w!.out);
    });

    it.each([
      [['--pomoc'], '--pomoc'],
      [['-x', 'echo', 'nie'], '-x'],
      [['--', 'echo', 'nie'], '--'],
      [['--pas=testy', 'echo', 'nie'], '--pas=testy'],
      [['--pas', 'testy', '--reporter', 'echo'], '--reporter'],
      [['--pas', 'testy', '--pas', 'baza', 'echo', 'nie'], '--pas'],
      [['--pas'], '--pas'],
      [['--pas', 'inny', 'echo', 'nie'], 'inny'],
      [['--pas', '--help'], '--help'],
    ])('%j: błąd z nazwą złej opcji, ten sam opis i kod 2', async (argumenty, zla) => {
      const w = await przyZajetej(...argumenty);
      expect(w?.kod).toBe(2);
      expect(w!.out.split('\n')[0]).toContain(zla);
      expect(w!.out).not.toMatch(/^nie$/m);
      opis(w!.out);
    });

    it('opcje samego polecenia przechodzą do niego bez zmian', async () => {
      const wypisz = ['bash', '-c', 'printf "%s|" "$@"', '_', '--help', '-h', '--pas', 'x', ''];
      for (const przed of [[], ['--pas', 'testy']]) expect(await koniec(start('a', ...przed, ...wypisz))).toEqual({ kod: 0, out: '--help|-h|--pas|x||' });
    });

    it('opis idzie na wyjście, błąd na wyjście błędów', () => {
      const w = (...a: string[]) => spawnSync('bash', [SKRYPT, ...a], { cwd: join(dir, 'a'), env, encoding: 'utf8' });
      expect(w('--help').stderr).toBe('');
      const zle = w('--pomoc');
      expect(zle.stdout).toBe('');
      expect(zle.stderr).toContain(w('--help').stdout);
    });
  });

  it('stara wersja skryptu (jedna blokada) i nowy pas baza czekają na siebie', async () => {
    const plik = join(dir, 'a/.git/ciezkie-polecenie.lock');
    const stara = 'exec 9>>"$1"; if command -v lockf >/dev/null; then lockf -s -t 5 9; else flock -w 5 9; fi || exit 9; shift; exec "$@"';
    const a = koniec(spawn('bash', ['-c', stara, 'stara', plik, ...trzymaj('a')], { cwd: join(dir, 'a'), env, detached: true }));
    await ruszyl('a');
    const { wynik: b } = await staje(start('b', ...pas('baza', ...praca('b', 0))), 'b');
    zwolnij('a');
    await a;
    expect((await b).kod).toBe(0);
  });

  it('sygnał między zajęciem pasa a startem polecenia: kod 143, bez błędu basha, polecenie nie rusza', async () => {
    // Odczyt miejsca na dysku jest pierwszym krokiem po zajęciu pasa: stamtąd idzie sygnał do skryptu.
    narzedzie('uname', 'kill -TERM "$(cat "$DZIENNIK.pid")"; echo Darwin');
    const p = spawn('bash', ['-c', 'echo $$ >"$DZIENNIK.pid"; exec bash "$@"', 'nad', SKRYPT, ...pas('build', ...praca('a', 0))], { cwd: join(dir, 'a'), env, detached: true });
    const w = await koniec(p);
    expect(w).toEqual({ kod: 143, out: '' });
    expect(wpisy()).toEqual([]);
  });

  it.each([[['--pas']], [['--pas', 'baza']], [['--pas', 'obiad', 'true']], [['--pas=baza', 'true']]])('złe użycie %j: kod 2 i podpowiedź', async (argumenty) => {
    const w = await koniec(start('a', ...argumenty));
    expect(w.kod).toBe(2);
    expect(w.out).toContain('--pas baza|build|testy');
  });

  it('mało miejsca: testy nie usuwają .next/cache, gdy trwa build, a bez buildu usuwają', async () => {
    const cache = join(dir, 'a/.next/cache');
    mkdirSync(cache, { recursive: true });
    miejsce(8, 10);
    const b = koniec(start('b', ...pas('build', ...trzymaj('b'))));
    await ruszyl('b');
    expect((await koniec(start('a', ...pas('testy', 'true')))).kod).toBe(0);
    expect(existsSync(cache)).toBe(true);
    zwolnij('b');
    await b;
    expect((await koniec(start('a', ...pas('testy', 'true')))).out).toContain('usunąłem');
    expect(existsSync(cache)).toBe(false);
  });
});

describe('po-kolei.sh pilnuje miejsca na dysku', () => {
  const cache = (kopia: string) => join(dir, kopia, '.next/cache');
  const zbudowana = (kopia: string, kB = 1) => {
    mkdirSync(cache(kopia), { recursive: true });
    writeFileSync(join(cache(kopia), 'paczka'), Buffer.alloc(kB * 1024, 1));
    writeFileSync(join(dir, kopia, '.next/BUILD_ID'), 'x');
  };

  it('dużo miejsca (12 GB): nic nie usuwa i nic o tym nie mówi', async () => {
    zbudowana('a');
    zbudowana('b');
    miejsce(12);
    const w = await koniec(start('a', ...praca('a', 0)));
    expect(w).toEqual({ kod: 0, out: '' });
    expect([existsSync(cache('a')), existsSync(cache('b'))]).toEqual([true, true]);
  });

  it('mało miejsca: usuwa .next/cache tylko własnej kopii, mówi o tym i rusza', async () => {
    zbudowana('a');
    zbudowana('b');
    const b = koniec(start('b', ...praca('b', 0.5)));
    await czekaj(() => wpisy().includes('b start'));
    // Z podkatalogu, z zajętą kolejką: sprząta dopiero po dostaniu kolei.
    miejsce(5, 5);
    mkdirSync(join(dir, 'a/lib'));
    const a = start('a/lib', 'bash', '-c', '[ -e ../.next/cache ] || echo "a po sprzątaniu" >>"$DZIENNIK"');
    const poA = koniec(a);
    await new Promise((r) => a.stderr?.once('data', r));
    expect(existsSync(cache('a'))).toBe(true);
    expect((await b).kod).toBe(0);
    const w = await poA;
    expect(w.kod).toBe(0);
    expect(w.out).toContain(`usunąłem ${cache('a')}`);
    expect(wpisy()).toContain('a po sprzątaniu');
    expect([existsSync(cache('a')), existsSync(join(dir, 'a/.next/BUILD_ID')), existsSync(cache('b'))]).toEqual([false, true, true]);
  });

  it('bardzo mało miejsca także po sprzątaniu: odmawia, mówi ile jest i co je zajmuje, oddaje kolejkę', async () => {
    zbudowana('a');
    zbudowana('b', 3000);
    miejsce(1.25, 4);
    const w = await koniec(start('a', ...praca('a', 0)));
    expect(w.kod).toBe(3);
    expect(w.out).toContain('5,2 GB');
    expect(w.out).toContain('6 GB');
    expect(w.out).toMatch(/\.next[\s\S]*GB {2}b\n[\s\S]*GB {2}a\n/);
    expect(wpisy()).toEqual([]);
    expect(existsSync(cache('b'))).toBe(true);
    miejsce(100);
    expect((await koniec(start('b', 'true'))).kod).toBe(0);
  });

  it('równo 6 GB po sprzątaniu wystarcza', async () => {
    zbudowana('a');
    miejsce(2, 4);
    expect((await koniec(start('a', ...praca('a', 0)))).kod).toBe(0);
  });

  it('kopia bez .next: przy 8 GB rusza bez słowa, przy 5 GB odmawia', async () => {
    miejsce(8);
    expect(await koniec(start('a', ...praca('a', 0)))).toEqual({ kod: 0, out: '' });
    miejsce(5);
    const w = await koniec(start('a', ...praca('drugi', 0)));
    expect(w.kod).toBe(3);
    expect(w.out).not.toContain('usunąłem');
    expect(wpisy()).toEqual(['a start', 'a koniec']);
  });

  it.each(['.next', '.next/cache'])('%s jako dowiązanie do cudzej kopii: cudzych plików nie usuwa', async (co) => {
    zbudowana('b');
    if (co === '.next/cache') mkdirSync(join(dir, 'a/.next'));
    symlinkSync(join(dir, 'b', co), join(dir, 'a', co));
    miejsce(8);
    expect((await koniec(start('a', ...praca('a', 0)))).kod).toBe(0);
    expect(existsSync(join(cache('b'), 'paczka'))).toBe(true);
  });

  it.each([
    ['miejsca nie da się odczytać', 'brak', 'Darwin'],
    ['to nie macOS', String(GB), 'Linux'],
  ])('%s: działa jak bez kontroli', async (_opis, WOLNE, SYSTEM) => {
    zbudowana('a');
    Object.assign(env, { WOLNE, SYSTEM });
    expect(await koniec(start('a', ...praca('a', 0)))).toEqual({ kod: 0, out: '' });
    expect(existsSync(cache('a'))).toBe(true);
  });
});

describe('umiejętność budowniczego', () => {
  const tresc = readFileSync(resolve(__dirname, '../../.claude/skills/nastepne-zadanie/SKILL.md'), 'utf8');

  it('build i lokalny E2E idą przez po-kolei.sh, a sesja robi jedno zadanie', () => {
    expect(tresc).toContain('bash scripts/dev/po-kolei.sh pnpm build');
    // Bez --no-bundler `expo run:ios` zostaje jako serwer Metro i nie oddaje kolejki.
    expect(tresc).toContain('bash scripts/dev/po-kolei.sh pnpm --dir mobile run ios --no-bundler');
    expect(tresc).toMatch(/Jedna sesja to jedno zadanie, jeden PR, raport i stop\./);
    expect(tresc).not.toMatch(/\bseri[aięęą]/i);
  });

  it('na gałęzi budowa/* żadna zgoda się nie liczy, nawet nadana przez właściciela, tak jak mówi umiejętność', () => {
    expect(tresc).toContain('`etykietaWazna` w `scripts/filtr/straz.mjs`');
    for (const nazwa of ETYKIETY_ZGODY) {
      const zdarzenia = [{ event: 'labeled', label: { name: nazwa }, actor: { login: 'wlasciciel' }, created_at: '2026-12-22T12:00:00Z' }];
      const stan = { obecne: [nazwa], zdarzenia, osoby: ['wlasciciel'], ostatniPush: '2026-12-22T11:00:00Z', galaz: 'budowa/Z-001-lista' };
      expect(etykietaWazna(nazwa, stan).wazna, nazwa).toBe(false);
    }
  });

  it('runbook filtra i AGENTS.md mówią to samo o tym, kto nadaje zgody', () => {
    const czytaj = (plik: string) => readFileSync(resolve(__dirname, '../..', plik), 'utf8').replace(/\n(?:> )?\s*/g, ' ');
    expect(czytaj('AGENTS.md')).toMatch(/Etykiety `zgoda:\*` nadaje tylko właściciel/);
    expect(czytaj('docs/runbooks/filtr.md')).toMatch(/Etykiety zgody nadaje tylko właściciel/);
  });
});
