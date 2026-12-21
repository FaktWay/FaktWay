import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PARAMETRY_KADR } from '@/lib/kadry/parametry';
import { policzRachunek } from '@/lib/kadry/rachunek/silnik';
import type { WejscieRachunku } from '@/lib/kadry/rachunek/typy';
import { REJESTR_PODPISANY, wejscie } from './pomocnicze';

/**
 * I-12: druga, niezależna implementacja rachunku. Napisana od zera z przepisów
 * na BigInt i ułamkach, bez importu kodu silnika (współdzielone są tylko
 * liczby z rejestru parametrów, bo to dane, nie logika). Zgodność z silnikiem
 * na przykładach i na losowych kwotach. Nie zastępuje księgowej kadrowej (B4).
 */
const L = PARAMETRY_KADR[2026];
const v = (n: number | null): bigint => BigInt(n as number);
const P = {
  min: v(L.placa.liczby.minimalneWynagrodzenie.wartosc),
  godz: v(L.placa.liczby.stawkaGodzinowaMinimalna.wartosc),
  er: v(L.skladki.liczby.emerytalnaPracownik.wartosc),
  rt: v(L.skladki.liczby.rentowaPracownik.wartosc),
  ch: v(L.skladki.liczby.chorobowaPracownik.wartosc),
  zd: v(L.skladki.liczby.zdrowotna.wartosc),
  limit: v(L.skladki.liczby.limitPodstawyRocznej.wartosc),
  s1: v(L.podatek.liczby.stawkaDoProgu.wartosc),
  s2: v(L.podatek.liczby.stawkaPonadProg.wartosc),
  prog: v(L.podatek.liczby.prog.wartosc),
  k20: v(L.podatek.liczby.kosztyZwykle.wartosc),
  k50: v(L.podatek.liczby.kosztyAutorskie.wartosc),
  kLim: v(L.podatek.liczby.limitKosztowAutorskich.wartosc),
  zryczalt: v(L.podatek.liczby.progPrzychoduZryczaltowanego.wartosc),
  mlodzi: v(L.podatek.liczby.limitUlgiDlaMlodych.wartosc),
};

/** Zaokrąglenie ułamka licznik/mianownik do najbliższej całości, połowa w górę (liczby nieujemne). */
const polowaWGore = (l: bigint, m: bigint): bigint => (BigInt(2) * l + m) / (BigInt(2) * m);
const procent = (kwota: bigint, pb: bigint): bigint => polowaWGore(kwota * pb, BigInt(10000));
const min2 = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const max2 = (a: bigint, b: bigint): bigint => (a > b ? a : b);

type Wzor = null | { er: bigint; rt: bigint; ch: bigint; zd: bigint; zal: bigint; netto: bigint; podZal: bigint };

function wzor(w: WejscieRachunku): Wzor {
  const przychod = BigInt(w.przychodGr);
  const d = w.dotychczas;
  if (przychod <= P.zryczalt || w.naRzeczWlasnegoPracodawcy) return null;
  const zlecenie = w.typUmowy === 'zlecenie';

  let bazaSpol = BigInt(0);
  let zdrowotna = false;
  let chorobowePrawo = false;
  if (zlecenie) {
    if (w.tytul === 'jedyny') { bazaSpol = przychod; zdrowotna = true; chorobowePrawo = true; }
    else if (w.tytul === 'emeryt_rencista') { zdrowotna = true; }
    else if (w.tytul === 'inny_tytul') {
      const inna = BigInt(w.podstawaInnegoTytuluGr as number);
      zdrowotna = true;
      if (inna < P.min) { bazaSpol = min2(przychod, P.min - inna); chorobowePrawo = true; }
    }
  }
  const zChorobowym = chorobowePrawo && w.chorobowe === true;
  const miejsce = max2(BigInt(0), P.limit - BigInt(d.podstawaLimituSpolecznychGr));
  const bazaEmRt = min2(bazaSpol, miejsce);
  const er = procent(bazaEmRt, P.er);
  const rt = procent(bazaEmRt, P.rt);
  const ch = zChorobowym ? procent(bazaSpol, P.ch) : BigInt(0);
  const spol = er + rt + ch;

  const zd = zdrowotna ? procent(przychod - spol, P.zd) : BigInt(0);

  let koszty: bigint;
  if (w.koszty === 'autorskie') {
    koszty = procent(przychod - spol, P.k50);
    if (BigInt(d.kosztyAutorskieGr) + koszty > P.kLim) return null;
  } else {
    koszty = procent(przychod - spol, P.k20);
  }
  const podstawa = max2(BigInt(0), przychod - spol - koszty);
  const podZal = polowaWGore(podstawa, BigInt(100)) * BigInt(100);

  let zal: bigint;
  if (w.ulgaDlaMlodych) {
    if (BigInt(d.przychodZwolnionyGr) + przychod > P.mlodzi) return null;
    zal = BigInt(0);
  } else {
    const wczesniej = BigInt(d.podstawaZaliczkiGr);
    const nizej = min2(podZal, max2(BigInt(0), P.prog - wczesniej));
    const wyzej = podZal - nizej;
    const podatek = procent(nizej, P.s1) + procent(wyzej, P.s2);
    zal = polowaWGore(podatek, BigInt(100)) * BigInt(100);
  }
  return { er, rt, ch, zd, zal, netto: przychod - spol - zd - zal, podZal };
}

