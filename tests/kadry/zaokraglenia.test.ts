import { describe, expect, it } from 'vitest';
import { policzRachunek } from '@/lib/kadry/rachunek/silnik';
import { REJESTR_PODPISANY, wejscie } from './pomocnicze';

/** I-1: kwoty w groszach, zaokrąglenie każdego składnika osobno, połowa w górę. */
function ok(w: ReturnType<typeof wejscie>) {
  const wynik = policzRachunek(w, REJESTR_PODPISANY);
  if (!wynik.ok) throw new Error(wynik.odmowa.powod);
  return wynik.rachunek;
}
const emeryt = (przychodGr: number) => wejscie({ tytul: 'emeryt_rencista', chorobowe: null, przychodGr });

describe('zaokrąglenia (I-1)', () => {
  it('składka zdrowotna: połowa grosza w górę, poniżej połowy w dół', () => {
    expect(ok(emeryt(20_050)).zdrowotnaGr).toBe(1_805);
    expect(ok(emeryt(20_049)).zdrowotnaGr).toBe(1_804);
  });

  it('podstawa zaliczki: do pełnych złotych, połowa złotego w górę', () => {
    const dzielo = (przychodGr: number) => wejscie({ typUmowy: 'dzielo', tytul: null, chorobowe: null, przychodGr });
    expect(ok(dzielo(20_062)).podstawaZaliczkiGr).toBe(16_100);
    expect(ok(dzielo(20_061)).podstawaZaliczkiGr).toBe(16_000);
  });

  it('składka emerytalna: 17 626,56 gr daje 17 627', () => {
    const r = ok(wejscie({ tytul: 'inny_tytul', podstawaInnegoTytuluGr: 300_000, chorobowe: false }));
    expect(r.emerytalnaGr).toBe(17_627);
  });

  it('kwoty niecałkowite i ujemne to błąd danych, nie zaokrąglenie po cichu', () => {
    for (const przychodGr of [500_000.5, -1, Number.NaN]) {
      const w = policzRachunek(wejscie({ przychodGr }), REJESTR_PODPISANY);
      expect(w.ok).toBe(false);
      if (!w.ok) expect(w.odmowa.powod).toBe('nieprawidlowe_dane');
    }
  });
});
