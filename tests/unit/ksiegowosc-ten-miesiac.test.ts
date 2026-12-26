import { describe, expect, it } from 'vitest';

import { zbudujEwidencje, type Ewidencja, type FakturaEwidencji, type WierszEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir } from '@/lib/ksiegowosc/kpir';
import { parametryRoku as parametryZPliku } from '@/lib/ksiegowosc/parametry';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { przyrostyZaplat, tenMiesiac, type Platnosc, type TenMiesiac, type WejscieMiesiaca } from '@/lib/ksiegowosc/ten-miesiac';
import { skrotPozycji } from '@/lib/ksiegowosc/ten-miesiac-dane';

import { zeStopaFunduszuPracy } from './helpers/fundusz-pracy';

// Stopa Funduszu Pracy z testu, nie z pliku parametrów (Z-023).
const parametryRoku = (rok: number) => zeStopaFunduszuPracy(parametryZPliku(rok));

/**
 * „Ten miesiąc” (plan księgowości JDG, K4): składki, zdrowotna i ryczałt
 * razem, na parametrach 2026 z K1 podanych wprost. Kwoty policzone ręcznie
 * w komentarzach.
 */

const PROFIL: WersjaProfilu = {
  id: 'p1',
  validFrom: '2026-01-01',
  forma: 'ryczalt',
  stawkaDomyslna: 1200,
  zusEtap: 'pelny',
  zusOd: null,
  chorobowe: true,
  nrsZus: null,
  najem: false,
};

function faktura(dzien: string, gr: number): FakturaEwidencji {
  return {
    id: `f-${dzien}-${gr}`,
    numer: `FV/${dzien}`,
    dataWystawienia: dzien,
    dataSprzedazy: dzien,
    rodzaj: 'zwykla',
    nettoGr: gr,
    waluta: 'PLN',
    numerKsef: null,
    fp: false,
    kontrahent: { kraj: null, identyfikator: null },
    rozliczoneZaliczkiGr: 0,
    pozycje: null,
  };
}

function wiersz(dzien: string, gr: number, stawkaPb = 1200): WierszEwidencji {
  return {
    lp: 0,
    dataWpisu: dzien,
    dataPrzychodu: dzien,
    dowod: `D/${dzien}/${gr}`,
    numerKsef: null,
    krajKontrahenta: null,
    idKontrahenta: null,
    kwotaGr: gr,
    stawkaPb,
    uwagi: null,
    zrodlo: { typ: 'wpis', id: `w-${dzien}-${gr}` },
  };
}

const ewidencjaZ = (wiersze: WierszEwidencji[]): Ewidencja => ({ rok: 2026, wiersze, braki: [], pominiete: [], ryczaltWRoku: true });

function wejscie(z: Partial<WejscieMiesiaca> & { faktury?: FakturaEwidencji[]; wersje?: WersjaProfilu[] } = {}): WejscieMiesiaca {
  const wersje = z.wersje ?? [PROFIL];
  const ewidencja =
    z.ewidencja ??
    zbudujEwidencje({ rok: 2026, faktury: z.faktury ?? [faktura('2026-01-31', 1_500_000), faktura('2026-02-28', 1_500_000)], wpisy: [], wersje, kursy: new Map() });
  return { miesiac: '2026-02', ewidencja, wersje, platnosci: [], parametry: parametryRoku, ...z };
}

const zaplata = (miesiac: string, rodzaj: Platnosc['rodzaj'], kwotaGr: number, zaplaconeO: string, spoleczneBezFpGr = 0, wersja = 1): Platnosc => ({
  miesiac,
  rodzaj,
  wersja,
  kwotaGr,
  spoleczneBezFpGr,
  zaplaconeO,
});

/** [rodzaj, kwota albo „brak”] każdej pozycji. */
function kwoty(w: TenMiesiac): [string, number | string][] {
  if (!w.ok) throw new Error(w.braki.join(' '));
  return w.wynik.pozycje.map((p) => [p.rodzaj, p.ok ? p.kwotaGr : 'brak']);
}

