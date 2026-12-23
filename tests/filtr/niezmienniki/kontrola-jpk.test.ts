import fc from 'fast-check';
import { expect, it } from 'vitest';

import { porownajZJpk, type FakturaKsef } from '@/lib/biuro/kontrola-jpk';
import type { PlikJpkV7m } from '@/lib/import/jpk-v7m-parser';

import { PRZYPADKI, ZIARNO } from '../generatory/ustawienia';

/**
 * Porównanie faktur z KSeF z JPK_V7M (Z-024) na losowych fakturach:
 *
 * - plik zrobiony z tych samych faktur nie daje żadnej różnicy;
 * - każda usunięta faktura miesiąca to dokładnie jeden brak, a nie cisza;
 * - każda zmiana kwoty sprzedaży ponad 1 zł to błąd z obiema kwotami;
 * - zgodne, błędne i „do sprawdzenia” sumują się do liczby faktur.
 */
const opcje = ZIARNO === undefined ? { numRuns: PRZYPADKI } : { numRuns: PRZYPADKI, seed: ZIARNO };
const kwota = fc.integer({ min: -9_999_999_999, max: 9_999_999_999 });
const los = fc.array(fc.record({
  zakup: fc.boolean(), nettoGr: kwota, vatGr: kwota.filter((v) => v !== 0),
  los: fc.constantFrom('zgodna', 'brak', 'zmiana'), zmiana: fc.integer({ min: 101, max: 1_000_000 }),
}), { maxLength: 30 });

it('nic nie ginie i nic nie jest zmyślone', () => {
  fc.assert(fc.property(los, (lista) => {
    const faktury = lista.map((x, i): FakturaKsef => ({
      kierunek: x.zakup ? 'zakupy' : 'sprzedaz', numerKsef: `1234567890-20261110-010000${i.toString(16).toUpperCase().padStart(6, '0')}-AB`,
      numerDokumentu: `F/${i}`, kontrahent: null, nipKontrahenta: null, dataWystawienia: '2026-11-10', dataSprzedazy: null, nettoGr: x.nettoGr, vatGr: x.vatGr,
    }));
    const wiersze = (kierunek: string) => faktury.flatMap((f, i) => (f.kierunek !== kierunek || lista[i].los === 'brak' ? [] : [{
      lp: i + 1, numerDokumentu: `F/${i}`, nipKontrahenta: null, numerKontrahenta: null, krajKontrahenta: null, dataWystawienia: f.dataWystawienia,
      oznaczenie: { rodzaj: 'numer' as const, numer: f.numerKsef }, vatGr: lista[i].vatGr, marzaBruttoGr: 0, typDokumentu: null, dataSprzedazy: null, dataWplywu: null,
      nettoGr: lista[i].nettoGr + (lista[i].los === 'zmiana' ? lista[i].zmiana : 0),
    }]));
    const plik: PlikJpkV7m = {
      naglowek: { kodSystemowy: 'JPK_V7M (3)', nip: '1234567890', rok: 2026, miesiac: 11, cel: 'zlozenie' }, sprzedaz: wiersze('sprzedaz'), zakupy: wiersze('zakupy'),
    };
    const w = porownajZJpk({ nip: '1234567890', miesiac: '2026-11', faktury }, plik);
    if (!w.ok) throw new Error(w.komunikat);
    const ile = (l: string) => lista.filter((x) => x.los === l).length;
    expect(w.liczby).toMatchObject({ razem: lista.length, zgodne: ile('zgodna'), brakWPliku: ile('brak'), innaKwota: ile('zmiana'), dwaRazy: 0, brakWKsef: 0, doSprawdzenia: 0 });
    expect(new Set(w.roznice.map((r) => r.numerKsef))).toEqual(new Set(faktury.filter((_, i) => lista[i].los !== 'zgodna').map((f) => f.numerKsef)));
    for (const r of w.roznice.filter((x) => x.rodzaj === 'inna_kwota')) expect(r.plik!.nettoGr! - r.ksef!.nettoGr!).toBe(lista[r.wiersze[0] - 1].zmiana);
  }), opcje);
});
