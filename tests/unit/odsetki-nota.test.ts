import { describe, expect, it } from 'vitest';

import { zbudujNoteOdsetkowa, UJECIE_PRZYCHODU_NOTY_ODSETKOWEJ } from '@/lib/odsetki/nota';
import { NOTE_LIMITS, noteTotal } from '@/lib/noty/model';

const tabeleEur = [{ currency: 'EUR', mid: 4.27, tableNo: '126/A/NBP/2026', effectiveDate: '2026-06-30' }];
const baza = {
  kwotaBrutto: 10_000,
  terminZaplaty: '2026-07-15',
  doDnia: '2026-08-14',
  nabywcaJestPrzedsiebiorca: true,
  nabywcaToPodmiotLeczniczy: false,
  tabeleEur,
  numerFaktury: 'FV/12/2026',
};

describe('zbudujNoteOdsetkowa (nota odsetkowa jako nota obciążeniowa z pozycjami, D37)', () => {
  it('odsetki od dnia po terminie i rekompensata 70 euro po kursie z 30.06', () => {
    const w = zbudujNoteOdsetkowa(baza);
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    // 15.07 -> pierwszy dzień opóźnienia 16.07, do 14.08 wyłącznie = 29 dni, 13,75 %
    expect(w.odsetki.okresy[0]).toMatchObject({ od: '2026-07-16', do: '2026-08-14', dni: 29 });
    expect(w.odsetki.suma).toBe(109.25);
    expect(w.rekompensata).toMatchObject({ eur: 70, pln: 298.9 });
    expect(w.pozycje).toHaveLength(2);
    expect(w.suma).toBe(408.15);
    expect(noteTotal(w.pozycje)).toBe(w.suma);
    expect(w.rozliczenie.join('\n')).toContain('13,75');
    expect(w.rozliczenie.join('\n')).toContain('126/A/NBP/2026');
  });

  it('pozycje mieszczą się w ograniczeniach noty (opis, kwota > 0, grosze)', () => {
    const w = zbudujNoteOdsetkowa(baza);
    if (!w.ok) throw new Error('odmowa');
    for (const p of w.pozycje) {
      expect(p.description.length).toBeLessThanOrEqual(NOTE_LIMITS.description);
      expect(p.amount).toBeGreaterThan(0);
      expect(Math.round(p.amount * 100)).toBeCloseTo(p.amount * 100, 6);
    }
    expect(w.tytul).toContain('FV/12/2026');
    expect(w.tytul.length).toBeLessThanOrEqual(NOTE_LIMITS.title);
  });

  it('podmiot leczniczy: stawka 11,75 %', () => {
    const w = zbudujNoteOdsetkowa({ ...baza, nabywcaToPodmiotLeczniczy: true });
    if (!w.ok) throw new Error('odmowa');
    expect(w.odsetki.okresy[0]!.stawka).toBeCloseTo(0.1175, 9);
    expect(w.rozliczenie.join('\n')).toContain('11,75 %');
  });

  it('nabywca nie jest przedsiębiorcą: odmowa z wyjściem (nota odsetkowa dotyczy transakcji handlowej)', () => {
    const w = zbudujNoteOdsetkowa({ ...baza, nabywcaJestPrzedsiebiorca: false });
    expect(w).toMatchObject({ ok: false, powod: 'nie_transakcja_handlowa' });
    if (!w.ok) expect(w.wyjscie.length).toBeGreaterThan(10);
  });

  it('brak kursu euro: odmowa z wyjściem, bez rekompensaty po zgadniętym kursie', () => {
    const w = zbudujNoteOdsetkowa({ ...baza, tabeleEur: [] });
    expect(w).toMatchObject({ ok: false, powod: 'brak_kursu' });
  });

  it('okres po końcu pokrycia stawek handlowych (od 1.01.2027): odmowa, bez przedłużania ostatniej stawki', () => {
    const w = zbudujNoteOdsetkowa({ ...baza, terminZaplaty: '2026-12-20', doDnia: '2027-01-20' });
    expect(w).toMatchObject({ ok: false, powod: 'okres_poza_rejestrem' });
  });

  it('okres przed rejestrem stawek: odmowa (FZ-004)', () => {
    const w = zbudujNoteOdsetkowa({ ...baza, terminZaplaty: '2024-11-01', doDnia: '2025-02-01' });
    expect(w).toMatchObject({ ok: false, powod: 'okres_poza_rejestrem' });
  });

  it('bez dni opóźnienia: odmowa, bez samej rekompensaty', () => {
    const w = zbudujNoteOdsetkowa({ ...baza, doDnia: '2026-07-16' });
    expect(w).toMatchObject({ ok: false, powod: 'brak_opoznienia' });
  });

  it('rekompensata pomijana na żądanie (np. już naliczona wcześniej): tylko odsetki', () => {
    const w = zbudujNoteOdsetkowa({ ...baza, pominRekompensate: true, tabeleEur: [] });
    if (!w.ok) throw new Error('odmowa');
    expect(w.pozycje).toHaveLength(1);
    expect(w.rekompensata).toBeNull();
    expect(w.suma).toBe(109.25);
  });

  it('ujęcie przychodu: decyzja agenta, nota sama nie trafia do KPiR', () => {
    expect(UJECIE_PRZYCHODU_NOTY_ODSETKOWEJ).toMatch(/dniu otrzymania/);
    expect(UJECIE_PRZYCHODU_NOTY_ODSETKOWEJ).toMatch(/nie trafia/);
    expect(UJECIE_PRZYCHODU_NOTY_ODSETKOWEJ).toMatch(/do potwierdzenia/);
  });
});
