import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 22.12.2026: #1177 wypadł z kolejki, bo zestaw dymny dobił do limitu 25 minut na
 * `playwright install --with-deps`: apt ściągał 22,7 MB przez 21 min 39 s (job 157843996890).
 * Biblioteki, których potrzebuje Chromium, obraz GitHuba już ma; apt dokładał tylko
 * czcionki i podbijał wersje. Skrypt pobiera samą przeglądarkę, z krótkim limitem.
 */
const root = process.cwd();
const SKRYPT = join(root, 'scripts/ci/przegladarka.sh');

/** Skrypt z atrapami: `kody` to wyniki kolejnych pobrań, `brak` to biblioteka, której nie ma. */
function uruchom({ kody = [0], brak = '' }: { kody?: number[]; brak?: string } = {}) {
  const katalog = mkdtempSync(join(tmpdir(), 'przegladarka-'));
  const dziennik = join(katalog, 'wywolania.log');
  const przegladarki = join(katalog, 'przegladarki');
  mkdirSync(join(przegladarki, 'chromium_headless_shell-1/chrome-linux'), { recursive: true });
  const program = join(przegladarki, 'chromium_headless_shell-1/chrome-linux/chrome-headless-shell');
  writeFileSync(program, '');
  chmodSync(program, 0o755);
  const atrapa = (nazwa: string, tresc: string) => {
    writeFileSync(join(katalog, nazwa), `#!/bin/bash\n${tresc}\n`);
    chmodSync(join(katalog, nazwa), 0o755);
  };
  atrapa('timeout', `echo "timeout $*" >>"${dziennik}"\nwhile [ "\${1#-}" != "$1" ]; do shift 2; done\nshift\nexec "$@"`);
  atrapa('sleep', 'exit 0');
  atrapa('ldd', brak ? `echo "  ${brak} => not found"` : 'echo "  libnss3.so => /usr/lib/libnss3.so"');
  atrapa(
    'pnpm',
    `echo "pnpm $*" >>"${dziennik}"\ncase " $* " in *" install-deps "*) exit 0 ;; esac\nn=$(cat "${katalog}/n" 2>/dev/null || echo 0)\necho $((n + 1)) >"${katalog}/n"\nkody=(${kody.join(' ')})\nexit "\${kody[$n]:-1}"`,
  );
  const wynik = spawnSync('/bin/bash', [SKRYPT], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${katalog}:/usr/bin:/bin`, PLAYWRIGHT_BROWSERS_PATH: przegladarki },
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

  it('zestaw dymny i pełny używają skryptu, a limit zestawu dymnego zostaje 25 minut', () => {
    const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
    const noc = readFileSync(join(root, '.github/workflows/e2e-noc.yml'), 'utf8');
    for (const yml of [ci, noc]) {
      expect(yml).toContain('run: scripts/ci/przegladarka.sh');
      expect(yml).not.toContain('--with-deps');
    }
    expect(ci).toMatch(/name: 'E2E: zestaw dymny'\n {4}runs-on: ubuntu-24\.04\n {4}timeout-minutes: 25\n/);
    expect(noc).toContain('      - scripts/ci/przegladarka.sh\n');
  });
});
