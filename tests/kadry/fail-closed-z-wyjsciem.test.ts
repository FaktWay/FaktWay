import { describe, expect, it } from 'vitest';
import { PARAMETRY_KADR } from '@/lib/kadry/parametry';
import { policzRachunek } from '@/lib/kadry/rachunek/silnik';
import { REJESTR_PODPISANY, wejscie } from './pomocnicze';

/**
 * I-9: brak danych albo niepotwierdzony parametr = brak kwoty. Komunikat ma
 * nazwę dokumentu i to, co klient ma zrobić; operator ma ścieżkę. Bez cyfr
 * w komunikacie (I-4) i bez trybu rozkazującego o pieniądzach (I-15).
 */
const PRZYPADKI: Array<[string, ReturnType<typeof wejscie>]> = [
  ['brak_tytulu', wejscie({ tytul: null })],
  ['brak_podstawy_innego_tytulu', wejscie({ tytul: 'inny_tytul' })],
  ['brak_decyzji_chorobowe', wejscie({ chorobowe: null })],
  ['brak_ulgi_dla_mlodych', wejscie({ ulgaDlaMlodych: null })],
  ['brak_rodzaju_kosztow', wejscie({ koszty: null })],
  ['brak_informacji_o_pracodawcy', wejscie({ naRzeczWlasnegoPracodawcy: null })],
  ['wlasny_pracodawca', wejscie({ naRzeczWlasnegoPracodawcy: true })],
  ['nieprawidlowe_dane', wejscie({ przychodGr: 0 })],
  ['przychod_do_progu', wejscie({ przychodGr: 20_000 })],
  ['limit_kosztow_autorskich', wejscie({ koszty: 'autorskie', przychodGr: 1_000_000, dotychczas: { podstawaLimituSpolecznychGr: 0, kosztyAutorskieGr: 11_900_000, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 } })],
  ['limit_ulgi_dla_mlodych', wejscie({ ulgaDlaMlodych: true, tytul: 'uczen_student', chorobowe: null, przychodGr: 9_000_000 })],
  ['brak_roku', wejscie({ dataWyplaty: '2031-01-10' })],
];

describe('fail-closed z wyjściem (I-9)', () => {
  it.each(PRZYPADKI)('%s: odmowa z nazwą dokumentu, wyjściem dla klienta i ścieżką operatora', (powod, w) => {
    const wynik = policzRachunek(w, REJESTR_PODPISANY);
    expect(wynik.ok).toBe(false);
    if (wynik.ok) return;
    expect(wynik.odmowa.powod).toBe(powod);
    expect(wynik.odmowa.komunikat).toMatch(/Rachunek do umowy/);
    expect(wynik.odmowa.komunikat.length).toBeGreaterThan(60);
    expect(wynik.odmowa.komunikat).not.toMatch(/\d/);
    expect(wynik.odmowa.operator).toMatch(/lib\/kadry|PR|runbook|księgow/i);
    expect(wynik.odmowa.operator.length).toBeGreaterThan(20);
  });

  it('niepotwierdzone parametry (brak podpisu księgowej) dają brak kwoty z wyjściem, także dla poprawnych danych', () => {
    const wynik = policzRachunek(wejscie(), PARAMETRY_KADR);
    expect(wynik.ok).toBe(false);
    if (wynik.ok) return;
    expect(wynik.odmowa.powod).toBe('niesprawdzone');
    expect(wynik.odmowa.komunikat).toMatch(/Rachunek do umowy/);
    expect(wynik.odmowa.operator).toMatch(/sprawdzila/);
  });

  it('wejście domyślne (rejestr produkcyjny) nigdy nie liczy przed podpisem księgowej', () => {
    const wynik = policzRachunek(wejscie());
    expect(wynik.ok).toBe(false);
  });

  it('liczba bez wartości w rejestrze blokuje kwotę', () => {
    const b = PARAMETRY_KADR[2026];
    const rejestr = {
      2026: {
        ...b,
        placa: { ...b.placa, sprawdzila: { kto: 'x', data: '2026-11-29' } },
        skladki: { ...b.skladki, sprawdzila: { kto: 'x', data: '2026-11-29' }, liczby: { ...b.skladki.liczby, zdrowotna: { ...b.skladki.liczby.zdrowotna, wartosc: null } } },
        podatek: { ...b.podatek, sprawdzila: { kto: 'x', data: '2026-11-29' } },
      },
    };
    const wynik = policzRachunek(wejscie(), rejestr);
    expect(wynik.ok).toBe(false);
    if (!wynik.ok) expect(wynik.odmowa.powod).toBe('brak_liczby');
  });
});
