import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { nastepnyNumer, numer5, numerZPliku, POMIJANE_NUMERY, zInnychKopii } from '../../scripts/dev/nastepna-migracja.mjs';

// Prawdziwy bash i git: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000 });

/**
 * `scripts/dev/nastepna-migracja.mjs` zastępuje wiersz „następny wolny”
 * w rejestrze migracji (docs/koordynacja/CLAUDE-DO-CODEXA.md), który kłócił
 * każde dwa PR z migracją. Czysta funkcja i przebieg bez sieci.
 */

describe('nastepnyNumer', () => {
  it('daje największy użyty numer plus jeden', () => {
    expect(nastepnyNumer([1, 2, 206])).toBe(207);
    expect(nastepnyNumer([206, 5, 100])).toBe(207);
  });

  it('bierze największy numer z wielu źródeł (dysk, origin/main, otwarte PR)', () => {
    const dysk = [204, 206];
    const originMain = [205, 206];
    const otwartePr = [207, 209];
    expect(nastepnyNumer([...dysk, ...originMain, ...otwartePr])).toBe(210);
  });

  it('pomija 00200 (wyjątek z audytu bloku 1) także jako największy użyty', () => {
    expect(POMIJANE_NUMERY).toEqual([200]);
    expect(nastepnyNumer([198, 199, 200])).toBe(201);
    // Samo 00200 się nie liczy: nie zawyża numeru ...
    expect(nastepnyNumer([200])).toBe(1);
    // ... i nie jest nadawane, gdy poprzedni numer to 00199.
    expect(nastepnyNumer([199])).toBe(201);
  });

  it('własna lista pominiętych numerów zastępuje domyślną', () => {
    expect(nastepnyNumer([206, 207], { pomin: [207] })).toBe(208);
    expect(nastepnyNumer([206], { pomin: [207, 208] })).toBe(209);
    expect(nastepnyNumer([200], { pomin: [] })).toBe(201);
  });

  it('puste źródła i śmieci nie psują wyniku', () => {
    expect(nastepnyNumer([])).toBe(1);
    expect(nastepnyNumer([Number.NaN, -3, 0, 1.5, 12])).toBe(13);
  });

  it('wynik formatuje się do pięciu cyfr', () => {
    expect(numer5(nastepnyNumer([206]))).toBe('00207');
    expect(numer5(nastepnyNumer([99_999]))).toBe('100000');
  });
});

describe('numerZPliku', () => {
  it.each([
    ['00207_nowa_tabela.sql', 207],
    ['supabase/migrations/00206_ocr_jobs_no_client_update.sql', 206],
  ])('czyta numer z %s', (plik, numer) => {
    expect(numerZPliku(plik)).toBe(numer);
  });

  it.each(['README.md', '00207-zla-nazwa.sql', '0207_x.sql', '00207_Duze.sql', 'supabase/migrations/'])(
    'odrzuca %s',
    (plik) => {
      expect(numerZPliku(plik)).toBeNull();
    },
  );
});

const katalogi: string[] = [];
afterEach(() => {
  for (const katalog of katalogi.splice(0)) rmSync(katalog, { recursive: true, force: true });
});

/**
 * Własne repo z kopią skryptu w katalogu `a`. Prawdziwe repo dałoby wynik zależny od tego,
 * co akurat jest na `origin/main` i w innych worktree tego komputera.
 */
function noweRepo() {
  const katalog = realpathSync(mkdtempSync(join(tmpdir(), 'nastepna-migracja-')));
  katalogi.push(katalog);
  const a = join(katalog, 'a');
  // Bez zmiennych gita z otoczenia: hook przed pushem daje GIT_DIR prawdziwego repo.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))) as NodeJS.ProcessEnv;
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', a, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { env, stdio: 'pipe' });
  const migracja = (kopia: string, nazwa: string) => {
    const plik = join(katalog, kopia, 'supabase/migrations', nazwa);
    mkdirSync(dirname(plik), { recursive: true });
    writeFileSync(plik, '');
  };
  const zapisz = () => {
    git('add', '-A');
    git('commit', '-q', '-m', 'migracje');
  };
  const skrypt = 'scripts/dev/nastepna-migracja.mjs';
  mkdirSync(join(a, dirname(skrypt)), { recursive: true });
  copyFileSync(skrypt, join(a, skrypt));
  git('init', '-q');
  const bezSieci = () =>
    execFileSync('node', [skrypt, '--bez-sieci'], { cwd: a, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return { katalog, a, env, git, migracja, zapisz, bezSieci };
}

describe('dwóch budowniczych na jednym komputerze', () => {
  it('widzi numer, który druga sesja ma na razie tylko na dysku swojego worktree', () => {
    const { katalog, a, env, git, migracja, zapisz } = noweRepo();
    migracja('a', '00242_wspolna.sql');
    zapisz();
    git('worktree', 'add', '-q', '--detach', join(katalog, 'b'));
    expect(nastepnyNumer(zInnychKopii(a, env))).toBe(243);
    migracja('b', '00243_druga_sesja.sql');
    expect(nastepnyNumer(zInnychKopii(a, env))).toBe(244);
  });
});

describe('przebieg skryptu bez sieci', () => {
  it('wypisuje na stdout sam numer: największy na dysku plus jeden', () => {
    const { git, migracja, zapisz, bezSieci } = noweRepo();
    migracja('a', '00242_na_main.sql');
    zapisz();
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(bezSieci()).toBe('00243\n');
    migracja('a', '00243_tylko_na_dysku.sql');
    expect(bezSieci()).toBe('00244\n');
  });

  it('na origin/main jest nowsza migracja niż na dysku: numer idzie za origin/main', () => {
    const { git, migracja, zapisz, bezSieci } = noweRepo();
    migracja('a', '00242_wspolna.sql');
    zapisz();
    migracja('a', '00245_scalona_po_odgalezieniu.sql');
    zapisz();
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('reset', '-q', '--hard', 'HEAD~1');
    expect(bezSieci()).toBe('00246\n');
  });

  it('bez origin/main (świeży klon jednej gałęzi) liczy z samego dysku', () => {
    const { migracja, bezSieci } = noweRepo();
    migracja('a', '00242_wspolna.sql');
    expect(bezSieci()).toBe('00243\n');
  });

  it('odmawia nieznanej opcji kodem 2 i nic nie wypisuje na stdout', () => {
    let kod: number | null = null;
    let stdout = '';
    try {
      stdout = execFileSync('node', ['scripts/dev/nastepna-migracja.mjs', '--co-innego'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (blad) {
      kod = (blad as { status: number }).status;
    }
    expect(kod).toBe(2);
    expect(stdout).toBe('');
  });
});
