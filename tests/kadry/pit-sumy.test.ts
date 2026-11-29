import { describe, expect, it } from 'vitest';

import { przygotujDokumentyRoczne, sprawdzSumy, type DokumentyRoczne } from '@/lib/kadry/pit/roczne';
import type { RachunekZatwierdzony } from '@/lib/kadry/zus/deklaracja';

import { zatwierdzony } from './pomocnicze-zus';

/**
 * K6 (plan kadr i płac), I-8: PIT-4R = suma zaliczek za rok z rachunków,
 * PIT-11 osoby = suma jej wypłat, a sumy kontrolne idą dwiema drogami (po
 * rachunkach i po gotowych dokumentach) i rozbieżność blokuje plik. I-6:
 * korekta zastępuje pierwotny rachunek. I-5: rok z daty przychodu.
 * Oczekiwane liczby liczone tu z pól rachunków, bez kodu generatora.
 */

const A = 'osoba-a';
const B = 'osoba-b';
const wejscie = (rachunki: RachunekZatwierdzony[], rok = 2026, rodzaj: 'zasadnicza' | 'korygujaca' = 'zasadnicza') => ({ rok, rodzaj, rachunki });

function ok(rachunki: RachunekZatwierdzony[], rok = 2026): DokumentyRoczne {
  const w = przygotujDokumentyRoczne(wejscie(rachunki, rok));
  if (!w.ok) throw new Error(`oczekiwano dokumentów, jest odmowa ${w.odmowa.powod}`);
  return w.dokumenty;
}

const sumuj = (r: RachunekZatwierdzony[], f: (x: RachunekZatwierdzony) => number) => r.reduce((s, x) => s + f(x), 0);

describe('sumy PIT-11 i PIT-4R z rachunków (I-8)', () => {
  const rachunki = [
    zatwierdzony(A, { przychodGr: 500_000, dataWyplaty: '2026-02-10' }),
    zatwierdzony(A, { przychodGr: 300_000, dataWyplaty: '2026-02-25' }),
    zatwierdzony(A, { przychodGr: 400_000, dataWyplaty: '2026-11-10' }),
    zatwierdzony(B, { przychodGr: 250_000, dataWyplaty: '2026-11-20' }),
  ];

  it('PIT-11 osoby = suma jej wypłat w roku, dochód = przychód minus koszty', () => {
    const d = ok(rachunki);
    const a = d.pit11.find((p) => p.osobaId === A)!;
    const mojeA = rachunki.filter((r) => r.osobaId === A);
    expect(a.razem.przychodGr).toBe(sumuj(mojeA, (r) => r.wynik.przychodGr));
    expect(a.razem.kosztyGr).toBe(sumuj(mojeA, (r) => r.wynik.kosztyGr));
    expect(a.razem.dochodGr).toBe(a.razem.przychodGr - a.razem.kosztyGr);
    expect(a.razem.zaliczkaGr).toBe(sumuj(mojeA, (r) => r.wynik.zaliczkaGr));
    expect(a.razem.skladkiSpoleczneGr).toBe(sumuj(mojeA, (r) => r.wynik.emerytalnaGr + r.wynik.rentowaGr + r.wynik.chorobowaGr));
    expect(a.razem.skladkaZdrowotnaGr).toBe(sumuj(mojeA, (r) => r.wynik.zdrowotnaGr));
    expect(d.pit11).toHaveLength(2);
  });

  it('PIT-4R = suma zaliczek roku, z rozbiciem na miesiące (miesiąc przychodu)', () => {
    const d = ok(rachunki);
    expect(d.pit4r.zaliczkiRazemGr).toBe(sumuj(rachunki, (r) => r.wynik.zaliczkaGr));
    expect(d.pit4r.zaliczkiMiesiaceGr).toHaveLength(12);
    expect(d.pit4r.zaliczkiMiesiaceGr[1]).toBe(rachunki[0].wynik.zaliczkaGr + rachunki[1].wynik.zaliczkaGr);
    expect(d.pit4r.zaliczkiMiesiaceGr[10]).toBe(rachunki[2].wynik.zaliczkaGr + rachunki[3].wynik.zaliczkaGr);
    expect(d.pit4r.zaliczkiMiesiaceGr[0]).toBe(0);
    expect(d.pit4r.liczbaPodatnikow).toBe(2);
    expect(d.pit4r.przychodGr).toBe(sumuj(rachunki, (r) => r.wynik.przychodGr));
  });

  it('suma zaliczek w PIT-4R równa sumie zaliczek wszystkich PIT-11 (druga droga)', () => {
    const d = ok(rachunki);
    expect(d.pit11.reduce((s, p) => s + p.razem.zaliczkaGr, 0)).toBe(d.pit4r.zaliczkiRazemGr);
    expect(sprawdzSumy(d)).toBeNull();
  });

  it('zlecenie i dzieło tej samej osoby to osobne tytuły w PIT-11 i osobne sumy w PIT-4R', () => {
    const d = ok([
      zatwierdzony(A, { przychodGr: 500_000, dataWyplaty: '2026-03-10' }),
      zatwierdzony(A, { typUmowy: 'dzielo', tytul: null, chorobowe: null, przychodGr: 200_000, dataWyplaty: '2026-03-12' }),
    ]);
    expect(d.pit11).toHaveLength(1);
    expect(d.pit11[0].tytuly.map((t) => t.typUmowy).sort()).toEqual(['dzielo', 'zlecenie']);
    expect(d.pit4r.zaliczkiWgUmowyGr.zlecenie + d.pit4r.zaliczkiWgUmowyGr.dzielo).toBe(d.pit4r.zaliczkiRazemGr);
    expect(sprawdzSumy(d)).toBeNull();
  });
});