function brakPozycji(w: TenMiesiac, rodzaj: string): string {
  if (!w.ok) throw new Error(w.braki.join(' '));
  const p = w.wynik.pozycje.find((x) => x.rodzaj === rodzaj);
  if (!p || p.ok) throw new Error(`${rodzaj}: brak oczekiwany`);
  return p.brak;
}

describe('ten miesiąc przy ryczałcie', () => {
  it('luty: odliczenia ze składek za styczeń zapłaconych w lutym, kwoty i terminy do przelewów', () => {
    const w = tenMiesiac(
      wejscie({
        platnosci: [zaplata('2026-01', 'zus_spoleczne', 192_676, '2026-02-16', 178_829), zaplata('2026-01', 'zdrowotna', 49_835, '2026-02-16')],
      }),
    );
    if (!w.ok) throw new Error(w.braki.join(' '));
    // 15 000,00 - 1 788,29 - 249,18 = 12 962,53 → 12 963 zł × 12 % = 1 555,56 → 1 556 zł.
    expect(w.wynik.ryczalt?.odliczenia).toMatchObject({ spoleczneZaplaconeGr: 178_829, zdrowotna50ProcGr: 24_918, odliczonoGr: 203_747 });
    expect(w.wynik.pozycje.map((p) => [p.rodzaj, p.ok ? p.kwotaGr : null, p.termin?.faktyczny])).toEqual([
      ['ryczalt', 155_600, '2026-03-20'],
      ['zus_spoleczne', 192_676, '2026-03-20'],
      ['zdrowotna', 49_835, '2026-03-20'],
    ]);
    expect(w.wynik.przychodGr).toBe(1_500_000);
    // Próg zdrowotnej: 30 000,00 - 1 788,29 zapłaconych społecznych = 28 211,71 zł.
    expect(w.wynik.zdrowotna).toEqual({ przychodNarastajacoGr: 2_821_171, prog: 'do 60 tys.', skladkaGr: 49_835 });
  });

  it('D36: zaliczka bez faktury rozliczającej nie wchodzi do podatku, a wynik miesiąca o niej mówi', () => {
    const zal = { ...faktura('2026-02-10', 400_000), id: 'zal', numer: 'ZAL/7', rodzaj: 'zaliczka' as const };
    const w = tenMiesiac(wejscie({ faktury: [faktura('2026-02-28', 1_500_000), zal] }));
    if (!w.ok) throw new Error(w.braki.join(' '));
    expect([w.wynik.przychodGr, w.wynik.czekajaceZaliczki]).toEqual([1_500_000, expect.stringContaining('ZAL/7')]);
    const bez = tenMiesiac(wejscie());
    expect(bez.ok && bez.wynik.czekajaceZaliczki).toBeUndefined();
  });

  it('nadwyżka odliczeń ze stycznia przechodzi na luty', () => {
    const w = tenMiesiac(
      wejscie({
        faktury: [faktura('2026-01-31', 100_000), faktura('2026-02-28', 1_500_000)],
        platnosci: [zaplata('2025-12', 'zus_spoleczne', 192_676, '2026-01-15', 178_829)],
      }),
    );
    if (!w.ok) throw new Error(w.braki.join(' '));
    expect(w.wynik.ryczalt?.odliczenia).toMatchObject({ nadwyzkaZPoprzednichGr: 78_829, odliczonoGr: 78_829, nadwyzkaNaKolejneGr: 0 });
  });

  it('kolejna zapłacona wersja liczy się tylko dopłatą w miesiącu jej zapłaty', () => {
    const przyrosty = przyrostyZaplat([
      zaplata('2026-01', 'zdrowotna', 49_835, '2026-02-10', 0, 1),
      zaplata('2026-01', 'zdrowotna', 83_058, '2026-03-05', 0, 2),
    ]);
    expect(przyrosty.map((z) => [z.miesiacZaplaty, z.kwotaGr])).toEqual([['2026-02', 49_835], ['2026-03', 33_223]]);
  });

  it('próg zdrowotnej: wyższa składka od miesiąca przekroczenia 60 tys. zł', () => {
    const w = tenMiesiac(wejscie({ faktury: [faktura('2026-01-31', 4_000_000), faktura('2026-02-28', 3_000_000)] }));
    expect(w.ok && [w.wynik.zdrowotna?.prog, w.wynik.zdrowotna?.skladkaGr]).toEqual(['do 300 tys.', 83_058]);
  });

  it('braki całego miesiąca bez ustawień; skala bez KPiR (K7): brak zaliczki i zdrowotnej, składki się liczą', () => {
    expect(tenMiesiac(wejscie({ wersje: [{ ...PROFIL, validFrom: '2026-03-01' }] }))).toMatchObject({
      ok: false,
      braki: [expect.stringContaining('Na luty 2026 nie ma ustawień podatkowych')],
    });
    const skala = tenMiesiac(wejscie({ wersje: [{ ...PROFIL, forma: 'skala', stawkaDomyslna: null }] }));
    expect(kwoty(skala)).toEqual([['pit', 'brak'], ['zus_spoleczne', 192_676], ['zdrowotna', 'brak']]);
    expect(brakPozycji(skala, 'pit')).toContain('Nie udało się odczytać KPiR');
  });

  it('braki ewidencji wcześniej w roku zatrzymują ryczałt i zdrowotną, a składki społeczne się liczą', () => {
    const zBrakiem = zbudujEwidencje({ rok: 2026, faktury: [faktura('2026-01-10', 100)], wpisy: [], wersje: [{ ...PROFIL, validFrom: '2026-01-15' }], kursy: new Map() });
    const w = tenMiesiac(wejscie({ ewidencja: zBrakiem }));
    expect(kwoty(w)).toEqual([['ryczalt', 'brak'], ['zus_spoleczne', 192_676], ['zdrowotna', 'brak']]);
    expect(brakPozycji(w, 'ryczalt')).toContain('braki w miesiącach: styczeń 2026');
  });

  // Z-148: miesiąc idzie obok tekstu, a teksty (te same na „Ten miesiąc” i w telefonie) są jak przed zmianą.
  describe('miesiąc pierwszego braku w księdze obok niezmienionego tekstu', () => {
    const bezKursu = (dzien: string) => ({ ...faktura(dzien, 100_000), waluta: 'EUR' });
    // Maj stoi w danych przed marcem.
    const faktury = [bezKursu('2026-05-10'), bezKursu('2026-03-10'), bezKursu('2026-03-20')];
    const braki = (w: TenMiesiac) => {
      if (!w.ok) throw new Error(w.braki.join(' '));
      return w.wynik.pozycje.flatMap((p) => (p.ok ? [] : [{ rodzaj: p.rodzaj, brak: p.brak, miesiacBraku: p.miesiacBraku }]));
    };

    it('ryczałt: ewidencja', () => {
      const brak = 'Ewidencja przychodów ma braki w miesiącach: marzec 2026, maj 2026. Dopóki są, ryczałtu i progu zdrowotnej nie liczymy; lista jest w zakładce „Ewidencja”.';
      expect(braki(tenMiesiac(wejscie({ miesiac: '2026-11', faktury })))).toEqual([
        { rodzaj: 'ryczalt', brak, miesiacBraku: '2026-03' },
        { rodzaj: 'zdrowotna', brak, miesiacBraku: '2026-03' },
      ]);
    });

    it('skala: KPiR, a w styczniu KPiR poprzedniego roku', () => {
      const wersje = [{ ...PROFIL, forma: 'skala' as const, stawkaDomyslna: null }];
      const kpir = zbudujKpir({ rok: 2026, faktury, koszty: [], wpisy: [], wersje, kursy: new Map() });
      const brak = 'KPiR ma braki w miesiącach: marzec 2026, maj 2026. Dopóki są, tej kwoty nie liczymy; lista jest w zakładce „Ewidencja”.';
      expect(braki(tenMiesiac(wejscie({ miesiac: '2026-11', wersje, kpir: { rok: kpir, poprzedni: null } })))).toEqual([
        { rodzaj: 'pit', brak, miesiacBraku: '2026-03' },
        { rodzaj: 'zdrowotna', brak, miesiacBraku: '2026-03' },
      ]);
      const pusty = zbudujKpir({ rok: 2027, faktury: [], koszty: [], wpisy: [], wersje, kursy: new Map() });
      const styczen = braki(tenMiesiac(wejscie({ miesiac: '2027-01', wersje, kpir: { rok: pusty, poprzedni: kpir } })));
      expect(styczen.find((b) => b.rodzaj === 'zdrowotna')).toEqual({ rodzaj: 'zdrowotna', brak, miesiacBraku: '2026-03' });
    });

    it('inny powód nie ma miesiąca', () => {
      const w = tenMiesiac(wejscie({ wersje: [PROFIL, { ...PROFIL, id: 'p2', validFrom: '2026-02-10', chorobowe: false }] }));
      expect(w.ok && w.wynik.pozycje.filter((p) => !p.ok && 'miesiacBraku' in p)).toEqual([]);
    });
  });

  it('zmiana ustawień ZUS w trakcie miesiąca to brak samych składek społecznych', () => {
    const w = tenMiesiac(wejscie({ wersje: [PROFIL, { ...PROFIL, id: 'p2', validFrom: '2026-02-10', chorobowe: false }] }));
    // Bez zapłat nie ma odliczeń: 15 000 zł × 12 % = 1 800 zł.
    expect(kwoty(w)).toEqual([['ryczalt', 180_000], ['zus_spoleczne', 'brak'], ['zdrowotna', 49_835]]);
    expect(brakPozycji(w, 'zus_spoleczne')).toContain('w trakcie miesiąca');
  });

  it('po końcu ulgi bez nowego etapu w ustawieniach: brak składek z datą końca ulgi', () => {
    const w = tenMiesiac(wejscie({ miesiac: '2026-08', wersje: [{ ...PROFIL, zusEtap: 'ulga_na_start', zusOd: '2026-01-01' }] }));
    expect(brakPozycji(w, 'zus_spoleczne')).toContain('trwał do 30.06.2026');
  });

  it('wejścia do skrótu zmieniają się, gdy zmienia się przychód miesiąca, a nie przy zmianie bez wpływu na kwotę', () => {
    const a = tenMiesiac(wejscie());
    const b = tenMiesiac(wejscie({ faktury: [faktura('2026-01-31', 1_500_000), faktura('2026-02-28', 1_600_000)] }));
    if (!a.ok || !b.ok) throw new Error('brak');
    const [ra, za] = [a.wynik.pozycje[0], a.wynik.pozycje[1]];
    const [rb, zb] = [b.wynik.pozycje[0], b.wynik.pozycje[1]];
    if (!ra.ok || !rb.ok || !za.ok || !zb.ok) throw new Error('brak');
    expect(JSON.stringify(ra.wejscia)).not.toBe(JSON.stringify(rb.wejscia));
    expect(JSON.stringify(za.wejscia)).toBe(JSON.stringify(zb.wejscia));
  });
});

