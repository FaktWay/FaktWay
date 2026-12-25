import { describe, expect, it } from 'vitest';

import { dzienPrzychodu, zbudujEwidencje, type FakturaEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { UWAGA_COFNIECIA, type RozstrzygnietaKorekta } from '@/lib/ksiegowosc/korekty';
import { zbudujKpir } from '@/lib/ksiegowosc/kpir';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';

/**
 * Z-076: co ewidencja przychodów i KPiR robią z rozstrzygnięciem reguły korekt (`korekty.ts`; reguły R-0031-v5 i R-0075-v7,
 * art. 14 ust. 1m ustawy o PIT, ryczałt przez art. 6 ust. 1 ustawy o ryczałcie). Kto je ustala: `korekta-regula`.
 */

const profil = (forma: 'ryczalt' | 'skala', validFrom = '2026-01-01'): WersjaProfilu => ({
  id: `p-${validFrom}`, validFrom, forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null, zusEtap: 'pelny', zusOd: null, chorobowe: false, nrsZus: null, najem: false,
});
const faktura = (numer: string, dzien: string, nettoGr: number, z: Partial<FakturaEwidencji> = {}): FakturaEwidencji => ({
  id: numer, numer, dataWystawienia: dzien, dataSprzedazy: dzien, rodzaj: 'zwykla', nettoGr, waluta: 'PLN', numerKsef: null, fp: false,
  kontrahent: { kraj: 'PL', identyfikator: '1234567890' }, rozliczoneZaliczkiGr: 0, pozycje: null, ...z,
});
const korekta = (rozstrzygnieta: RozstrzygnietaKorekta | null, z: Partial<FakturaEwidencji> = {}) =>
  faktura('KOR/2', '2027-04-17', 800_00, { rodzaj: 'korekta', dataSprzedazy: null, przyczynaKorekty: 'cofniecie_korekty', korekta: rozstrzygnieta, ...z });
const BRAK: RozstrzygnietaKorekta = { stan: 'brak', braki: [{ dzien: '2026-12-15', komunikat: 'A' }, { dzien: '2027-02-10', komunikat: 'B' }, { dzien: '2027-04-17', komunikat: 'C' }] };

/** Ten sam wynik z obu ksiąg: wiersze, braki i dokumenty poza przychodem. */
function ksiegi(faktury: FakturaEwidencji[], rok = 2027, wersje?: WersjaProfilu[]) {
  const e = zbudujEwidencje({ rok, faktury, wpisy: [], wersje: wersje ?? [profil('ryczalt')], kursy: new Map() });
  const k = zbudujKpir({ rok, faktury, koszty: [], wpisy: [], wersje: wersje ?? [profil('skala')], kursy: new Map() });
  const wspolne = (x: typeof e | typeof k) => ({ braki: x.braki.map((b) => [b.dokument, b.dzien, b.komunikat]), pominiete: x.pominiete.map((p) => [p.numer, p.dzien, p.powod]) });
  return {
    ewidencja: { wiersze: e.wiersze.map((w) => [w.dowod, w.dataPrzychodu, w.kwotaGr, w.uwagi]), ...wspolne(e) },
    kpir: { wiersze: k.wiersze.map((w) => [w.dowod, w.data, w.kwoty.k7, w.uwagi]), ...wspolne(k) },
  };
}

describe('rozstrzygnięcie reguły korekt w ewidencji i KPiR', () => {
  it('dzień cofanej korekty: różnica wchodzi w tamtym miesiącu, z uwagą, także zamiast okresu usługi', () => {
    const k = korekta({ stan: 'dzien', dzien: '2027-02-10' }, { okres: { stan: 'dzien', dzien: '2027-03-31' } as FakturaEwidencji['okres'] });
    expect(dzienPrzychodu(k)).toBe('2027-02-10');
    const w = ksiegi([k]);
    for (const x of [w.ewidencja, w.kpir]) {
      expect([x.wiersze.map((r) => r.slice(0, 3)), x.braki]).toEqual([[['KOR/2', '2027-02-10', 800_00]], []]);
      expect(x.wiersze[0][3]).toContain(UWAGA_COFNIECIA);
    }
    // Dzień z innego roku: w tym roku korekty nie ma, w tamtym jest.
    const przelom = [korekta({ stan: 'dzien', dzien: '2026-12-10' })];
    expect([ksiegi(przelom).ewidencja.wiersze, ksiegi(przelom).kpir.wiersze]).toEqual([[], []]);
    expect([ksiegi(przelom, 2026).ewidencja.wiersze.length, ksiegi(przelom, 2026).kpir.wiersze.length]).toEqual([1, 1]);
  });

  it('brak: żadnej kwoty, a brak stoi w każdym wskazanym miesiącu tego roku i tylko raz', () => {
    const w = ksiegi([korekta(BRAK)]);
    for (const x of [w.ewidencja, w.kpir]) expect(x).toEqual({ wiersze: [], braki: [['KOR/2', '2027-02-10', 'B'], ['KOR/2', '2027-04-17', 'C']], pominiete: [] });
    const rokWczesniej = ksiegi([korekta(BRAK)], 2026);
    for (const x of [rokWczesniej.ewidencja, rokWczesniej.kpir]) expect(x.braki).toEqual([['KOR/2', '2026-12-15', 'A']]);
  });

  it('brak przy zmianie formy w roku: każda księga ma braki tylko ze swoich miesięcy', () => {
    const w = ksiegi([korekta(BRAK)], 2027, [profil('ryczalt'), profil('skala', '2027-03-01')]);
    expect([w.ewidencja.braki, w.kpir.braki]).toEqual([[['KOR/2', '2027-02-10', 'B']], [['KOR/2', '2027-04-17', 'C']]]);
  });

  it('dokument, który nie zmienia przychodu: jest na liście pominiętych z powodem, bez wiersza i braku', () => {
    const poza: RozstrzygnietaKorekta = { stan: 'poza', powod: 'Błędny NIP nabywcy' };
    const w = ksiegi([korekta(poza), faktura('FV/2', '2027-04-17', 5_000_00, { korekta: poza })]);
    for (const x of [w.ewidencja, w.kpir]) {
      expect(x).toEqual({ wiersze: [], braki: [], pominiete: [['KOR/2', '2027-04-17', 'Błędny NIP nabywcy'], ['FV/2', '2027-04-17', 'Błędny NIP nabywcy']] });
    }
  });

  it('rozstrzygnięcie ma pierwszeństwo przed pytaniem o okres usługi: dokument poza przychodem nie zostawia braku', () => {
    const okres: FakturaEwidencji['okres'] = { stan: 'pytanie', powod: 'cykliczna', numer: 'FV/2', miesiace: ['2027-03', '2027-04'] };
    const w = ksiegi([faktura('FV/2', '2027-04-17', 5_000_00, { okres, korekta: { stan: 'poza', powod: 'Błędny NIP nabywcy' } })]);
    for (const x of [w.ewidencja, w.kpir]) expect(x).toEqual({ wiersze: [], braki: [], pominiete: [['FV/2', '2027-04-17', 'Błędny NIP nabywcy']] });
    const bez = ksiegi([faktura('FV/2', '2027-04-17', 5_000_00, { okres })]);
    for (const x of [bez.ewidencja, bez.kpir]) expect(x.braki).toHaveLength(2);
  });

  it('korekta z pytaniem o okres i z własnym brakiem: zostają oba zbiory miesięcy, każdy miesiąc raz', () => {
    const okres: FakturaEwidencji['okres'] = { stan: 'pytanie', powod: 'cykliczna', numer: 'FV/1', miesiace: ['2027-03', '2027-04'] };
    const w = ksiegi([korekta(BRAK, { okres })]);
    for (const x of [w.ewidencja, w.kpir]) {
      expect([x.wiersze, x.braki.map((b) => b[1].slice(0, 7)).sort()]).toEqual([[], ['2027-02', '2027-03', '2027-04']]);
      expect(x.braki.filter((b) => b[2].includes('za jaki okres'))).toHaveLength(2);
    }
  });

  it('niepewny import albo zaliczka bez powiązania ze sporem: żadnej kwoty, a każdy możliwy miesiąc ma brak raz', () => {
    const niepewne: Partial<FakturaEwidencji>[] = [...(['przed_odczytem', 'daty_sprzedazy', 'sumy'] as const).map((niepewnyImport) => ({ niepewnyImport })), { bezPowiazania: 'korekta' }];
    for (const z of niepewne) {
      const w = ksiegi([korekta(BRAK, z)]);
      for (const x of [w.ewidencja, w.kpir]) expect([x.wiersze, x.braki.map((b) => b[1].slice(0, 7)).sort()], JSON.stringify(z)).toEqual([[], ['2027-02', '2027-04']]);
    }
  });

  it('brak w miesiącu sprzed ustawień podatkowych stoi w obu księgach, żeby nie zniknął z żadnej', () => {
    const w = ksiegi([korekta(BRAK)], 2027, [profil('ryczalt', '2027-03-01')]);
    expect([w.ewidencja.braki.map((b) => b[1]), w.kpir.braki.map((b) => b[1])]).toEqual([['2027-02-10', '2027-04-17'], ['2027-02-10']]);
  });

  it('bez rozstrzygnięcia zostaje dzień z przyczyny i dat, także przy dwóch nowych przyczynach', () => {
    for (const [przyczynaKorekty, dzien] of [['blad_rachunkowy', '2027-01-15'], ['nowa_okolicznosc', '2027-04-17'], ['bledny_nip', '2027-04-17'], ['cofniecie_korekty', '2027-04-17'], [null, '2027-04-17']] as const) {
      const w = ksiegi([korekta(null, { przyczynaKorekty, dzienPierwotny: '2027-01-15' })]);
      expect([w.ewidencja.wiersze[0][1], w.kpir.wiersze[0][1]]).toEqual([dzien, dzien]);
    }
  });
});
