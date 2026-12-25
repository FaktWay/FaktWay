import { describe, expect, it } from 'vitest';

import { odlozycProps } from '@/components/przeplywy/finora-1do1/adaptery';
import { ileOdlozyc } from '@/lib/ksiegowosc/odlozyc';
import type { DaneMiesiaca } from '@/lib/ksiegowosc/ten-miesiac-dane';

/**
 * „Ile odłożyć” (plan księgowości JDG, K5, D13): suma kwot bieżącego
 * miesiąca z silnika „Ten miesiąc” i karta „Odłóż na podatek” dla firmy
 * w pilotażu, zamiast 19 % liniowego.
 */

const H = 'a'.repeat(64);
const pozycja = (rodzaj: 'ryczalt' | 'zus_spoleczne' | 'zdrowotna', kwotaGr: number) => ({ ok: true as const, rodzaj, kwotaGr, termin: null, wejscia: {}, wejsciaHash: H });

function dane(pozycje: unknown[], przychodGr: number | null = 1_500_000, forma = 'ryczalt'): DaneMiesiaca {
  return { ok: true, wynik: { przychodGr, profil: { forma } } as never, pozycje: pozycje as never, parametryWersja: 'x', rozliczenia: [], zaplatyReczne: [] };
}

describe('ile odłożyć', () => {
  it('suma ryczałtu, składek i zdrowotnej za bieżący miesiąc', () => {
    const w = ileOdlozyc('2026-11', dane([pozycja('ryczalt', 153_600), pozycja('zus_spoleczne', 192_676), pozycja('zdrowotna', 83_058)]));
    expect(w).toMatchObject({ ok: true, miesiac: '2026-11', kwotaGr: 429_334, przychodGr: 1_500_000, braki: [] });
  });

  it('pozycja z brakiem: suma pozostałych i powód; bez żadnej kwoty: tylko powody', () => {
    const brak = { ok: false, rodzaj: 'zus_spoleczne', termin: null, brak: 'Etap zaczyna się w trakcie miesiąca.' };
    expect(ileOdlozyc('2026-11', dane([pozycja('ryczalt', 153_600), brak, pozycja('zdrowotna', 83_058)]))).toMatchObject({
      ok: true,
      kwotaGr: 236_658,
      braki: ['Etap zaczyna się w trakcie miesiąca.'],
    });
    expect(ileOdlozyc('2026-11', dane([brak]))).toEqual({ ok: false, miesiac: '2026-11', braki: ['Etap zaczyna się w trakcie miesiąca.'] });
    expect(ileOdlozyc('2026-11', { ok: false, braki: ['Stawki czekają na sprawdzenie.'], rozliczenia: [], zaplatyReczne: [] })).toEqual({
      ok: false,
      miesiac: '2026-11',
      braki: ['Stawki czekają na sprawdzenie.'],
    });
  });
});

describe('karta „Odłóż na podatek” w pilotażu', () => {
  it('policzony podatek i wstrzymany VAT: suma byłaby bez VAT, więc jest „Brak kwoty” i powód (Z-122)', () => {
    const w = ileOdlozyc('2026-11', { ...dane([pozycja('ryczalt', 153_600)]), vatWstrzymany: 'Samochód z innego kraju UE: zakup RE-18.' });
    expect(w).toEqual({ ok: false, miesiac: '2026-11', braki: [], vatWstrzymany: 'Samochód z innego kraju UE: zakup RE-18.' });
    expect(odlozycProps(w)).toMatchObject({ pct: 0, lines: ['', 'Brak kwoty', 'bez szacunku'], caption: 'Samochód z innego kraju UE: zakup RE-18.' });
  });

  it('udział w przychodzie, kwota, podpis z rokiem stawek', () => {
    const p = odlozycProps({ ok: true, miesiac: '2026-11', kwotaGr: 429_334, przychodGr: 1_500_000, pozycje: [], braki: [] });
    expect(p).toMatchObject({ title: 'Odłóż na podatek', subtitle: 'Szacunek za listopad 2026 z danych do dziś', pct: 29, caption: 'Według Twoich danych i stawek na 2026 r.' });
    expect(p.lines[0]).toBe('29%');
    expect(p.lines[2]).toBe('do odłożenia');
  });

  it('styczeń: suma ze składką zdrowotną ma w podpisie rok składkowy zdrowotnej (NZ-TRESC-02)', () => {
    const zdrowotna = { rodzaj: 'zdrowotna' as const, kwotaGr: 49_835 };
    expect(odlozycProps({ ok: true, miesiac: '2027-01', kwotaGr: 49_835, przychodGr: null, pozycje: [zdrowotna], braki: [] }).caption).toBe(
      'Według Twoich danych i stawek na 2027 r.; składka zdrowotna według stawek roku składkowego od lutego 2026 r. do stycznia 2027 r.',
    );
    expect(odlozycProps({ ok: true, miesiac: '2027-02', kwotaGr: 49_835, przychodGr: null, pozycje: [zdrowotna], braki: [] }).caption).toBe(
      'Według Twoich danych i stawek na 2027 r.',
    );
  });

  it('styczeń: od odczytu miesiąca do podpisu karty, ryczałt bez roku składkowego, skala i liniowy z nim (Z-021)', () => {
    const podpis = (forma: string) => odlozycProps(ileOdlozyc('2027-01', dane([pozycja('zdrowotna', 49_835)], null, forma))).caption;
    expect(podpis('ryczalt')).toBe('Według Twoich danych i stawek na 2027 r.');
    for (const forma of ['skala', 'liniowy']) expect(podpis(forma)).toContain('roku składkowego od lutego 2026 r. do stycznia 2027 r.');
  });

  it('część kwot bez szacunku, brak ustawień i parametry czekające na księgową: powód zamiast kwoty, bez trybu rozkazującego', () => {
    expect(odlozycProps({ ok: true, miesiac: '2026-11', kwotaGr: 1, przychodGr: 0, pozycje: [], braki: ['x'] })).toMatchObject({
      pct: 0,
      caption: 'Według Twoich danych i stawek na 2026 r. Część kwot bez szacunku, szczegóły w „Ten miesiąc”.',
    });
    const bezProfilu = odlozycProps({ ok: false, miesiac: '2026-11', braki: ['Na listopad 2026 nie ma ustawień podatkowych, więc nic nie liczymy.'] });
    expect(bezProfilu.caption).toBe('Bez ustawień podatkowych nie liczymy szacunku.');
    const d7 = odlozycProps({ ok: false, miesiac: '2026-11', braki: ['Stawki na 2026 r. (ryczałt) czekają na sprawdzenie przez księgową.'] });
    expect(d7.caption).toBe('Szacunku jeszcze nie liczymy; powód jest w „Ten miesiąc”.');
    // Z-122: brak to nie zero.
    for (const p of [bezProfilu, d7]) expect(p).toMatchObject({ pct: 0, lines: ['', 'Brak kwoty', 'bez szacunku'] });
    const teksty = JSON.stringify([bezProfilu, d7]);
    expect(teksty).not.toMatch(/[—–]|Uzupełnij|Sprawdź|Zapłać/);
  });
});
