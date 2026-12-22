import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// Prawdziwy bash i git: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000 });

/**
 * 22.12.2026: `supabase start` w CI dwa razy w 12 minut padł na
 * „failed to bind host port for 0.0.0.0:54322: address already in use”
 * (przebiegi 51104462370 i 51106864080). Porty Supabase leżą w zakresie,
 * z którego Linux bierze porty połączeń wychodzących, więc pobieranie obrazów
 * mogło zająć port bazy tuż przed jej startem. Skrypt rezerwuje je wcześniej.
 * Rezerwacja nie zwalnia portu zajętego przed nią (zadanie 158030249692: TIME-WAIT
 * po `pnpm install`), więc skrypt czeka jeszcze, aż porty będą wolne.
 */
const root = process.cwd();
const SKRYPT = join(root, 'scripts/ci/supabase-start.sh');
const PORT_ZAJETY = 'failed to bind host port for 0.0.0.0:54322: address already in use';

const TIME_WAIT = 'TIME-WAIT 0 0 10.0.138.231:54322 104.16.11.34:443';

/**
 * Uruchamia skrypt z atrapami poleceń; zwraca kod, wyjście i kolejność wywołań.
 * `zajetePrzez`: ile kolejnych odczytów `ss` widzi zajęty port.
 */
function uruchom({ system = 'Linux', actions = 'true', kodStartu = 0, kodSudo = 0, zajetePrzez = 0, kodSs = 0 } = {}) {
  const katalog = mkdtempSync(join(tmpdir(), 'supabase-start-'));
  const dziennik = join(katalog, 'wywolania.log');
  const atrapa = (nazwa: string, tresc: string) => {
    writeFileSync(join(katalog, nazwa), `#!/bin/bash\n${tresc}\n`);
    chmodSync(join(katalog, nazwa), 0o755);
  };
  atrapa('uname', `echo ${system}`);
  atrapa('sudo', `echo "sudo $*" >>"${dziennik}"\nif [ "$1" = ss ]; then echo "ESTAB 10.1.0.5:54322 users:((dockerd))"; exit 0; fi\nexit ${kodSudo}`);
  atrapa('supabase', `echo "supabase $*" >>"${dziennik}"\nif [ ${kodStartu} -ne 0 ]; then echo "${PORT_ZAJETY}" >&2; fi\nexit ${kodStartu}`);
  atrapa('ss', `echo "ss $*" >>"${dziennik}"\n[ ${kodSs} -eq 0 ] || exit ${kodSs}\nif [ "$(grep -c '^ss ' "${dziennik}")" -le ${zajetePrzez} ]; then echo "${TIME_WAIT}"; fi`);
  atrapa('sleep', `echo "sleep $*" >>"${dziennik}"`);
  const wynik = spawnSync('/bin/bash', [SKRYPT, '-x', 'studio,realtime'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${katalog}:/usr/bin:/bin`, GITHUB_ACTIONS: actions },
  });
  const wywolania = existsSync(dziennik) ? readFileSync(dziennik, 'utf8').trim().split('\n') : [];
  return { kod: wynik.status, wyjscie: `${wynik.stdout}${wynik.stderr}`, wywolania };
}

describe('CI: start lokalnego Supabase', () => {
  it('na maszynie GitHuba rezerwuje porty Supabase przed startem i przekazuje argumenty', () => {
    const { kod, wywolania } = uruchom();
    expect(kod).toBe(0);
    expect(wywolania).toHaveLength(3);
    expect(wywolania[0]).toMatch(/^sudo sysctl -w net\.ipv4\.ip_local_reserved_ports=(\S+,)?54320-54329$/);
    expect(wywolania[1]).toMatch(/^ss .*54320.*54329/);
    expect(wywolania[2]).toBe('supabase start -x studio,realtime');
  });

  it('port zajęty jeszcze przed rezerwacją (TIME-WAIT): start dopiero, gdy się zwolni', () => {
    const { kod, wyjscie, wywolania } = uruchom({ zajetePrzez: 3 });
    expect(kod).toBe(0);
    expect(wywolania.map((w) => w.split(' ')[0])).toEqual(['sudo', 'ss', 'sleep', 'ss', 'sleep', 'ss', 'sleep', 'ss', 'supabase']);
    expect(wyjscie).toContain(TIME_WAIT);
  });

  it('port nie zwalnia się: po ok. 70 s start i tak rusza, a jego błąd zostaje widoczny', () => {
    const { kod, wyjscie, wywolania } = uruchom({ zajetePrzez: 1000, kodStartu: 7 });
    const czekanie = wywolania.filter((w) => w.startsWith('sleep ')).reduce((suma, w) => suma + Number(w.split(' ')[1]), 0);
    // TIME-WAIT trwa w Linuksie 60 s.
    expect(czekanie).toBeGreaterThan(60);
    expect(czekanie).toBeLessThanOrEqual(75);
    expect(wywolania).toContain('supabase start -x studio,realtime');
    expect(kod).toBe(7);
    expect(wyjscie).toContain(PORT_ZAJETY);
  });

  it('błąd odczytu portów nie zatrzymuje startu', () => {
    const { kod, wywolania } = uruchom({ kodSs: 1 });
    expect(kod).toBe(0);
    expect(wywolania.at(-1)).toBe('supabase start -x studio,realtime');
  });

  it('rezerwacja obejmuje każdy port z supabase/config.toml', () => {
    const porty = [...readFileSync(join(root, 'supabase/config.toml'), 'utf8').matchAll(/^(?:shadow_)?port = (\d+)$/gm)].map((m) => Number(m[1]));
    expect(porty).toContain(54322);
    for (const port of porty) expect(port >= 54320 && port <= 54329, String(port)).toBe(true);
  });

  it('poza Linuksem i poza GitHub Actions nie rusza ustawień systemu', () => {
    expect(uruchom({ system: 'Darwin' }).wywolania).toEqual(['supabase start -x studio,realtime']);
    expect(uruchom({ actions: '' }).wywolania).toEqual(['supabase start -x studio,realtime']);
  });

  it('nieudany start: ten sam kod wyjścia, a dziennik pokazuje, co trzyma porty', () => {
    const { kod, wyjscie, wywolania } = uruchom({ kodStartu: 7 });
    expect(kod).toBe(7);
    expect(wyjscie).toContain(PORT_ZAJETY);
    expect(wywolania.at(-1)).toMatch(/^sudo ss -tanp .*54320.*54329/);
    expect(wyjscie).toContain('users:((dockerd))');
  });

  it('nieudana rezerwacja zostawia ostrzeżenie, a start i tak rusza', () => {
    const { kod, wyjscie, wywolania } = uruchom({ kodSudo: 1 });
    expect(kod).toBe(0);
    expect(wyjscie).toContain('::warning::');
    expect(wywolania.at(-1)).toBe('supabase start -x studio,realtime');
  });

  it('każdy skrypt CI, który stawia Supabase, robi to przez ten skrypt', () => {
    for (const plik of ['rls-local.sh', 'e2e-dymny.sh', 'test-bramek-rls.sh']) {
      const tresc = readFileSync(join(root, 'scripts/ci', plik), 'utf8');
      expect(tresc, plik).toMatch(/^bash scripts\/ci\/supabase-start\.sh -x studio,/m);
      expect(tresc, plik).not.toMatch(/^\s*supabase start/m);
    }
  });
});
