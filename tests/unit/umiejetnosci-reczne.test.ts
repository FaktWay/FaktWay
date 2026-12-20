// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ZGODA_FILTRA } from '@/scripts/filtr/straz.mjs';

/**
 * Umiejętności uruchamiane tylko ręcznie (etap 0, D2 w `docs/budowa/etap-0.md`).
 * Model nie może ich wywołać sam: frontmatter `disable-model-invocation: true`.
 * `wydaj` dochodzi z osobnym PR (C2); gdy jest w repo, też musi być ręczna.
 */

const KATALOG = resolve(__dirname, '../../.claude/skills');
const RECZNE = ['nastepne-zadanie', 'naprawa', 'wdrozenie'];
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

  it.each(['nastepne-zadanie', 'naprawa'])('%s zaczyna od bash scripts/start-sesji.sh', (nazwa) => {
    expect(tresc(nazwa)).toContain('bash scripts/start-sesji.sh');
  });

  it.each(['nastepne-zadanie', 'naprawa'])('%s nie każe agentowi nadawać zgód', (nazwa) => {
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

  // Opis scalania w umiejętnościach ma wskazywać kod, który go pilnuje (Recenzja AI 2 na #1143).
  it('naprawa podaje dokładną etykietę zgody filtra i bramkę, która bez niej nie przepuszcza', () => {
    const t = tresc('naprawa');
    expect(t).toContain(`\`${ZGODA_FILTRA}\``);
    expect(t).toContain('„Filtr: straż”');
    expect(t).toContain('`powodZmian`');
    const automat = readFileSync(resolve(__dirname, '../../scripts/ci/automat-scalania.mjs'), 'utf8');
    expect(automat).toMatch(/import \{ MASZYNERIA \} from '\.\.\/filtr\/straz\.mjs'/);
    expect(automat).toMatch(/export function powodZmian/);
  });

  it('nastepne-zadanie wskazuje skrypt, który przy nowym pushu zdejmuje scal', () => {
    expect(tresc('nastepne-zadanie')).toContain('`scripts/ci/scalanie-etykieta.mjs`');
    const wf = readFileSync(resolve(__dirname, '../../.github/workflows/scalanie-na-etykiete.yml'), 'utf8');
    expect(wf).toContain('synchronize');
    expect(wf).toContain('node scripts/ci/scalanie-etykieta.mjs');
  });

  it('nastepne-zadanie mówi, kto scala i co robi PR wyrzucony z kolejki', () => {
    const t = tresc('nastepne-zadanie');
    expect(t).toContain('automat scalania');
    expect(t).toContain('wyrzucony z kolejki');
    expect(t).not.toMatch(/scal-pr\.sh/);
  });
});
