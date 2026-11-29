import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { liczba } from '@/lib/ksiegowosc/parametry/liczba';
import { REJESTR_ZGLOSZEN_ZUS, type RejestrZgloszenZus } from '@/lib/kadry/zgloszenia/rejestr';
import { brakRejestruZgloszen, przygotujZgloszenieZus, type WejscieZgloszeniaZus } from '@/lib/kadry/zgloszenia/zus';

/**
 * Zgłoszenia ZUS (ZUA, ZWUA, ZCNA) z umowy o pracę (plan kadr i płac, K11;
 * inwarianty I-3, I-4, I-9, I-15, I-16). Czerwień przed K11: modułów
 * `lib/kadry/zgloszenia/*` nie ma. Rejestr w repo jest niepodpisany, więc
 * produkcyjnie zgłoszenia odmawiają (fail-closed); test używa rejestru
 * podpisanego tylko w pamięci.
 */
const PODPISANY: RejestrZgloszenZus = {
  ...REJESTR_ZGLOSZEN_ZUS,
  sprawdzila: { kto: 'Księgowa Testowa', data: '2026-11-30' },
};

const wejscie = (extra: Partial<WejscieZgloszeniaZus> = {}): WejscieZgloszeniaZus => ({
  rodzaj: 'ZUA',
  dzis: '2026-03-02',
  osoba: { imie: 'Jan', nazwisko: 'Testowy', pesel: '44051401359' },
  umowa: { rodzaj: 'nieokreslony', dataRozpoczeciaPracy: '2026-03-02', dataDo: null, etat: { licznik: 1, mianownik: 1 } },
  ...extra,
});