describe('sumy kontrolne blokują rozbieżność (I-8)', () => {
  const baza = () => ok([zatwierdzony(A, { dataWyplaty: '2026-04-10' }), zatwierdzony(B, { dataWyplaty: '2026-05-10' })]);

  it('zmieniona suma zaliczek w PIT-4R', () => {
    const d = baza();
    const zly = { ...d, pit4r: { ...d.pit4r, zaliczkiRazemGr: d.pit4r.zaliczkiRazemGr + 1 } };
    expect(sprawdzSumy(zly)?.powod).toBe('suma_niezgodna');
  });

  it('zmieniony miesiąc w PIT-4R', () => {
    const d = baza();
    const miesiace = [...d.pit4r.zaliczkiMiesiaceGr];
    miesiace[0] += 100;
    expect(sprawdzSumy({ ...d, pit4r: { ...d.pit4r, zaliczkiMiesiaceGr: miesiace } })?.powod).toBe('suma_niezgodna');
  });

  it('zmieniony przychód w PIT-11 jednej osoby', () => {
    const d = baza();
    const pit11 = d.pit11.map((p, i) => (i === 0 ? { ...p, razem: { ...p.razem, przychodGr: p.razem.przychodGr + 1 } } : p));
    expect(sprawdzSumy({ ...d, pit11 })?.powod).toBe('suma_niezgodna');
  });

  it('dochód w PIT-11 niezgodny z przychodem minus koszty', () => {
    const d = baza();
    const pit11 = d.pit11.map((p, i) => (i === 0 ? { ...p, razem: { ...p.razem, dochodGr: p.razem.dochodGr + 1 } } : p));
    expect(sprawdzSumy({ ...d, pit11 })?.powod).toBe('suma_niezgodna');
  });

  it('liczba podatników w PIT-4R inna niż liczba PIT-11', () => {
    const d = baza();
    expect(sprawdzSumy({ ...d, pit4r: { ...d.pit4r, liczbaPodatnikow: 5 } })?.powod).toBe('suma_niezgodna');
  });
});

