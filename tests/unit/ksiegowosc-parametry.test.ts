import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { todayInWarsaw } from '@/lib/format/warsaw-date';
import {
  brakNastepnegoRoku,
  brakujace,
  limitZwolnieniaVat,
  PARAMETRY,
  parametryNa,
  parametryRoku,
  rokSkladkowyZdrowotnej,
  SEKCJE,
  terminyNa,
  wszystkieLiczby,
  zdrowotnaNa,
  type ParametryRoku,
} from '@/lib/ksiegowosc/parametry';
import { TERMINY } from '@/lib/ksiegowosc/parametry/terminy';

import { STOPA_FUNDUSZU_PRACY_PB, zeStopaFunduszuPracy } from './helpers/fundusz-pracy';

/**
 * Parametry modułu księgowości (plan księgowości JDG, krok K1, D7):
 * każda liczba ma źródło i datę odczytu, brak roku i niesprawdzona sekcja
 * zatrzymują liczenie, a liczby 2026 odtwarzają co do grosza kwoty z tabel
 * ZUS (przeciwko pomyłce przy przepisywaniu stawek i podstaw).
 */

const LATA = Object.values(PARAMETRY);
const DATA = /^\d{4}-\d{2}-\d{2}$/;

/** Składka w groszach: podstawa w groszach × stopa w pb, zaokrąglenie do grosza. */
function skladka(podstawaGr: number, stopaPb: number): number {
  return Math.round((podstawaGr * stopaPb) / 10_000);
}

function wartosc(p: ParametryRoku, sekcja: keyof Omit<ParametryRoku, 'rok'>, klucz: string): number {
  const liczba = (p[sekcja].liczby as Record<string, { wartosc: number | null }>)[klucz];
  if (liczba?.wartosc == null) throw new Error(`brak ${sekcja}.${klucz} w ${p.rok}`);
  return liczba.wartosc;
}

describe('każda liczba ma źródło', () => {
  it.each(LATA.map((p) => [p.rok, p] as const))('rok %i: wartość ze źródłem i datą, brak z powodem', (_rok, p) => {
    for (const { sekcja, klucz, liczba } of wszystkieLiczby(p)) {
      const gdzie = `${p.rok} ${sekcja}.${klucz}`;
      expect(liczba.odczyt, gdzie).toMatch(DATA);
      expect(['gr', 'pb', 'mies', 'dzien'], gdzie).toContain(liczba.jednostka);
      if (liczba.wartosc === null) {
        expect(liczba.uwagi?.trim().length ?? 0, `${gdzie}: brak wartości bez powodu`).toBeGreaterThan(10);
      } else {
        expect(liczba.zrodlo.trim().length, `${gdzie}: liczba bez źródła`).toBeGreaterThan(10);
        expect(Number.isInteger(liczba.wartosc), `${gdzie}: jednostki są całkowite`).toBe(true);
        expect(liczba.wartosc, gdzie).toBeGreaterThan(0);
      }
    }
  });

  it('każdy rok ma wszystkie sekcje, a pole rok zgadza się z kluczem', () => {
    for (const [rok, p] of Object.entries(PARAMETRY)) {
      expect(p.rok).toBe(Number(rok));
      for (const sekcja of SEKCJE) expect(p[sekcja], `${rok} ${sekcja}`).toBeDefined();
    }
  });

  it('terminy mają źródła i są posortowane po dacie obowiązywania', () => {
    const daty = TERMINY.map((t) => t.od);
    expect([...daty].sort()).toEqual(daty);
    for (const t of TERMINY) {
      for (const [klucz, liczba] of Object.entries(t.liczby)) {
        expect(liczba.zrodlo.length, klucz).toBeGreaterThan(10);
        expect(liczba.jednostka).toBe('dzien');
      }
    }
  });

  it('poza zdrowotną żadna sekcja nie jest jeszcze potwierdzona przez księgową (B4)', () => {
    // Podpis `zdrowotna` sprawdza ksiegowosc-podpis-zdrowotnej.test.ts.
    for (const p of LATA) {
      for (const sekcja of SEKCJE.filter((x) => x !== 'zdrowotna')) expect(p[sekcja].sprawdzila, `${p.rok} ${sekcja}`).toBeNull();
    }
  });
});

