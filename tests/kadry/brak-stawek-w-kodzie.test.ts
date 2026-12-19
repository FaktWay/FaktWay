import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * I-4: żadnych stawek, progów ani kwot w kodzie silnika i w jego tekstach.
 * Dozwolone tylko stałe jednostek (0, 1, 2, 60 minut, 100 groszy, 10000 pb).
 * Liczby żyją wyłącznie w `lib/kadry/parametry/`.
 */
const KATALOG = join(process.cwd(), 'lib/kadry/rachunek');
const DOZWOLONE = new Set(['0', '1', '2', '60', '100', '10000']);

function bezKomentarzy(zrodlo: string): string {
  return zrodlo.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('brak stawek w kodzie (I-4)', () => {
  const pliki = readdirSync(KATALOG).filter((p) => p.endsWith('.ts'));

  it('katalog silnika istnieje i ma pliki', () => {
    expect(pliki.length).toBeGreaterThan(2);
  });

  it.each(pliki)('%s: tylko dozwolone literały liczbowe', (plik) => {
    const kod = bezKomentarzy(readFileSync(join(KATALOG, plik), 'utf8'));
    const bezSeparatorow = kod.replace(/(\d)_(?=\d)/g, '$1');
    const bezIdentyfikatorow = bezSeparatorow.replace(/[A-Za-z_$][A-Za-z0-9_$]*/g, ' ');
    const liczby = (bezIdentyfikatorow.match(/\d[\d_]*(?:\.\d+)?/g) ?? []);
    const niedozwolone = liczby.filter((l) => !DOZWOLONE.has(l));
    expect(niedozwolone, `${plik}: ${niedozwolone.join(', ')}`).toEqual([]);
  });

  it('teksty w silniku nie zawierają cyfr ani znaku procentu', () => {
    for (const plik of pliki) {
      const kod = bezKomentarzy(readFileSync(join(KATALOG, plik), 'utf8'));
      const teksty = kod.match(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? [];
      for (const t of teksty) {
        if (/^'\d{4}-\d{2}-\d{2}'$/.test(t)) continue;
        expect(t, `${plik}: ${t}`).not.toMatch(/\d|%/);
      }
    }
  });
});
