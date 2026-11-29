import { describe, expect, it } from 'vitest';
import { policzPozycje } from '@/lib/kadry/place/silnik';
import { REJESTR_PLAC_PODPISANY, wejsciePlacy } from './pomocnicze-place';

/**
 * I-12 dla listy płac: druga implementacja netto napisana od zera, na
 * arytmetyce całkowitej (Math.floor) i własnych funkcjach zaokrągleń, bez wspólnego kodu z silnikiem. Parametry
 * wpisane w teście jako liczby (to wzorzec do porównania, nie kod produkcyjny).
 * Porównanie na zestawie ręcznym i na losowych kwotach (ziarno stałe).
 */
const S = { emer: 976, rent: 150, chor: 245, zdr: 900, limit: 28_260_000, p12: 1200, p32: 3200, prog: 12_000_000, kz: 25_000, kp: 30_000, pit2: 30_000 };

/** Połowa w górę: round(a / b) dla a >= 0. */
const r = (a: number, b: number): number => Math.floor((2 * a + b) / (2 * b));
const pb = (kwota: number, stopa: number): number => r(kwota * stopa, 10_000);
const zl = (gr: number): number => r(gr, 100) * 100;

interface Wej { brutto: number; dotLimit: number; dotPodstawa: number; pit2: boolean; podwyzszone: boolean; wypadkowa: number }

function wzorzec(w: Wej): { netto: number; zaliczka: number; kosztPracodawcy: number } | null {
  const miejsce = w.dotLimit >= S.limit ? 0 : S.limit - w.dotLimit;
  const podst = w.brutto < miejsce ? w.brutto : miejsce;
  const spol = pb(podst, S.emer) + pb(podst, S.rent) + pb(w.brutto, S.chor);
  const zdr = pb(w.brutto - spol, S.zdr);
  const koszty = w.podwyzszone ? S.kp : S.kz;
  const baza = w.brutto - spol - koszty;
  const podstawaZal = zl(baza > 0 ? baza : 0);
  const wolneDoProgu = w.dotPodstawa >= S.prog ? 0 : S.prog - w.dotPodstawa;
  const nizej = podstawaZal < wolneDoProgu ? podstawaZal : wolneDoProgu;
  const wyzej = podstawaZal - nizej;
  if (w.pit2 && wyzej > 0) return null;
  let podatek = pb(nizej, S.p12) + pb(wyzej, S.p32);
  if (w.pit2) podatek = podatek > S.pit2 ? podatek - S.pit2 : 0;
  const zaliczka = zl(podatek);
  const pracodawca = pb(podst, S.emer) + pb(podst, 650) + pb(w.brutto, w.wypadkowa) + pb(w.brutto, 245) + pb(w.brutto, 10);
  return { netto: w.brutto - spol - zdr - zaliczka, zaliczka, kosztPracodawcy: w.brutto + pracodawca };
}

function los(ziarno: number): () => number {
  let s = ziarno;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return s / 4_294_967_296;
  };
}

function porownaj(w: Wej) {
  const wynik = policzPozycje(
    wejsciePlacy({
      wynagrodzenieGr: Number(w.brutto),
      pit2Zlozony: w.pit2,
      koszty: w.podwyzszone ? 'podwyzszone' : 'zwykle',
      stopaWypadkowaPb: Number(w.wypadkowa),
      dotychczas: { podstawaLimituSpolecznychGr: Number(w.dotLimit), podstawaZaliczkiGr: Number(w.dotPodstawa), przychodZwolnionyGr: 0 },
    }),
    REJESTR_PLAC_PODPISANY,
  );
  const oczekiwany = wzorzec(w);
  if (oczekiwany === null) {
    expect(wynik.ok).toBe(false);
    if (!wynik.ok) expect(wynik.odmowa.powod).toBe('prog_przy_zmniejszeniu_zaliczki');
    return;
  }
  expect(wynik.ok).toBe(true);
  if (!wynik.ok) return;
  expect(wynik.pozycja.nettoGr).toBe(oczekiwany.netto);
  expect(wynik.pozycja.zaliczkaGr).toBe(oczekiwany.zaliczka);
  expect(wynik.pozycja.kosztPracodawcyGr).toBe(oczekiwany.kosztPracodawcy);
}

describe('dwie niezależne implementacje listy płac (I-12)', () => {
  it.each([
    [480_600, 0, 0, true, false, 167],
    [800_000, 0, 0, true, false, 167],
    [800_000, 0, 0, false, true, 167],
    [1_234_567, 5_000_000, 3_000_000, false, false, 180],
    [2_000_000, 28_000_000, 11_900_000, false, false, 167],
    [800_000, 0, 11_900_000, true, false, 167],
  ])('zestaw ręczny brutto %s: ten sam wynik', (brutto, dotLimit, dotPodstawa, pit2, podwyzszone, wypadkowa) => {
    porownaj({ brutto, dotLimit, dotPodstawa, pit2, podwyzszone, wypadkowa });
  });

  it('500 losowych przypadków: ten sam wynik', () => {
    const rnd = los(20_261_129);
    for (let i = 0; i < 500; i++) {
      porownaj({
        brutto: 480_600 + Number(Math.floor(rnd() * 2_500_000)),
        dotLimit: Number(Math.floor(rnd() * 29_000_000)),
        dotPodstawa: Number(Math.floor(rnd() * 13_000_000)),
        pit2: rnd() < 0.5,
        podwyzszone: rnd() < 0.5,
        wypadkowa: Number(67 + Math.floor(rnd() * 100)),
      });
    }
  });

  it('netto + składki + zaliczka = brutto dla każdego przypadku (suma kontrolna)', () => {
    const rnd = los(7);
    for (let i = 0; i < 200; i++) {
      const brutto = 480_600 + Math.floor(rnd() * 2_000_000);
      const w = policzPozycje(wejsciePlacy({ wynagrodzenieGr: brutto, pit2Zlozony: false }), REJESTR_PLAC_PODPISANY);
      expect(w.ok).toBe(true);
      if (!w.ok) return;
      const p = w.pozycja;
      expect(p.nettoGr + p.emerytalnaPracownikGr + p.rentowaPracownikGr + p.chorobowaPracownikGr + p.zdrowotnaGr + p.zaliczkaGr).toBe(brutto);
    }
  });
});
