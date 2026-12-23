// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Prawdziwy bash i git: na zajętej maszynie CI bywa ponad domyślne 5 s.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Start sesji z hooka SessionStart (etap 0, D2 i C3): każda sesja Claude Code
 * w tym repo dostaje na starcie wynik `scripts/start-sesji.sh` (plik `STOP`,
 * następne zadanie). Hook nie może zatrzymać sesji, więc zawsze kończy się
 * kodem 0, a wynik skryptu (także `STOP` i błąd sprawdzenia) mówi tekstem.
 */

const HOOK = resolve(__dirname, '../../scripts/dev/start-sesji-hook.sh');
const USTAWIENIA = resolve(__dirname, '../../.claude/settings.json');

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'start-sesji-hook-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Zastępczy `start-sesji.sh`: wypisuje tekst i kończy się podanym kodem. */
function uruchom(kod: number, tekst: string) {
  const zastepczy = join(dir, 'start-sesji.sh');
  writeFileSync(zastepczy, `#!/usr/bin/env bash\nprintf '%s\\n' ${JSON.stringify(tekst)}\nexit ${kod}\n`);
  return spawnSync('bash', [HOOK], {
    encoding: 'utf8',
    env: { ...process.env, START_SESJI_SKRYPT: zastepczy },
  });
}

describe('start sesji z hooka SessionStart', () => {
  it('jest w .claude/settings.json przy starcie i wznowieniu sesji', () => {
    const ustawienia = JSON.parse(readFileSync(USTAWIENIA, 'utf8'));
    const wpisy: { matcher?: string; hooks: { command: string; timeout?: number }[] }[] =
      ustawienia.hooks.SessionStart;
    const wpis = wpisy.find((w) => w.hooks.some((h) => h.command.includes('scripts/dev/start-sesji-hook.sh')));
    expect(wpis, 'brak hooka startu sesji').toBeDefined();
    expect(wpis?.matcher).toBe('startup|resume');
    const hook = wpis?.hooks.find((h) => h.command.includes('scripts/dev/start-sesji-hook.sh'));
    expect(hook?.command).toBe('bash "$CLAUDE_PROJECT_DIR/scripts/dev/start-sesji-hook.sh"');
    expect(hook?.timeout).toBeGreaterThanOrEqual(30);
  });

  it('kod 0: podaje wynik skryptu (następne zadanie)', () => {
    const r = uruchom(0, 'Następne zadanie z docs/budowa/zadania.json: Z-001');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Start sesji (bash scripts/start-sesji.sh)');
    expect(r.stdout).toContain('Następne zadanie z docs/budowa/zadania.json: Z-001');
  });

  it('kod 3 (STOP): mówi, że nowe zadania stoją, i nie zatrzymuje sesji', () => {
    const r = uruchom(3, 'Na origin/main jest plik STOP. Powód: czerwona noc');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('STOP');
    expect(r.stdout).toContain('Nowego zadania nie bierz');
    expect(r.stdout).toContain('Powód: czerwona noc');
  });

  it('kod 2 (nie da się sprawdzić): mówi, że to stop, z kodem i wyjściem skryptu', () => {
    const r = uruchom(2, 'Start sesji: nie udało się pobrać origin/main');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('kod 2');
    expect(r.stdout).toContain('nie udało się pobrać origin/main');
    expect(r.stdout).toContain('Nowego zadania nie bierz');
  });

  it('brak skryptu startowego: nic nie wypisuje i kończy się kodem 0', () => {
    const r = spawnSync('bash', [HOOK], {
      encoding: 'utf8',
      env: { ...process.env, START_SESJI_SKRYPT: join(dir, 'nie-ma.sh') },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('długie wyjście skraca do 40 linii', () => {
    const tekst = Array.from({ length: 100 }, (_, i) => `linia ${i + 1}`).join('\n');
    const r = uruchom(0, tekst);
    expect(r.stdout).toContain('linia 40');
    expect(r.stdout).not.toContain('linia 41\n');
  });
});
