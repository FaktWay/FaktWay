import { beforeEach, describe, expect, it, vi } from 'vitest';

const wlaczone = vi.hoisted(() => ({ wartosc: true as boolean | Error }));
vi.mock('@/lib/kadry/wylacznik', () => ({
  czyKadryWlaczone: async () => {
    if (wlaczone.wartosc instanceof Error) throw wlaczone.wartosc;
    return wlaczone.wartosc;
  },
}));

import { PARAMETRY_PLAC } from '@/lib/kadry/place/parametry';
import { policzPozycje } from '@/lib/kadry/place/silnik';
import { policzListeZPpk, policzPpk } from '@/lib/kadry/ppk/silnik';
import { terminPrzelewuPpk } from '@/lib/kadry/ppk/terminy';
import { policzListeZPpkZaWylacznikiem } from '@/lib/kadry/ppk/za-wylacznikiem';
import { REJESTR_PLAC_PODPISANY, wejsciePlacy } from './pomocnicze-place';
import { deklaracja, REJESTR_PPK_PODPISANY } from './pomocnicze-ppk';

/**
 * K12 (PPK), złote przypadki z planu: PPK1 zapis automatyczny i wpłata
 * podstawowa, PPK2 rezygnacja, PPK3 wpłata dodatkowa pracodawcy, PPK4 niska
 * płaca (obniżona wpłata), PPK5 limit podstawy w roku. Kwoty liczone ręcznie
 * z procentów w groszach; przepisy z pamięci, do potwierdzenia przez księgową
 * kadrową (opis PR). Czerwień przed K12: `lib/kadry/ppk` nie istnieje.
 */
beforeEach(() => {
  wlaczone.wartosc = true;
});

const wynik = (w: Parameters<typeof wejsciePlacy>[0], d: ReturnType<typeof deklaracja>) =>
  policzListeZPpk(wejsciePlacy(w), d, REJESTR_PLAC_PODPISANY, REJESTR_PPK_PODPISANY);

describe('PPK1: zapis, wpłata podstawowa', () => {
  it('pracodawca i pracownik od podstawy, przychód z wpłaty pracodawcy podnosi zaliczkę', () => {
    const r = wynik({}, deklaracja());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const bez = policzPozycje(wejsciePlacy(), REJESTR_PLAC_PODPISANY);
    if (!bez.ok) throw new Error('bazowa lista powinna się policzyć');
    expect(r.ppk.aktywne).toBe(true);
    expect(r.ppk.podstawaGr).toBe(800_000);
    expect(r.ppk.pracodawcaPodstawowaGr).toBe(12_000);
    expect(r.ppk.pracownikPodstawowaGr).toBe(16_000);
    expect(r.ppk.pracodawcaDodatkowaGr).toBe(0);
    expect(r.ppk.pracownikDodatkowaGr).toBe(0);
    expect(r.ppk.doPrzelewuGr).toBe(28_000);
    expect(r.ppk.przychodZWplatyPracodawcyGr).toBe(12_000);
    expect(bez.pozycja.zaliczkaGr).toBe(49_800);
    expect(r.pozycja.zaliczkaGr).toBe(51_300);
    expect(r.pozycja.zdrowotnaGr).toBe(bez.pozycja.zdrowotnaGr);
    expect(r.pozycja.emerytalnaPracownikGr).toBe(bez.pozycja.emerytalnaPracownikGr);
    expect(r.doWyplatyPoPpkGr).toBe(r.pozycja.doWyplatyGr - 16_000);
    expect(r.kosztPracodawcyZPpkGr).toBe(r.pozycja.kosztPracodawcyGr + 12_000);
  });

  it('wpłaty przed datą przystąpienia i status „nie objęty” nie dają kwot', () => {
    for (const d of [deklaracja({ wplatyOd: '2026-07-11' }), deklaracja({ status: 'nie_objety', wplatyOd: null })]) {
      const r = wynik({}, d);
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.ppk.aktywne).toBe(false);
      expect(r.ppk.doPrzelewuGr).toBe(0);
      expect(r.doWyplatyPoPpkGr).toBe(r.pozycja.doWyplatyGr);
      const bez = policzPozycje(wejsciePlacy(), REJESTR_PLAC_PODPISANY);
      if (bez.ok) expect(r.pozycja.zaliczkaGr).toBe(bez.pozycja.zaliczkaGr);
    }
  });
});

describe('PPK2: rezygnacja', () => {
  it('rezygnacja złożona przed wypłatą wyłącza wpłaty, złożona po wypłacie nie', () => {
    const przed = policzPpk({ podstawaGr: 800_000, bruttoGr: 800_000, dataWyplaty: '2026-07-10', deklaracja: deklaracja({ status: 'zrezygnowal', dataRezygnacji: '2026-05-20' }) }, REJESTR_PPK_PODPISANY);
    expect(przed.ok && przed.ppk.aktywne).toBe(false);
    const po = policzPpk({ podstawaGr: 800_000, bruttoGr: 800_000, dataWyplaty: '2026-07-10', deklaracja: deklaracja({ status: 'zrezygnowal', dataRezygnacji: '2026-07-20' }) }, REJESTR_PPK_PODPISANY);
    expect(po.ok && po.ppk.doPrzelewuGr).toBe(28_000);
  });

  it('rezygnacja bez daty to odmowa', () => {
    const r = policzPpk({ podstawaGr: 800_000, bruttoGr: 800_000, dataWyplaty: '2026-07-10', deklaracja: deklaracja({ status: 'zrezygnowal', dataRezygnacji: null }) }, REJESTR_PPK_PODPISANY);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.odmowa.powod).toBe('brak_daty_rezygnacji');
  });
});

