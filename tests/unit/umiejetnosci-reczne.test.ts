// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Umiejętności uruchamiane tylko ręcznie (etap 0, D2 w `docs/budowa/etap-0.md`).
 * Model nie może ich wywołać sam: frontmatter `disable-model-invocation: true`.
 * `wydaj` dochodzi z osobnym PR (C2); gdy jest w repo, też musi być ręczna.
 */

const KATALOG = resolve(__dirname, '../../.claude/skills');
const RECZNE = ['nastepne-zadanie', 'naprawa', 'wdrozenie', 'wzorce'];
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

  it.each(['nastepne-zadanie', 'naprawa', 'wzorce'])('%s zaczyna od bash scripts/start-sesji.sh', (nazwa) => {
    expect(tresc(nazwa)).toContain('bash scripts/start-sesji.sh');
  });

  it.each(['nastepne-zadanie', 'naprawa', 'wzorce'])('%s nie każe agentowi nadawać zgód', (nazwa) => {
    const t = tresc(nazwa);
    expect(t).not.toMatch(/--add-label\s+zgoda:/);
    expect(t).not.toMatch(/scal-pr\.sh[^\n`]*--zgoda/);
  });
});