describe('pierwszy miesiąc firmy, która zaczęła w trakcie miesiąca', () => {
  const START = { ...PROFIL, validFrom: '2026-03-15' };
  const faktury = [faktura('2026-03-20', 1_000_000)];

  it('ulga na start od 15.03: marzec liczy ryczałt i zdrowotną, składki społeczne to zero', () => {
    const w = tenMiesiac(wejscie({ miesiac: '2026-03', faktury, wersje: [{ ...START, zusEtap: 'ulga_na_start', zusOd: '2026-03-15' }] }));
    // 10 000 zł × 12 % = 1 200 zł; zdrowotna „do 60 tys.” w pełnej kwocie (bez proporcji za niepełny miesiąc).
    expect(kwoty(w)).toEqual([['ryczalt', 120_000], ['zus_spoleczne', 0], ['zdrowotna', 49_835]]);
  });

  it('pełny ZUS od 15.03: składki za niepełny miesiąc to brak, ryczałt i zdrowotna się liczą', () => {
    const w = tenMiesiac(wejscie({ miesiac: '2026-03', faktury, wersje: [START] }));
    expect(kwoty(w)).toEqual([['ryczalt', 120_000], ['zus_spoleczne', 'brak'], ['zdrowotna', 49_835]]);
    expect(brakPozycji(w, 'zus_spoleczne')).toContain('15.03.2026');
  });
});