describe('rejestr zgłoszeń ZUS', () => {
  it('w repo jest niepodpisany, ale ma źródło i datę odczytu przy każdym wpisie', () => {
    expect(REJESTR_ZGLOSZEN_ZUS.sprawdzila).toBeNull();
    expect(REJESTR_ZGLOSZEN_ZUS.terminDni.zrodlo).not.toBe('');
    expect(REJESTR_ZGLOSZEN_ZUS.kodTytuluPracownik.zrodlo).not.toBe('');
    expect(REJESTR_ZGLOSZEN_ZUS.kodTytuluPracownik.odczyt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('ZUA: zgłoszenie do ubezpieczeń', () => {
  it('niepodpisany rejestr to odmowa z wyjściem, bez danych (I-9)', () => {
    const w = przygotujZgloszenieZus(wejscie(), REJESTR_ZGLOSZEN_ZUS);
    expect(w.ok).toBe(false);
    if (!w.ok) {
      expect(w.odmowa.kod).toBe('niesprawdzone');
      expect(w.odmowa.komunikat).toMatch(/ZUA/);
      expect(w.odmowa.komunikat).toMatch(/e-Płatnik/);
      expect(w.odmowa.operator).toMatch(/rejestr\.ts/);
    }
    expect(brakRejestruZgloszen(REJESTR_ZGLOSZEN_ZUS)?.kod).toBe('niesprawdzone');
    expect(brakRejestruZgloszen(PODPISANY)).toBeNull();
  });

  it('brak kodu tytułu albo terminu w rejestrze to odmowa, nie wartość domyślna', () => {
    const bezKodu: RejestrZgloszenZus = { ...PODPISANY, kodTytuluPracownik: { ...PODPISANY.kodTytuluPracownik, wartosc: null } };
    const w1 = przygotujZgloszenieZus(wejscie(), bezKodu);
    expect(w1.ok === false && w1.odmowa.kod).toBe('brak_kodu_tytulu');
    const bezTerminu: RejestrZgloszenZus = { ...PODPISANY, terminDni: liczba(null, 'dzien', '', 'niska', { uwagi: 'brak' }) };
    const w2 = przygotujZgloszenieZus(wejscie(), bezTerminu);
    expect(w2.ok === false && w2.odmowa.kod).toBe('brak_terminu');
  });

  it('podpisany rejestr: zestawienie z kodem tytułu, datą powstania obowiązku i terminem', () => {
    const w = przygotujZgloszenieZus(wejscie(), PODPISANY);
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect(w.zgloszenie.rodzaj).toBe('ZUA');
    expect(w.zgloszenie.dataZdarzenia).toBe('2026-03-02');
    expect(w.zgloszenie.kodTytulu).toBe(PODPISANY.kodTytuluPracownik.wartosc);
    // Termin: data zdarzenia plus liczba dni z rejestru, przesunięta na dzień roboczy (poniedziałek 2 marca 2026 + 7 dni = poniedziałek 9 marca).
    expect(w.zgloszenie.termin).toEqual({ nominalny: '2026-03-09', faktyczny: '2026-03-09', przesuniety: false });
    expect(w.zgloszenie.terminPrzekroczony).toBe(false);
    const pola = Object.fromEntries(w.zgloszenie.pola.map((p) => [p.nazwa, p.wartosc]));
    expect(pola['PESEL']).toBe('44051401359');
    expect(pola['Nazwisko']).toBe('Testowy');
    expect(pola['Wymiar etatu']).toBe('1/1');
    expect(w.zgloszenie.uwaga).toMatch(/e-Płatnik/);
  });

  it('termin przypadający na dzień wolny przesuwa się na następny dzień roboczy (I-16)', () => {
    // 5 marca 2026 + 7 dni = czwartek 12 marca; 8 marca 2026 + 7 = niedziela 15 marca -> poniedziałek 16 marca.
    const w = przygotujZgloszenieZus(wejscie({ umowa: { rodzaj: 'nieokreslony', dataRozpoczeciaPracy: '2026-03-08', dataDo: null, etat: { licznik: 1, mianownik: 2 } } }), PODPISANY);
    expect(w.ok && w.zgloszenie.termin).toEqual({ nominalny: '2026-03-15', faktyczny: '2026-03-16', przesuniety: true });
  });

  it('po terminie zestawienie powstaje, z flagą przekroczenia', () => {
    const w = przygotujZgloszenieZus(wejscie({ dzis: '2026-03-20' }), PODPISANY);
    expect(w.ok && w.zgloszenie.terminPrzekroczony).toBe(true);
  });

  it('bez PESEL i bez dokumentu tożsamości odmawia (I-9); cudzoziemiec z dokumentem przechodzi', () => {
    const bez = przygotujZgloszenieZus(wejscie({ osoba: { imie: 'Jan', nazwisko: 'Testowy' } }), PODPISANY);
    expect(bez.ok === false && bez.odmowa.kod).toBe('brak_identyfikatora');
    const dok = przygotujZgloszenieZus(wejscie({ osoba: { imie: 'Jan', nazwisko: 'Testowy', dokument: { rodzaj: 'paszport', numer: 'XY123' } } }), PODPISANY);
    expect(dok.ok).toBe(true);
  });

  it('zła data albo etat to nieprawidlowe_dane, nie wyjątek ani cichy wynik', () => {
    const w = przygotujZgloszenieZus(wejscie({ umowa: { rodzaj: 'nieokreslony', dataRozpoczeciaPracy: '2026-02-30', dataDo: null, etat: { licznik: 1, mianownik: 1 } } }), PODPISANY);
    expect(w.ok === false && w.odmowa.kod).toBe('nieprawidlowe_dane');
    const e = przygotujZgloszenieZus(wejscie({ umowa: { rodzaj: 'nieokreslony', dataRozpoczeciaPracy: '2026-03-02', dataDo: null, etat: { licznik: 3, mianownik: 2 } } }), PODPISANY);
    expect(e.ok === false && e.odmowa.kod).toBe('nieprawidlowe_dane');
  });
});

describe('ZWUA: wyrejestrowanie', () => {
  const okreslona = { rodzaj: 'okreslony' as const, dataRozpoczeciaPracy: '2026-03-02', dataDo: '2026-08-31', etat: { licznik: 1, mianownik: 1 } };

  it('umowa na czas określony: data ustania z umowy, termin od niej', () => {
    const w = przygotujZgloszenieZus(wejscie({ rodzaj: 'ZWUA', umowa: okreslona, dzis: '2026-09-01' }), PODPISANY);
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect(w.zgloszenie.dataZdarzenia).toBe('2026-08-31');
    expect(w.zgloszenie.termin.nominalny).toBe('2026-09-07');
    expect(w.zgloszenie.pola.map((p) => p.nazwa)).toContain('Data ustania tytułu ubezpieczenia');
  });

  it('data wpisana przez klienta ma pierwszeństwo, a przy umowie nieokreślonej jest wymagana', () => {
    const brak = przygotujZgloszenieZus(wejscie({ rodzaj: 'ZWUA' }), PODPISANY);
    expect(brak.ok === false && brak.odmowa.kod).toBe('brak_daty_ustania');
    expect(brak.ok === false && brak.odmowa.komunikat).toMatch(/ZWUA/);
    const w = przygotujZgloszenieZus(wejscie({ rodzaj: 'ZWUA', dataUstania: '2026-06-30', dzis: '2026-07-01' }), PODPISANY);
    expect(w.ok && w.zgloszenie.dataZdarzenia).toBe('2026-06-30');
    const nad = przygotujZgloszenieZus(wejscie({ rodzaj: 'ZWUA', umowa: okreslona, dataUstania: '2026-06-30', dzis: '2026-07-01' }), PODPISANY);
    expect(nad.ok && nad.zgloszenie.dataZdarzenia).toBe('2026-06-30');
  });

  it('data ustania przed początkiem pracy to nieprawidlowe_dane', () => {
    const w = przygotujZgloszenieZus(wejscie({ rodzaj: 'ZWUA', dataUstania: '2026-02-01' }), PODPISANY);
    expect(w.ok === false && w.odmowa.kod).toBe('nieprawidlowe_dane');
  });
});

describe('ZCNA: członek rodziny', () => {
  it('odmawia z wyjściem: kartoteka nie przechowuje jeszcze danych członków rodziny', () => {
    const w = przygotujZgloszenieZus(wejscie({ rodzaj: 'ZCNA' }), PODPISANY);
    expect(w.ok).toBe(false);
    if (!w.ok) {
      expect(w.odmowa.kod).toBe('zcna_brak_danych_czlonka');
      expect(w.odmowa.komunikat).toMatch(/ZCNA/);
      expect(w.odmowa.komunikat).toMatch(/e-Płatnik/);
      expect(w.odmowa.operator.length).toBeGreaterThan(10);
    }
  });
});

describe('teksty i kod obszaru zgłoszeń (I-4, I-15)', () => {
  const ZAKAZANE = /zapłać|zaplac|wybierz umow|zalecamy|radzimy|opłaca się|oplaca sie|—|–/i;

  it('komunikaty odmów nie doradzają i nie mają długich myślników', () => {
    const odmowy = [
      przygotujZgloszenieZus(wejscie(), REJESTR_ZGLOSZEN_ZUS),
      przygotujZgloszenieZus(wejscie({ rodzaj: 'ZCNA' }), PODPISANY),
      przygotujZgloszenieZus(wejscie({ rodzaj: 'ZWUA' }), PODPISANY),
      przygotujZgloszenieZus(wejscie({ osoba: { imie: 'A', nazwisko: 'B' } }), PODPISANY),
    ];
    for (const o of odmowy) {
      expect(o.ok).toBe(false);
      if (!o.ok) {
        expect(o.odmowa.komunikat).not.toMatch(ZAKAZANE);
        expect(o.odmowa.operator).not.toMatch(/—|–/);
      }
    }
  });

  it('liczby (dni terminu, kody tytułów) żyją tylko w rejestrze, nie w kodzie obliczeń', () => {
    const katalog = join(process.cwd(), 'lib/kadry/zgloszenia');
    const dozwolone = new Set(['0', '1', '2']);
    for (const plik of readdirSync(katalog).filter((p) => p.endsWith('.ts') && p !== 'rejestr.ts')) {
      const kod = readFileSync(join(katalog, plik), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      const liczby = kod.replace(/[A-Za-z_$][A-Za-z0-9_$]*/g, ' ').match(/\d[\d_]*(?:\.\d+)?/g) ?? [];
      expect(liczby.filter((l) => !dozwolone.has(l)), plik).toEqual([]);
    }
  });
});
