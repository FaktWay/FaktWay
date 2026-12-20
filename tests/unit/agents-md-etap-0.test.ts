import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Etap 0, D1 (docs/budowa/etap-0.md): `AGENTS.md` dla jednej osoby i automatu.
 * Krótki (poniżej 200 linii), bez drugiego konta, bez Codexa i bez reguły,
 * że agent nadaje etykiety zgody (od B2 nadaje je tylko właściciel).
 * Infrastruktura leży w runbooku, a każdy odnośnik w pliku prowadzi do
 * istniejącego pliku.
 */

const ROOT = process.cwd();
const PLIK = 'AGENTS.md';
const tekst = readFileSync(join(ROOT, PLIK), 'utf8');

describe('AGENTS.md (etap 0, D1)', () => {
  it('ma mniej niż 200 linii', () => {
    expect(tekst.trimEnd().split('\n').length).toBeLessThan(200);
  });

  it.each(['Codex', 'codex', 'masloigor', 'Igor'])('nie zawiera „%s”', (slowo) => {
    expect(tekst).not.toContain(slowo);
  });

  it('nie każe agentowi nadawać etykiet zgody', () => {
    expect(tekst).not.toMatch(/nadaje agent/i);
    expect(tekst).not.toMatch(/--add-label\s+zgoda:/);
    expect(tekst).not.toMatch(/--zgoda\b/);
    expect(tekst).not.toMatch(/nadajesz je jeszcze raz/);
    // Reguła wprost: etykiety `zgoda:*` nadaje tylko właściciel.
    expect(tekst).toMatch(/`zgoda:\*`[^\n]*tylko właściciel|tylko właściciel[^\n]*`zgoda:\*`/);
  });

  it('etykiety `wstrzymaj` nie zdejmuje się cudzemu PR (AGENTS.md i scalanie-pr.md)', () => {
    expect(tekst).toMatch(/`wstrzymaj`[^\n]*nie zdejmujesz jej cudzemu PR/);
    const runbook = readFileSync(join(ROOT, 'docs/runbooks/scalanie-pr.md'), 'utf8');
    const kiedy = runbook.slice(runbook.indexOf('## Kiedy wolno scalić PR'), runbook.indexOf('## Procedura'));
    expect(kiedy).toMatch(/`wstrzymaj`[^\n]*nie zdejmujesz jej cudzemu PR/);
  });

  it('`scal` nadaje automat scalania, a `scal-pr.sh` zostaje dla maszynerii filtra (B4)', () => {
    expect(tekst).toContain('.github/workflows/automat-scalania.yml');
    expect(existsSync(join(ROOT, '.github/workflows/automat-scalania.yml'))).toBe(true);
    expect(tekst).toMatch(/Automat pomija PR, który zmienia maszynerię filtra/);
    expect(tekst).not.toMatch(/Do tego czasu agent/);
  });

  it('produkcja tylko z wydania, nocny zespół stoi (C2, A1)', () => {
    expect(tekst).toContain('`wydanie-RRRR-MM-DD`');
    expect(tekst).toMatch(/poza nią agent nigdy nie tworzy, nie przesuwa i nie usuwa `refs\/tags\/wydanie-\*`/);
    expect(tekst).toContain('`NOCNY_STOP=1`');
  });

  it('hook ścieżek chronionych i plan zadań tylko z `planista/*` (D3, D2)', () => {
    expect(tekst).toContain('scripts/filtr/przed-edycja.sh');
    const ustawienia = readFileSync(join(ROOT, '.claude/settings.json'), 'utf8');
    expect(ustawienia).toContain('scripts/filtr/przed-edycja.sh');
    expect(tekst).toMatch(/`planista\/\*` \(jedyna, która zmienia plan zadań/);
    expect(tekst).toContain('/nastepne-zadanie');
    expect(existsSync(join(ROOT, 'docs/budowa/zadania.json'))).toBe(true);
  });

  it('wskazuje start sesji i runbook infrastruktury', () => {
    expect(tekst).toContain('bash scripts/start-sesji.sh');
    expect(tekst).toContain('docs/runbooks/coolify-pulapki.md');
  });

  it('zostawia blok Next.js dopisywany przez `next dev`', () => {
    expect(tekst).toContain('<!-- BEGIN:nextjs-agent-rules -->');
    expect(tekst.trimEnd().endsWith('<!-- END:nextjs-agent-rules -->')).toBe(true);
  });

  it('każdy odnośnik do pliku w repo prowadzi do istniejącego pliku', () => {
    const odnosniki = [...tekst.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map((m) => m[1]).filter((cel) => !/^[a-z]+:/.test(cel));
    expect(odnosniki.length).toBeGreaterThan(0);
    const brakujace = odnosniki.filter((cel) => !existsSync(join(ROOT, dirname(PLIK), cel)));
    expect(brakujace).toEqual([]);
  });
});
