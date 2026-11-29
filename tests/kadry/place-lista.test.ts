import { describe, expect, it } from 'vitest';
import { policzPozycje } from '@/lib/kadry/place/silnik';
import { REJESTR_PLAC_PODPISANY, wejsciePlacy } from './pomocnicze-place';

/**
 * K10, lista płac (I-1, I-3, I-5, I-9): przykłady policzone ręcznie z przepisów
 * zapisanych w rejestrze, każdy składnik osobno zaokrąglony do grosza, podstawa
 * zaliczki i zaliczka do pełnych złotych. Czerwień przed K10: silnika listy
 * płac (`lib/kadry/place/silnik.ts`) nie ma.
 */
function ok(w: ReturnType<typeof wejsciePlacy>) {
  const wynik = policzPozycje(w, REJESTR_PLAC_PODPISANY);
  if (!wynik.ok) throw new Error(`odmowa ${wynik.odmowa.powod}`);
  return wynik.pozycja;
}

describe('lista płac: pełny etat, koszty zwykłe, PIT-2 złożony (P1)', () => {
  const p = ok(wejsciePlacy());

  it('składki pracownika', () => {
    expect(p.emerytalnaPracownikGr).toBe(78_080);
    expect(p.rentowaPracownikGr).toBe(12_000);
    expect(p.chorobowaPracownikGr).toBe(19_600);
  });

  it('zdrowotna od podstawy pomniejszonej o składki społeczne, połowa grosza w górę', () => {
    expect(p.podstawaZdrowotnejGr).toBe(690_320);
    expect(p.zdrowotnaGr).toBe(62_129);
  });

  it('podstawa zaliczki do złotych, zaliczka pomniejszona o kwotę z PIT-2 i zaokrąglona do złotych', () => {
    expect(p.kosztyGr).toBe(25_000);
    expect(p.podstawaZaliczkiGr).toBe(665_300);
    expect(p.zaliczkaGr).toBe(49_800);
  });

  it('netto i składki pracodawcy', () => {
    expect(p.nettoGr).toBe(578_391);
    expect(p.pracodawca.emerytalnaGr).toBe(78_080);
    expect(p.pracodawca.rentowaGr).toBe(52_000);
    expect(p.pracodawca.wypadkowaGr).toBe(13_360);
    expect(p.pracodawca.funduszPracyGr).toBe(19_600);
    expect(p.pracodawca.fgspGr).toBe(800);
    expect(p.kosztPracodawcyGr).toBe(963_840);
    expect(p.doWyplatyGr).toBe(p.nettoGr);
  });

  it('bez PIT-2 zaliczka nie jest pomniejszana', () => {
    const q = ok(wejsciePlacy({ pit2Zlozony: false }));
    expect(q.zaliczkaGr).toBe(79_800);
  });

  it('koszty podwyższone zmniejszają podstawę zaliczki', () => {
    const q = ok(wejsciePlacy({ koszty: 'podwyzszone' }));
    expect(q.kosztyGr).toBe(30_000);
    expect(q.podstawaZaliczkiGr).toBe(660_300);
  });

  it('ulga dla młodych: zaliczka zero, przychód zwolniony', () => {
    const q = ok(wejsciePlacy({ ulgaDlaMlodych: true }));
    expect(q.zaliczkaGr).toBe(0);
    expect(q.zwolnionyZPitGr).toBe(800_000);
  });

  it('dodatki (premia) zwiększają podstawę składek i podatku', () => {
    const q = ok(wejsciePlacy({ dodatkiGr: 100_000 }));
    expect(q.bruttoGr).toBe(900_000);
    expect(q.emerytalnaPracownikGr).toBe(87_840);
  });
});

describe('lista płac: limit podstawy rocznej (P4)', () => {
  it('składki emerytalna i rentowa liczone tylko od części mieszczącej się w limicie, chorobowa bez limitu', () => {
    const q = ok(wejsciePlacy({ dotychczas: { podstawaLimituSpolecznychGr: 28_000_000, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 } }));
    // zostaje 260 000 gr limitu
    expect(q.emerytalnaPracownikGr).toBe(25_376);
    expect(q.rentowaPracownikGr).toBe(3_900);
    expect(q.chorobowaPracownikGr).toBe(19_600);
    expect(q.pracodawca.emerytalnaGr).toBe(25_376);
  });
});

describe('lista płac: niepełny etat i płaca minimalna (P2)', () => {
  it('niepełny etat: płaca proporcjonalna do minimalnej jest dopuszczona', () => {
    const q = ok(wejsciePlacy({ etat: { licznik: 1, mianownik: 2 }, wynagrodzenieGr: 240_300 }));
    expect(q.bruttoGr).toBe(240_300);
  });

  it('poniżej proporcjonalnej płacy minimalnej: odmowa z wyjściem', () => {
    const w = policzPozycje(wejsciePlacy({ etat: { licznik: 1, mianownik: 2 }, wynagrodzenieGr: 240_299 }), REJESTR_PLAC_PODPISANY);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('ponizej_minimalnej');
  });
});

describe('lista płac: próg podatkowy i PIT-2', () => {
  it('przekroczenie progu bez PIT-2: podstawa dzielona na część do progu i ponad próg', () => {
    const q = ok(wejsciePlacy({ pit2Zlozony: false, dotychczas: { podstawaLimituSpolecznychGr: 0, podstawaZaliczkiGr: 11_900_000, przychodZwolnionyGr: 0 } }));
    // 100 000 gr do progu po 12 %, 565 300 gr ponad próg po 32 %
    expect(q.zaliczkaGr).toBe(12_000 + 180_900);
  });

  it('przekroczenie progu z PIT-2: odmowa, bo rozliczenie kwoty zmniejszającej wymaga księgowej', () => {
    const w = policzPozycje(wejsciePlacy({ dotychczas: { podstawaLimituSpolecznychGr: 0, podstawaZaliczkiGr: 11_900_000, przychodZwolnionyGr: 0 } }), REJESTR_PLAC_PODPISANY);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('prog_przy_zmniejszeniu_zaliczki');
  });
});

describe('lista płac: przełom roku i niepełny miesiąc (I-5)', () => {
  it('wypłata w styczniu za grudzień: odmowa z wyjściem (parametry roku, którego dotyczy okres, wymagają potwierdzenia)', () => {
    const w = policzPozycje(wejsciePlacy({ okres: '2026-12', dataWyplaty: '2027-01-10' }), REJESTR_PLAC_PODPISANY);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('przelom_roku');
  });

  it('wypłata w tym samym roku co okres jest liczona na parametrach tego roku', () => {
    expect(policzPozycje(wejsciePlacy({ okres: '2026-11', dataWyplaty: '2026-12-10' }), REJESTR_PLAC_PODPISANY).ok).toBe(true);
  });

  it.each([
    ['umowa zaczyna się w trakcie miesiąca (P10)', { umowaOd: '2026-06-15' }],
    ['umowa kończy się w trakcie miesiąca (P10)', { umowaDo: '2026-06-20' }],
    ['umowa nie obejmuje okresu', { umowaOd: '2026-07-01' }],
  ])('%s: odmowa', (_nazwa, nadpisanie) => {
    const w = policzPozycje(wejsciePlacy(nadpisanie), REJESTR_PLAC_PODPISANY);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('niepelny_miesiac');
  });

  it('umowa kończąca się ostatniego dnia miesiąca obejmuje pełny miesiąc', () => {
    expect(policzPozycje(wejsciePlacy({ umowaDo: '2026-06-30' }), REJESTR_PLAC_PODPISANY).ok).toBe(true);
  });
});
