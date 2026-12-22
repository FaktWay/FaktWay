// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { powodZmian } from '@/scripts/ci/automat-scalania.mjs';
import { decyduj } from '@/scripts/ci/scalanie-etykieta.mjs';
import { NA_POLECENIE as PILNOWANE_HOOKIEM } from '@/scripts/filtr/umiejetnosci-na-polecenie.mjs';

/**
 * Umiejętności uruchamiane tylko ręcznie (etap 0, D2 w `docs/budowa/etap-0.md`).
 * Model nie może ich wywołać sam: frontmatter `disable-model-invocation: true`.
 * `wydaj` dochodzi z osobnym PR (C2); gdy jest w repo, też musi być ręczna.
 * `nastepne-zadanie` i `wzorce` startują też w sesji otwartej tym poleceniem przez
 * inną sesję, więc zamiast znacznika pilnuje ich hook `przed-umiejetnoscia.sh`
 * (zachowanie: `tests/filtr/hook-umiejetnosci.test.ts`).
 */

const KATALOG = resolve(__dirname, '../../.claude/skills');
const RECZNE = ['naprawa', 'wdrozenie'];
const NA_POLECENIE = ['nastepne-zadanie', 'wzorce'];
const RECZNE_GDY_SA = ['wydaj'];

function frontmatter(nazwa: string): string {
  const tekst = readFileSync(resolve(KATALOG, nazwa, 'SKILL.md'), 'utf8');
  const dopasowanie = /^---\n([\s\S]*?)\n---\n/.exec(tekst);
  if (!dopasowanie) throw new Error(`${nazwa}/SKILL.md bez frontmattera`);
  return dopasowanie[1];
}

function tresc(nazwa: string): string {
  return readFileSync(resolve(KATALOG, nazwa, 'SKILL.md'), 'utf8');
}

describe('umiejętności tylko ręczne', () => {
  const lista = [...RECZNE, ...RECZNE_GDY_SA.filter((n) => existsSync(resolve(KATALOG, n, 'SKILL.md')))];

  it.each(lista)('%s ma disable-model-invocation: true i swoją nazwę', (nazwa) => {
    const fm = frontmatter(nazwa);
    expect(fm).toMatch(new RegExp(`^name: ${nazwa}$`, 'm'));
    expect(fm).toMatch(/^disable-model-invocation: true$/m);
  });

  it.each(NA_POLECENIE)('%s zamiast znacznika ma hook i mówi, co zrobić po odmowie', (nazwa) => {
    expect(frontmatter(nazwa)).toMatch(new RegExp(`^name: ${nazwa}$`, 'm'));
    expect(frontmatter(nazwa)).not.toContain('disable-model-invocation');
    expect(PILNOWANE_HOOKIEM).toContain(nazwa);
    expect(tresc(nazwa)).toContain('scripts/filtr/przed-umiejetnoscia.sh');
    expect(tresc(nazwa)).toContain('nie odtwarzasz tych kroków z pliku ani z pamięci');
  });

  it.each(['nastepne-zadanie', 'naprawa', 'wzorce'])('%s zaczyna od bash scripts/start-sesji.sh', (nazwa) => {
    expect(tresc(nazwa)).toContain('bash scripts/start-sesji.sh');
  });

  it.each(['nastepne-zadanie', 'naprawa', 'wzorce'])('%s nie każe agentowi nadawać zgód', (nazwa) => {
    const t = tresc(nazwa);
    expect(t).not.toMatch(/--add-label\s+zgoda:/);
    expect(t).not.toMatch(/scal-pr\.sh[^\n`]*--zgoda/);
  });

  // Od 2026-12-20 automat scalania działa (B4), plan zadań działa (D2), a `STOP`
  // zapisuje czerwony nocny pełny zestaw E2E w GitHub Actions, bez serwera prób (C1).
  it.each(['nastepne-zadanie', 'naprawa'])('%s nie opisuje stanu sprzed końca etapu 0', (nazwa) => {
    const t = tresc(nazwa);
    expect(t).not.toMatch(/środowisk\w* prób/);
    expect(t).not.toMatch(/dopóki (?:automatu nie ma|nie działa automat)/i);
    expect(t).not.toContain('plan zadań jeszcze nie działa');
    expect(t).toContain('nocny pełny zestaw');
  });

  it('docs/budowa/README.md nie opisuje serwera prób', () => {
    const t = readFileSync(resolve(__dirname, '../../docs/budowa/README.md'), 'utf8');
    expect(t).not.toMatch(/środowisk\w* prób/);
  });

  // Opis scalania w umiejętnościach ma się zgadzać z zachowaniem kodu (Recenzja AI 2 na #1143).
  it('automat pomija PR z maszynerią filtra, tak jak mówi /naprawa', () => {
    expect(tresc('naprawa')).toContain('`powodZmian`');
    for (const plik of ['.claude/skills/naprawa/SKILL.md', '.github/workflows/ci.yml', 'scripts/ci/x.mjs']) {
      expect(powodZmian([{ filename: plik }], []), plik).toMatch(/maszyneria/);
    }
    expect(powodZmian([{ filename: 'lib/faktury/lista.ts' }], [])).toBeNull();
  });

  it('nowy push zdejmuje scal, tak jak mówi /nastepne-zadanie', () => {
    expect(tresc('nastepne-zadanie')).toContain('`decyduj` w `scripts/ci/scalanie-etykieta.mjs`');
    const d = decyduj(
      { action: 'synchronize', sender: { login: 'ktos' }, pull_request: { labels: [{ name: 'scal' }] } },
      [],
    );
    expect(d).toMatchObject({ akcja: 'wylacz', zdejmijEtykiete: true });
  });

  it('nastepne-zadanie mówi, kto scala i co robi PR wyrzucony z kolejki', () => {
    const t = tresc('nastepne-zadanie');
    expect(t).toContain('automat scalania');
    expect(t).toContain('wyrzucony z kolejki');
    expect(t).not.toMatch(/scal-pr\.sh/);
  });
});