/**
 * Podpis „księgowa AI, dwa klucze, R-NNNN-vN…” musi mieć pokrycie: każda jego
 * reguła stoi w `filtr/wzorce/manifest.json` przy tym samym pliku, z tym samym
 * numerem i wersją. Że reguła z manifestu jest zatwierdzona dwoma kluczami,
 * sprawdza na PR kontrola „Wpis księgowej AI” (docs/runbooks/wpis-ksiegowej.md).
 */
interface Podpis {
  plik: string;
  kto: string;
}

type Manifest = { pliki: Record<string, { regula: string; wersja: number }[]> };

const PODPIS_AI = /^księgowa AI, dwa klucze, R-\d{4}-v\d+(?:(?:, | i )R-\d{4}-v\d+)*$/;
const PODPIS_CZLOWIEKA = /^\p{Lu}[\p{L}'-]+(?: \p{Lu}[\p{L}'-]+)+$/u;

/** Podpisy bez pokrycia w manifeście, z powodem. Podpisu człowieka (imię i nazwisko) manifest nie dotyczy, innych form nie ma. */
function bezPokrycia(podpisy: readonly Podpis[], manifest: Manifest): string[] {
  return podpisy.flatMap(({ plik, kto }) => {
    if (!/księgowa\s+AI|klucz|R-\d/i.test(kto) && PODPIS_CZLOWIEKA.test(kto)) return [];
    if (!PODPIS_AI.test(kto)) return [`${plik}: zły format podpisu „${kto}”`];
    const wpisy = new Set((manifest.pliki[plik] ?? []).map((w) => `${w.regula}-v${w.wersja}`));
    return (kto.match(/R-\d{4}-v\d+/g) ?? []).filter((r) => !wpisy.has(r)).map((r) => `${plik}: ${r} bez wpisu w manifeście`);
  });
}

