import { describe, expect, it } from 'vitest';
import { policzRachunek } from '@/lib/kadry/rachunek/silnik';
import { REJESTR_PODPISANY, wejscie } from './pomocnicze';

/**
 * K3 (PLAN-KADRY-I-PLACE.md, sekcja 9: Z1-Z10). Wartości policzone ręcznie
 * z przepisów, nie z kodu. Księgowa kadrowa potwierdza je osobno (B4), więc
 * to NIE są złote przypadki urzędowe, tylko niezależna kontrola arytmetyki.
 */
function ok(w: ReturnType<typeof wejscie>) {
  const wynik = policzRachunek(w, REJESTR_PODPISANY);
  if (!wynik.ok) throw new Error(`odmowa: ${wynik.odmowa.powod}`);
  return wynik.rachunek;
}

describe('rachunek zlecenia i dzieła, przykłady Z1-Z10', () => {
  it('Z1 zlecenie, jedyny tytuł, pełne składki z chorobowym', () => {
    const r = ok(wejscie());
    expect(r.emerytalnaGr).toBe(48_800);
    expect(r.rentowaGr).toBe(7_500);
    expect(r.chorobowaGr).toBe(12_250);
    expect(r.zdrowotnaGr).toBe(38_831);
    expect(r.kosztyGr).toBe(86_290);
    expect(r.podstawaZaliczkiGr).toBe(345_200);
    expect(r.zaliczkaGr).toBe(41_400);
    expect(r.nettoGr).toBe(351_219);
  });

  it('Z1 bez chorobowego', () => {
    const r = ok(wejscie({ chorobowe: false }));
    expect(r.chorobowaGr).toBe(0);
    expect(r.emerytalnaGr).toBe(48_800);
  });

  it('Z2 zlecenie przy etacie co najmniej w płacy minimalnej: bez składek społecznych, zdrowotna jest', () => {
    const r = ok(wejscie({ tytul: 'inny_tytul', podstawaInnegoTytuluGr: 600_000, chorobowe: null }));
    expect(r.emerytalnaGr + r.rentowaGr + r.chorobowaGr).toBe(0);
    expect(r.zdrowotnaGr).toBe(45_000);
    expect(r.zaliczkaGr).toBe(48_000);
    expect(r.nettoGr).toBe(407_000);
  });

  it('Z2 zlecenie przy etacie poniżej płacy minimalnej: składki od części dopełniającej', () => {
    const r = ok(wejscie({ tytul: 'inny_tytul', podstawaInnegoTytuluGr: 300_000, chorobowe: false }));
    expect(r.podstawaSpolecznaGr).toBe(180_600);
    expect(r.emerytalnaGr).toBe(17_627);
    expect(r.rentowaGr).toBe(2_709);
    expect(r.zdrowotnaGr).toBe(43_170);
    expect(r.podstawaZaliczkiGr).toBe(383_700);
    expect(r.zaliczkaGr).toBe(46_000);
    expect(r.nettoGr).toBe(390_494);
  });

  it('Z3 uczeń lub student w wieku z oświadczenia: bez składek, podatek bez ulgi dla młodych, gdy jej nie ma', () => {
    const r = ok(wejscie({ tytul: 'uczen_student', chorobowe: null }));
    expect(r.emerytalnaGr + r.rentowaGr + r.chorobowaGr + r.zdrowotnaGr).toBe(0);
    expect(r.zaliczkaGr).toBe(48_000);
    expect(r.nettoGr).toBe(452_000);
  });

  it('Z3 z ulgą dla młodych zaliczka zero i przychód zwolniony', () => {
    const r = ok(wejscie({ tytul: 'uczen_student', chorobowe: null, ulgaDlaMlodych: true }));
    expect(r.zaliczkaGr).toBe(0);
    expect(r.nettoGr).toBe(500_000);
    expect(r.zwolnionyZPitGr).toBe(500_000);
  });

  it('Z4 emeryt lub rencista: tylko zdrowotna', () => {
    const r = ok(wejscie({ tytul: 'emeryt_rencista', chorobowe: null }));
    expect(r.emerytalnaGr + r.rentowaGr + r.chorobowaGr).toBe(0);
    expect(r.zdrowotnaGr).toBe(45_000);
    expect(r.nettoGr).toBe(407_000);
  });

  it('Z5 dzieło ze zwykłymi kosztami: bez składek', () => {
    const r = ok(wejscie({ typUmowy: 'dzielo', tytul: null, chorobowe: null, przychodGr: 1_000_000 }));
    expect(r.zdrowotnaGr + r.emerytalnaGr).toBe(0);
    expect(r.kosztyGr).toBe(200_000);
    expect(r.zaliczkaGr).toBe(96_000);
    expect(r.nettoGr).toBe(904_000);
  });

  it('Z6 dzieło z prawami autorskimi: koszty podwyższone', () => {
    const r = ok(wejscie({ typUmowy: 'dzielo', tytul: null, chorobowe: null, przychodGr: 1_000_000, koszty: 'autorskie' }));
    expect(r.kosztyGr).toBe(500_000);
    expect(r.zaliczkaGr).toBe(60_000);
    expect(r.nettoGr).toBe(940_000);
  });

  it('Z9 przekroczenie rocznego limitu podstawy: emerytalna i rentowa tylko do limitu, chorobowa bez limitu', () => {
    const limit = 28_260_000;
    const r = ok(wejscie({ dotychczas: { podstawaLimituSpolecznychGr: limit - 100_000, kosztyAutorskieGr: 0, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 } }));
    expect(r.emerytalnaGr).toBe(9_760);
    expect(r.rentowaGr).toBe(1_500);
    expect(r.chorobowaGr).toBe(12_250);
  });

  it('zaliczka ponad próg skali: 32 procent od nadwyżki', () => {
    const r = ok(wejscie({
      typUmowy: 'dzielo', tytul: null, chorobowe: null, przychodGr: 1_000_000,
      dotychczas: { podstawaLimituSpolecznychGr: 0, kosztyAutorskieGr: 0, podstawaZaliczkiGr: 11_990_000, przychodZwolnionyGr: 0 },
    }));
    expect(r.zaliczkaGr).toBe(254_000);
    expect(r.nettoGr).toBe(746_000);
  });

  it('Z10 zlecenie poniżej stawki godzinowej: ostrzeżenie, kwota jest', () => {
    const nisko = ok(wejscie({ przychodGr: 300_000, minuty: 6_000 }));
    expect(nisko.ostrzezenia.map((o) => o.kod)).toContain('ponizej_stawki_godzinowej');
    const wystarczy = ok(wejscie({ przychodGr: 314_000, minuty: 6_000 }));
    expect(wystarczy.ostrzezenia).toEqual([]);
    const dzielo = ok(wejscie({ typUmowy: 'dzielo', tytul: null, chorobowe: null, przychodGr: 300_000, minuty: 6_000 }));
    expect(dzielo.ostrzezenia).toEqual([]);
  });
});
