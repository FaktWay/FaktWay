import { describe, expect, it } from 'vitest';
import { dataPrzychodu } from '@/lib/kadry/rachunek/data-przychodu';
import { policzRachunek } from '@/lib/kadry/rachunek/silnik';
import { REJESTR_PODPISANY, wejscie } from './pomocnicze';

/** I-2: przychód przypada na dzień wypłaty albo postawienia do dyspozycji, zależnie od tego, co było pierwsze. */
describe('data przychodu (I-2)', () => {
  it('bez postawienia do dyspozycji liczy się dzień wypłaty', () => {
    expect(dataPrzychodu('2026-03-15', null)).toBe('2026-03-15');
  });
  it('wcześniejsza z dat wygrywa', () => {
    expect(dataPrzychodu('2026-03-15', '2026-03-10')).toBe('2026-03-10');
    expect(dataPrzychodu('2026-03-10', '2026-03-15')).toBe('2026-03-10');
  });
  it('nieistniejąca data to błąd', () => {
    expect(() => dataPrzychodu('2026-02-30', null)).toThrow();
    expect(() => dataPrzychodu('10.03.2026', null)).toThrow();
  });
  it('rachunek niesie datę przychodu; zła data to odmowa z powodem', () => {
    const w = policzRachunek(wejscie({ dataWyplaty: '2026-07-02', dataPostawieniaDoDyspozycji: '2026-06-30' }), REJESTR_PODPISANY);
    expect(w.ok && w.rachunek.dataPrzychodu).toBe('2026-06-30');
    const zla = policzRachunek(wejscie({ dataWyplaty: '2026-02-30' }), REJESTR_PODPISANY);
    expect(zla.ok).toBe(false);
    if (!zla.ok) expect(zla.odmowa.powod).toBe('nieprawidlowe_dane');
  });
});