describe('brak jednej pozycji nie zabiera pozostałych', () => {
  // Z-155, zmiana zachowania (R-0047-v2): ulga od 15.03 trwa do 30.09, wcześniej wrzesień był „brakiem” z proporcją do dni.
  it('ulga od 15.03 kończy się 30.09: wrzesień ma 0 zł, październik to brak składek społecznych, ryczałt i zdrowotna się liczą', () => {
    const zaMiesiac = (miesiac: string) =>
      tenMiesiac(
        wejscie({
          miesiac,
          faktury: [faktura(`${miesiac}-10`, 1_000_000)],
          wersje: [{ ...PROFIL, validFrom: '2026-03-15', zusEtap: 'ulga_na_start', zusOd: '2026-03-15' }],
        }),
      );
    expect(kwoty(zaMiesiac('2026-09'))).toEqual([['ryczalt', 120_000], ['zus_spoleczne', 0], ['zdrowotna', 49_835]]);
    const w = zaMiesiac('2026-10');
    expect(kwoty(w)).toEqual([['ryczalt', 120_000], ['zus_spoleczne', 'brak'], ['zdrowotna', 49_835]]);
    expect(brakPozycji(w, 'zus_spoleczne')).toContain('trwał do 30.09.2026');
  });

  // Z-021: zmiana świadoma. Styczeń ryczałtu bierze kwoty nowego roku, więc brak roku składkowego dotyczy skali i liniowego.
  it.each(['skala', 'liniowy'] as const)('styczeń 2026: bez parametrów roku składkowego 2025/2026 brak samej zdrowotnej, z nazwą roku (%s)', (forma) => {
    const w = tenMiesiac(wejscie({ miesiac: '2026-01', wersje: [{ ...PROFIL, forma, stawkaDomyslna: null }] }));
    // Bez KPiR w wejściu zaliczki też nie ma (osobny powód); składki społeczne liczą się dalej.
    expect(kwoty(w)).toEqual([['pit', 'brak'], ['zus_spoleczne', 192_676], ['zdrowotna', 'brak']]);
    expect(brakPozycji(w, 'zdrowotna')).toContain('od lutego 2025 r. do stycznia 2026 r.');
  });

  it('styczeń 2026 przy ryczałcie: zdrowotna z kwot 2026 r. (Z-021)', () => {
    const w = tenMiesiac(wejscie({ miesiac: '2026-01' }));
    expect(kwoty(w)).toEqual([['ryczalt', 180_000], ['zus_spoleczne', 192_676], ['zdrowotna', 49_835]]);
  });
});

