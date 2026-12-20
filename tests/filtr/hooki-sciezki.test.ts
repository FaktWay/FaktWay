import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { KATALOG_REPO } from '@/scripts/filtr/mapa.mjs';
import { celeZapisuBash } from '@/scripts/filtr/sciezki-chronione.mjs';

const BEZ_ROZROZNIANIA_LITER = tmpdir() !== tmpdir().toUpperCase() && existsSync(tmpdir().toUpperCase());

// Ten plik zakłada repozytoria tymczasowe. Procesy dostają środowisko bez
// zmiennych gita, więc `git init` nie trafi do prawdziwego repo, gdy vitest
// uruchamia hook przed pushem (`tests/unit/testy-git-izolacja.test.ts`).
const BEZ_GIT = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))) as NodeJS.ProcessEnv;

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

const ENV_GIT = { ...BEZ_GIT, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: ENV_GIT, stdio: 'pipe' });

/** Repozytorium tymczasowe na podanej gałęzi (bez commita: HEAD wskazuje gałąź). */
function repo(galaz: string) {
  const katalog = mkdtempSync(join(tmpdir(), 'filtr-sciezki-'));
  tymczasowe.push(katalog);
  git(katalog, 'init', '-q', '-b', galaz);
  return katalog;
}

function hook(wejscie: Record<string, unknown>, katalogProjektu: string, env: Record<string, string> = {}) {
  const wynik = spawnSync(process.execPath, [SKRYPT], {
    input: JSON.stringify(wejscie),
    encoding: 'utf8',
    env: { ...BEZ_GIT, CLAUDE_PROJECT_DIR: katalogProjektu, ...env },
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
    ['git -C ../inne checkout -- .claude/a', ['../inne/.claude/a']],
    ["cat > a <<'EOF'\nrm -rf .claude\nEOF\nrm b", ['a', 'b']],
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

  it('Bash wołany z --bash; edycja bez flagi', () => {
    expect(komendy('Bash').find((k: string) => /przed-edycja/.test(k))).toMatch(/przed-edycja\.sh" --bash$/);
    expect(komendy('Edit|Write|MultiEdit|NotebookEdit')[0]).toMatch(/przed-edycja\.sh"$/);
  });
});

/** Projekt jak FaktWay: repo z dowiązaniem scripts/filtr do prawdziwych skryptów (moduły rozwiązują się do repo). */
function projekt(galaz: string) {
  const k = repo(galaz);
  mkdirSync(join(k, 'scripts'));
  symlinkSync(join(KATALOG_REPO, 'scripts/filtr'), join(k, 'scripts/filtr'));
  return k;
}

function skrypt(katalogProjektu: string, wejscie: string, tryb: string[] = [], env: Record<string, string> = {}) {
  const wynik = spawnSync('/bin/bash', [join(KATALOG_REPO, 'scripts/filtr/przed-edycja.sh'), ...tryb], {
    input: wejscie,
    encoding: 'utf8',
    env: { ...BEZ_GIT, CLAUDE_PROJECT_DIR: katalogProjektu, ...env },
  });
  return { kod: wynik.status, stderr: wynik.stderr };
}

describe('skrypt hooka: awaria hooka blokuje edycję, nie blokuje Bash', () => {
  const edycja = (k: string) => JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(k, 'lib/a.ts') }, cwd: k });
  const polecenie = (k: string) => JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: k });

  it('z CLAUDE_PROJECT_DIR uruchamia tę samą logikę', () => {
    const k = projekt('claude/x');
    const wynik = skrypt(k, JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(k, '.claude/settings.json') }, cwd: k }));
    expect(wynik.kod).toBe(2);
    expect(wynik.stderr).toMatch(/\[FILTR\] Zmiana zablokowana/);
    expect(skrypt(k, edycja(k)).kod).toBe(0);
  });

  it('błąd składni w skrypcie, brak skryptu, brak node, wejście nie-JSON: edycja odmowa, Bash przepuszcza', () => {
    const zepsuty = repo('claude/x');
    mkdirSync(join(zepsuty, 'scripts/filtr'), { recursive: true });
    writeFileSync(join(zepsuty, 'scripts/filtr/sciezki-chronione.mjs'), 'export const = ;\n');
    const brak = repo('claude/x');
    const dobry = projekt('claude/x');
    const przypadki: Array<[string, string, Record<string, string>]> = [
      [zepsuty, edycja(zepsuty), {}],
      [brak, edycja(brak), {}],
      [dobry, edycja(dobry), { PATH: '/nieistniejacy' }],
      [dobry, 'to nie JSON', {}],
    ];
    for (const [k, wejscie, env] of przypadki) {
      const wynik = skrypt(k, wejscie, [], env);
      expect(wynik.kod, wejscie).toBe(2);
      expect(wynik.stderr).toMatch(/hook ścieżek chronionych nie zadziałał[\s\S]*docs\/runbooks\/filtr\.md/);
      expect(skrypt(k, k === dobry && wejscie !== edycja(dobry) ? 'to nie JSON' : polecenie(k), ['--bash'], env).kod).toBe(0);
    }
  });
});

