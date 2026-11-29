import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { PARAMETRY_PPK } from '@/lib/kadry/ppk/parametry';

/**
 * K12: I-4 (liczby PPK tylko w rejestrze parametrów), I-9 (rejestr PPK
 * produkcyjnie niepodpisany, więc nic nie liczy) i I-15 (bez porad) dla modułu PPK.
 */
const KATALOG = join(process.cwd(), 'lib/kadry/ppk');
const DOZWOLONE = new Set(['0', '1', '2', '60', '100', '10000']);

const bezKomentarzy = (zrodlo: string) => zrodlo.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

describe('brak stawek PPK w kodzie (I-4)', () => {
  const pliki = readdirSync(KATALOG).filter((p) => p.endsWith('.ts'));
  it('moduł ma pliki', () => expect(pliki.length).toBeGreaterThan(3));

  it.each(pliki)('%s: tylko dozwolone literały liczbowe, teksty bez cyfr i procentów', (plik) => {
    const kod = bezKomentarzy(readFileSync(join(KATALOG, plik), 'utf8'));
    const liczby = kod.replace(/(\d)_(?=\d)/g, '$1').replace(/[A-Za-z_$][A-Za-z0-9_$]*/g, ' ').match(/\d[\d_]*(?:\.\d+)?/g) ?? [];
    expect(liczby.filter((l) => !DOZWOLONE.has(l)), plik).toEqual([]);
    for (const t of kod.match(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []) {
      if (/^'\d{4}-\d{2}-\d{2}'$/.test(t)) continue;
      expect(t, `${plik}: ${t}`).not.toMatch(/\d|%/);
    }
  });
});

describe('rejestr parametrów PPK', () => {
  it('produkcyjnie niepodpisany, każda liczba ze źródłem i datą odczytu', () => {
    expect(PARAMETRY_PPK[2026].ppk.sprawdzila).toBeNull();
    for (const l of Object.values(PARAMETRY_PPK[2026].ppk.liczby)) {
      expect(l.wartosc === null || Number.isInteger(l.wartosc)).toBe(true);
      expect(l.zrodlo).toMatch(/PPK|pracowniczych planach kapitałowych|z pamięci/i);
      expect(l.odczyt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});
