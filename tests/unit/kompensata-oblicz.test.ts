import { describe, expect, it } from 'vitest';

import { GLOBAL_FLAGS } from '@/lib/feature-flags/global-flags';
import { FLAGA_KOMPENSATY } from '@/lib/kompensata/wylacznik';
import { obliczKompensate, type PozycjaKompensaty } from '@/lib/kompensata/oblicz';

const DZIEN = '2026-12-01';
const nal = (id: string, kwota: number, termin: string, o: Partial<PozycjaKompensaty> = {}): PozycjaKompensaty =>
  ({ id, numer: `FV ${id}`, kwota, termin, waluta: 'PLN', ...o });
const zob = (id: string, kwota: number, termin: string, o: Partial<PozycjaKompensaty> = {}): PozycjaKompensaty =>
  ({ id, numer: `KO ${id}`, kwota, termin, waluta: 'PLN', ...o });

describe('kompensata: potrącenie wzajemnych należności (krok 2.9, PR3)', () => {
  it('potrąca mniejszą z dwóch sum, najstarsze terminy najpierw, ostatnia pozycja częściowo', () => {
    const w = obliczKompensate({
      dzien: DZIEN,
      naleznosci: [nal('B', 400, '2026-10-20'), nal('A', 600, '2026-10-10')],
      zobowiazania: [zob('X', 700, '2026-10-05')],
    });
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect(w.kwota).toBe(700);
    expect(w.naleznosci.map((p) => [p.id, p.potracono, p.pozostaje])).toEqual([['A', 600, 0], ['B', 100, 300]]);
    expect(w.zobowiazania.map((p) => [p.id, p.potracono, p.pozostaje])).toEqual([['X', 700, 0]]);
    expect(w.saldoPoKompensacie).toEqual({ strona: 'naleznosci', kwota: 300 });
  });

  it('niezmienniki: obie strony potrącone o tę samą kwotę, grosze bez błędu zmiennoprzecinkowego', () => {
    const w = obliczKompensate({
      dzien: DZIEN,
      naleznosci: [nal('A', 0.1, '2026-10-01'), nal('B', 0.2, '2026-10-02')],
      zobowiazania: [zob('X', 0.3, '2026-10-01')],
    });
    expect(w.ok && w.kwota).toBe(0.3);
    if (!w.ok) return;
    expect(w.naleznosci.reduce((s, p) => s + p.potracono, 0)).toBeCloseTo(0.3, 10);
    expect(w.saldoPoKompensacie.kwota).toBe(0);
  });

  it('pomija pozycje niewymagalne (art. 498 KC) i podaje powód', () => {
    const w = obliczKompensate({
      dzien: DZIEN,
      naleznosci: [nal('A', 500, '2026-12-01'), nal('B', 500, '2026-12-02')],
      zobowiazania: [zob('X', 500, '2026-11-01')],
    });
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect(w.kwota).toBe(500);
    expect(w.pominiete).toEqual([{ id: 'B', powod: 'niewymagalna' }]);
  });

  it('odmawia z wyjściem, gdy jedna strona jest pusta', () => {
    const w = obliczKompensate({ dzien: DZIEN, naleznosci: [nal('A', 500, '2026-10-01')], zobowiazania: [] });
    expect(w).toMatchObject({ ok: false, powod: 'brak_wzajemnosci' });
    if (!w.ok) expect(w.komunikat).toMatch(/FV A/);
  });

  it('odmawia przy walucie innej niż PLN (potrącenie tylko wierzytelności tego samego rodzaju)', () => {
    const w = obliczKompensate({
      dzien: DZIEN,
      naleznosci: [nal('A', 500, '2026-10-01', { waluta: 'EUR' })],
      zobowiazania: [zob('X', 500, '2026-10-01')],
    });
    expect(w).toMatchObject({ ok: false, powod: 'waluta_inna_niz_pln' });
  });

  it('odmawia przy błędnych danych: kwota zero, ujemna, NaN, zła data', () => {
    for (const zle of [nal('A', 0, '2026-10-01'), nal('A', -5, '2026-10-01'), nal('A', Number.NaN, '2026-10-01'), nal('A', 5, 'wczoraj')]) {
      expect(obliczKompensate({ dzien: DZIEN, naleznosci: [zle], zobowiazania: [zob('X', 5, '2026-10-01')] }))
        .toMatchObject({ ok: false, powod: 'zle_dane' });
    }
    expect(obliczKompensate({ dzien: 'jutro', naleznosci: [nal('A', 5, '2026-10-01')], zobowiazania: [zob('X', 5, '2026-10-01')] }))
      .toMatchObject({ ok: false, powod: 'zle_dane' });
  });

  it('odmawia, gdy ta sama pozycja występuje po obu stronach albo dwa razy (podwójne potrącenie)', () => {
    expect(obliczKompensate({ dzien: DZIEN, naleznosci: [nal('A', 5, '2026-10-01'), nal('A', 5, '2026-10-01')], zobowiazania: [zob('X', 5, '2026-10-01')] }))
      .toMatchObject({ ok: false, powod: 'zle_dane' });
  });

  it('odmawia, gdy po odsianiu niewymagalnych nic nie zostaje', () => {
    const w = obliczKompensate({ dzien: DZIEN, naleznosci: [nal('A', 5, '2027-01-01')], zobowiazania: [zob('X', 5, '2026-10-01')] });
    expect(w).toMatchObject({ ok: false, powod: 'brak_wymagalnych' });
  });
});

describe('wyłącznik kompensaty', () => {
  it('flaga offsetStatementsEnabled jest na liście flag globalnych', () => {
    expect(FLAGA_KOMPENSATY).toBe('offsetStatementsEnabled');
    expect(GLOBAL_FLAGS).toContain('offsetStatementsEnabled');
  });
});
