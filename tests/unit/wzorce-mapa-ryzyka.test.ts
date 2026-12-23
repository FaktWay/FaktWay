import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { KATALOG_REPO, klasyfikujPlik, pasujeDoWzorca, plikiRepozytorium, porownajMapy, poziomZeSciezki, silaPoziomu, wczytajMape } from '@/scripts/filtr/mapa.mjs';
import { WIEDZA } from '@/scripts/filtr/straz.mjs';

/**
 * Manifest reguł księgowej AI w mapie ryzyka. Ścieżka `filtr/wzorce/**` weszła
 * do obszaru `wiedza.wzorce` razem z pierwszym plikiem, bo wzorzec bez pliku
 * jest martwy (`tests/filtr/mapa.test.ts`). Tu: że ta linia tylko podnosi poziom.
 */
const MANIFEST = 'filtr/wzorce/manifest.json';
const WZORZEC = 'filtr/wzorce/**';

type Obszar = { id: string; sciezki: string[] };

const mapa = wczytajMape();
const bezLinii = {
  ...mapa,
  obszary: mapa.obszary.map((o: Obszar) => ({ ...o, sciezki: o.sciezki.filter((s) => s !== WZORZEC) })),
};
const tresc = readFileSync(join(KATALOG_REPO, MANIFEST), 'utf8');
const poziom = (m: typeof mapa) => klasyfikujPlik(m, MANIFEST, { tresc }).poziom;

describe('manifest reguł księgowej AI w mapie ryzyka', () => {
  it('stoi na liście WIEDZA straży, a mapa daje mu R1', () => {
    expect(WIEDZA.filter((w: string) => pasujeDoWzorca(w, MANIFEST))).toEqual([WZORZEC]);
    expect(poziomZeSciezki(mapa, MANIFEST)).toBe('R1');
    expect(poziom(mapa)).toBe('R1');
  });

  it('bez linii w mapie miałby poziom niższy, więc linia zaostrza filtr', () => {
    expect(silaPoziomu(poziom(bezLinii))).toBeLessThan(silaPoziomu(poziom(mapa)));
    expect(poziom(bezLinii)).toBe('R0');
  });

  it('dopisanie linii niczego w mapie nie osłabia, a jej usunięcie tak', () => {
    const pliki = plikiRepozytorium();
    expect(porownajMapy(bezLinii, mapa, pliki)).toEqual([]);
    expect(porownajMapy(mapa, bezLinii, pliki)).toContain(`obszar wiedza.wzorce: usunięta ścieżka ${WZORZEC}`);
  });
});
