import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { Ewidencja } from '@/lib/ksiegowosc/ewidencja';
import type { Kpir } from '@/lib/ksiegowosc/kpir';
import { parametryRoku, type ParametryRoku } from '@/lib/ksiegowosc/parametry';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { tenMiesiac } from '@/lib/ksiegowosc/ten-miesiac';

import { opcje } from '../generatory/ustawienia';
import { zdrowotnaRyczaltuWyrocznia } from '../wyrocznia/zdrowotna';

/**
 * Rok kwot składki zdrowotnej (Z-021; reguły R-0041 i R-0043).
 * Ryczałt: podstawa to 60, 100 albo 180 % przeciętnego wynagrodzenia z IV
 * kwartału roku poprzedniego, a próg liczy się od początku roku
 * kalendarzowego (art. 81 ust. 2e-2f ustawy o świadczeniach opieki
 * zdrowotnej), więc każdy miesiąc, także styczeń, ma kwoty swojego roku.
 * Skala i liniowy: minimum obowiązuje w roku składkowym od lutego do stycznia,
 * więc styczeń ma minimum roku poprzedniego.
 *
 * Każdy rok ma tu inne przeciętne wynagrodzenie i inne minimum, więc kwota
 * z niewłaściwego roku zawsze da inny wynik. Kwotę ryczałtu liczy wyrocznia.
 */
const WZOR = parametryRoku(2026)!;
const przecietne = (rok: number) => 900_000 + (rok - 2025) * 50_000;
const minimalna = (rok: number) => 40_000 + (rok - 2025) * 1_000;
const wyrocznia = (przychodGr: number, rok: number) =>
  zdrowotnaRyczaltuWyrocznia(przychodGr, {
    stawkaPb: 900, stawkaLiniowyPb: 490, przecietneIvKwGr: przecietne(rok), placaMinimalnaGr: 0, progRyczaltu60Gr: 6_000_000, progRyczaltu300Gr: 30_000_000,
  });

function parametry(rok: number): ParametryRoku {
  const p = structuredClone(WZOR);
  const l = p.zdrowotna.liczby;
  l.ryczaltDo60Tys.wartosc = wyrocznia(0, rok);
  l.ryczaltDo300Tys.wartosc = wyrocznia(6_000_001, rok);
  l.ryczaltPonad300Tys.wartosc = wyrocznia(30_000_001, rok);
  l.minimalna.wartosc = minimalna(rok);
  return p;
}

function zdrowotna(forma: WersjaProfilu['forma'], rok: number, nr: number, przychodGr: number): number {
  const miesiac = `${rok}-${String(nr).padStart(2, '0')}`;
  const ewidencja: Ewidencja = {
    rok, braki: [], pominiete: [], ryczaltWRoku: true,
    wiersze: [{
      lp: 1, dataWpisu: `${rok}-01-10`, dataPrzychodu: `${rok}-01-10`, dowod: 'D/1', numerKsef: null, krajKontrahenta: null, idKontrahenta: null,
      kwotaGr: przychodGr, stawkaPb: 1200, uwagi: null, zrodlo: { typ: 'wpis', id: 'w1' },
    }],
  };
  const kpir = (r: number): Kpir => ({ rok: r, wiersze: [], braki: [], pominiete: [] });
  const w = tenMiesiac({
    miesiac, ewidencja, kpir: { rok: kpir(rok), poprzedni: kpir(rok - 1) }, platnosci: [], parametry,
    wersje: [{ id: 'p1', validFrom: '2025-01-01', forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null, zusEtap: 'pelny', zusOd: null, chorobowe: true, nrsZus: null, najem: false }],
  });
  if (!w.ok) throw new Error(w.braki.join(' '));
  const poz = w.wynik.pozycje.find((p) => p.rodzaj === 'zdrowotna');
  if (!poz?.ok) throw new Error(poz?.brak ?? 'bez pozycji');
  return poz.kwotaGr;
}

const lata = fc.integer({ min: 2026, max: 2030 });
const miesiace = fc.oneof(fc.constant(1), fc.integer({ min: 1, max: 12 }));

describe('rok kwot składki zdrowotnej według formy (Z-021)', () => {
  it('ryczałt: każdy miesiąc, także styczeń, z przeciętnego wynagrodzenia przypisanego do jego roku', () => {
    fc.assert(
      fc.property(lata, miesiace, fc.integer({ min: 0, max: 40_000_000 }), (rok, nr, przychod) => {
        const kwota = zdrowotna('ryczalt', rok, nr, przychod);
        expect(kwota).toBe(wyrocznia(przychod, rok));
        expect(kwota).not.toBe(wyrocznia(przychod, rok - 1));
      }),
      opcje(),
    );
  });

  it.each(['skala', 'liniowy'] as const)('%s bez dochodu: minimum roku składkowego od lutego do stycznia', (forma) => {
    fc.assert(
      fc.property(lata, miesiace, (rok, nr) => {
        expect(zdrowotna(forma, rok, nr, 0)).toBe(minimalna(nr === 1 ? rok - 1 : rok));
      }),
      opcje(),
    );
  });
});
