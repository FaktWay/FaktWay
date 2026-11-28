import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { obliczOdsetki } from '@/lib/odsetki/oblicz';
import { COMMERCIAL_COVERED_UNTIL, INTEREST_RATES } from '@/lib/flo/interest';

import { opcje } from '../filtr/generatory/ustawienia';
import * as wyrocznia from '../filtr/wyrocznia/odsetki';

describe('obliczOdsetki (nota odsetkowa, D37)', () => {
  it('przykład ręczny: 10 000 zł, 1.07 do 31.07.2026 (30 dni), 13,75 %: 113,01 zł', () => {
    const w = obliczOdsetki({ kwota: 10_000, od: '2026-07-01', do: '2026-07-31', rodzaj: 'commercial' });
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect(w.okresy).toHaveLength(1);
    expect(w.okresy[0]).toMatchObject({ dni: 30, stawka: 0.1375 });
    expect(w.suma).toBe(113.01);
  });

  it('przez granicę półrocza: dwa podokresy z różnymi stawkami', () => {
    const w = obliczOdsetki({ kwota: 10_000, od: '2026-06-20', do: '2026-07-10', rodzaj: 'commercial' });
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect(w.okresy.map((o) => [o.od, o.do, o.dni, o.stawka])).toEqual([
      ['2026-06-20', '2026-07-01', 11, 0.14],
      ['2026-07-01', '2026-07-10', 9, 0.1375],
    ]);
    // 10000*0,14*11/365 = 42,19 ; 10000*0,1375*9/365 = 33,90
    expect(w.suma).toBe(76.09);
  });

  it('FZ-004: okres zaczynający się przed rejestrem (1.01.2025) jest odmową, nie odsetkami od pierwszej stawki; to samo po 31.12.2026', () => {
    const w = obliczOdsetki({ kwota: 10_000, od: '2024-12-01', do: '2025-02-01', rodzaj: 'commercial' });
    expect(w).toMatchObject({ ok: false, powod: 'okres_poza_rejestrem' });
    if (!w.ok) expect(w.luki[0]).toMatchObject({ from: '2024-12-01', to: '2025-01-01' });
  });

  it('po końcu pokrycia stawek handlowych odmowa, ustawowe liczy dalej', () => {
    expect(obliczOdsetki({ kwota: 100, od: '2026-12-20', do: '2027-01-20', rodzaj: 'commercial' })).toMatchObject({ ok: false, powod: 'okres_poza_rejestrem' });
    expect(COMMERCIAL_COVERED_UNTIL).toBe('2026-12-31');
    expect(obliczOdsetki({ kwota: 100, od: '2026-12-20', do: '2027-01-20', rodzaj: 'statutory_late' }).ok).toBe(true);
  });

  it('odmawia przy złych danych i bez dni opóźnienia', () => {
    expect(obliczOdsetki({ kwota: 0, od: '2026-07-01', do: '2026-07-31', rodzaj: 'commercial' })).toMatchObject({ ok: false, powod: 'zle_dane' });
    expect(obliczOdsetki({ kwota: Number.NaN, od: '2026-07-01', do: '2026-07-31', rodzaj: 'commercial' })).toMatchObject({ ok: false, powod: 'zle_dane' });
    expect(obliczOdsetki({ kwota: 100, od: '2026-07-01', do: '2026-07-01', rodzaj: 'commercial' })).toMatchObject({ ok: false, powod: 'brak_opoznienia' });
    expect(obliczOdsetki({ kwota: 100, od: 'x', do: '2026-07-01', rodzaj: 'commercial' })).toMatchObject({ ok: false, powod: 'zle_dane' });
  });

  it('losowo: suma równa wyroczni (tolerancja 0,5 gr na podokres)', () => {
    const tabela = INTEREST_RATES.map((s) => ({ od: s.validFrom, stawka: s.commercial }));
    const dzien = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);
    const start = Math.floor(Date.parse('2025-01-01T00:00:00Z') / 86_400_000);
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000_000 }),
        fc.integer({ min: start, max: start + 400 }),
        fc.integer({ min: 1, max: 300 }),
        (gr, a, dni) => {
          const od = dzien(a);
          const do_ = dzien(a + dni);
          const w = obliczOdsetki({ kwota: gr / 100, od, do: do_, rodzaj: 'commercial' });
          const ref = wyrocznia.odsetkiDokladne(gr, od, do_, tabela);
          if (!w.ok) throw new Error(`odmowa ${w.powod}`);
          expect(Math.abs(w.suma * 100 - ref.groszeDokladne)).toBeLessThanOrEqual(0.5 * w.okresy.length + 0.01);
        },
      ),
      opcje(),
    );
  });
});
