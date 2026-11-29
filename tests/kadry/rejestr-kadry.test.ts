import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { KATALOG_REPO, obszaryPliku, wczytajMape } from '@/scripts/filtr/mapa.mjs';
import { bledyRejestru, wczytajRejestr } from '@/scripts/filtr/rejestr.mjs';

/**
 * Kadry i płace, krok K0 (plan docs/koordynacja/PLAN-KADRY-I-PLACE.md, sekcje
 * 3, 4 (I-4, I-9), 6 i 9): rejestr przepisów płacowych bez liczb, mapa ryzyka
 * dla lib/kadry/ i pusty arkusz złotych przypadków. Nic nie jest podpisane.
 */

const rejestr = wczytajRejestr();
const mapa = wczytajMape();
const kadry = rejestr.przepisy.filter((p: { id: string }) => p.id.startsWith('RP-KADRY-'));

const WYMAGANE = [
  'RP-KADRY-TYTUL-01',
  'RP-KADRY-KOSZTY-01',
  'RP-KADRY-PRZYCHOD-DATA-01',
  'RP-KADRY-ZALICZKA-01',
  'RP-KADRY-ZDROWOTNA-01',
  'RP-KADRY-PLACA-MIN-01',
  'RP-KADRY-LIMIT-PODSTAWY-01',
  'RP-KADRY-DRA-RCA-01',
  'RP-KADRY-PIT-ROCZNE-01',
  'RP-KADRY-ULGA-01',
  'RP-KADRY-CHOROBA-01',
  'RP-KADRY-POTRACENIA-01',
  'RP-KADRY-PPK-01',
  'RP-KADRY-ZGLOSZENIA-01',
  'RP-KADRY-PRZECHOWYWANIE-01',
  'RP-KADRY-TERMINY-01',
  'RP-KADRY-ZAOKR-01',
];

describe('kadry K0: rejestr przepisów płacowych', () => {
  it('ma wszystkie wymagane wpisy', () => {
    const ids = kadry.map((p: { id: string }) => p.id);
    expect(WYMAGANE.filter((id) => !ids.includes(id))).toEqual([]);
  });

  it('wpisy są poza v1, bez podpisu i z pytaniem do księgowej albo prawnika', () => {
    for (const p of kadry) {
      expect(p.stan, p.id).toBe('poza-v1');
      expect(p.sprawdzil, p.id).toEqual({ ksiegowa: null, prawnik: null });
      expect(p.do_rozstrzygniecia, p.id).not.toBeNull();
      expect(p.pewnosc, p.id).not.toBe('wysoka');
      expect(p.obszary, p.id).toContain('kadry.modul');
    }
  });

  it('I-4: reguły nie zawierają kwot, stawek ani procentów', () => {
    for (const p of kadry) {
      const tresc = `${p.regula} ${p.interpretacja ?? ''} ${p.uwagi ?? ''}`;
      expect(tresc, p.id).not.toMatch(/\d[\d\s.,]*\s?(%|zł|gr\b|PLN|proc\.)/);
    }
  });

  it('cały rejestr przechodzi kontrolę spójności', () => {
    const bledy = bledyRejestru({ rejestr, mapa }).filter((b: string) => !b.startsWith('eksport ') && !b.startsWith('parametr '));
    expect(bledy, bledy.join('\n')).toEqual([]);
  });
});

describe('kadry K0: mapa ryzyka', () => {
  it('lib/kadry/ jest obszarem R1', () => {
    const obszary = obszaryPliku(mapa, 'lib/kadry/dowolny.ts');
    expect(obszary.map((o: { id: string }) => o.id)).toContain('kadry.modul');
    expect(obszary.find((o: { id: string }) => o.id === 'kadry.modul')?.poziom).toBe('R1');
  });

  it('I-4: źródła lib/kadry/ nie mają liczb o wartości (3 cyfry i więcej) poza komentarzami', () => {
    const katalog = join(KATALOG_REPO, 'lib/kadry');
    expect(existsSync(katalog)).toBe(true);
    for (const plik of readdirSync(katalog).filter((p) => p.endsWith('.ts'))) {
      const kod = readFileSync(join(katalog, plik), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(kod, plik).not.toMatch(/\b\d{3,}\b/);
    }
  });
});

describe('kadry K0: arkusz złotych przypadków', () => {
  const sciezka = join(KATALOG_REPO, 'docs/ksiegowosc/ZLOTE-PRZYPADKI-KADRY.md');
  const arkusz = existsSync(sciezka) ? readFileSync(sciezka, 'utf8') : '';
  const przypadki = [
    ...Array.from({ length: 10 }, (_, i) => `Z${i + 1}`),
    ...Array.from({ length: 10 }, (_, i) => `P${i + 1}`),
    ...Array.from({ length: 5 }, (_, i) => `PPK${i + 1}`),
    'ZR1',
    'ZR2',
    'ZR3',
  ];

  it('zawiera wszystkie przypadki z sekcji 9 planu', () => {
    expect(arkusz.length).toBeGreaterThan(0);
    expect(przypadki.filter((id) => !new RegExp(`^### ${id}\\b`, 'm').test(arkusz))).toEqual([]);
  });

  it('wyniki są puste, a podpis to „brak” (wartości wpisuje wyłącznie księgowa)', () => {
    expect(arkusz).toMatch(/Podpis księgowej: brak/);
    expect(arkusz).toMatch(/Podpis drugiej osoby: brak/);
    for (const id of przypadki) {
      const sekcja = arkusz.split(new RegExp(`^### ${id}\\b`, 'm'))[1]?.split(/^### /m)[0] ?? '';
      expect(sekcja, id).toMatch(/Wynik: \(do wpisania przez księgową\)/);
    }
  });
});