describe('PPK3: wpłaty dodatkowe', () => {
  it('dodatkowa pracodawcy i pracownika dochodzi do podstawowej', () => {
    const r = wynik({}, deklaracja({ dodatkowaPracodawcyPb: 100, dodatkowaPracownikaPb: 50 }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ppk.pracodawcaDodatkowaGr).toBe(8_000);
    expect(r.ppk.pracownikDodatkowaGr).toBe(4_000);
    expect(r.ppk.razemPracodawcyGr).toBe(20_000);
    expect(r.ppk.razemPracownikaGr).toBe(20_000);
    expect(r.ppk.przychodZWplatyPracodawcyGr).toBe(20_000);
  });

  it('stopa ponad dozwolony zakres to odmowa', () => {
    for (const d of [deklaracja({ dodatkowaPracodawcyPb: 300 }), deklaracja({ dodatkowaPracownikaPb: 250 }), deklaracja({ dodatkowaPracodawcyPb: -1 }), deklaracja({ dodatkowaPracownikaPb: 0.5 })]) {
      const r = wynik({}, d);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.odmowa.powod).toBe('stawka_poza_zakresem');
    }
  });
});

describe('PPK4: niska płaca, obniżona wpłata pracownika', () => {
  it('obniżona wpłata przy płacy w granicach progu z rejestru', () => {
    const r = wynik({ wynagrodzenieGr: 560_000 }, deklaracja({ obnizonaPracownikaPb: 100 }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ppk.pracownikPodstawowaGr).toBe(5_600);
    expect(r.ppk.pracodawcaPodstawowaGr).toBe(8_400);
  });

  it('płaca ponad progiem z obniżoną wpłatą to odmowa; stopa poniżej dolnej granicy też', () => {
    const wysoka = wynik({ wynagrodzenieGr: 700_000 }, deklaracja({ obnizonaPracownikaPb: 100 }));
    expect(wysoka.ok).toBe(false);
    if (!wysoka.ok) expect(wysoka.odmowa.powod).toBe('obnizona_ponad_prog');
    const zaNiska = wynik({ wynagrodzenieGr: 560_000 }, deklaracja({ obnizonaPracownikaPb: 10 }));
    expect(zaNiska.ok).toBe(false);
    if (!zaNiska.ok) expect(zaNiska.odmowa.powod).toBe('stawka_poza_zakresem');
    const wyzszaNizPodstawowa = wynik({ wynagrodzenieGr: 560_000 }, deklaracja({ obnizonaPracownikaPb: 250 }));
    expect(wyzszaNizPodstawowa.ok).toBe(false);
  });
});

describe('PPK5: limit podstawy w roku', () => {
  it('wpłaty liczą się tylko od części podstawy mieszczącej się w limicie', () => {
    const limit = PARAMETRY_PLAC[2026].skladki.liczby.limitPodstawyRocznej.wartosc as number;
    const r = wynik({ dotychczas: { podstawaLimituSpolecznychGr: limit - 100_000, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 } }, deklaracja());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ppk.podstawaGr).toBe(100_000);
    expect(r.ppk.pracodawcaPodstawowaGr).toBe(1_500);
    expect(r.ppk.pracownikPodstawowaGr).toBe(2_000);
  });

  it('po przekroczeniu limitu wpłat nie ma', () => {
    const limit = PARAMETRY_PLAC[2026].skladki.liczby.limitPodstawyRocznej.wartosc as number;
    const r = wynik({ dotychczas: { podstawaLimituSpolecznychGr: limit, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 } }, deklaracja());
    expect(r.ok && r.ppk.doPrzelewuGr).toBe(0);
  });
});

