import { describe, expect, it } from 'vitest';

import { przygotujDeklaracje, sprawdzSumy, type Deklaracja } from '@/lib/kadry/zus/deklaracja';
import { PARAMETRY_ZUS } from '@/lib/kadry/zus/parametry';

import { KADRY_PODPISANE, rachunekZlecenia, ZUS_PODPISANY, zatwierdzony } from './pomocnicze-zus';

/**
 * K5 (plan kadr i płac), I-7: suma składek na DRA = suma po rachunkach okresu
 * co do grosza, a rozbieżność blokuje generowanie z komunikatem. I-6: korekta
 * zastępuje pierwotny rachunek, nie dodaje się do niego. I-9: brak podpisu
 * parametrów albo schematu = brak deklaracji (domyślny rejestr jest niepodpisany).
 */

const A = 'osoba-a';
const B = 'osoba-b';
const wejscieDra = (rachunki: ReturnType<typeof zatwierdzony>[], nad: { okres?: string; rodzaj?: 'zasadnicza' | 'korygujaca' } = {}) => ({
  okres: nad.okres ?? '2026-06',
  rodzaj: nad.rodzaj ?? ('zasadnicza' as const),
  rachunki,
});

function ok(rachunki: ReturnType<typeof zatwierdzony>[]): Deklaracja {
  const w = przygotujDeklaracje(wejscieDra(rachunki), ZUS_PODPISANY, KADRY_PODPISANE);
  if (!w.ok) throw new Error(`oczekiwano deklaracji, jest odmowa ${w.odmowa.powod}`);
  return w.deklaracja;
}

describe('rachunek wzorcowy (liczby do reki, niezależnie od kodu)', () => {
  it('5000 zł na zleceniu: składki ubezpieczonego z rachunku K3, składki płatnika według rejestru, FP i FGŚP od minimalnej', () => {
    expect(rachunekZlecenia().podstawaSpolecznaGr).toBe(500_000);
    const d = ok([zatwierdzony(A)]);
    const [o] = d.rca;
    expect(o.platnik).toEqual({
      emerytalnaGr: 48_800, // 9,76 % z 5000 zł
      rentowaGr: 32_500, // 6,5 %
      wypadkowaGr: 8_350, // 1,67 %
      funduszPracyGr: 12_250, // 2,45 %
      fgspGr: 500, // 0,1 %
    });
    expect(o.ubezpieczony.emerytalnaGr).toBe(rachunekZlecenia().emerytalnaGr);
    expect(o.ubezpieczony.zdrowotnaGr).toBe(rachunekZlecenia().zdrowotnaGr);
  });

  it('poniżej minimalnego wynagrodzenia FP i FGŚP nie należą się', () => {
    const d = ok([zatwierdzony(A, { przychodGr: 100_000 })]);
    expect(d.rca[0].platnik.funduszPracyGr).toBe(0);
    expect(d.rca[0].platnik.fgspGr).toBe(0);
    expect(d.rca[0].platnik.emerytalnaGr).toBe(9_760);
  });

  it('dwa rachunki tej samej osoby w miesiącu: podstawa płatnika liczona od sumy', () => {
    const d = ok([zatwierdzony(A, { przychodGr: 300_000 }), zatwierdzony(A, { przychodGr: 300_000, dataWyplaty: '2026-06-20' })]);
    expect(d.rca).toHaveLength(1);
    expect(d.rca[0].podstawaSpolecznaGr).toBe(600_000);
    expect(d.rca[0].platnik.emerytalnaGr).toBe(58_560);
    expect(d.rca[0].rachunki).toHaveLength(2);
  });
});

