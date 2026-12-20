import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { KATALOG_REPO } from '@/scripts/filtr/mapa.mjs';
import { celeZapisuBash } from '@/scripts/filtr/sciezki-chronione.mjs';

// Ten plik zakłada repozytoria tymczasowe. Bez zmiennych gita `git init` nie
// trafi do prawdziwego repo, gdy vitest uruchamia hook przed pushem
// (`tests/unit/testy-git-izolacja.test.ts`).
for (const klucz of Object.keys(process.env)) if (klucz.startsWith('GIT_')) delete process.env[klucz];

/**
 * Etap 0, D3: sesja budowniczego nie zmienia ścieżek z list MASZYNERIA
 * i WIEDZA, które zna „Filtr: straż”. Maszynerię zmienia tylko sesja na
 * gałęzi `ustawienia/*`, wiedzę tylko na `wzorce/*`.
 */

const SKRYPT = join(KATALOG_REPO, 'scripts/filtr/sciezki-chronione.mjs');
const tymczasowe: string[] = [];
afterAll(() => {
  for (const k of tymczasowe) rmSync(k, { recursive: true, force: true });
});

const ENV_GIT = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: ENV_GIT, stdio: 'pipe' });

/** Repozytorium tymczasowe na podanej gałęzi (bez commita: HEAD wskazuje gałąź). */
function repo(galaz: string) {
  const katalog = mkdtempSync(join(tmpdir(), 'filtr-sciezki-'));
  tymczasowe.push(katalog);
  git(katalog, 'init', '-q', '-b', galaz);
  return katalog;
}

function hook(wejscie: Record<string, unknown>, katalogProjektu: string) {
  const wynik = spawnSync(process.execPath, [SKRYPT], {
    input: JSON.stringify(wejscie),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: katalogProjektu },
  });
  return { kod: wynik.status, stderr: wynik.stderr };
}

const zapis = (katalog: string, plik: string) => hook({ tool_name: 'Write', tool_input: { file_path: join(katalog, plik), content: 'x' }, cwd: katalog }, katalog);