describe('korekta większa niż przychód ze stawką w miesiącu', () => {
  it('ujemny przychód 12 % w lipcu przechodzi na sierpień tej stawki, a lipiec ma ryczałt zero', () => {
    const ewidencja = ewidencjaZ([wiersz('2026-06-10', 1_000_000), wiersz('2026-07-10', -50_000), wiersz('2026-08-10', 1_000_000)]);
    const lipiec = tenMiesiac(wejscie({ miesiac: '2026-07', ewidencja }));
    expect(kwoty(lipiec)[0]).toEqual(['ryczalt', 0]);
    const sierpien = tenMiesiac(wejscie({ miesiac: '2026-08', ewidencja }));
    if (!sierpien.ok) throw new Error(sierpien.braki.join(' '));
    // 10 000 - 500 = 9 500 zł × 12 % = 1 140 zł.
    expect([...(sierpien.wynik.ryczalt?.przychodWgStawekGr ?? [])]).toEqual([[1200, 950_000]]);
    expect(kwoty(sierpien)[0]).toEqual(['ryczalt', 114_000]);
  });
});

describe('VAT w „Ten miesiąc” (K7.1)', () => {
  const WYNIK_VAT = {
    naleznyGr: 690_000,
    nadwyzkaPoprzedniaGr: 120_000,
    naliczonyGr: 315_500,
    doZaplatyGr: 374_500,
    nadwyzkaNaNastepnyGr: 0,
    liczbaSprzedazy: 3,
    liczbaZakupow: 2,
  };

  it('czynny VAT: pozycja z P_51 i terminem 25. następnego miesiąca, po podatku i składkach; źródło nadwyżki poza skrótem', () => {
    const w = tenMiesiac(wejscie({ vat: { ok: true, wynik: WYNIK_VAT, nadwyzka: { zl: 1200, zrodlo: 'zatwierdzone' } } }));
    expect(kwoty(w)).toEqual([
      ['ryczalt', expect.any(Number)],
      ['zus_spoleczne', expect.any(Number)],
      ['zdrowotna', expect.any(Number)],
      ['vat', 374_500],
    ]);
    if (!w.ok) throw new Error(w.braki.join(' '));
    const vat = w.wynik.pozycje.find((p) => p.rodzaj === 'vat');
    expect(vat).toMatchObject({
      ok: true,
      termin: { faktyczny: '2026-03-25' },
      wejscia: { naleznyGr: 690_000, nadwyzkaPoprzedniaGr: 120_000, naliczonyGr: 315_500, nadwyzkaNaNastepnyGr: 0 },
      szczegoly: { zrodloNadwyzki: 'zatwierdzone' },
    });
    expect(JSON.stringify(vat && vat.ok ? vat.wejscia : null)).not.toContain('zatwierdzone');
    // Liczby dokumentów nie są kwotami: dokument bez wpływu na VAT nie tworzy nowej wersji (D6).
    expect(vat && vat.ok ? vat.wejscia : null).not.toHaveProperty('liczbaSprzedazy');
    expect(vat && vat.ok ? vat.szczegoly : null).toMatchObject({ liczbaSprzedazy: 3, liczbaZakupow: 2 });
    expect(w.wynik.vat).toEqual({ wynik: WYNIK_VAT, nadwyzka: { zl: 1200, zrodlo: 'zatwierdzone' }, nadwyzkaNieznana: false });
  });

  it('nieznana nadwyżka: brak pozycji VAT z treścią; bez VAT (zwolnienie albo obszar): bez pozycji; przy skali VAT też jest', () => {
    const brak = tenMiesiac(wejscie({ vat: { ok: false, brak: 'Do wyliczenia VAT potrzebna jest nadwyżka.', nadwyzkaNieznana: true } }));
    expect(kwoty(brak).at(-1)).toEqual(['vat', 'brak']);
    if (!brak.ok) throw new Error(brak.braki.join(' '));
    expect(brak.wynik.vat).toEqual({ wynik: null, nadwyzka: null, nadwyzkaNieznana: true });
    expect(kwoty(tenMiesiac(wejscie({ vat: null }))).map(([r]) => r)).toEqual(['ryczalt', 'zus_spoleczne', 'zdrowotna']);
    expect(kwoty(tenMiesiac(wejscie())).map(([r]) => r)).toEqual(['ryczalt', 'zus_spoleczne', 'zdrowotna']);
    const skala = tenMiesiac(
      wejscie({ wersje: [{ ...PROFIL, forma: 'skala', stawkaDomyslna: null }], vat: { ok: true, wynik: WYNIK_VAT, nadwyzka: { zl: 1200, zrodlo: 'mf' } } }),
    );
    expect(kwoty(skala).map(([r]) => r)).toEqual(['pit', 'zus_spoleczne', 'zdrowotna', 'vat']);
  });
});

