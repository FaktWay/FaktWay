import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// Prawdziwy bash i git: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000 });

/**
 * 22.12.2026: #1177 wypadł z kolejki, bo zestaw dymny dobił do limitu 25 minut na
 * `playwright install --with-deps`: apt ściągał 22,7 MB przez 21 min 39 s (job 157843996890).
 * Biblioteki, których potrzebuje Chromium, obraz GitHuba już ma; apt dokładał tylko
 * czcionki i podbijał wersje. Skrypt pobiera samą przeglądarkę, z krótkim limitem.
 */
const root = process.cwd();
const SKRYPT = join(root, 'scripts/ci/przegladarka.sh');

/** Skrypt z atrapami: `kody` to wyniki kolejnych pobrań, `brak` to biblioteka, której nie ma. */
function uruchom({ kody = [0], brak = '', kodLdd = 0, program = 'chrome-headless-shell' }: { kody?: number[]; brak?: string; kodLdd?: number; program?: string } = {}) {
  const katalog = mkdtempSync(join(tmpdir(), 'przegladarka-'));
  const dziennik = join(katalog, 'wywolania.log');
  const przegladarki = join(katalog, 'przegladarki');
  mkdirSync(join(przegladarki, 'chromium_headless_shell-1/chrome-linux'), { recursive: true });
  writeFileSync(join(przegladarki, 'chromium_headless_shell-1/chrome-linux', program), '');
  // Atrapy jako funkcje powłoki (BASH_ENV), nie nowe programy: macOS sprawdza każdy nowy
  // plik wykonywalny i pod obciążeniem test nie mieścił się w limicie czasu.
  const atrapy = join(katalog, 'atrapy.sh');
  writeFileSync(
    atrapy,
    `timeout() { echo "timeout $*" >>"${dziennik}"; shift 3; "$@"; }
sleep() { :; }
ldd() { echo "  ${brak ? `${brak} => not found` : 'libnss3.so => /usr/lib/libnss3.so'}"; return ${kodLdd}; }
pnpm() {
  echo "pnpm $*" >>"${dziennik}"
  case " $* " in *" install-deps "*) return 0 ;; esac
  local kody=(${kody.join(' ')}) n
  n=$(grep -c '^pnpm' "${dziennik}")
  return "\${kody[$((n - 1))]:-1}"
}
`,
  );
  const wynik = spawnSync('/bin/bash', [SKRYPT], {
    encoding: 'utf8',
    env: { ...process.env, BASH_ENV: atrapy, PLAYWRIGHT_BROWSERS_PATH: przegladarki },
  });
  const wywolania = existsSync(dziennik) ? readFileSync(dziennik, 'utf8').trim().split('\n') : [];
  return { kod: wynik.status, wyjscie: `${wynik.stdout}${wynik.stderr}`, pnpm: wywolania.filter((w) => w.startsWith('pnpm')), limity: wywolania.filter((w) => w.startsWith('timeout')) };
}

describe('CI: przeglądarka do testów', () => {
  it('pobiera samo Chromium, bez pakietów apt, z limitem czasu', () => {
    const { kod, pnpm, limity } = uruchom();
    expect(kod).toBe(0);
    expect(pnpm).toEqual(['pnpm exec playwright install chromium']);
    expect(limity[0]).toMatch(/^timeout -k 10 120 pnpm/);
  });

  it('zawieszone pobieranie ucina i powtarza; trzecia porażka to błąd', () => {
    const drugie = uruchom({ kody: [124, 0] });
    expect(drugie.kod).toBe(0);
    expect(drugie.pnpm).toHaveLength(2);
    const nic = uruchom({ kody: [124, 124, 124, 0] });
    expect(nic.kod).not.toBe(0);
    expect(nic.pnpm).toHaveLength(3);
    expect(nic.wyjscie).toContain('::error::');
  });

  it('obraz bez potrzebnej biblioteki: ostrzeżenie z jej nazwą i dopiero wtedy apt', () => {
    const { kod, wyjscie, pnpm } = uruchom({ brak: 'libnss3.so' });
    expect(kod).toBe(0);
    expect(wyjscie).toMatch(/::warning::.*libnss3\.so/);
    expect(pnpm.at(-1)).toBe('pnpm exec playwright install-deps chromium');
  });

  it('błąd ldd nie ukrywa brakującej biblioteki, a nieznany układ plików daje ostrzeżenie', () => {
    const blad = uruchom({ brak: 'libnss3.so', kodLdd: 1 });
    expect(blad.kod, blad.wyjscie).toBe(0);
    expect(blad.pnpm.at(-1)).toBe('pnpm exec playwright install-deps chromium');
    const nieznany = uruchom({ program: 'inna-nazwa' });
    expect(nieznany.kod).toBe(0);
    expect(nieznany.wyjscie).toMatch(/::warning::.*nie znalaz/i);
  });

  it('zestaw dymny i pełny używają skryptu, a limit zestawu dymnego zostaje 25 minut', () => {
    const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    const noc = readFileSync(join(root, '.github/workflows/e2e-noc.yml'), 'utf8');
    for (const yml of [ci, noc]) {
      expect(yml).toContain('run: scripts/ci/przegladarka.sh');
      expect(yml).not.toContain('--with-deps');
    }
    expect(ci).toMatch(/name: 'E2E: zestaw dymny'\n {4}if: github\.event_name != 'push' \|\| github\.actor != 'github-merge-queue\[bot\]'\n {4}runs-on: ubuntu-24\.04\n {4}timeout-minutes: 25\n/);
    expect(noc).toContain('      - scripts/ci/przegladarka.sh\n');
  });
});
