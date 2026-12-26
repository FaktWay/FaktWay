import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RODZAJE_PYTAN_DO_KLIENTA } from '@/lib/flo/functions/pytanie-klienta';

// Prawdziwy bash i git: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Z-160: `scripts/ops/panel-biura.sh` bez serwerów. Atrapy `ssh`, `docker` i `git` zapisują, co
 * skrypt by wykonał, i oddają podaną odpowiedź. Co SQL robi z bazą, sprawdza
 * `tests/rls-panel-biura-skrypt.test.ts`. Skryptu na produkcji nie uruchamia nikt poza właścicielem.
 */

const ROOT = join(__dirname, '..', '..');
const SKRYPT = join(ROOT, 'scripts/ops/panel-biura.sh');
const SQL = readFileSync(join(ROOT, 'scripts/ops/panel-biura.sql'), 'utf8').replace(/\r\n/g, '\n');

let dir = '';

function atrapa(nazwa: string, tresc: string): void {
  writeFileSync(join(dir, 'bin', nazwa), `#!/usr/bin/env bash\n${tresc}\n`);
  chmodSync(join(dir, 'bin', nazwa), 0o755);
}

/** Numer wywołania, polecenie i SQL do plików; na wyjściu odpowiedź tego wywołania, a kod z pliku `kod-N`. */
const BAZA = [
  'n=$(( $(ls "$FAKE_DIR" | grep -c "^sql-") + 1 ))',
  'cat > "$FAKE_DIR/sql-$n"',
  'printf "%s\\n" "$(basename "$0") $*" > "$FAKE_DIR/polecenie-$n"',
  'cat "$FAKE_DIR/odpowiedz-$n" 2>/dev/null',
  'if [ -f "$FAKE_DIR/kod-$n" ]; then echo "connection timed out" >&2; exit "$(cat "$FAKE_DIR/kod-$n")"; fi',
  'exit 0',
].join('\n');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'panel-biura-'));
  mkdirSync(join(dir, 'bin'));
  atrapa('ssh', BAZA);
  atrapa('docker', BAZA);
  atrapa(
    'git',
    'case "$*" in *fetch*) exit "${FAKE_FETCH:-0}";; *ls-tree*) printf "supabase/migrations/%s\\n" 00243_biura.sql 00276_flaga.sql 00288_kwota.sql;; *) exit 1;; esac',
  );
  writeFileSync(join(dir, 'infra.env'), ['K=/nie/ma/klucza', 'DB=db.example.test', 'PGC=pgc-test'].join('\n'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Odpowiedzi bazy na kolejne wywołania; liczba to kod błędu połączenia. */
function baza(...odpowiedzi: (string | number)[]): void {
  odpowiedzi.forEach((o, i) => {
    if (typeof o === 'number') writeFileSync(join(dir, `kod-${i + 1}`), String(o));
    else writeFileSync(join(dir, `odpowiedz-${i + 1}`), `${o}\n`);
  });
}

function uruchom(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync('bash', [SKRYPT, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      NODE_ENV: 'test', PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH ?? ''}`, HOME: dir,
      FAKTFLOW_INFRA_ENV: join(dir, 'infra.env'), FAKE_DIR: dir, ...env,
    },
  });
  const wywolania = readdirSync(dir)
    .filter((f) => f.startsWith('sql-'))
    .sort()
    .map((f) => ({ sql: readFileSync(join(dir, f), 'utf8'), polecenie: readFileSync(join(dir, f.replace('sql', 'polecenie')), 'utf8') }));
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, wywolania };
}

const TYLKO_ODCZYT = '-c default_transaction_read_only=on';
/** Zmienne psql z początku wysłanego SQL-a. */
const zmienne = (sql: string) => Object.fromEntries([...sql.matchAll(/^\\set (zapis|cel|warunki|firmy|migracje) (.*)$/gm)].slice(0, 5).map((m) => [m[1], m[2]]));

const GOTOWE = 'stan: gotowe\n@@wynik:gotowe';
const ODMOWA = 'Do włączenia brakuje:\n  - W bazie brakuje migracji z repo: 00288.\n@@wynik:odmowa';
const WLACZONE = 'stan: włączone\n@@wynik:bez-zmian';

describe('scripts/ops/panel-biura.sh', () => {
  it('stan: jedno wywołanie w transakcji tylko do odczytu, z listą migracji z main', () => {
    baza(ODMOWA);
    const r = uruchom(['stan']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.wywolania).toHaveLength(1);
    const [w] = r.wywolania;
    expect(w!.polecenie).toContain('root@db.example.test');
    expect(w!.polecenie).toContain(`-e 'PGOPTIONS=-c statement_timeout=30s ${TYLKO_ODCZYT}' pgc-test psql`);
    expect(w!.polecenie).toContain('-v ON_ERROR_STOP=1');
    expect(zmienne(w!.sql)).toEqual({ zapis: '0', cel: 'true', warunki: '1', firmy: '1', migracje: "'00243 00276 00288'" });
    expect(w!.sql.endsWith(SQL)).toBe(true);
    expect(r.stdout.split('\n')[0]).toBe('Baza: PRODUKCJA');
    // Znacznik końca odpowiedzi jest dla skryptu, nie dla operatora.
    expect(r.stdout).toContain('W bazie brakuje migracji z repo: 00288.');
    expect(r.stdout).not.toContain('@@wynik');
  });

  it.each([
    ['wlacz', GOTOWE, 'wlacz --tak'],
    ['wylacz', 'stan: włączone\n@@wynik:gotowe', 'wylacz --tak'],
  ])('%s bez --tak: sam odczyt i zdanie, co zrobi --tak', (cmd, odpowiedz, polecenie) => {
    baza(odpowiedz);
    const r = uruchom([cmd]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.wywolania).toHaveLength(1);
    expect(r.wywolania[0]!.polecenie).toContain(TYLKO_ODCZYT);
    expect(zmienne(r.wywolania[0]!.sql).zapis).toBe('0');
    expect(r.stdout).toContain('Niczego nie zmieniłem.');
    expect(r.stdout).toContain(polecenie);
  });

  it('wlacz --tak: najpierw odczyt, potem jeden zapis, który sam sprawdza warunki jeszcze raz', () => {
    baza(GOTOWE, 'stan: włączone\n@@wynik:zapisane');
    const r = uruchom(['wlacz', '--tak']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.wywolania.map((w) => zmienne(w.sql).zapis)).toEqual(['0', '1']);
    expect(r.wywolania[1]!.polecenie).not.toContain(TYLKO_ODCZYT);
    expect(zmienne(r.wywolania[1]!.sql)).toMatchObject({ cel: 'true', warunki: '1', migracje: "'00243 00276 00288'" });
    expect(r.stdout).toContain('Włączone. Panel pojawi się najpóźniej po minucie.');
  });

  it('wlacz --tak drugi raz: flagi są już włączone, więc zapisu nie ma', () => {
    baza(WLACZONE);
    const r = uruchom(['wlacz', '--tak']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.wywolania).toHaveLength(1);
    expect(r.stdout).toContain('Obie flagi są już włączone. Niczego nie zmieniłem.');
  });

  it.each([['wlacz'], ['wlacz', '--tak']])('%s %s przy brakach: odmowa z powodem, bez zapisu', (...args) => {
    baza(ODMOWA);
    const r = uruchom(args.filter(Boolean));
    expect(r.status).toBe(1);
    expect(r.wywolania).toHaveLength(1);
    expect(r.wywolania[0]!.polecenie).toContain(TYLKO_ODCZYT);
    expect(r.stdout).toContain('W bazie brakuje migracji z repo: 00288.');
    expect(r.stderr).toContain('Nie włączam');
  });

  it('warunki zmieniły się między odczytem a zapisem: odmowa', () => {
    baza(GOTOWE, ODMOWA);
    const r = uruchom(['wlacz', '--tak']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Nie włączam: warunki zmieniły się/);
    expect(r.stdout).not.toContain('Włączone.');
  });

  it.each([
    ['błąd połączenia', 255],
    ['odpowiedź urwana w połowie', 'Panel biura i pytania do klienta: wyłączone'],
  ])('baza nie odpowiada (%s): stan i włączenie kończą się przed zapisem', (_opis, odpowiedz) => {
    for (const args of [['stan'], ['wlacz', '--tak'], ['wylacz']]) {
      for (const f of readdirSync(dir).filter((n) => /^(sql|polecenie)-/.test(n))) rmSync(join(dir, f));
      baza(odpowiedz);
      const r = uruchom(args);
      expect(r.status).toBe(1);
      expect(r.wywolania).toHaveLength(1);
      expect(zmienne(r.wywolania[0]!.sql).zapis).toBe('0');
      expect(r.stderr).toContain('Baza nie odpowiedziała (powód wyżej). Niczego nie zmieniłem.');
    }
  });

  it('połączenie urwane przy zapisie: skrypt nie zgaduje wyniku i każe sprawdzić stan', () => {
    baza(GOTOWE, 255);
    const wlacz = uruchom(['wlacz', '--tak']);
    expect(wlacz.status).toBe(1);
    expect(wlacz.stderr).toMatch(/Nie wiem, czy zmiana się zapisała.*panel-biura\.sh stan/);
  });

  it('wylacz --tak: od razu jeden zapis, bez pytania o migracje, firmy i GitHuba', () => {
    baza('stan: wyłączone\n@@wynik:zapisane');
    const r = uruchom(['wylacz', '--tak'], { FAKE_FETCH: '1' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.wywolania).toHaveLength(1);
    expect(zmienne(r.wywolania[0]!.sql)).toEqual({ zapis: '1', cel: 'false', warunki: '0', firmy: '0', migracje: "''" });
    expect(r.stdout).toContain('Wyłączone.');
  });

  it('GitHub nie odpowiada: lista migracji jest pusta, a SQL bierze to za brak', () => {
    baza(ODMOWA);
    const r = uruchom(['wlacz', '--tak'], { FAKE_FETCH: '1' });
    expect(r.status).toBe(1);
    expect(zmienne(r.wywolania[0]!.sql).migracje).toBe("''");
    expect(SQL).toContain("(1, :'migracje' = '', 'Nie udało się odczytać listy migracji");
  });

  it('--lokalnie: kontener lokalnej bazy przez docker, bez ssh, bez infra.env i bez GitHuba', () => {
    baza(GOTOWE, 'stan: włączone\n@@wynik:zapisane');
    rmSync(join(dir, 'infra.env'));
    const r = uruchom(['wlacz', '--lokalnie', '--tak'], { FAKE_FETCH: '1' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.split('\n')[0]).toBe('Baza: lokalna');
    expect(r.wywolania).toHaveLength(2);
    for (const w of r.wywolania) expect(w.polecenie).toMatch(/^docker exec -i .* supabase_db_ksef-saas psql /);
    // Wszystkie migracje z tego katalogu, w tym obie z opisu zadania.
    const migracje = zmienne(r.wywolania[1]!.sql).migracje!;
    expect(migracje).toContain('00287 00288');
    expect(migracje.split(' ')).toHaveLength(readdirSync(join(ROOT, 'supabase/migrations')).filter((f) => /^\d{5}_.*\.sql$/.test(f)).length);
  });

  it.each([
    [[], 'Użycie'],
    [['start'], 'Użycie'],
    [['stan', '--tak'], 'nie ma opcji --tak'],
    [['wlacz', '--yes'], 'Nieznana opcja --yes'],
  ])('%j: odmowa przed połączeniem', (args, zdanie) => {
    const r = uruchom(args);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(zdanie);
    expect(existsSync(join(dir, 'sql-1'))).toBe(false);
  });
});

describe('scripts/ops/panel-biura.sql', () => {
  /** SQL bez komentarzy i bez treści napisów. */
  const kod = SQL.replace(/--.*$/gm, '').replace(/'(?:[^']|'')*'/g, "''");

  it('obie flagi zmienia jedno polecenie, a wpis w dzienniku jest w nim samym', () => {
    expect(kod.match(/\bUPDATE public\.global_feature_flags\b/g)).toHaveLength(1);
    expect(kod.match(/\bINSERT INTO\b/g)).toHaveLength(1);
    expect(kod).toMatch(/zmiana AS \(\s*UPDATE[^;]*INSERT INTO public\.audit_logs \(action, entity_type, metadata\)[^;]*;/);
    expect(kod).not.toMatch(/\b(DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE|MERGE|COPY)\b/);
  });

  it('pyta o te same rodzaje pytań co aplikacja', () => {
    const lista = SQL.match(/p\.kind IN \(([^)]*)\)/)![1]!;
    expect([...lista.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual([...RODZAJE_PYTAN_DO_KLIENTA]);
    expect(SQL).toContain(`p.wlaczone < ${RODZAJE_PYTAN_DO_KLIENTA.length}`);
    expect(SQL).toContain(`p.wpisy = ${RODZAJE_PYTAN_DO_KLIENTA.length} AND`);
  });

  it('nie wypisuje nazw ani NIP-ów', () => {
    expect(kod).not.toMatch(/\b(nip|nazwa|name|email)\b/i);
  });
});