describe('zapłata spoza wyliczenia w przyrostach (K7.2, D15)', () => {
  it('ręczna wersja przed wyliczoną: wyliczenie tego samego okresu dolicza tylko różnicę', () => {
    const p = przyrostyZaplat([zaplata('2026-01', 'zdrowotna', 40_000, '2026-02-10', 0, 1), zaplata('2026-01', 'zdrowotna', 49_835, '2026-03-05', 0, 2)]);
    expect(p.map((x) => [x.miesiacZaplaty, x.kwotaGr])).toEqual([
      ['2026-02', 40_000],
      ['2026-03', 9_835],
    ]);
  });
});


describe('FZ-027: zmiana podziału zapłaconych składek między FP i część bez FP', () => {
  // Składki za styczeń zapłacone 10.02 z podziałem z wyliczenia, a 16.02 ta sama kwota zapisana cała bez FP (pomyłka):
  // przyrosty odliczyłyby też 138,47 zł FP, który jest kosztem, nie odliczeniem.
  const zmiana = [
    zaplata('2026-01', 'zus_spoleczne', 192_676, '2026-02-10', 178_829, 1),
    zaplata('2026-01', 'zus_spoleczne', 192_676, '2026-02-16', 192_676, 2),
  ];

  it('ryczałt i składka zdrowotna od miesiąca tej zapłaty to brak z okresem, dniem i wyjściem; składki społeczne zostają', () => {
    for (const miesiac of ['2026-02', '2026-03']) {
      const w = tenMiesiac(wejscie({ miesiac, platnosci: zmiana }));
      for (const rodzaj of ['ryczalt', 'zdrowotna']) {
        const brak = brakPozycji(w, rodzaj);
        expect(brak).toContain('Składki ZUS za styczeń 2026');
        expect(brak).toContain('16.02.2026');
        expect(brak).toContain('„Cofnij”');
      }
      expect(kwoty(w).find(([r]) => r === 'zus_spoleczne')?.[1]).toEqual(expect.any(Number));
    }
  });

  it('brak już od miesiąca pierwszej zapłaty okresu, gdy wersja ze zmianą podziału jest zapłacona później', () => {
    // Cała kwota bez FP w lutym (pomyłka), wersja z wyliczenia w marcu: luty liczyłby FP w odliczeniu.
    const pozniej = [
      zaplata('2026-01', 'zus_spoleczne', 192_676, '2026-02-10', 192_676, 1),
      zaplata('2026-01', 'zus_spoleczne', 192_676, '2026-03-05', 178_829, 2),
    ];
    expect(brakPozycji(tenMiesiac(wejscie({ miesiac: '2026-02', platnosci: pozniej })), 'ryczalt')).toContain('wersja 2 zapłacona 05.03.2026');
    expect(kwoty(tenMiesiac(wejscie({ miesiac: '2026-01', platnosci: pozniej }))).find(([r]) => r === 'ryczalt')?.[1]).toEqual(expect.any(Number));
  });

  it('miesiąc przed tą zapłatą liczy ryczałt bez zmian', () => {
    const w = tenMiesiac(wejscie({ miesiac: '2026-01', platnosci: zmiana }));
    expect(kwoty(w).find(([r]) => r === 'ryczalt')?.[1]).toEqual(expect.any(Number));
  });

  it('dopłata, w której FP i część bez FP nie maleją, nie jest zmianą podziału', () => {
    const w = tenMiesiac(
      wejscie({ platnosci: [zaplata('2026-01', 'zus_spoleczne', 150_000, '2026-02-10', 140_000, 1), zaplata('2026-01', 'zus_spoleczne', 192_676, '2026-02-16', 178_829, 2)] }),
    );
    expect(kwoty(w).filter(([, k]) => k === 'brak')).toEqual([]);
    if (!w.ok) return;
    expect(w.wynik.ryczalt?.odliczenia.spoleczneZaplaconeGr).toBe(178_829);
  });
});

