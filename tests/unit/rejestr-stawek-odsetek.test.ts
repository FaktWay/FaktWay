import { describe, expect, it } from 'vitest';

import {
  calculateInterest,
  COMMERCIAL_COVERED_UNTIL,
  INTEREST_RATES,
  RATES_VERIFIED,
  shouldOfferInterest,
} from '@/lib/flo/interest';

/**
 * Krok 2.9, PR1: rejestr stawek odsetek ze źródłem (D37).
 *
 * Wartości z obwieszczeń w Monitorze Polskim (api.sejm.gov.pl/eli), sprawdzone
 * 29.11.2026: odsetki ustawowe za opóźnienie (Minister Sprawiedliwości, art. 481
 * § 2(4) KC) i w transakcjach handlowych (art. 11c ustawy z 8.03.2013).
 */

const wiersz = (od: string) => INTEREST_RATES.find((s) => s.validFrom === od);

describe('Rejestr stawek: wartości urzędowe', () => {
  it.each([
    ['2025-01-01', 0.1125, 0.1575],
    ['2025-05-08', 0.1075, 0.1575],
    ['2025-07-01', 0.1075, 0.1525],
    ['2025-07-03', 0.105, 0.1525],
    ['2025-09-04', 0.1025, 0.1525],
    ['2025-10-09', 0.1, 0.1525],
    ['2025-11-06', 0.0975, 0.1525],
    ['2025-12-04', 0.095, 0.1525],
    ['2026-01-01', 0.095, 0.14],
    ['2026-03-05', 0.0925, 0.14],
    ['2026-07-01', 0.0925, 0.1375],
  ])('od %s: ustawowe %d, handlowe %d', (od, ustawowe, handlowe) => {
    const s = wiersz(od);
    expect(s).toBeDefined();
    expect(s!.statutoryLate).toBeCloseTo(ustawowe, 6);
    expect(s!.commercial).toBeCloseTo(handlowe, 6);
  });

  it('rejestr ma dokładnie te pozycje i każda ma źródło z Monitora Polskiego', () => {
    expect(INTEREST_RATES).toHaveLength(11);
    for (const s of INTEREST_RATES) expect(s.source).toMatch(/M\.P\. \d{4} poz\. \d+/);
  });

  it('niezmiennik: na 1.01 i 1.07 handlowe minus ustawowe = 4,5 pp', () => {
    for (const s of INTEREST_RATES.filter((x) => /-(01|07)-01$/.test(x.validFrom))) {
      expect(Math.round((s.commercial - s.statutoryLate) * 10_000)).toBe(450);
    }
  });

  it('stawki handlowe są znane tylko do końca ogłoszonego półrocza', () => {
    expect(COMMERCIAL_COVERED_UNTIL).toBe('2026-12-31');
  });

  it('RATES_VERIFIED = true, bo każda pozycja ma źródło', () => {
    expect(INTEREST_RATES.every((s) => s.source.trim().length > 0)).toBe(true);
    expect(RATES_VERIFIED).toBe(true);
  });
});

describe('Kalkulator: pokrycie rejestrem (fail-closed)', () => {
  it('FZ-004: dni przed pierwszą stawką nie dają odsetek i są zgłoszone jako luka', () => {
    const r = calculateInterest({ principal: 1000, from: '2024-12-01', to: '2025-01-01', kind: 'statutory_late' });
    expect(r.total).toBe(0);
    expect(r.complete).toBe(false);
    expect(r.uncovered).toEqual([{ from: '2024-12-01', to: '2025-01-01', days: 31 }]);
  });

  it('okres częściowo przed rejestrem: liczy tylko pokrytą część i oznacza lukę', () => {
    const r = calculateInterest({ principal: 36500, from: '2024-12-31', to: '2025-01-03', kind: 'statutory_late' });
    expect(r.complete).toBe(false);
    expect(r.uncovered).toEqual([{ from: '2024-12-31', to: '2025-01-01', days: 1 }]);
    // 36500 × 0,1125 × 2/365 = 22,50
    expect(r.total).toBeCloseTo(22.5, 2);
  });

  it('odsetki handlowe po 31.12.2026 to luka (stawki na 2027 jeszcze nie ogłoszono)', () => {
    const r = calculateInterest({ principal: 10000, from: '2026-12-30', to: '2027-01-03', kind: 'commercial' });
    expect(r.complete).toBe(false);
    expect(r.uncovered).toEqual([{ from: '2027-01-01', to: '2027-01-03', days: 2 }]);
    expect(r.periods.reduce((s, p) => s + p.days, 0)).toBe(2);
  });

  it('odsetki ustawowe trwają do zmiany ogłoszonej obwieszczeniem (bez końca w rejestrze)', () => {
    const r = calculateInterest({ principal: 10000, from: '2027-01-01', to: '2027-04-11', kind: 'statutory_late' });
    expect(r.complete).toBe(true);
    expect(r.uncovered).toEqual([]);
  });

  it('okres w pełni w rejestrze jest kompletny', () => {
    const r = calculateInterest({ principal: 10000, from: '2026-01-01', to: '2026-12-31', kind: 'commercial' });
    expect(r.complete).toBe(true);
  });

  it('dłużnik będący publicznym podmiotem leczniczym: handlowe minus 2 pp (M.P. 2026 poz. 642: 11,75 %)', () => {
    const r = calculateInterest({
      principal: 36500,
      from: '2026-08-01',
      to: '2026-08-11',
      kind: 'commercial_public_health',
    });
    // 36500 × 0,1175 × 10/365 = 117,50
    expect(r.total).toBeCloseTo(117.5, 2);
    expect(r.periods[0]!.rate).toBeCloseTo(0.1175, 6);
  });

  it('przełom 3.12.2025 / 4.12.2025: dwa podokresy ze stawkami z obwieszczeń', () => {
    const r = calculateInterest({ principal: 36500, from: '2025-12-01', to: '2025-12-07', kind: 'statutory_late' });
    expect(r.periods.map((p) => [p.from, p.rate])).toEqual([
      ['2025-12-01', 0.0975],
      ['2025-12-04', 0.095],
    ]);
    // 36500 × 0,0975 × 3/365 = 29,25 ; 36500 × 0,095 × 3/365 = 28,50
    expect(r.total).toBeCloseTo(57.75, 2);
  });
});

describe('shouldOfferInterest: tylko przy kompletnym pokryciu', () => {
  it('luka w pokryciu blokuje propozycję', () => {
    expect(shouldOfferInterest({ total: 500, clientOptedIn: true, complete: false })).toBe(false);
  });
  it('kompletne pokrycie, zgoda klienta i kwota powyżej progu dają propozycję', () => {
    expect(shouldOfferInterest({ total: 500, clientOptedIn: true, complete: true })).toBe(true);
  });
  it('bez zgody klienta nie ma propozycji', () => {
    expect(shouldOfferInterest({ total: 500, clientOptedIn: false, complete: true })).toBe(false);
  });
});