describe('I-7: suma kontrolna DRA', () => {
  it('DRA = suma po rachunkach okresu co do grosza (składki ubezpieczonych i płatnika)', () => {
    const rach = [zatwierdzony(A), zatwierdzony(B, { przychodGr: 123_457 }), zatwierdzony(B, { przychodGr: 77_777, dataWyplaty: '2026-06-25' })];
    const d = ok(rach);
    const ubez = rach.reduce((s, r) => s + r.wynik.emerytalnaGr + r.wynik.rentowaGr + r.wynik.chorobowaGr + r.wynik.zdrowotnaGr, 0);
    const platnik = d.rca.reduce((s, o) => s + Object.values(o.platnik).reduce((a, b) => a + b, 0), 0);
    expect(d.dra.ubezpieczeniGr + d.dra.platnikGr).toBe(ubez + platnik);
    expect(d.dra.doZaplatyGr).toBe(ubez + platnik);
    expect(d.dra.liczbaUbezpieczonych).toBe(2);
    expect(sprawdzSumy(d)).toBeNull();
  });

  it('rozbieżność sum blokuje: zmieniona kwota w RCA daje odmowę suma_niezgodna z komunikatem i ścieżką operatora', () => {
    const d = ok([zatwierdzony(A), zatwierdzony(B)]);
    const zepsuta: Deklaracja = { ...d, rca: [{ ...d.rca[0], ubezpieczony: { ...d.rca[0].ubezpieczony, zdrowotnaGr: d.rca[0].ubezpieczony.zdrowotnaGr + 1 } }, d.rca[1]] };
    const o = sprawdzSumy(zepsuta);
    expect(o?.powod).toBe('suma_niezgodna');
    expect(o?.komunikat).toMatch(/Deklaracja DRA/);
    expect(o?.operator.length).toBeGreaterThan(10);
  });

  it('rachunek, w którym netto nie zgadza się ze składnikami, blokuje cały miesiąc', () => {
    const r = zatwierdzony(A);
    const popsuty = { ...r, wynik: { ...r.wynik, nettoGr: r.wynik.nettoGr + 1 } };
    const w = przygotujDeklaracje(wejscieDra([popsuty, zatwierdzony(B)]), ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('rachunek_niespojny');
  });

  it('kwota ułamkowa w rachunku blokuje (kwoty tylko w groszach)', () => {
    const r = zatwierdzony(A);
    const w = przygotujDeklaracje(wejscieDra([{ ...r, wynik: { ...r.wynik, zdrowotnaGr: r.wynik.zdrowotnaGr + 0.5 } }]), ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.ok).toBe(false);
  });
});

describe('okres i korekty (I-6)', () => {
  it('bierze tylko rachunki z miesiąca przychodu, nie z miesiąca wypłaty innego rachunku', () => {
    const d = ok([zatwierdzony(A), zatwierdzony(B, { dataWyplaty: '2026-07-05' })]);
    expect(d.rca.map((o) => o.osobaId)).toEqual([A]);
  });

  it('rachunek korygujący zastępuje pierwotny, a nie dodaje się do niego', () => {
    const pierwotny = zatwierdzony(A);
    const korekta = zatwierdzony(A, { przychodGr: 400_000 }, { korygujeId: pierwotny.rachunekId });
    const d = ok([pierwotny, korekta]);
    expect(d.rca[0].podstawaSpolecznaGr).toBe(400_000);
    expect(d.rca[0].rachunki).toEqual([korekta.rachunekId]);
  });

  it('brak rachunków w okresie to odmowa z wyjściem, nie pusta deklaracja', () => {
    const w = przygotujDeklaracje(wejscieDra([zatwierdzony(A)], { okres: '2026-08' }), ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.ok).toBe(false);
    if (!w.ok) {
      expect(w.odmowa.powod).toBe('brak_rachunkow');
      expect(w.odmowa.komunikat).toMatch(/Deklaracja DRA/);
    }
  });

  it('zły okres albo rodzaj to odmowa', () => {
    for (const nad of [{ okres: '2026-13' }, { okres: '06-2026' }, { rodzaj: 'inna' as never }]) {
      const w = przygotujDeklaracje(wejscieDra([zatwierdzony(A)], nad), ZUS_PODPISANY, KADRY_PODPISANE);
      expect(w.ok).toBe(false);
    }
  });
});

describe('zakres: tytuły, których plik nie obejmuje (I-3, I-9)', () => {
  it('dzieło i student bez składek są pominięte jawnie, nie wchodzą do RCA', () => {
    const dzielo = zatwierdzony(B, { typUmowy: 'dzielo', tytul: null, koszty: 'zwykle' });
    const student = zatwierdzony('osoba-c', { tytul: 'uczen_student' });
    const w = przygotujDeklaracje(wejscieDra([zatwierdzony(A), dzielo, student]), ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.ok).toBe(true);
    if (w.ok) {
      expect(w.deklaracja.rca.map((o) => o.osobaId)).toEqual([A]);
      expect(w.deklaracja.pominiete.map((p) => p.rachunekId).sort()).toEqual([dzielo.rachunekId, student.rachunekId].sort());
    }
  });

  it('inny tytuł ze składkami: odmowa z wyjściem (wpisz ręcznie w e-Płatniku), nie tytuł domyślny', () => {
    const r = zatwierdzony(A, { tytul: 'inny_tytul', podstawaInnegoTytuluGr: 10_000_000 });
    const w = przygotujDeklaracje(wejscieDra([r]), ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.ok).toBe(false);
    if (!w.ok) {
      expect(w.odmowa.powod).toBe('tytul_nieobslugiwany');
      expect(w.odmowa.komunikat).toMatch(/e-Płatnik/);
    }
  });
});

describe('I-9: fail-closed na parametrach', () => {
  it('rejestr produkcyjny jest niepodpisany: brak deklaracji, powód niesprawdzone_skladki', () => {
    const w = przygotujDeklaracje(wejscieDra([zatwierdzony(A)]), PARAMETRY_ZUS, KADRY_PODPISANE);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('niesprawdzone_skladki');
  });

  it('rok bez wpisu w rejestrze: brak_parametrow_roku', () => {
    const w = przygotujDeklaracje(wejscieDra([zatwierdzony(A)]), {}, KADRY_PODPISANE);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('brak_parametrow_roku');
  });

  it('brak stopy (null) blokuje', () => {
    const rejestr = { 2026: { ...ZUS_PODPISANY[2026], platnik: { ...ZUS_PODPISANY[2026].platnik, liczby: { ...ZUS_PODPISANY[2026].platnik.liczby, wypadkowa: { ...ZUS_PODPISANY[2026].platnik.liczby.wypadkowa, wartosc: null } } } } };
    const w = przygotujDeklaracje(wejscieDra([zatwierdzony(A)]), rejestr, KADRY_PODPISANE);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('brak_liczby');
  });

  it('parametry rachunku (K3) niepodpisane też blokują', () => {
    const w = przygotujDeklaracje(wejscieDra([zatwierdzony(A)]), ZUS_PODPISANY, { 2026: { ...KADRY_PODPISANE[2026], placa: { ...KADRY_PODPISANE[2026].placa, sprawdzila: null } } });
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('parametry_kadr_niepotwierdzone');
  });
});

describe('roczny limit podstawy i korekty między miesiącami', () => {
  it('osoba przy rocznym limicie podstawy (emerytalna i rentowa ograniczone): odmowa limit_podstawy, nie zawyżone składki płatnika', () => {
    const przy = zatwierdzony(A, { dotychczas: { podstawaLimituSpolecznychGr: 28_260_000 - 100_000, kosztyAutorskieGr: 0, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 } });
    expect(przy.wynik.podstawaSpolecznaGr).toBe(500_000);
    expect(przy.wynik.emerytalnaGr).toBeLessThan(48_800 / 2);
    const w = przygotujDeklaracje(wejscieDra([przy, zatwierdzony(B)]), ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.ok).toBe(false);
    if (!w.ok) {
      expect(w.odmowa.powod).toBe('limit_podstawy');
      expect(w.odmowa.komunikat).toMatch(/Deklaracja DRA/);
      expect(w.odmowa.operator.length).toBeGreaterThan(10);
    }
  });

  it.each([
    ['korekta w czerwcu poprawia rachunek z maja', '2026-06', '2026-05-10', '2026-06-10'],
    ['korekta w lipcu poprawia rachunek z czerwca', '2026-06', '2026-06-10', '2026-07-10'],
  ])('%s: odmowa korekta_inny_miesiac', (_nazwa, okres, dataPierwotnego, dataKorekty) => {
    const pierwotny = zatwierdzony(A, { dataWyplaty: dataPierwotnego });
    const korekta = zatwierdzony(A, { dataWyplaty: dataKorekty }, { korygujeId: pierwotny.rachunekId });
    const w = przygotujDeklaracje(wejscieDra([pierwotny, korekta], { okres }), ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.odmowa.powod).toBe('korekta_inny_miesiac');
  });

  it('korekta w tym samym miesiącu nadal zastępuje pierwotny rachunek', () => {
    const pierwotny = zatwierdzony(A, { dataWyplaty: '2026-06-05' });
    const korekta = zatwierdzony(A, { dataWyplaty: '2026-06-25', przychodGr: 400_000 }, { korygujeId: pierwotny.rachunekId });
    expect(ok([pierwotny, korekta]).rca[0].podstawaSpolecznaGr).toBe(400_000);
  });
});