describe('podpis księgowej AI ma pokrycie w manifeście reguł', () => {
  const REPO = join(__dirname, '..', '..');
  const czytaj = (plik: string) => readFileSync(join(REPO, plik), 'utf8');
  const wKatalogu = (katalog: string, koncowka: string) =>
    readdirSync(join(REPO, katalog), { recursive: true, encoding: 'utf8' })
      .filter((plik) => plik.endsWith(koncowka))
      .map((plik) => `${katalog}/${plik}`);
  const manifest = JSON.parse(czytaj('filtr/wzorce/manifest.json')) as Manifest;

  const parametrow: Podpis[] = wKatalogu('lib/ksiegowosc/parametry', '.ts').flatMap((plik) =>
    [...czytaj(plik).matchAll(/\bkto:\s*(['"`])(.*?)\1/g)].map((m) => ({ plik, kto: m[2] })),
  );
  const zlotych: Podpis[] = wKatalogu('tests/fixtures/ksiegowosc/zlote', '.json')
    .map((plik) => ({ plik, kto: (JSON.parse(czytaj(plik)) as { policzyla: string }).policzyla }))
    .filter(({ kto }) => kto !== '');

  it('każda reguła z podpisu parametrów i złotych przypadków stoi w manifeście przy tym pliku', () => {
    expect(bezPokrycia([...parametrow, ...zlotych], manifest)).toEqual([]);
    // Bez tych dwóch podpisów sprawdzenie wyżej przeszłoby pusto.
    expect(parametrow.map((p) => p.plik)).toContain('lib/ksiegowosc/parametry/terminy.ts');
    expect(zlotych.map((p) => p.plik)).toContain('tests/fixtures/ksiegowosc/zlote/G14.json');
  });

  it('żaden podpis sekcji nie omija sprawdzenia (np. przez stałą zamiast tekstu w pliku)', () => {
    const wProgramie = [...LATA.flatMap((p) => SEKCJE.map((sekcja) => p[sekcja].sprawdzila)), ...TERMINY.map((t) => t.sprawdzila)].filter((x) => x !== null);
    expect(parametrow.map((p) => p.kto).sort()).toEqual(wProgramie.map((x) => x.kto).sort());
    for (const { data } of wProgramie) expect(data).toMatch(DATA);
  });

  it.each([
    ['zmyślony numer', 'a.ts', 'księgowa AI, dwa klucze, R-0007-v3 i R-9999-v1', ['a.ts: R-9999-v1 bez wpisu w manifeście']],
    ['inna wersja reguły', 'a.ts', 'księgowa AI, dwa klucze, R-0007-v4', ['a.ts: R-0007-v4 bez wpisu w manifeście']],
    ['reguła wpisana przy innym pliku', 'b.ts', 'księgowa AI, dwa klucze, R-0007-v3', ['b.ts: R-0007-v3 bez wpisu w manifeście']],
    ['podpis bez numeru reguły', 'a.ts', 'księgowa AI, dwa klucze', ['a.ts: zły format podpisu „księgowa AI, dwa klucze”']],
    ['ucięty numer obok dobrego', 'a.ts', 'księgowa AI, dwa klucze, R-0007-v3 i R-20-v3', ['a.ts: zły format podpisu „księgowa AI, dwa klucze, R-0007-v3 i R-20-v3”']],
    ['podpis z pokryciem', 'a.ts', 'księgowa AI, dwa klucze, R-0007-v3', []],
    ['AI udająca imię i nazwisko', 'a.ts', 'Księgowa AI', ['a.ts: zły format podpisu „Księgowa AI”']],
    ['nieznana forma podpisu', 'a.ts', 'sprawdzone', ['a.ts: zły format podpisu „sprawdzone”']],
    ['podpis człowieka', 'a.ts', 'Imię Nazwisko', []],
  ])('%s', (_opis, plik, kto, oczekiwane) => {
    expect(bezPokrycia([{ plik, kto }], { pliki: { 'a.ts': [{ regula: 'R-0007', wersja: 3 }] } })).toEqual(oczekiwane);
  });
});

describe('fail-closed', () => {
  it('rok bez pliku nie dostaje parametrów z innego roku', () => {
    expect(parametryNa('2028-01-01')).toBeNull();
    expect(parametryRoku(2025)).toBeNull();
    expect(limitZwolnieniaVat('2028-01-01')).toBeNull();
  });

  it('brak roku daje komunikat z nazwą braku i ścieżkę operatora', () => {
    const [brak] = brakujace(2028, ['zus']);
    expect(brak).toMatchObject({ sekcja: 'zus', powod: 'brak_roku' });
    expect(brak?.komunikat).toContain('2028');
    expect(brak?.operator).toContain('lib/ksiegowosc/parametry/2028.ts');
  });

  it('niesprawdzona sekcja zatrzymuje liczenie także wtedy, gdy liczby są pełne', () => {
    const braki = brakujace(2026, ['ryczalt']);
    expect(braki).toHaveLength(1);
    expect(braki[0]).toMatchObject({ sekcja: 'ryczalt', powod: 'niesprawdzone' });
    expect(braki[0]?.komunikat).toContain('księgow');
  });

  it('nieogłoszone kwoty 2027 są wymienione z nazwy', () => {
    const zdrowotna = brakujace(2027, ['zdrowotna']).find((b) => b.powod === 'brak_liczby');
    expect(zdrowotna?.liczby).toEqual(
      expect.arrayContaining(['przecietneWynagrodzenieIvKw', 'ryczaltDo60Tys', 'ryczaltDo300Tys', 'ryczaltPonad300Tys']),
    );
    const zus = brakujace(2027, ['zus']).find((b) => b.powod === 'brak_liczby');
    const nieogloszone = ['prognozowanePrzecietneWynagrodzenie', 'stopaWypadkowaOdKwietnia'];
    // Stopa Funduszu Pracy nie ma zatwierdzonej reguły i w pliku może być pusta (Z-023).
    const pustaStopa = PARAMETRY[2027]!.zus.liczby.stopaFunduszPracy.wartosc === null ? ['stopaFunduszPracy'] : [];
    expect([...(zus?.liczby ?? [])].sort()).toEqual([...nieogloszone, ...pustaStopa].sort());
  });

  it('komunikaty dla klienta bez trybu rozkazującego i długich myślników (D8)', () => {
    const wszystkie = [...brakujace(2028, SEKCJE), ...brakujace(2027, SEKCJE)];
    for (const { komunikat } of wszystkie) {
      expect(komunikat).not.toMatch(/[—–]/);
      expect(komunikat).not.toMatch(/\b(zapłać|uzupełnij|sprawdź|dodaj)\b/i);
    }
  });
});

/**
 * Stopa Funduszu Pracy w podpisanej sekcji zus idzie prosto na ekran biura (Z-150), więc podpis musi mieć numer jej reguły.
 * Reguła jest roczna: na 2027 r. jeszcze jej nie ma, więc tam stopa z wartością nie przechodzi z żadnym podpisem.
 */
const REGULA_FUNDUSZU_PRACY: Readonly<Record<number, string>> = { 2026: 'R-0096-v2' };
function stopaBezReguly({ rok, zus }: ParametryRoku): string | null {
  if (zus.sprawdzila === null || zus.liczby.stopaFunduszPracy.wartosc === null) return null;
  const regula = REGULA_FUNDUSZU_PRACY[rok];
  if (!regula) return `${rok}: stopa Funduszu Pracy bez reguły na ten rok`;
  return zus.sprawdzila.kto.match(/R-\d{4}-v\d+/g)?.includes(regula) ? null : `${rok}: stopa Funduszu Pracy bez ${regula} w podpisie`;
}

describe('stopa Funduszu Pracy ma w podpisie swoją regułę', () => {
  it('w parametrach programu', () => {
    expect(LATA.map(stopaBezReguly).filter((b) => b !== null)).toEqual([]);
  });

  const AI = 'księgowa AI, dwa klucze, ';
  it.each<[string, number, string | null, number | null, string | null]>([
    ['podpis bez tej reguły', 2026, `${AI}R-0001-v1`, STOPA_FUNDUSZU_PRACY_PB, '2026: stopa Funduszu Pracy bez R-0096-v2 w podpisie'],
    ['poprzednia wersja reguły', 2026, `${AI}R-0096-v1`, STOPA_FUNDUSZU_PRACY_PB, '2026: stopa Funduszu Pracy bez R-0096-v2 w podpisie'],
    ['reguła w podpisie', 2026, `${AI}R-0001-v1 i R-0096-v2`, STOPA_FUNDUSZU_PRACY_PB, null],
    ['stopa pusta', 2026, `${AI}R-0001-v1`, null, null],
    ['sekcja bez podpisu', 2026, null, STOPA_FUNDUSZU_PRACY_PB, null],
    ['rok bez reguły', 2027, `${AI}R-0096-v2`, STOPA_FUNDUSZU_PRACY_PB, '2027: stopa Funduszu Pracy bez reguły na ten rok'],
  ])('%s (%i)', (_opis, rok, kto, stopaPb, blad) => {
    const p = zeStopaFunduszuPracy(PARAMETRY[rok]!, stopaPb);
    expect(stopaBezReguly({ ...p, zus: { ...p.zus, sprawdzila: kto === null ? null : { kto, data: '2026-12-27' } } })).toBe(blad);
  });
});

describe('rok składkowy zdrowotnej (luty do stycznia)', () => {
  it('styczeń należy do roku poprzedniego', () => {
    expect(rokSkladkowyZdrowotnej('2027-01')).toBe(2026);
    expect(rokSkladkowyZdrowotnej('2027-02')).toBe(2027);
    expect(rokSkladkowyZdrowotnej('2027-12')).toBe(2027);
  });

  it('minimalna składka za styczeń 2027 z roku 2026, od lutego nowa', () => {
    expect(zdrowotnaNa('2027-01')?.liczby.minimalna.wartosc).toBe(43_254);
    expect(zdrowotnaNa('2027-02')?.liczby.minimalna.wartosc).toBe(44_550);
    expect(zdrowotnaNa('2026-01')).toBeNull(); // rok składkowy 2025: brak pliku
  });
});

describe('terminy po dacie obowiązywania', () => {
  it('przed pierwszym wierszem nie zgadujemy', () => {
    expect(terminyNa('2025-12-31')).toBeNull();
  });

  it('dni miesiąca: 20 dla ryczałtu, zaliczki i ZUS, 25 dla JPK_V7M', () => {
    const t = terminyNa('2028-01-01');
    expect(t?.liczby.ryczalt.wartosc).toBe(20);
    expect(t?.liczby.zaliczkaPit.wartosc).toBe(20);
    expect(t?.liczby.zus.wartosc).toBe(20);
    expect(t?.liczby.vatJpk.wartosc).toBe(25);
  });
});

describe('liczby 2026 odtwarzają tabele ZUS co do grosza', () => {
  const p = PARAMETRY[2026]!;

  it('pełny ZUS: 1 926,76 zł, bez chorobowego 1 788,29 zł', () => {
    const podstawa = skladka(wartosc(p, 'zus', 'prognozowanePrzecietneWynagrodzenie'), wartosc(p, 'zus', 'podstawaPelnaProc'));
    expect(podstawa).toBe(565_200);
    const emerytalna = skladka(podstawa, wartosc(p, 'zus', 'stopaEmerytalna'));
    const rentowe = skladka(podstawa, wartosc(p, 'zus', 'stopaRentowa'));
    const wypadkowa = skladka(podstawa, wartosc(p, 'zus', 'stopaWypadkowaOdKwietnia'));
    const chorobowa = skladka(podstawa, wartosc(p, 'zus', 'stopaChorobowa'));
    const fp = skladka(podstawa, wartosc(zeStopaFunduszuPracy(p), 'zus', 'stopaFunduszPracy'));
    expect([emerytalna, rentowe, wypadkowa, chorobowa, fp]).toEqual([110_327, 45_216, 9_439, 13_847, 13_847]);
    expect(emerytalna + rentowe + wypadkowa + chorobowa + fp).toBe(192_676);
    expect(emerytalna + rentowe + wypadkowa + fp).toBe(178_829);
  });

  it('stopa Funduszu Pracy na 2026 r. to 2,45 % albo brak, nigdy inna liczba (Z-023)', () => {
    // Pozostałe testy biorą stopę z `helpers/fundusz-pracy`, więc wartości z pliku pilnuje tylko ten.
    expect([STOPA_FUNDUSZU_PRACY_PB, null]).toContain(p.zus.liczby.stopaFunduszPracy.wartosc);
    expect(STOPA_FUNDUSZU_PRACY_PB).toBe(245);
  });

  it('preferencyjny ZUS: 456,18 zł, bez chorobowego 420,86 zł (bez Funduszu Pracy)', () => {
    const podstawa = skladka(wartosc(p, 'zus', 'placaMinimalna'), wartosc(p, 'zus', 'podstawaPreferencyjnaProc'));
    expect(podstawa).toBe(144_180);
    const czesci = ['stopaEmerytalna', 'stopaRentowa', 'stopaWypadkowaOdKwietnia', 'stopaChorobowa'].map((k) =>
      skladka(podstawa, wartosc(p, 'zus', k)),
    );
    expect(czesci).toEqual([28_144, 11_534, 2_408, 3_532]);
    expect(czesci.reduce((a, b) => a + b, 0)).toBe(45_618);
    expect(czesci[0]! + czesci[1]! + czesci[2]!).toBe(42_086);
  });

  it('zdrowotna na ryczałcie: 9 % z 60, 100 i 180 % przeciętnego wynagrodzenia', () => {
    const przecietne = wartosc(p, 'zdrowotna', 'przecietneWynagrodzenieIvKw');
    const stawka = wartosc(p, 'zdrowotna', 'stawka');
    const kwota = (procentPb: number) => skladka(skladka(przecietne, procentPb), stawka);
    expect(kwota(6_000)).toBe(wartosc(p, 'zdrowotna', 'ryczaltDo60Tys'));
    expect(kwota(10_000)).toBe(wartosc(p, 'zdrowotna', 'ryczaltDo300Tys'));
    expect(kwota(18_000)).toBe(wartosc(p, 'zdrowotna', 'ryczaltPonad300Tys'));
  });

  it('minimalna zdrowotna to 9 % minimalnego wynagrodzenia (2026 i od lutego 2027)', () => {
    expect(skladka(wartosc(p, 'zus', 'placaMinimalna'), wartosc(p, 'zdrowotna', 'stawka'))).toBe(
      wartosc(p, 'zdrowotna', 'minimalna'),
    );
    const p27 = PARAMETRY[2027]!;
    expect(skladka(wartosc(p27, 'zus', 'placaMinimalna'), wartosc(p27, 'zdrowotna', 'stawka'))).toBe(
      wartosc(p27, 'zdrowotna', 'minimalna'),
    );
  });
});

describe('bezpiecznik roku', () => {
  it('PARAMETRY NA NASTĘPNY ROK ISTNIEJĄ OD 1 GRUDNIA — ten test ma popsuć build w grudniu bez nowego pliku', () => {
    // Gdy test pęknie: dodaj lib/ksiegowosc/parametry/<rok>.ts ze źródłami
    // (sekcja 5 planu) i wpisz go w PARAMETRY. Bez pliku 1 stycznia karta
    // limitu VAT na Pulpicie pokaże błąd, a silniki przestaną liczyć.
    expect(brakNastepnegoRoku(todayInWarsaw(new Date()))).toBeNull();
  });

  it('liczy od 1 grudnia, a nie wcześniej', () => {
    expect(brakNastepnegoRoku('2027-11-30')).toBeNull();
    expect(brakNastepnegoRoku('2027-12-01')).toBe(2028);
    expect(brakNastepnegoRoku('2026-12-01')).toBeNull();
  });
});
