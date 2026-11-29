import { describe, expect, it } from 'vitest';
import { policzRachunek } from '@/lib/kadry/rachunek/silnik';
import { REJESTR_PODPISANY, wejscie } from './pomocnicze';

/** I-15 (D8): komunikaty mówią, czego brakuje i co z tym zrobić; nie doradzają formy umowy ani nie nakazują zapłaty. */
const ZAKAZANE = /zapłać|zaplac|wybierz umow|zalecamy|radzimy|opłaca się|oplaca sie|lepiej zawrzeć|—|–/i;

describe('teksty bez porad (I-15)', () => {
  it('żaden komunikat odmowy nie doradza ani nie nakazuje zapłaty', () => {
    const wejscia = [
      wejscie({ tytul: null }),
      wejscie({ chorobowe: null }),
      wejscie({ naRzeczWlasnegoPracodawcy: true }),
      wejscie({ ulgaDlaMlodych: null }),
      wejscie({ dataWyplaty: '2031-01-01' }),
      wejscie({ przychodGr: 1 }),
    ];
    for (const w of wejscia) {
      const wynik = policzRachunek(w, REJESTR_PODPISANY);
      expect(wynik.ok).toBe(false);
      if (!wynik.ok) {
        expect(wynik.odmowa.komunikat).not.toMatch(ZAKAZANE);
        expect(wynik.odmowa.operator).not.toMatch(/—|–/);
      }
    }
  });

  it('ostrzeżenie o stawce godzinowej opisuje fakt, bez zalecenia', () => {
    const wynik = policzRachunek(wejscie({ przychodGr: 300_000, minuty: 6_000 }), REJESTR_PODPISANY);
    expect(wynik.ok).toBe(true);
    if (wynik.ok) for (const o of wynik.rachunek.ostrzezenia) expect(o.tekst).not.toMatch(ZAKAZANE);
  });
});
