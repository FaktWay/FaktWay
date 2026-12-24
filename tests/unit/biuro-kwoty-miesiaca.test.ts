import { describe, expect, it } from 'vitest';

import { kwotyKlienta, UWAGA_ZDROWOTNEJ, UWAGA_ZUS, type PozycjaKlienta, type WyliczenieKlienta } from '@/lib/biuro/kwoty-miesiaca';
import type { RodzajRozliczenia } from '@/lib/ksiegowosc/ten-miesiac';
import type { PozycjaPoliczona, PozycjaZeSkrotem } from '@/lib/ksiegowosc/ten-miesiac-dane';

import { WYNIK_RYCZALTU } from './helpers/miesiac-klienta';

/**
 * Kwoty miesiąca klienta biura (Z-023): jedna lista pozycji dla ekranów biura
 * i klienta. Kwoty z prawdziwego odczytu sprawdza `ksiegowosc-odbior-miesiaca.test.ts`.
 */

const FUNDUSZ = 'składka na Fundusz Pracy czeka na potwierdzenie';
/** 20.12.2026 to niedziela, więc termin składek za listopad to poniedziałek 21.12. */
const TERMIN = { rodzaj: 'zus' as const, nominalny: '2026-12-20', faktyczny: '2026-12-21', przesuniety: true };

const pozycja = (rodzaj: RodzajRozliczenia, kwotaGr: number, z: Partial<PozycjaPoliczona> = {}): PozycjaZeSkrotem => ({
  ok: true, rodzaj, kwotaGr, termin: TERMIN, wejscia: {}, wejsciaHash: 'a'.repeat(64), ...(rodzaj === 'zus_spoleczne' ? { spoleczneBezFpGr: kwotaGr } : {}), ...z,
});
const dane = (...pozycje: PozycjaZeSkrotem[]) => ({ ok: true, wynik: WYNIK_RYCZALTU, pozycje, parametryWersja: 'w', rozliczenia: [], zaplatyReczne: [], przychodOdStycznia: { stan: 'znany' } }) as unknown as WyliczenieKlienta;
const znajdz = (lista: PozycjaKlienta[], rodzaj: PozycjaKlienta['rodzaj']) => lista.find((p) => p.rodzaj === rodzaj);

const SKLADKI = [pozycja('zus_spoleczne', 42_086), pozycja('zdrowotna', 49_835)];

describe('kwotyKlienta', () => {
  it('składki z kwotą i terminem po przesunięciu na dzień roboczy, podatek i VAT liczy program', () => {
    expect(kwotyKlienta(dane(...SKLADKI))).toEqual([
      { rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 42_086, termin: '2026-12-21', uwaga: UWAGA_ZUS },
      // Z-087: przy kwocie zdrowotnej stoi uwaga, czego program nie wie o jej podstawie.
      { rodzaj: 'zdrowotna', stan: 'kwota', kwotaGr: 49_835, termin: '2026-12-21', uwaga: UWAGA_ZDROWOTNEJ },
      { rodzaj: 'podatek_dochodowy', stan: 'liczy_program', tekst: 'liczy Twój program' },
      { rodzaj: 'vat', stan: 'liczy_program', tekst: 'liczy Twój program' },
    ]);
  });

  it.each(['ryczalt', 'pit'] as const)('kwota podatku (%s) i VAT z wejścia nie wychodzi, lista jest ta sama', (podatek) => {
    const lista = kwotyKlienta(dane(pozycja(podatek, 777_700), ...SKLADKI, pozycja('vat', 888_800)));
    expect(lista).toEqual(kwotyKlienta(dane(...SKLADKI)));
    expect(JSON.stringify(lista)).not.toMatch(/7777|8888/);
  });

  it('brak podpisu sekcji: „brak” z powodem z modułu, druga składka zostaje z kwotą', () => {
    const lista = kwotyKlienta(dane(SKLADKI[0], { ok: false, rodzaj: 'zdrowotna', termin: TERMIN, brak: 'Czekają na sprawdzenie.' }));
    expect(znajdz(lista, 'zdrowotna')).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: 'Czekają na sprawdzenie.' });
    expect(znajdz(lista, 'zus_spoleczne')).toMatchObject({ stan: 'kwota', kwotaGr: 42_086 });
  });

  it('błąd odczytu i miesiąc z samymi brakami: obie składki to „brak” z powodami, bez zera', () => {
    const lista = kwotyKlienta({ ok: false, braki: ['Nie udało się odczytać rozliczeń.', 'Drugi powód.'], rozliczenia: [], zaplatyReczne: [], bladOdczytu: true });
    for (const rodzaj of ['zus_spoleczne', 'zdrowotna'] as const) {
      expect(znajdz(lista, rodzaj)).toEqual({ rodzaj, stan: 'brak', powod: 'Nie udało się odczytać rozliczeń. Drugi powód.' });
    }
    expect(znajdz(lista, 'vat')).toMatchObject({ stan: 'liczy_program' });
    expect(JSON.stringify(lista)).not.toContain('kwotaGr');
  });

  it('brak pozycji w wyniku albo pusta lista powodów też ma powód', () => {
    const puste: WyliczenieKlienta = { ok: false, braki: [], rozliczenia: [], zaplatyReczne: [] };
    for (const wejscie of [dane(), puste]) {
      for (const p of kwotyKlienta(wejscie).slice(0, 2)) expect(p).toMatchObject({ stan: 'brak', powod: expect.stringMatching(/\S/) });
    }
  });

  it('kwota zdrowotnej bez przychodu od stycznia albo bez parametrów roku w wyniku: „brak”, nie kwota (Z-102)', () => {
    for (const wynik of [{ ...WYNIK_RYCZALTU, zdrowotna: null }, { ...WYNIK_RYCZALTU, miesiac: '2031-11' }]) {
      const lista = kwotyKlienta({ ...dane(...SKLADKI), wynik } as unknown as WyliczenieKlienta);
      expect(znajdz(lista, 'zdrowotna')).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: expect.stringMatching(/\S/) });
      expect(znajdz(lista, 'zus_spoleczne')).toMatchObject({ stan: 'kwota' });
    }
  });

  it('pozycja bez terminu to „brak” z powodem, także przy kwocie zero', () => {
    const lista = kwotyKlienta(dane(pozycja('zus_spoleczne', 0, { termin: null }), pozycja('zdrowotna', 49_835, { termin: null })));
    for (const p of lista.slice(0, 2)) expect(p).toEqual({ rodzaj: p.rodzaj, stan: 'brak', powod: expect.stringContaining('terminu') });
  });

  it('kwota zero (np. ulga na start) zostaje kwotą', () => {
    expect(znajdz(kwotyKlienta(dane(pozycja('zus_spoleczne', 0), SKLADKI[1])), 'zus_spoleczne')).toEqual({ rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 0, termin: '2026-12-21' });
  });

  it('Fundusz Pracy większy od zera albo o nieznanej części: „brak” z powodem i żadnej kwoty składek', () => {
    for (const spoleczneBezFpGr of [178_829, undefined]) {
      const lista = kwotyKlienta(dane(pozycja('zus_spoleczne', 192_676, { spoleczneBezFpGr }), SKLADKI[1]));
      expect(znajdz(lista, 'zus_spoleczne')).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: expect.stringContaining(FUNDUSZ) });
      expect(JSON.stringify(lista)).not.toMatch(/192676|178829|13847/);
      expect(znajdz(lista, 'zdrowotna')).toMatchObject({ stan: 'kwota' });
    }
  });
});
