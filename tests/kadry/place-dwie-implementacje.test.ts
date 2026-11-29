import { describe, expect, it } from 'vitest';
import { policzPozycje } from '@/lib/kadry/place/silnik';
import { REJESTR_PLAC_PODPISANY, wejsciePlacy } from './pomocnicze-place';

/**
 * I-12 dla listy płac: druga implementacja netto napisana od zera, na
 * arytmetyce BigInt i ułamkach, bez wspólnego kodu z silnikiem. Parametry
 * wpisane w teście jako liczby (to wzorzec do porównania, nie kod produkcyjny).
 * Porównanie na zestawie ręcznym i na losowych kwotach (ziarno stałe).
 */
const S = { emer: 976n, rent: 150n, chor: 245n, zdr: 900n, limit: 28_260_000n, p12: 1200n, p32: 3200n, prog: 12_000_000n, kz: 25_000n, kp: 30_000n, pit2: 30_000n };

/** Połowa w górę: round(a / b) dla a >= 0. */
const r = (a: bigint, b: bigint): bigint => (2n * a + b) / (2n * b);
const pb = (kwota: bigint, stopa: bigint): bigint => r(kwota * stopa, 10_000n);
const zl = (gr: bigint): bigint => r(gr, 100n) * 100n;

interface Wej { brutto: bigint; dotLimit: bigint; dotPodstawa: bigint; pit2: boolean; podwyzszone: boolean; wypadkowa: bigint }

function wzorzec(w: Wej): { netto: bigint; zaliczka: bigint; kosztPracodawcy: bigint } | null {
  const miejsce = w.dotLimit >= S.limit ? 0n : S.limit - w.dotLimit;
  const podst = w.brutto < miejsce ? w.brutto : miejsce;
  const spol = pb(podst, S.emer) + pb(podst, S.rent) + pb(w.brutto, S.chor);
  const zdr = pb(w.brutto - spol, S.zdr);
  const koszty = w.podwyzszone ? S.kp : S.kz;
  const baza = w.brutto - spol - koszty;
  const podstawaZal = zl(baza > 0n ? baza : 0n);
  const wolneDoProgu = w.dotPodstawa >= S.prog ? 0n : S.prog - w.dotPodstawa;
  const nizej = podstawaZal < wolneDoProgu ? podstawaZal : wolneDoProgu;
  const wyzej = podstawaZal - nizej;
  if (w.pit2 && wyzej > 0n) return null;
  let podatek = pb(nizej, S.p12) + pb(wyzej, S.p32);
  if (w.pit2) podatek = podatek > S.pit2 ? podatek - S.pit2 : 0n;
  const zaliczka = zl(podatek);
  const pracodawca = pb(podst, S.emer) + pb(podst, 650n) + pb(w.brutto, w.wypadkowa) + pb(w.brutto, 245n) + pb(w.brutto, 10n);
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
    if (!wynik.ok) expect(wynik.odmowa.powod).toBe('prog_z_pit2');
    return;
  }
  expect(wynik.ok).toBe(true);
  if (!wynik.ok) return;
  expect(BigInt(wynik.pozycja.nettoGr)).toBe(oczekiwany.netto);
  expect(BigInt(wynik.pozycja.zaliczkaGr)).toBe(oczekiwany.zaliczka);
  expect(BigInt(wynik.pozycja.kosztPracodawcyGr)).toBe(oczekiwany.kosztPracodawcy);
}

describe('dwie niezależne implementacje listy płac (I-12)', () => {
  it.each([
    [480_600n, 0n, 0n, true, false, 167n],
    [800_000n, 0n, 0n, true, false, 167n],
    [800_000n, 0n, 0n, false, true, 167n],
    [1_234_567n, 5_000_000n, 3_000_000n, false, false, 180n],
    [2_000_000n, 28_000_000n, 11_900_000n, false, false, 167n],
    [800_000n, 0n, 11_900_000n, true, false, 167n],
  ])('zestaw ręczny brutto %s: ten sam wynik', (brutto, dotLimit, dotPodstawa, pit2, podwyzszone, wypadkowa) => {
    porownaj({ brutto, dotLimit, dotPodstawa, pit2, podwyzszone, wypadkowa });
  });

  it('500 losowych przypadków: ten sam wynik', () => {
    const rnd = los(20_261_129);
    for (let i = 0; i < 500; i++) {
      porownaj({
        brutto: 480_600n + BigInt(Math.floor(rnd() * 2_500_000)),
        dotLimit: BigInt(Math.floor(rnd() * 29_000_000)),
        dotPodstawa: BigInt(Math.floor(rnd() * 13_000_000)),
        pit2: rnd() < 0.5,
        podwyzszone: rnd() < 0.5,
        wypadkowa: BigInt(67 + Math.floor(rnd() * 100)),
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
