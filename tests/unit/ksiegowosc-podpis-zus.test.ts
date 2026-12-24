import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { brakujace, PARAMETRY, type KluczZus, type Liczba } from '@/lib/ksiegowosc/parametry';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { skladkiSpoleczne } from '@/lib/ksiegowosc/zus';

import { zeStopaFunduszuPracy } from './helpers/fundusz-pracy';

/**
 * Podpis sekcji `zus` na 2026 i 2027 r. Liczby i kwoty w tym pliku są
 * przepisane z zatwierdzonych reguł księgowej AI (numer przy każdej grupie),
 * a kwoty z ich przykładów policzył osobny kalkulator księgowej, nie ten
 * program. Reguły stoją w `filtr/wzorce/manifest.json`. Które sekcje mają
 * podpis, sprawdza ksiegowosc-podpis-zdrowotnej.test.ts, a kto widzi kwoty,
 * biuro-zdrowotna-z-podpisem.test.ts.
 */

it('każdy rok ma podpis swojej reguły, a brakiem jest tylko liczba bez wartości', () => {
  expect(PARAMETRY[2026]!.zus.sprawdzila).toEqual({ kto: 'księgowa AI, dwa klucze, R-0001-v1', data: '2026-12-20' });
  expect(PARAMETRY[2027]!.zus.sprawdzila).toEqual({ kto: 'księgowa AI, dwa klucze, R-0004-v1', data: '2026-12-20' });
  expect(brakujace(2026, ['zus'])).toMatchObject([{ powod: 'brak_liczby', liczby: ['stopaFunduszPracy'] }]);
  const braki2027 = brakujace(2027, ['zus']);
  expect(braki2027).toMatchObject([{ powod: 'brak_liczby' }]);
  expect([...(braki2027[0]?.liczby ?? [])].sort()).toEqual(['stopaFunduszPracy', 'stopaWypadkowaOdKwietnia']);
});

it.each([2026, 2027])('podpis %i wskazuje regułę, która stoi w manifeście przy tym pliku, ze skrótem i commitem', (rok) => {
  type Wpis = { regula: string; wersja: number; commit: string; sha256: string };
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'filtr/wzorce/manifest.json'), 'utf8')) as { pliki: Record<string, Wpis[]> };
  const [, regula, wersja] = /^księgowa AI, dwa klucze, (R-\d{4})-v(\d+)$/.exec(PARAMETRY[rok]!.zus.sprawdzila!.kto) ?? [];
  const wpis = manifest.pliki[`lib/ksiegowosc/parametry/${rok}.ts`]?.find((w) => w.regula === regula && w.wersja === Number(wersja));
  expect(wpis, `${rok}: ${regula}-v${wersja}`).toBeDefined();
  // Że skrót zgadza się z treścią zatwierdzonej reguły, sprawdza na PR kontrola „Wpis księgowej AI” (rejestr jest prywatny).
  expect(wpis!.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(wpis!.commit).toMatch(/^[0-9a-f]{40}$/);
});

/** Każda liczba podpisanej sekcji; `null`: reguła nie podaje wartości, więc w pliku jest pusta z powodem. */
// R-0001-v1
const ZUS_2026: Record<KluczZus, number | null> = {
  placaMinimalna: 480_600,
  prognozowanePrzecietneWynagrodzenie: 942_000,
  podstawaPelnaProc: 6000,
  podstawaPreferencyjnaProc: 3000,
  stopaEmerytalna: 1952,
  stopaRentowa: 800,
  stopaChorobowa: 245,
  stopaWypadkowaDoMarca: 167,
  stopaWypadkowaOdKwietnia: 167,
  stopaFunduszPracy: null,
  ulgaNaStartMiesiecy: 6,
  preferencyjnyMiesiecy: 24,
};
// Na 2027 r. reguły R-0004-v1 i R-0045-v2 zmieniają tylko te liczby, resztę potwierdzają bez zmian.
const Z_REGUL = {
  2026: ZUS_2026,
  2027: { ...ZUS_2026, placaMinimalna: 495_000, prognozowanePrzecietneWynagrodzenie: 1_003_300, stopaWypadkowaOdKwietnia: null },
};

const wartosci = (liczby: Readonly<Record<string, Liczba>>) => Object.fromEntries(Object.entries(liczby).map(([k, l]) => [k, l.wartosc]));

