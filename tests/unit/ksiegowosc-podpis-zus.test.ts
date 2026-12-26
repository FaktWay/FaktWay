import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { brakujace, PARAMETRY, type KluczZus } from '@/lib/ksiegowosc/parametry';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { skladkiSpoleczne } from '@/lib/ksiegowosc/zus';

import { zeStopaFunduszuPracy } from './helpers/fundusz-pracy';

/**
 * Podpis sekcji `zus` na 2026 r.; rok 2027 jest bez podpisu, bo nie ma na
 * niego reguły o Funduszu Pracy. Liczby i kwoty w tym pliku są przepisane z zatwierdzonych reguł księgowej AI (numer przy każdej grupie),
 * a kwoty z ich przykładów policzył osobny kalkulator księgowej, nie ten
 * program. Reguły stoją w `filtr/wzorce/manifest.json`. Które sekcje mają
 * podpis, sprawdza ksiegowosc-podpis-zdrowotnej.test.ts, a kto widzi kwoty,
 * biuro-zdrowotna-z-podpisem.test.ts.
 */

it('2026 ma podpis swojej reguły, 2027 nie ma żadnego, a stopa Funduszu Pracy jest pusta w obu latach', () => {
  expect(PARAMETRY[2026]!.zus.sprawdzila).toEqual({ kto: 'księgowa AI, dwa klucze, R-0001-v1, R-0046-v1 i R-0047-v2', data: '2026-12-25' });
  expect(brakujace(2026, ['zus'])).toMatchObject([{ powod: 'brak_liczby', liczby: ['stopaFunduszPracy'] }]);
  expect(PARAMETRY[2027]!.zus.sprawdzila).toBeNull();
  expect(brakujace(2027, ['zus'])).toContainEqual(expect.objectContaining({ powod: 'niesprawdzone' }));
  expect(PARAMETRY[2027]!.zus.liczby.stopaFunduszPracy.wartosc).toBeNull();
});

it('podpis wskazuje reguły, które stoją w manifeście przy tym pliku, ze skrótem i commitem', () => {
  type Wpis = { regula: string; wersja: number; commit: string; sha256: string };
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'filtr/wzorce/manifest.json'), 'utf8')) as { pliki: Record<string, Wpis[]> };
  const reguly = [...PARAMETRY[2026]!.zus.sprawdzila!.kto.matchAll(/(R-\d{4})-v(\d+)/g)];
  expect(reguly).toHaveLength(3);
  // Zgodność skrótu z treścią reguły sprawdza na PR kontrola „Wpis księgowej AI”.
  for (const [nazwa, regula, wersja] of reguly) {
    const wpis = manifest.pliki['lib/ksiegowosc/parametry/2026.ts']?.find((w) => w.regula === regula && w.wersja === Number(wersja));
    expect(wpis, nazwa).toMatchObject({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/), commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
  }
});

/** Każda liczba podpisanej sekcji (R-0001-v1); `null`: reguła nie podaje wartości, więc w pliku jest pusta z powodem. */
const Z_REGULY: Record<KluczZus, number | null> = {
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

it('podpis obejmuje każdą liczbę sekcji: wartości z reguły, każda z aktem prawnym i numerem ogłoszenia', () => {
  const liczby = Object.entries(PARAMETRY[2026]!.zus.liczby);
  expect(Object.fromEntries(liczby.map(([k, l]) => [k, l.wartosc]))).toEqual(Z_REGULY);
  for (const [klucz, l] of liczby) {
    if (l.wartosc === null) continue;
    expect(l.zrodlo, klucz).toMatch(/(?:Dz\.U\.|M\.P\.) 20\d\d poz\. \d+/);
    // Podpis nie podnosi pewności: połowę najwyższej stopy wypadkowej liczy się z rozporządzenia, a niepełny miesiąc startu ulgi rozstrzyga poradnik ZUS.
    expect(l.pewnosc, klucz).toBe(/^(stopaWypadkowa|ulgaNaStart)/.test(klucz) ? 'srednia' : 'wysoka');
  }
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
    ['R-0047-v2: ulga od 1.01.2026 skończona, lipiec 2026, pierwszy cały miesiąc składek', '2026-07', profil({ zusEtap: 'preferencyjny', zusOd: '2026-07-01', chorobowe: false }), [144_180, 28_144, 11_534, 2_408, 0, 42_086]],
  ])('%s', (_opis, miesiac, wersja, oczekiwane) => {
    // Kwoty z reguł są bez Funduszu Pracy, więc stopa z testu nie wchodzi do porównania.
    const w = skladkiSpoleczne(miesiac, wersja, zeStopaFunduszuPracy(PARAMETRY[2026]!).zus.liczby);
    if (!w.ok) throw new Error(w.brak);
    const s = w.skladki;
    expect([s.podstawaGr, s.emerytalnaGr, s.rentoweGr, s.wypadkowaGr, s.chorobowaGr, s.razemGr]).toEqual(oczekiwane);
  });

  it('R-0047-v2: po uldze od 5.05.2026 preferencyjne trwają od grudnia 2026 do listopada 2028', () => {
    // Lat 2027 i 2028 bez podpisu to nie dotyczy: sprawdzamy samą granicę 24 miesięcy na liczbach 2026.
    const w = (miesiac: string, z: Partial<WersjaProfilu>) => skladkiSpoleczne(miesiac, profil(z), PARAMETRY[2026]!.zus.liczby);
    const ulga = { zusEtap: 'ulga_na_start', zusOd: '2026-05-05' } as const;
    const poUldze = { zusEtap: 'preferencyjny', zusOd: '2026-12-01' } as const;
    expect(w('2026-11', ulga)).toMatchObject({ ok: true, skladki: { razemGr: 0 } });
    expect(w('2026-12', ulga)).toMatchObject({ ok: false, brak: expect.stringContaining('zaczyna się 01.12.2026') });
    for (const miesiac of ['2026-12', '2028-11']) expect(w(miesiac, poUldze)).toMatchObject({ ok: true, skladki: { razemGr: 45_618 } });
    expect(w('2028-12', poUldze)).toMatchObject({ ok: false, brak: expect.stringContaining('trwał do 30.11.2028') });
  });

  it('z samym plikiem: preferencyjne mają kwotę, a pełnych bez stopy Funduszu Pracy nie ma', () => {
    const zPliku = (wersja: WersjaProfilu) => skladkiSpoleczne('2026-12', wersja, PARAMETRY[2026]!.zus.liczby);
    expect(zPliku(preferencyjny(true))).toMatchObject({ ok: true, skladki: { razemGr: 45_618, funduszPracyGr: 0 } });
    expect(zPliku(preferencyjny(false))).toMatchObject({ ok: true, skladki: { razemGr: 42_086, funduszPracyGr: 0 } });
    expect(zPliku(profil())).toMatchObject({ ok: false, brak: expect.stringContaining('Fundusz Pracy') });
  });
});