describe('fail-closed (I-9)', () => {
  const ZAKAZANE = /zapłać|zaplac|zalecamy|radzimy|opłaca się|oplaca sie|—|–/i;
  const przypadki: Array<[string, () => ReturnType<typeof wynik>]> = [
    ['brak_deklaracji', () => wynik({}, deklaracja({ status: null }))],
    ['brak_daty_przystapienia', () => wynik({}, deklaracja({ wplatyOd: null }))],
    ['ppk_z_potraceniami', () => wynik({ potracenia: [{ rodzaj: 'alimenty', kwotaGr: 10_000 }] }, deklaracja())],
    ['ppk_z_ulga_dla_mlodych', () => wynik({ ulgaDlaMlodych: true }, deklaracja())],
    ['niesprawdzone', () => policzListeZPpk(wejsciePlacy(), deklaracja(), REJESTR_PLAC_PODPISANY)],
    ['brak_roku', () => wynik({ okres: '2031-01', dataWyplaty: '2031-02-10' }, deklaracja())],
    ['kadry_wylaczone_nie_dotyczy', () => wynik({}, deklaracja({ wplatyOd: 'jutro' }))],
  ];

  it.each(przypadki.slice(0, 6))('%s: odmowa z nazwą dokumentu, wyjściem i ścieżką operatora', (powod, f) => {
    const r = f();
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.odmowa.powod).toBe(powod);
    expect(r.odmowa.komunikat).toMatch(/PPK|Lista płac/);
    expect(r.odmowa.komunikat.length).toBeGreaterThan(60);
    expect(r.odmowa.komunikat).not.toMatch(/\d|%/);
    expect(r.odmowa.komunikat).not.toMatch(ZAKAZANE);
    expect(r.odmowa.operator).toMatch(/lib\/kadry|PR|runbook|księgow|kartotece/i);
  });

  it('zła data przystąpienia to odmowa danych', () => {
    const r = przypadki[6][1]();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.odmowa.powod).toBe('nieprawidlowe_dane_ppk');
  });

  it('rejestr produkcyjny PPK bez podpisu księgowej nie liczy', () => {
    const r = policzListeZPpk(wejsciePlacy(), deklaracja(), REJESTR_PLAC_PODPISANY);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.odmowa.operator).toMatch(/sprawdzila/);
  });

  it('odmowa listy bazowej przechodzi bez zmian', () => {
    const r = wynik({ koszty: null }, deklaracja());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.odmowa.powod).toBe('brak_oswiadczenia_o_kosztach');
  });
});

describe('termin przelewu do instytucji finansowej (I-16)', () => {
  it('piętnasty dzień następnego miesiąca, dzień wolny przesuwa do następnego roboczego', () => {
    const sob = terminPrzelewuPpk('2026-07-10', REJESTR_PPK_PODPISANY);
    expect(sob).toMatchObject({ ok: true, termin: { nominalny: '2026-08-15', faktyczny: '2026-08-17', przesuniety: true } });
    const lipiec = terminPrzelewuPpk('2026-06-10', REJESTR_PPK_PODPISANY);
    expect(lipiec).toMatchObject({ ok: true, termin: { nominalny: '2026-07-15', faktyczny: '2026-07-15', przesuniety: false } });
  });

  it('przełom roku: wypłata w grudniu, termin w styczniu następnego roku', () => {
    const r = terminPrzelewuPpk('2026-12-10', REJESTR_PPK_PODPISANY);
    expect(r).toMatchObject({ ok: true, termin: { nominalny: '2027-01-15', faktyczny: '2027-01-15' } });
  });

  it('niepodpisany rejestr to odmowa z wyjściem, zła data to odmowa danych', () => {
    const r = terminPrzelewuPpk('2026-07-10');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.odmowa.operator).toMatch(/sprawdzila/);
    const zla = terminPrzelewuPpk('2026-13-40', REJESTR_PPK_PODPISANY);
    expect(zla.ok).toBe(false);
  });
});

describe('dwie niezależne implementacje (I-12)', () => {
  /** Druga implementacja: całkowite dzielenie z dodaniem połowy, napisana od zera. */
  const polowaWGore = (kwota: number, pb: number) => Math.floor((kwota * pb + 5_000) / 10_000);
  it('pasuje na szerokim zestawie kwot i stóp', () => {
    for (let kwota = 480_700; kwota <= 2_000_000; kwota += 37_913) {
      for (const [dodPrac, dodPrw] of [[0, 0], [50, 25], [250, 200], [101, 7]]) {
        const r = policzPpk({ podstawaGr: kwota, bruttoGr: kwota, dataWyplaty: '2026-07-10', deklaracja: deklaracja({ dodatkowaPracodawcyPb: dodPrac, dodatkowaPracownikaPb: dodPrw }) }, REJESTR_PPK_PODPISANY);
        expect(r.ok).toBe(true);
        if (!r.ok) continue;
        expect(r.ppk.razemPracodawcyGr).toBe(polowaWGore(kwota, 150) + polowaWGore(kwota, dodPrac));
        expect(r.ppk.razemPracownikaGr).toBe(polowaWGore(kwota, 200) + polowaWGore(kwota, dodPrw));
        expect(r.ppk.doPrzelewuGr).toBe(r.ppk.razemPracodawcyGr + r.ppk.razemPracownikaGr);
      }
    }
  });
});

describe('wyłącznik kadr (I-17)', () => {
  const wywolaj = () => policzListeZPpkZaWylacznikiem(wejsciePlacy(), deklaracja(), REJESTR_PLAC_PODPISANY, REJESTR_PPK_PODPISANY);
  it('wyłączony obszar albo błąd odczytu flagi to odmowa bez kwot', async () => {
    wlaczone.wartosc = false;
    const a = await wywolaj();
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.odmowa.powod).toBe('kadry_wylaczone');
    wlaczone.wartosc = new Error('baza niedostępna');
    const b = await wywolaj();
    expect(b.ok).toBe(false);
  });
  it('włączony liczy', async () => {
    expect((await wywolaj()).ok).toBe(true);
  });
});
