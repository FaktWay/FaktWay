import { describe, expect, it } from 'vitest';

import { pozycjeZPliku, zmianaPozycji } from '@/lib/biuro/pozycje-korekty';
import { parseFa3Xml } from '@/lib/import/fa3-parser';

import { korygowana, plikFa3, wierszKorekty as w } from './helpers/fa3-plik';

/** Z-092: co korekta z pliku FA(3) zmienia w pozycjach faktury. Dane zmyślone. */
const zPliku = (wiersze: string, kwoty: [string, string] = ['-500.00', '-115.00']) => {
  const inv = parseFa3Xml(plikFa3({ rodzaj: 'KOR', wiersze, kwoty, korygowane: korygowana('2026-12-10', 'Z/1', null) }));
  return zmianaPozycji(pozycjeZPliku(inv.correctionLines ?? []), { nettoGr: Math.round(inv.totals.netTotal * 100), vatGr: Math.round(inv.totals.vatTotal * 100) });
};
const W_DOL = { stawki: ['23'], wDol: true, innaStawka: false };

describe('zmiana pozycji w korekcie z pliku FA(3)', () => {
  it.each([
    ['sama różnica', w('A', '-500.00')],
    ['stan przed i po', w('A', '1500.00', { przed: true }) + w('A', '1000.00')],
    ['najpierw wszystkie „przed”, a pozycja bez zmian się nie liczy', w('A', '1500.00', { przed: true }) + w('B', '80.00', { przed: true, stawka: '8' }) + w('B', '80.00', { stawka: '8' }) + w('A', '1000.00')],
    ['usunięta pozycja', w('A', '500.00', { przed: true })],
    ['różnica zero przy pozycji bez zmian', w('A', '-500.00') + w('B', '0.00', { stawka: '8' })],
    ['ceny brutto', w('A', '1845.00', { przed: true, pole: 'P_11A' }) + w('A', '1230.00', { pole: 'P_11A' })],
    ['z VAT przy pozycji', w('A', '-500.00', { vat: '-115.00' })],
  ])('każda pozycja w dół: %s', (_, wiersze) => {
    expect(zPliku(wiersze)).toEqual(W_DOL);
  });

  it.each([
    ['jedna pozycja w górę', w('A', '-600.00') + w('B', '100.00'), { ...W_DOL, wDol: false }],
    ['jedna pozycja w górę, stan przed i po', w('A', '1500.00', { przed: true }) + w('A', '900.00') + w('B', '100.00', { przed: true }) + w('B', '200.00'), { ...W_DOL, wDol: false }],
    ['niższe netto, a VAT pozycji bez zmian', w('A', '-500.00', { vat: '0.00' }), { ...W_DOL, wDol: false }],
    ['„przed” zapisane jako minus, bez znacznika', w('A', '-1500.00') + w('A', '1000.00'), { ...W_DOL, wDol: false }],
    ['zmiana stawki', w('A', '1500.00', { przed: true }) + w('A', '1000.00', { stawka: '8' }), { stawki: ['23', '8'], wDol: true, innaStawka: true }],
    ['zmiana nazwy: usunięta i dopisana', w('A', '1500.00', { przed: true }) + w('B', '1000.00'), { stawki: ['23'], wDol: false, innaStawka: true }],
  ])('%s', (_, wiersze, wynik) => {
    expect(zPliku(wiersze)).toEqual(wynik);
  });

  it.each([
    ['bez pozycji', ''],
    ['same pozycje bez zmian', w('A', '100.00', { przed: true }) + w('A', '100.00')],
    ['dwie zmienione pozycje o jednej nazwie', w('A', '900.00', { przed: true }) + w('A', '800.00', { przed: true }) + w('A', '700.00') + w('A', '500.00')],
    ['nazwa jak przy pozycji bez zmian: 100 → 200 i 200 → 50 wygląda jak 100 → 50', w('A', '100.00', { przed: true }) + w('A', '200.00') + w('A', '200.00', { przed: true }) + w('A', '50.00'), ['-50.00', '-11.50'] as [string, string]],
    ['pozycje nie dają kwoty korekty', w('A', '1500.00', { przed: true }) + w('A', '1100.00')],
    ['netto przy jednej, brutto przy drugiej', w('A', '-250.00') + w('B', '-307.50', { pole: 'P_11A' })],
    ['VAT tylko przy jednej', w('A', '-250.00', { vat: '-57.50' }) + w('B', '-250.00')],
    ['kwota nie do odczytania', w('A', 'pięćset')],
  ] as [string, string, [string, string]?][])('nie wiemy: %s', (_, wiersze, kwoty) => {
    expect(zPliku(wiersze, kwoty)).toBeNull();
  });

  it('kwoty korekty nie znamy: zmiany też nie; zwykła faktura nie ma pozycji korekty', () => {
    expect(zmianaPozycji([{ nazwa: 'A', stawka: '23', nettoGr: -1 }], { nettoGr: null, vatGr: null })).toBeNull();
    expect(parseFa3Xml(plikFa3())).not.toHaveProperty('correctionLines');
  });
});
