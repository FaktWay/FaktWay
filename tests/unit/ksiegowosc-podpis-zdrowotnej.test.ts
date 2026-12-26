import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { brakujace, PARAMETRY, SEKCJE, zdrowotnaNa, type KluczZdrowotnej, type Liczba } from '@/lib/ksiegowosc/parametry';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { rokZdrowotnej } from '@/lib/ksiegowosc/rok-zdrowotnej';
import { zdrowotnaOdDochodu, zdrowotnaRyczaltu } from '@/lib/ksiegowosc/zdrowotna';

/**
 * Podpis sekcji `zdrowotna` na 2026 i 2027 r. Liczby i kwoty w tym
 * pliku są przepisane z zatwierdzonych reguł księgowej AI (numer przy każdej
 * grupie), a kwoty z ich przykładów policzył osobny kalkulator księgowej, nie
 * ten program. Reguły stoją w `filtr/wzorce/manifest.json`.
 */

const podpis = (rok: number) => PARAMETRY[rok]!.zdrowotna.sprawdzila;

describe('które sekcje mają podpis', () => {
  it('zdrowotna w obu latach, ZUS tylko w 2026 r.; podpis zdrowotnej ze swoją regułą', () => {
    const podpisane = Object.values(PARAMETRY).flatMap((p) => SEKCJE.filter((s) => p[s].sprawdzila !== null).map((s) => `${p.rok} ${s}`));
    expect(podpisane).toEqual(['2026 zdrowotna', '2026 zus', '2027 zdrowotna']);
    expect(podpis(2026)).toEqual({ kto: 'księgowa AI, dwa klucze, R-0002-v1', data: '2026-12-20' });
    expect(podpis(2027)).toEqual({ kto: 'księgowa AI, dwa klucze, R-0005-v1', data: '2026-12-20' });
  });

  it.each([2026, 2027])('podpis %i wskazuje regułę, która stoi w manifeście przy tym pliku, ze skrótem i commitem', (rok) => {
    type Wpis = { regula: string; wersja: number; commit: string; sha256: string };
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'filtr/wzorce/manifest.json'), 'utf8')) as { pliki: Record<string, Wpis[]> };
    const [, regula, wersja] = /^księgowa AI, dwa klucze, (R-\d{4})-v(\d+)$/.exec(podpis(rok)!.kto) ?? [];
    const wpis = manifest.pliki[`lib/ksiegowosc/parametry/${rok}.ts`]?.find((w) => w.regula === regula && w.wersja === Number(wersja));
    expect(wpis, `${rok}: ${regula}-v${wersja}`).toBeDefined();
    // Że skrót zgadza się z treścią zatwierdzonej reguły, sprawdza na PR kontrola „Wpis księgowej AI” (rejestr jest prywatny).
    expect(wpis!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(wpis!.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('po podpisie brakiem jest tylko liczba bez wartości', () => {
    expect(brakujace(2026, ['zdrowotna'])).toEqual([]);
    expect(brakujace(2027, ['zdrowotna'])).toMatchObject([
      { powod: 'brak_liczby', liczby: ['przecietneWynagrodzenieIvKw', 'ryczaltDo60Tys', 'ryczaltDo300Tys', 'ryczaltPonad300Tys'] },
    ]);
  });
});

/** Każda liczba podpisanych sekcji; `null`: reguła nie podaje wartości, więc w pliku jest pusta z powodem. */
// R-0002-v1
const ZDROWOTNA_2026: Record<KluczZdrowotnej, number | null> = {
  stawka: 900,
  stawkaLiniowy: 490,
  przecietneWynagrodzenieIvKw: 922_864,
  ryczaltDo60Tys: 49_835,
  ryczaltDo300Tys: 83_058,
  ryczaltPonad300Tys: 149_504,
  progRyczaltu60Tys: 6_000_000,
  progRyczaltu300Tys: 30_000_000,
  minimalna: 43_254,
};
// Na 2027 r. reguła R-0005-v1 zmienia tylko te liczby, resztę potwierdza bez zmian.
const Z_REGUL = {
  2026: ZDROWOTNA_2026,
  2027: { ...ZDROWOTNA_2026, przecietneWynagrodzenieIvKw: null, ryczaltDo60Tys: null, ryczaltDo300Tys: null, ryczaltPonad300Tys: null, minimalna: 44_550 },
};

const wartosci = (liczby: Readonly<Record<string, Liczba>>) => Object.fromEntries(Object.entries(liczby).map(([k, l]) => [k, l.wartosc]));

describe.each([2026, 2027] as const)('podpis %i obejmuje każdą liczbę sekcji', (rok) => {
  it('wartości równe liczbom z reguł, bez liczby spoza reguły', () => {
    expect(wartosci(PARAMETRY[rok]!.zdrowotna.liczby)).toEqual(Z_REGUL[rok]);
  });

  it('każda liczba z wartością wskazuje akt prawny z numerem ogłoszenia', () => {
    for (const [klucz, l] of Object.entries(PARAMETRY[rok]!.zdrowotna.liczby)) {
      if (l.wartosc === null) continue;
      expect(l.zrodlo, `${rok} ${klucz}`).toMatch(/(?:Dz\.U\.|M\.P\.) 20\d\d poz\. \d+/);
      // Na 2027 r. nie ma jeszcze komunikatu ZUS: pewność średnia z powodem (zasada w 2027.ts).
      expect(l.pewnosc, `${rok} ${klucz}`).toBe(rok === 2026 ? 'wysoka' : 'srednia');
      if (rok === 2027) expect(l.uwagi, klucz).toContain('Pewność średnia');
    }
  });
});

describe('zdrowotna: kwoty z przykładów reguł', () => {
  const liczby = (miesiac: string, forma: WersjaProfilu['forma']) => PARAMETRY[rokZdrowotnej(miesiac, forma)]!.zdrowotna.liczby;

  it.each([
    ['R-0002-v1: styczeń 2026, rok kalendarzowy', '2026-01', 1_500_000, 49_835],
    ['R-0043-v1: styczeń 2026', '2026-01', 1_000_000, 49_835],
    ['R-0048-v1: pełna składka za miesiąc startu, marzec 2026', '2026-03', 600_000, 49_835],
    ['R-0041-v1: po odjęciu zapłaconych składek społecznych, maj 2026', '2026-05', 6_150_000 - 950_000, 49_835],
    ['R-0041-v1: ten sam przychód bez odjęcia', '2026-05', 6_150_000, 83_058],
    ['R-0040-v1: sierpień 2026', '2026-08', 15_000_000, 83_058],
    ['R-0002-v1: październik 2026', '2026-10', 31_000_000, 149_504],
    ['R-0040-v1: listopad 2026', '2026-11', 32_000_000, 149_504],
  ])('ryczałt, %s', (_opis, miesiac, przychodGr, skladkaGr) => {
    expect(zdrowotnaRyczaltu(przychodGr, liczby(miesiac, 'ryczalt'))).toMatchObject({ ok: true, zdrowotna: { skladkaGr } });
  });

  it('ryczałt 2027: brak kwoty od stycznia, bez kwot z 2026 r. (R-0005-v1, R-0043-v1)', () => {
    for (const miesiac of ['2027-01', '2027-02', '2027-12']) {
      expect(zdrowotnaRyczaltu(1_000_000, liczby(miesiac, 'ryczalt')), miesiac).toMatchObject({ ok: false });
    }
  });

  it.each([
    ['R-0002-v1: minimum, marzec 2026', 'skala', '2026-03', 300_000, 43_254],
    ['R-0042-v2: 4,9 % ponad minimum, czerwiec 2026', 'liniowy', '2026-06', 2_000_000, 98_000],
    ['R-0005-v1: styczeń 2027 z roku składkowego 2026/2027', 'skala', '2027-01', 100_000, 43_254],
    ['R-0043-v1: styczeń 2027', 'skala', '2027-01', 50_000, 43_254],
    ['R-0042-v2: styczeń 2027 od dochodu z grudnia', 'skala', '2027-01', 1_000_000, 90_000],
    ['R-0005-v1: luty 2027', 'skala', '2027-02', 100_000, 44_550],
    ['R-0005-v1: luty 2027', 'liniowy', '2027-02', 100_000, 44_550],
    ['R-0043-v1: luty 2027', 'liniowy', '2027-02', 30_000, 44_550],
    ['R-0048-v1: marzec 2027', 'skala', '2027-03', 700_000, 63_000],
    ['R-0042-v2: strata, kwiecień 2027', 'liniowy', '2027-04', -100, 44_550],
  ] as const)('od dochodu, %s (%s)', (_opis, forma, miesiac, dochodGr, skladkaGr) => {
    expect(zdrowotnaOdDochodu(forma, dochodGr, liczby(miesiac, forma))).toMatchObject({ ok: true, zdrowotna: { skladkaGr } });
  });

  it('minimum za styczeń 2026 (rok składkowy 2025/2026) zostaje bez kwoty: nie ma na nie reguły', () => {
    expect(zdrowotnaNa('2026-01')).toBeNull();
  });
});