describe.each([2026, 2027] as const)('podpis %i obejmuje każdą liczbę sekcji', (rok) => {
  it('wartości równe liczbom z reguł, bez liczby spoza reguły', () => {
    expect(wartosci(PARAMETRY[rok]!.zus.liczby)).toEqual(Z_REGUL[rok]);
  });

  it('każda liczba z wartością wskazuje akt prawny z numerem ogłoszenia', () => {
    for (const [klucz, l] of Object.entries(PARAMETRY[rok]!.zus.liczby)) {
      if (l.wartosc === null) continue;
      expect(l.zrodlo, `${rok} ${klucz}`).toMatch(/(?:Dz\.U\.|M\.P\.) 20\d\d poz\. \d+/);
      // Na 2027 r. ogłoszono tylko te dwie kwoty; reszta ma pewność średnią z powodem (zasada w 2027.ts).
      const ogloszona = rok === 2026 || klucz === 'placaMinimalna' || klucz === 'prognozowanePrzecietneWynagrodzenie';
      expect(l.pewnosc, `${rok} ${klucz}`).toBe(ogloszona ? 'wysoka' : 'srednia');
      if (!ogloszona) expect(l.uwagi, klucz).toContain('Pewność średnia');
    }
  });
});

function profil(z: Partial<WersjaProfilu> = {}): WersjaProfilu {
  return { id: 'p1', validFrom: '2026-01-01', forma: 'ryczalt', stawkaDomyslna: 1200, zusEtap: 'pelny', zusOd: null, chorobowe: true, nrsZus: null, najem: false, ...z };
}
const preferencyjny = (chorobowe: boolean) => profil({ zusEtap: 'preferencyjny', zusOd: '2026-01-01', chorobowe });

describe('składki społeczne: kwoty z przykładów reguł', () => {
  /** [podstawa, emerytalna, rentowe, wypadkowa, chorobowa, razem bez Funduszu Pracy], w groszach. */
  it.each([
    ['R-0001-v1: pełne, marzec 2026', '2026-03', profil(), [565_200, 110_327, 45_216, 9_439, 13_847, 178_829]],
    ['R-0001-v1: preferencyjne bez chorobowej, marzec 2026', '2026-03', preferencyjny(false), [144_180, 28_144, 11_534, 2_408, 0, 42_086]],
    ['R-0001-v1 i R-0046-v1: preferencyjne z chorobową, luty 2026', '2026-02', preferencyjny(true), [144_180, 28_144, 11_534, 2_408, 3_532, 45_618]],
    ['R-0045-v2: pełne, styczeń 2027', '2027-01', profil(), [601_980, 117_506, 48_158, 10_053, 14_749, 190_466]],
    ['R-0004-v1: pełne, marzec 2027', '2027-03', profil(), [601_980, 117_506, 48_158, 10_053, 14_749, 190_466]],
    ['R-0004-v1: preferencyjne bez chorobowej, marzec 2027', '2027-03', preferencyjny(false), [148_500, 28_987, 11_880, 2_480, 0, 43_347]],
  ])('%s', (_opis, miesiac, wersja, oczekiwane) => {
    // Kwoty z reguł są bez Funduszu Pracy, więc stopa z testu nie wchodzi do porównania.
    const w = skladkiSpoleczne(miesiac, wersja, zeStopaFunduszuPracy(PARAMETRY[Number(miesiac.slice(0, 4))]!).zus.liczby);
    if (!w.ok) throw new Error(w.brak);
    const s = w.skladki;
    expect([s.podstawaGr, s.emerytalnaGr, s.rentoweGr, s.wypadkowaGr, s.chorobowaGr, s.razemGr]).toEqual(oczekiwane);
  });

  it('z samym plikiem: pełnych składek nie ma bez stopy Funduszu Pracy, a preferencyjnych od kwietnia 2027 bez stopy wypadkowej', () => {
    const zPliku = (miesiac: string, wersja: WersjaProfilu) => skladkiSpoleczne(miesiac, wersja, PARAMETRY[Number(miesiac.slice(0, 4))]!.zus.liczby);
    expect(zPliku('2026-03', profil())).toMatchObject({ ok: false, brak: expect.stringContaining('Fundusz Pracy') });
    expect(zPliku('2027-01', profil())).toMatchObject({ ok: false, brak: expect.stringContaining('Fundusz Pracy') });
    expect(zPliku('2026-12', preferencyjny(true))).toMatchObject({ ok: true, skladki: { razemGr: 45_618 } });
    expect(zPliku('2027-03', preferencyjny(false))).toMatchObject({ ok: true, skladki: { razemGr: 43_347 } });
    expect(zPliku('2027-04', preferencyjny(false))).toMatchObject({ ok: false });
  });
});