describe('Z-155: koniec ulgi na start zaczętej w trakcie miesiąca (R-0047-v2)', () => {
  const ULGA: WersjaProfilu = { ...PROFIL, validFrom: '2026-05-05', zusEtap: 'ulga_na_start', zusOd: '2026-05-05', chorobowe: false, inneOsoby: 'nie', wylaczenieUlg: 'nie' };
  const spoleczne = (miesiac: string, wersje: WersjaProfilu[]) => {
    const rok = Number(miesiac.slice(0, 4));
    const w = tenMiesiac({ miesiac, wersje, platnosci: [], parametry: parametryRoku, ewidencja: { ...ewidencjaZ([]), rok } });
    if (!w.ok) throw new Error(w.braki.join());
    const p = w.wynik.pozycje.find((x) => x.rodzaj === 'zus_spoleczne')!;
    return { wynik: p.ok ? p.kwotaGr : p.brak, nalezne: w.brakSpolecznych, skrot: p.ok ? skrotPozycji(miesiac, p).slice(0, 12) : null };
  };

  it('ulga od 5.05.2026, składki preferencyjne od 1.12.2026: listopad 0 zł, grudzień 420,86 zł, z chorobowym 456,18 zł', () => {
    const potem = (chorobowe: boolean): WersjaProfilu => ({ ...ULGA, id: 'p2', validFrom: '2026-12-01', zusEtap: 'preferencyjny', zusOd: '2026-12-01', chorobowe });
    expect(spoleczne('2026-11', [ULGA, potem(false)])).toMatchObject({ wynik: 0, nalezne: false });
    expect([false, true].map((ch) => spoleczne('2026-12', [ULGA, potem(ch)]).wynik)).toEqual([42_086, 45_618]);
  });

  it('ulga od 5.07.2026, składki preferencyjne od 1.02.2027: styczeń 0 zł, luty 433,47 zł', () => {
    const ulga = { ...ULGA, validFrom: '2026-07-05', zusOd: '2026-07-05' };
    const potem: WersjaProfilu = { ...ulga, id: 'p2', validFrom: '2027-02-01', zusEtap: 'preferencyjny', zusOd: '2027-02-01' };
    expect(['2027-01', '2027-02'].map((m) => spoleczne(m, [ulga, potem]).wynik)).toEqual([0, 43_347]);
  });

  it('bez zmiany ustawień grudzień to „brak” z ostatnim dniem ulgi i pierwszym dniem składek', () => {
    const w = spoleczne('2026-12', [ULGA]);
    expect(w.nalezne).toBe(true);
    expect(w.wynik).toBe(
      'Etap „Ulga na start” trwał do 30.11.2026, a rozliczany miesiąc to grudzień 2026, więc składek za ten miesiąc nie liczymy. ' +
        'Pierwszy dzień składek społecznych po uldze to 01.12.2026. Etap ZUS i jego datę zmienia się w Księgowości, w zakładce „Ustawienia podatkowe”.',
    );
  });

  // Kwoty i skróty z kodu sprzed Z-155 (skrót: pierwsze 12 znaków): zmiana skrótu to nowa wersja rozliczenia u klienta.
  it.each<[string, Partial<WersjaProfilu>, string[], [number, string][]]>([
    ['ulga od 1.05.2026', { zusOd: '2026-05-01' }, ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10'], [[0, 'c9acea963747'], [0, 'e74f81b61f04'], [0, 'b4f0f2ad44f6'], [0, '52b9d2245483'], [0, '478fb32957ea'], [0, '99f04c8fc204']]],
    ['składki preferencyjne', { zusEtap: 'preferencyjny', zusOd: '2026-05-01' }, ['2026-05', '2026-10'], [[42_086, '4f4f0063e27d'], [42_086, 'ffcae2750880']]],
    ['pełne składki', { zusEtap: 'pelny', zusOd: null, chorobowe: true }, ['2026-05', '2026-10'], [[192_676, 'e42bb874785a'], [192_676, '2ee9557635c4']]],
    ['etat obok', { zusEtap: 'etat_obok', zusOd: null }, ['2026-05', '2026-10'], [[0, '3dfc65646058'], [0, '656625400b79']]],
  ])('bez zmian kwoty i skrótu: %s', (_n, z, miesiace, oczekiwane) => {
    const wersja = { ...ULGA, validFrom: '2026-05-01', ...z };
    expect(miesiace.map((m) => { const w = spoleczne(m, [wersja]); return [w.wynik, w.skrot]; })).toEqual(oczekiwane);
  });
});
