import { describe, expect, it } from 'vitest';
import { PARAMETRY_KADR, type ParametryKadr } from '@/lib/kadry/parametry';
import { policzRachunek } from '@/lib/kadry/rachunek/silnik';
import { podpisz, REJESTR_PODPISANY, wejscie } from './pomocnicze';

/** I-5 i Z8: parametry z roku, do którego należy przychód; wypłata w styczniu za grudzień. */
function inny2027(): ParametryKadr {
  const b = PARAMETRY_KADR[2026];
  return podpisz({
    ...b,
    rok: 2027,
    skladki: { ...b.skladki, liczby: { ...b.skladki.liczby, emerytalnaPracownik: { ...b.skladki.liczby.emerytalnaPracownik, wartosc: 1000 } } },
  });
}
const rejestr = { ...REJESTR_PODPISANY, 2027: inny2027() };

describe('przełom roku (I-5, Z8)', () => {
  it('31 grudnia liczy na parametrach 2026, 1 stycznia na parametrach 2027', () => {
    const grudzien = policzRachunek(wejscie({ dataWyplaty: '2026-12-31' }), rejestr);
    const styczen = policzRachunek(wejscie({ dataWyplaty: '2027-01-01' }), rejestr);
    expect(grudzien.ok && grudzien.rachunek.emerytalnaGr).toBe(48_800);
    expect(styczen.ok && styczen.rachunek.emerytalnaGr).toBe(50_000);
    expect(grudzien.ok && grudzien.rachunek.rok).toBe(2026);
    expect(styczen.ok && styczen.rachunek.rok).toBe(2027);
  });

  it('Z8: wypłata w styczniu za grudzień, postawiona do dyspozycji w grudniu, liczy na 2026', () => {
    const w = policzRachunek(wejscie({ dataWyplaty: '2027-01-05', dataPostawieniaDoDyspozycji: '2026-12-28' }), rejestr);
    expect(w.ok && w.rachunek.rok).toBe(2026);
    expect(w.ok && w.rachunek.emerytalnaGr).toBe(48_800);
  });

  it('rok bez parametrów w rejestrze: odmowa brak_roku, nigdy parametry sąsiedniego roku', () => {
    const w = policzRachunek(wejscie({ dataWyplaty: '2027-01-10' }), REJESTR_PODPISANY);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('brak_roku');
  });
});