const arbWejscie = fc
  .record({
    typUmowy: fc.constantFrom('zlecenie' as const, 'dzielo' as const),
    przychodGr: fc.integer({ min: 20_001, max: 40_000_000 }),
    koszty: fc.constantFrom('zwykle' as const, 'autorskie' as const),
    tytul: fc.constantFrom('jedyny' as const, 'uczen_student' as const, 'emeryt_rencista' as const, 'inny_tytul' as const),
    inna: fc.integer({ min: 0, max: 2_000_000 }),
    chorobowe: fc.boolean(),
    ulga: fc.boolean(),
    limitDotad: fc.integer({ min: 0, max: 30_000_000 }),
    kAut: fc.integer({ min: 0, max: 12_000_000 }),
    zalDotad: fc.integer({ min: 0, max: 13_000_000 }),
    zwolnione: fc.integer({ min: 0, max: 9_000_000 }),
  })
  .map((r) =>
    wejscie({
      typUmowy: r.typUmowy,
      przychodGr: r.przychodGr,
      koszty: r.koszty,
      tytul: r.typUmowy === 'zlecenie' ? r.tytul : null,
      podstawaInnegoTytuluGr: r.tytul === 'inny_tytul' ? r.inna : null,
      chorobowe: r.chorobowe,
      ulgaDlaMlodych: r.ulga,
      dotychczas: {
        podstawaLimituSpolecznychGr: r.limitDotad,
        kosztyAutorskieGr: r.kAut,
        podstawaZaliczkiGr: r.zalDotad * 100 > 0 ? r.zalDotad - (r.zalDotad % 100) : 0,
        przychodZwolnionyGr: r.zwolnione,
      },
    }),
  );

describe('dwie niezależne implementacje (I-12)', () => {
  it('zgodne na przykładach', () => {
    const przyklady = [
      wejscie(),
      wejscie({ chorobowe: false }),
      wejscie({ tytul: 'inny_tytul', podstawaInnegoTytuluGr: 300_000, chorobowe: false }),
      wejscie({ typUmowy: 'dzielo', tytul: null, chorobowe: null, przychodGr: 1_000_000, koszty: 'autorskie' }),
    ];
    for (const w of przyklady) {
      const a = policzRachunek(w, REJESTR_PODPISANY);
      const b = wzor(w);
      expect(a.ok).toBe(b !== null);
      if (a.ok && b) expect(BigInt(a.rachunek.nettoGr)).toBe(b.netto);
    }
  });

  it('zgodne na losowych kwotach i okolicznościach (property)', () => {
    fc.assert(
      fc.property(arbWejscie, (w) => {
        const a = policzRachunek(w, REJESTR_PODPISANY);
        const b = wzor(w);
        if (b === null) {
          expect(a.ok).toBe(false);
          return;
        }
        expect(a.ok).toBe(true);
        if (!a.ok) return;
        const r = a.rachunek;
        expect([BigInt(r.emerytalnaGr), BigInt(r.rentowaGr), BigInt(r.chorobowaGr), BigInt(r.zdrowotnaGr)]).toEqual([b.er, b.rt, b.ch, b.zd]);
        expect(BigInt(r.podstawaZaliczkiGr)).toBe(b.podZal);
        expect(BigInt(r.zaliczkaGr)).toBe(b.zal);
        expect(BigInt(r.nettoGr)).toBe(b.netto);
      }),
      { numRuns: 2000 },
    );
  });
});
