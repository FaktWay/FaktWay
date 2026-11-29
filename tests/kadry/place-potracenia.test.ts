import { describe, expect, it } from 'vitest';
import { policzPozycje } from '@/lib/kadry/place/silnik';
import type { Potracenie } from '@/lib/kadry/place/typy';
import { podpiszPlace, REJESTR_PLAC_PODPISANY, wejsciePlacy } from './pomocnicze-place';
import { PARAMETRY_PLAC } from '@/lib/kadry/place/parametry';

/**
 * K10, potrącenia (kolejność i limity, P7). Netto z przykładu P1 to 578 391 gr.
 * Kolejność: alimenty, potrącenia egzekucyjne, zaliczki pieniężne, kary porządkowe.
 * Limity zaokrąglane w dół (na korzyść pracownika), kwota wolna w górę.
 * Przepisy z pamięci, do potwierdzenia przez księgową kadrową (sekcja
 * „Decyzja agenta” w opisie PR); bez podpisu sekcji potrącenia = odmowa.
 */
function lista(potracenia: Potracenie[], rejestr = REJESTR_PLAC_PODPISANY, nadpisania = {}) {
  const w = policzPozycje(wejsciePlacy({ potracenia, ...nadpisania }), rejestr);
  if (!w.ok) throw new Error(`odmowa ${w.odmowa.powod}`);
  return w.pozycja;
}

describe('potrącenia z wynagrodzenia', () => {
  it('bez potrąceń do wypłaty jest netto', () => {
    const p = lista([]);
    expect(p.potraconeRazemGr).toBe(0);
    expect(p.doWyplatyGr).toBe(578_391);
  });

  it('alimenty do trzech piątych netto, bez kwoty wolnej', () => {
    const p = lista([{ rodzaj: 'alimenty', kwotaGr: 400_000 }]);
    expect(p.potraconeRazemGr).toBe(347_034);
    expect(p.doWyplatyGr).toBe(231_357);
    expect(p.potracenia[0].niepotraconoGr).toBe(52_966);
  });

  it('alimenty poniżej limitu potrącane w całości', () => {
    const p = lista([{ rodzaj: 'alimenty', kwotaGr: 100_000 }]);
    expect(p.potraconeRazemGr).toBe(100_000);
  });

  it('egzekucja: do połowy netto, ale tak, by zostawała kwota wolna', () => {
    const p = lista([{ rodzaj: 'egzekucja', kwotaGr: 400_000 }]);
    expect(p.potraconeRazemGr).toBe(228_391);
    expect(p.doWyplatyGr).toBe(350_000);
  });

  it('alimenty i egzekucja: kolejność z przepisu niezależnie od kolejności wpisów, łącznie do trzech piątych', () => {
    const p = lista([
      { rodzaj: 'egzekucja', kwotaGr: 300_000 },
      { rodzaj: 'alimenty', kwotaGr: 100_000 },
    ]);
    expect(p.potracenia.map((x) => x.rodzaj)).toEqual(['alimenty', 'egzekucja']);
    expect(p.potracenia[0].potraconoGr).toBe(100_000);
    expect(p.potracenia[1].potraconoGr).toBe(128_391);
  });

  it('alimenty i egzekucja przy wysokim netto: egzekucja nie przekracza połowy netto (art. 87 §3), łącznie do trzech piątych', () => {
    const p = lista(
      [
        { rodzaj: 'alimenty', kwotaGr: 10_000 },
        { rodzaj: 'egzekucja', kwotaGr: 10_000_000 },
      ],
      REJESTR_PLAC_PODPISANY,
      { wynagrodzenieGr: 2_000_000 },
    );
    const netto = p.nettoGr;
    expect(p.potracenia[0].potraconoGr).toBe(10_000);
    expect(p.potracenia[1].potraconoGr).toBe(Math.floor(netto / 2));
    expect(p.potraconeRazemGr).toBeLessThanOrEqual(Math.floor((netto * 3) / 5));
  });

  it('alimenty, egzekucja i kara: wszystkie należności inne niż alimenty razem do połowy netto', () => {
    const p = lista(
      [
        { rodzaj: 'alimenty', kwotaGr: 10_000 },
        { rodzaj: 'egzekucja', kwotaGr: 400_000 },
        { rodzaj: 'kara_porzadkowa', kwotaGr: 10_000_000 },
      ],
      REJESTR_PLAC_PODPISANY,
      { wynagrodzenieGr: 2_000_000 },
    );
    const inne = p.potracenia.filter((x) => x.rodzaj !== 'alimenty').reduce((a, x) => a + x.potraconoGr, 0);
    expect(inne).toBeLessThanOrEqual(Math.floor(p.nettoGr / 2));
  });

  it('kara porządkowa: do jednej trzeciej netto', () => {
    const p = lista([{ rodzaj: 'kara_porzadkowa', kwotaGr: 300_000 }]);
    expect(p.potraconeRazemGr).toBe(192_777);
  });

  it('kwota wolna dla niepełnego etatu jest proporcjonalna (zaokrąglona w górę)', () => {
    const p = lista([{ rodzaj: 'zaliczka_pieniezna', kwotaGr: 500_000 }], REJESTR_PLAC_PODPISANY, {
      etat: { licznik: 1, mianownik: 2 },
      wynagrodzenieGr: 480_600,
    });
    // netto z etatu 1/2 liczone przez silnik; potrącenie nie schodzi poniżej 175 000 gr
    expect(p.doWyplatyGr).toBeGreaterThanOrEqual(175_000);
  });

  it.each([0, -1, 1.5])('kwota potrącenia %s jest odrzucona jako nieprawidłowa', (kwotaGr) => {
    const w = policzPozycje(wejsciePlacy({ potracenia: [{ rodzaj: 'alimenty', kwotaGr }] }), REJESTR_PLAC_PODPISANY);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('nieprawidlowe_dane');
  });

  it('sekcja potrąceń bez podpisu księgowej: odmowa, także gdy reszta parametrów jest podpisana', () => {
    const podpisane = REJESTR_PLAC_PODPISANY[2026];
    const rejestr = { 2026: { ...podpisane, potracenia: { liczby: podpisane.potracenia.liczby, sprawdzila: null } } };
    const w = policzPozycje(wejsciePlacy({ potracenia: [{ rodzaj: 'alimenty', kwotaGr: 1_000 }] }), rejestr);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('potracenia_niesprawdzone');
  });

  it('kwota wolna bez wartości w rejestrze: odmowa zamiast zgadywania', () => {
    const rejestr = { 2026: podpiszPlace(PARAMETRY_PLAC[2026], null) };
    const w = policzPozycje(wejsciePlacy({ potracenia: [{ rodzaj: 'egzekucja', kwotaGr: 1_000 }] }), rejestr);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('potracenia_brak_liczby');
  });

  it('lista bez potrąceń liczy się mimo niepodpisanej sekcji potrąceń', () => {
    const rejestr = { 2026: { ...REJESTR_PLAC_PODPISANY[2026], potracenia: PARAMETRY_PLAC[2026].potracenia } };
    expect(policzPozycje(wejsciePlacy(), rejestr).ok).toBe(true);
  });
});