describe('korekty i przełom roku (I-6, I-5)', () => {
  it('korekta zastępuje pierwotny rachunek, nie dodaje się do niego', () => {
    const pierwotny = zatwierdzony(A, { przychodGr: 500_000, dataWyplaty: '2026-06-10' });
    const korekta = zatwierdzony(A, { przychodGr: 400_000, dataWyplaty: '2026-06-10' }, { korygujeId: pierwotny.rachunekId });
    const d = ok([pierwotny, korekta]);
    expect(d.pit11[0].razem.przychodGr).toBe(400_000);
    expect(d.pit4r.zaliczkiRazemGr).toBe(korekta.wynik.zaliczkaGr);
  });

  it('korekta z przychodem w innym roku niż poprawiany rachunek: odmowa z wyjściem', () => {
    const pierwotny = zatwierdzony(A, { dataWyplaty: '2026-12-20' });
    const korekta = zatwierdzony(A, { dataWyplaty: '2026-12-20' }, { korygujeId: pierwotny.rachunekId, dataPrzychodu: '2027-01-05' });
    const w = przygotujDokumentyRoczne(wejscie([pierwotny, korekta]));
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('korekta_inny_rok');
  });

  it('korekta rachunku, którego nie ma wśród rachunków roku: odmowa, nie zgadywanie', () => {
    const korekta = zatwierdzony(A, { dataWyplaty: '2026-06-10' }, { korygujeId: 'rachunek-z-poprzedniego-roku' });
    const w = przygotujDokumentyRoczne(wejscie([korekta]));
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('korekta_inny_rok');
  });

  it('rachunek z przychodem w innym roku nie wchodzi do dokumentów roku', () => {
    const w = ok([zatwierdzony(A, { dataWyplaty: '2026-06-10' }), zatwierdzony(B, { dataWyplaty: '2026-06-10' }, { dataPrzychodu: '2027-01-05' })]);
    expect(w.pit11.map((p) => p.osobaId)).toEqual([A]);
  });

  it('rok w wyniku rachunku inny niż rok daty przychodu: rachunek niespójny', () => {
    const r = zatwierdzony(A, { dataWyplaty: '2026-06-10' });
    const zly = { ...r, wynik: { ...r.wynik, rok: 2027 } };
    const w = przygotujDokumentyRoczne(wejscie([zly]));
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('rachunek_niespojny');
  });
});

describe('odmowy z wyjściem (I-9)', () => {
  it('brak rachunków w roku', () => {
    const w = przygotujDokumentyRoczne(wejscie([]));
    expect(w.ok).toBe(false);
    if (!w.ok) {
      expect(w.odmowa.powod).toBe('brak_rachunkow');
      expect(w.odmowa.komunikat.length).toBeGreaterThan(60);
      expect(w.odmowa.operator.length).toBeGreaterThan(20);
    }
  });

  it('rachunek z netto niezgodnym ze składnikami blokuje dokumenty', () => {
    const r = zatwierdzony(A, { dataWyplaty: '2026-06-10' });
    const zly = { ...r, wynik: { ...r.wynik, nettoGr: r.wynik.nettoGr + 1 } };
    const w = przygotujDokumentyRoczne(wejscie([zly]));
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('rachunek_niespojny');
  });

  it('koszty większe od przychodu: rachunek niespójny', () => {
    const r = zatwierdzony(A, { dataWyplaty: '2026-06-10' });
    const zly = { ...r, wynik: { ...r.wynik, kosztyGr: r.wynik.przychodGr + 1 } };
    const w = przygotujDokumentyRoczne(wejscie([zly]));
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('rachunek_niespojny');
  });

  it('przychód zwolniony z podatku (ulga dla młodych): odmowa, pliku nie zgadujemy', () => {
    const r = zatwierdzony(A, { dataWyplaty: '2026-06-10' });
    const z = { ...r, wynik: { ...r.wynik, zwolnionyZPitGr: 10_000 } };
    const w = przygotujDokumentyRoczne(wejscie([z]));
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('ulga_dla_mlodych');
  });

  it.each([0, 20260, Number.NaN, 2026.5])('zły rok %s', (rok) => {
    const w = przygotujDokumentyRoczne(wejscie([zatwierdzony(A)], rok));
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('zle_dane_wejscia');
  });

  it('zły rodzaj dokumentu', () => {
    const w = przygotujDokumentyRoczne({ rok: 2026, rodzaj: 'inny' as never, rachunki: [zatwierdzony(A)] });
    expect(w.ok).toBe(false);
  });
});