describe('hook przed edycją: ścieżki maszynerii i wiedzy', () => {
  it('maszyneria na gałęzi claude/x: odmowa z poleceniem', () => {
    const k = repo('claude/x');
    const wynik = zapis(k, '.github/workflows/ci.yml');
    expect(wynik.kod).toBe(2);
    expect(wynik.stderr).toMatch(/to ścieżka maszynerii/);
    expect(wynik.stderr).toMatch(/ustawienia\/\*/);
    expect(zapis(k, '.claude/settings.json').kod).toBe(2);
    expect(zapis(k, 'scripts/filtr/straz.mjs').kod).toBe(2);
  });

  it('maszyneria na gałęzi ustawienia/x: przepuszcza', () => {
    const k = repo('ustawienia/x');
    expect(zapis(k, '.github/workflows/ci.yml')).toEqual({ kod: 0, stderr: '' });
    expect(zapis(k, '.claude/settings.json').kod).toBe(0);
  });

  it('wiedza na gałęzi ustawienia/x: odmowa; na wzorce/x: przepuszcza', () => {
    const ustawienia = zapis(repo('ustawienia/x'), 'filtr/przepisy/vat.json');
    expect(ustawienia.kod).toBe(2);
    expect(ustawienia.stderr).toMatch(/to ścieżka wiedzy/);
    expect(ustawienia.stderr).toMatch(/wzorce\/\*/);
    expect(zapis(repo('wzorce/x'), 'filtr/przepisy/vat.json').kod).toBe(0);
    expect(zapis(repo('wzorce/x'), '.claude/settings.json').kod).toBe(2);
  });

  it('zwykła ścieżka aplikacji na dowolnej gałęzi: przepuszcza', () => {
    expect(zapis(repo('claude/x'), 'lib/ksef/klient.ts').kod).toBe(0);
    expect(zapis(repo('claude/x'), 'tests/filtr/nowy.test.ts').kod).toBe(0);
  });

  it('Edit, MultiEdit i NotebookEdit też są sprawdzane; wielkość liter nie omija listy', () => {
    const k = repo('claude/x');
    const plik = join(k, '.githooks/pre-push');
    expect(hook({ tool_name: 'Edit', tool_input: { file_path: plik }, cwd: k }, k).kod).toBe(2);
    expect(hook({ tool_name: 'MultiEdit', tool_input: { file_path: plik }, cwd: k }, k).kod).toBe(2);
    expect(hook({ tool_name: 'NotebookEdit', tool_input: { notebook_path: join(k, 'scripts/ci/a.ipynb') }, cwd: k }, k).kod).toBe(2);
    expect(zapis(k, '.Claude/settings.json').kod).toBe(2);
  });

  it('gałąź nieznana (odłączony HEAD albo katalog bez gita): odmowa', () => {
    const k = repo('ustawienia/x');
    git(k, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    git(k, 'checkout', '-q', '--detach');
    const odlaczony = zapis(k, '.claude/settings.json');
    expect(odlaczony.kod).toBe(2);
    expect(odlaczony.stderr).toMatch(/nie da się ustalić gałęzi/i);
    expect(zapis(k, 'lib/a.ts').kod).toBe(0);

    const bezGita = mkdtempSync(join(tmpdir(), 'filtr-bez-gita-'));
    tymczasowe.push(bezGita);
    expect(zapis(bezGita, '.claude/settings.json').kod).toBe(2);
  });

  it('plik spoza repozytorium i wejście bez ścieżki: przepuszcza', () => {
    const k = repo('claude/x');
    expect(hook({ tool_name: 'Write', tool_input: { file_path: '/etc/hosts' }, cwd: k }, k).kod).toBe(0);
    expect(hook({ tool_name: 'Write', tool_input: {} }, k).kod).toBe(0);
  });
});

describe('hook przed poleceniem: zapis do ścieżek chronionych przez Bash', () => {
  const bash = (katalog: string, command: string) => hook({ tool_name: 'Bash', tool_input: { command }, cwd: katalog }, katalog);

  it('przekierowanie do maszynerii na gałęzi claude/x: odmowa; na ustawienia/x: przepuszcza', () => {
    const wynik = bash(repo('claude/x'), 'echo x > .github/workflows/ci.yml');
    expect(wynik.kod).toBe(2);
    expect(wynik.stderr).toMatch(/to ścieżka maszynerii/);
    expect(bash(repo('ustawienia/x'), 'echo x > .github/workflows/ci.yml').kod).toBe(0);
  });

  it('zwykłe polecenia i zapis poza listami: przepuszcza', () => {
    const k = repo('claude/x');
    expect(bash(k, 'cat .claude/settings.json').kod).toBe(0);
    expect(bash(k, 'echo x > lib/a.ts && git status').kod).toBe(0);
    expect(bash(k, 'cp .claude/settings.json /tmp/kopia.json').kod).toBe(0);
  });

  it.each([
    ['echo x > .claude/settings.json', ['.claude/settings.json']],
    ['echo x >> "scripts/filtr/a.mjs"', ['scripts/filtr/a.mjs']],
    ['ls 2>/dev/null; cat a &> .githooks/pre-push', ['.githooks/pre-push']],
    ['echo x | tee -a .claude/a .claude/b', ['.claude/a', '.claude/b']],
    ["sed -i '' 's/a/b/' eslint.config.mjs", ['s/a/b/', 'eslint.config.mjs']],
    ['cp a.json filtr/zgody.json', ['filtr/zgody.json']],
    ['mv .claude/settings.json x', ['.claude/settings.json', 'x']],
    ['rm -rf .claude', ['.claude']],
    ['git checkout -- .github/CODEOWNERS', ['.github/CODEOWNERS']],
    ['git restore --source=HEAD~1 scripts/ci/x.sh', ['scripts/ci/x.sh']],
    ['git status && pnpm vitest run', []],
  ])('cele zapisu: %s', (polecenie, cele) => {
    expect(celeZapisuBash(polecenie)).toEqual(cele);
  });
});

describe('konfiguracja Claude Code: hook ścieżek chronionych jest wpięty', () => {
  const ustawienia = JSON.parse(readFileSync(join(KATALOG_REPO, '.claude/settings.json'), 'utf8'));
  const komendy = (matcher: string) =>
    (ustawienia.hooks.PreToolUse.find((h: { matcher: string }) => h.matcher === matcher)?.hooks ?? []).map((h: { command: string }) => h.command);

  it('przed edycją i przed poleceniem, obok istniejącego hooka filtra', () => {
    expect(komendy('Edit|Write|MultiEdit|NotebookEdit').join('\n')).toMatch(/scripts\/filtr\/przed-edycja\.sh/);
    const bashowe = komendy('Bash');
    expect(bashowe[0]).toMatch(/scripts\/filtr\/przed-poleceniem\.sh/);
    expect(bashowe.join('\n')).toMatch(/scripts\/filtr\/przed-edycja\.sh/);
  });

  it('skrypt hooka z CLAUDE_PROJECT_DIR uruchamia tę samą logikę', () => {
    const k = repo('claude/x');
    mkdirSync(join(k, '.claude'));
    const wynik = spawnSync('bash', [join(KATALOG_REPO, 'scripts/filtr/przed-edycja.sh')], {
      input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(k, '.claude/settings.json') }, cwd: k }),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: KATALOG_REPO },
    });
    expect(wynik.status).toBe(2);
    expect(wynik.stderr).toMatch(/\[FILTR\]/);
  });
});
