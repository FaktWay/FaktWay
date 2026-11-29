import { describe, expect, it } from 'vitest';
import { policzPodroz, type WejscieKalkulatoraPodrozy, type WynikPodrozy } from '@/lib/podroze/kalkulator';
import { STAWKI_PODROZY_2026 } from '@/lib/podroze/stawki';

const H = 60;
const baza = (o: Partial<WejscieKalkulatoraPodrozy>): WejscieKalkulatoraPodrozy => ({
  czasMinut: 10 * H,
  zagranica: false,
  podrozny: 'pracownik',
  ...o,
});
function ok(w: WynikPodrozy) {
  if (w.status !== 'ok') throw new Error(`odmowa: ${w.kod}`);
  return w;
}

describe('kalkulator podróży w kraju: dieta (§ 7, dieta 45 zł)', () => {
  it.each([
    [7 * H, 0],
    [8 * H, 0], // granica: niższa kwota
    [8 * H + 1, 2250],
    [12 * H, 2250], // granica: niższa kwota
    [12 * H + 1, 4500],
    [24 * H, 4500],
    [24 * H + 5 * H, 4500 + 2250],
    [24 * H + 9 * H, 4500 + 4500],
    [48 * H, 9000],
  ])('czas %i min daje dietę %i gr', (czasMinut, oczekiwane) => {
    const w = ok(policzPodroz(baza({ czasMinut })));
    expect(w.razemGr).toBe(oczekiwane);
  });

  it('granica 8 i 12 godzin daje ostrzeżenie', () => {
    expect(ok(policzPodroz(baza({ czasMinut: 12 * H }))).ostrzezenia.join(' ')).toMatch(/granic/);
  });

  it('posiłki pomniejszają dietę o 25, 50 i 25 procent diety, nie poniżej zera', () => {
    const w = ok(policzPodroz(baza({ czasMinut: 13 * H, posilki: { sniadania: 1, obiady: 1, kolacje: 1 } })));
    expect(w.razemGr).toBe(0);
    const w2 = ok(policzPodroz(baza({ czasMinut: 13 * H, posilki: { sniadania: 1 } })));
    expect(w2.razemGr).toBe(4500 - 1125);
  });
});

describe('noclegi, dojazdy, przejazdy', () => {
  it('nocleg bez rachunku to ryczałt 150 procent diety, z rachunkiem do limitu 20-krotności', () => {
    const t = 30 * H;
    const a = ok(policzPodroz(baza({ czasMinut: t, noclegi: [{}] })));
    expect(a.razemGr).toBe(4500 + 2250 + 6750);
    const b = ok(policzPodroz(baza({ czasMinut: t, noclegi: [{ rachunekGr: 120000 }] })));
    expect(b.razemGr).toBe(4500 + 2250 + 90000);
    expect(b.ostrzezenia.join(' ')).toMatch(/limit/);
    const c = ok(policzPodroz(baza({ czasMinut: t, noclegi: [{ bezplatny: true }] })));
    expect(c.razemGr).toBe(4500 + 2250);
  });

  it('ryczałt na dojazdy to 20 procent diety za dobę, przejazdy z biletów dochodzą w całości', () => {
    const w = ok(policzPodroz(baza({ czasMinut: 13 * H, dobyDojazdowRyczalt: 1, przejazdyGr: 1234 })));
    expect(w.razemGr).toBe(4500 + 900 + 1234);
  });

  it('suma pozycji równa razem, kwoty całkowite', () => {
    const w = ok(policzPodroz(baza({ czasMinut: 55 * H, noclegi: [{}, { rachunekGr: 10001 }], posilki: { obiady: 2 } })));
    expect(w.pozycje.reduce((s, x) => s + x.kwotaGr, 0)).toBe(w.razemGr);
    expect(w.pozycje.every((x) => Number.isInteger(x.kwotaGr))).toBe(true);
  });
});

describe('odmowy z wyjściem i KPiR', () => {
  it('zagranica to odmowa z komunikatem dla klienta i podpowiedzią operatora', () => {
    const w = policzPodroz(baza({ zagranica: true }));
    expect(w).toMatchObject({ status: 'odmowa', kod: 'zagranica_brak_stawek' });
    if (w.status === 'odmowa') {
      expect(w.komunikat).toMatch(/rozporządzeni/);
      expect(w.operator.length).toBeGreaterThan(20);
    }
  });

  it.each([0, -5, 1.5, Number.NaN])('zły czas %s to odmowa', (czasMinut) => {
    expect(policzPodroz(baza({ czasMinut }))).toMatchObject({ status: 'odmowa', kod: 'zly_czas' });
  });

  it('więcej posiłków albo noclegów niż dób to odmowa', () => {
    expect(policzPodroz(baza({ czasMinut: 10 * H, posilki: { obiady: 2 } }))).toMatchObject({ kod: 'zle_dane' });
    expect(policzPodroz(baza({ czasMinut: 10 * H, noclegi: [{}, {}] }))).toMatchObject({ kod: 'zle_dane' });
    expect(policzPodroz(baza({ przejazdyGr: -1 }))).toMatchObject({ kod: 'zle_dane' });
  });

  it('pracownik dostaje kolumnę 13, właściciel bez podpowiedzi KPiR i z ostrzeżeniem', () => {
    const p = ok(policzPodroz(baza({ czasMinut: 13 * H })));
    expect(p.kpir).toEqual({ kolumna: 13, kwotaGr: 4500 });
    const o = ok(policzPodroz(baza({ czasMinut: 13 * H, podrozny: 'wlasciciel' })));
    expect(o.kpir).toBeNull();
    expect(o.ostrzezenia.join(' ')).toMatch(/księgow/);
  });

  it('stawka null w rejestrze to odmowa, nie zgadywanie', () => {
    const rejestr = {
      ...STAWKI_PODROZY_2026,
      liczby: { ...STAWKI_PODROZY_2026.liczby, dietaKrajowa: { ...STAWKI_PODROZY_2026.liczby.dietaKrajowa, wartosc: null } },
    };
    expect(policzPodroz(baza({}), rejestr)).toMatchObject({ status: 'odmowa', kod: 'brak_stawek' });
  });

  it('wynik oznacza stawki jako niepotwierdzone przez księgową i podaje źródło', () => {
    const w = ok(policzPodroz(baza({ czasMinut: 13 * H })));
    expect(w.doPotwierdzeniaPrzezKsiegowa).toBe(true);
    expect(w.zrodlo).toMatch(/Dz\.U\. 2013 poz\. 167/);
  });
});

describe('rejestr stawek', () => {
  it('każda liczba ma źródło, odczyt i niepustą wartość', () => {
    for (const l of Object.values(STAWKI_PODROZY_2026.liczby)) {
      expect(l.zrodlo).toMatch(/Dz\.U\./);
      expect(l.odczyt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(l.wartosc).not.toBeNull();
    }
  });
});
