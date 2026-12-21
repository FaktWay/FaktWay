import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { KATALOG_REPO, plikiRepozytorium, poziomZeSciezki, wczytajMape } from '@/scripts/filtr/mapa.mjs';
import { naruszeniaPliku, otwarteFz } from '@/scripts/filtr/reguly.mjs';

/**
 * U10: wyrocznia filtra (`tests/filtr/wyrocznia/**`, WIEDZA w straży) miała
 * w mapie ryzyka R0, więc hook przed pushem (`.githooks/pre-push`) nie
 * uruchamiał przy jej zmianie testów filtra; zatrzymywała ją dopiero
 * „Filtr: straż” w CI. Teraz R1, tak jak złote pliki (#1144). Wyrocznia to
 * niezależne obliczenia (liczy celowo inaczej niż kod aplikacji), więc reguły
 * statyczne kodu R1 jej nie obejmują: ich wynik zostaje taki jak przy R0.
 */

const mapa = wczytajMape();
const wyrocznia = plikiRepozytorium().filter((plik: string) => plik.startsWith('tests/filtr/wyrocznia/'));

describe('U10: wyrocznia filtra ma R1 w mapie hooka', () => {
  it('każdy plik wyroczni (kod i specyfikacje) ma poziom R1', () => {
    expect(wyrocznia).toContain('tests/filtr/wyrocznia/odsetki.ts');
    expect(wyrocznia).toContain('tests/filtr/wyrocznia/SPEC-vat.md');
    expect(wyrocznia.filter((plik: string) => poziomZeSciezki(mapa, plik) !== 'R1')).toEqual([]);
  });

  it('reguły statyczne kodu R1 nie liczą naruszeń w wyroczni (jak przy R0)', () => {
    const kontekst = { otwarteFz: otwarteFz() };
    const kod = wyrocznia.filter((plik: string) => /\.(?:ts|mjs|js)$/.test(plik) && !/\.test\./.test(plik));
    expect(kod.length).toBeGreaterThan(0);
    const naruszenia = kod.flatMap((plik: string) =>
      naruszeniaPliku(plik, readFileSync(join(KATALOG_REPO, plik), 'utf8'), { mapa, kontekst }).map((n: { regula: string }) => `${plik}: ${n.regula}`),
    );
    expect(naruszenia).toEqual([]);
  });

  it('ten sam kod poza wyrocznią w obszarze R1 dalej łamie regułę kwot', () => {
    const kontekst = { otwarteFz: new Set<string>() };
    const regulyPliku = (plik: string) =>
      naruszeniaPliku(plik, 'const zl = Math.round(kwota * 100) / 100;\n', { mapa, kontekst }).map((n: { regula: string }) => n.regula);
    expect(poziomZeSciezki(mapa, 'lib/ksiegowosc/parametry/x.ts')).toBe('R1');
    expect(regulyPliku('lib/ksiegowosc/parametry/x.ts')).toContain('kwoty-bez-float');
    expect(regulyPliku('tests/filtr/wyrocznia/x.ts')).not.toContain('kwoty-bez-float');
  });
});