describe('repozytorium, wielkość liter, pliki ignorowane, rebase', () => {
  it('inne repozytorium niż projekt: przepuszcza; worktree tego samego repo: odmowa', () => {
    const glowne = repo('claude/x');
    const inne = repo('claude/x');
    const wynik = hook({ tool_name: 'Write', tool_input: { file_path: join(inne, '.claude/settings.json') }, cwd: glowne }, glowne);
    expect(wynik.kod).toBe(0);

    git(glowne, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    const drzewo = join(glowne, '..', `${basename(glowne)}-drzewo`);
    tymczasowe.push(drzewo);
    git(glowne, 'worktree', 'add', '-q', '-b', 'claude/y', drzewo);
    expect(hook({ tool_name: 'Write', tool_input: { file_path: join(drzewo, '.claude/settings.json') }, cwd: glowne }, glowne).kod).toBe(2);
    const zDrzewa = hook({ tool_name: 'Write', tool_input: { file_path: join(glowne, 'scripts/ci/a.sh') }, cwd: drzewo }, drzewo);
    expect(zDrzewa.kod).toBe(2);
  });

  // Tylko na systemie plików bez rozróżniania liter (macOS); na Linuksie (CI)
  // druga pisownia to inny, nieistniejący katalog, więc przypadku nie ma.
  it.runIf(BEZ_ROZROZNIANIA_LITER)('zmiana wielkości liter nad katalogiem repo nie omija listy (system plików bez rozróżniania liter)', () => {
    const k = repo('claude/x');
    const inaczej = k.replace(/filtr-sciezki-/, 'FILTR-SCIEZKI-');
    expect(existsSync(inaczej)).toBe(true);
    const wynik = hook({ tool_name: 'Write', tool_input: { file_path: join(inaczej, '.claude/settings.json') }, cwd: k }, k);
    expect(wynik.kod).toBe(2);
  });

  it('plik ignorowany przez git pod .claude: przepuszcza, poza settings.local.json', () => {
    const k = repo('claude/x');
    writeFileSync(join(k, '.gitignore'), '.claude/*\n!.claude/settings.json\n');
    expect(zapis(k, '.claude/launch.json').kod).toBe(0);
    expect(zapis(k, '.claude/settings.local.json').kod).toBe(2);
    expect(zapis(k, '.claude/settings.json').kod).toBe(2);
  });

  it('rebase (odłączony HEAD): gałąź z rebase-merge/head-name i rebase-apply/head-name', () => {
    const k = repo('claude/x');
    git(k, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    git(k, 'checkout', '-q', '--detach');
    mkdirSync(join(k, '.git/rebase-merge'));
    writeFileSync(join(k, '.git/rebase-merge/head-name'), 'refs/heads/ustawienia/x\n');
    expect(zapis(k, '.claude/settings.json').kod).toBe(0);
    writeFileSync(join(k, '.git/rebase-merge/head-name'), 'refs/heads/claude/x\n');
    const wynik = zapis(k, '.claude/settings.json');
    expect(wynik.kod).toBe(2);
    expect(wynik.stderr).toMatch(/na gałęzi claude\/x/);
    rmSync(join(k, '.git/rebase-merge'), { recursive: true });
    mkdirSync(join(k, '.git/rebase-apply'));
    writeFileSync(join(k, '.git/rebase-apply/head-name'), 'refs/heads/ustawienia/x\n');
    expect(zapis(k, '.claude/settings.json').kod).toBe(0);
  });
});

describe('Bash: fałszywe odmowy i proste obejścia', () => {
  const bash = (katalog: string, command: string) => hook({ tool_name: 'Bash', tool_input: { command }, cwd: katalog }, katalog);

  it('treść here-doc, cudzysłów z ukośnikiem i git -C do innego katalogu: przepuszcza', () => {
    const k = repo('claude/x');
    expect(bash(k, "cat > /tmp/opis.md <<'EOF'\necho x > .claude/settings.json\nEOF\ngit status")).toEqual({ kod: 0, stderr: '' });
    expect(bash(k, 'git commit -m "$(cat <<-EOF\n\trm -rf .claude\n\tEOF\n)"').kod).toBe(0);
    expect(bash(k, 'echo "a \\"b > .claude/settings.json\\" c" > /tmp/x').kod).toBe(0);
    expect(bash(k, 'git -C /tmp/inne checkout -- .claude/settings.json').kod).toBe(0);
    expect(bash(k, 'git -C . checkout -- .claude/settings.json').kod).toBe(2);
    expect(bash(k, "cat <<'EOF' > .claude/settings.json\nx\nEOF").kod).toBe(2);
  });

  it('katalog nadrzędny ścieżek chronionych: odmowa', () => {
    const k = repo('claude/x');
    for (const katalog of ['.github', 'scripts', 'filtr', 'lib/ksef/schemas']) mkdirSync(join(k, katalog), { recursive: true });
    for (const polecenie of ['rm -rf .github', 'rm -rf scripts', 'mv scripts x', 'git checkout HEAD~1 -- scripts', 'rm -r filtr', 'rm -rf lib/ksef']) {
      expect(bash(k, polecenie).kod, polecenie).toBe(2);
    }
    expect(bash(k, 'rm -rf lib/ksef/inne').kod).toBe(0);
  });

  it('korzeń repozytorium projektu: odmowa także na ustawienia/*; ignorowany katalog pod .claude: przepuszcza', () => {
    const k = repo('ustawienia/x');
    mkdirSync(join(k, 'scripts'));
    for (const polecenie of ['rm -rf .', 'git checkout main -- .', 'git restore --source=HEAD~3 .', 'rm -rf "$CLAUDE_PROJECT_DIR"']) {
      const wynik = bash(k, polecenie);
      expect(wynik.kod, polecenie).toBe(2);
      expect(wynik.stderr).toMatch(/to ścieżka wiedzy/);
    }
    expect(hook({ tool_name: 'Bash', tool_input: { command: 'rm -rf ..' }, cwd: join(k, 'scripts') }, k).kod).toBe(2);
    writeFileSync(join(k, '.gitignore'), '.claude/*\n');
    mkdirSync(join(k, '.claude/cache/a'), { recursive: true });
    expect(bash(k, 'rm -rf .claude/cache').kod).toBe(0);
  });

  it('`<<` bez zamykającego tagu (arytmetyka) nie ukrywa dalszych linii', () => {
    const k = repo('claude/x');
    expect(bash(k, 'x=$((1<<2))\necho x > .claude/settings.json').kod).toBe(2);
  });

  it('~, $HOME, $PWD, ${PWD} i $CLAUDE_PROJECT_DIR są rozwijane', () => {
    const k = repo('claude/x');
    for (const polecenie of [
      'echo x > $PWD/.claude/settings.json',
      'echo x > "${PWD}/.claude/settings.json"',
      'echo x > "$CLAUDE_PROJECT_DIR/.claude/settings.json"',
    ]) {
      expect(bash(k, polecenie).kod, polecenie).toBe(2);
    }
    for (const polecenie of ['echo x > ~/.claude/settings.json', 'echo x > $HOME/.claude/a', 'echo x > ${HOME}/.claude/a']) {
      expect(hook({ tool_name: 'Bash', tool_input: { command: polecenie }, cwd: k }, k, { HOME: k }).kod, polecenie).toBe(2);
    }
    expect(hook({ tool_name: 'Bash', tool_input: { command: 'echo x > $HOMEX/.claude/a' }, cwd: k }, k, { HOME: k }).kod).toBe(0);
  });
});
