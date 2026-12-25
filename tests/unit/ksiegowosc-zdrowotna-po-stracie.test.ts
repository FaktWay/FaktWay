import type { SupabaseClient } from '@supabase/supabase-js';
import fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { kwotyKlienta, UWAGA_ZDROWOTNEJ, UWAGA_ZUS } from '@/lib/biuro/kwoty-miesiaca';
import { zbudujEwidencje, type FakturaEwidencji, type WpisReczny } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir, type KosztKpir, type WpisKpir } from '@/lib/ksiegowosc/kpir';
import { PARAMETRY, type ParametryRoku } from '@/lib/ksiegowosc/parametry';
import { ZAKRES_V1_WARUNKI, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { BLAD_ODCZYTU_OZNACZEN } from '@/lib/ksiegowosc/sprzedaz-majatku';
import type { RodzajRozliczenia } from '@/lib/ksiegowosc/ten-miesiac';
import { czytajTenMiesiac } from '@/lib/ksiegowosc/ten-miesiac-dane';

import { STOPA_FUNDUSZU_PRACY_PB, zeStopaFunduszuPracy } from './helpers/fundusz-pracy';
import { zeStanemPrzychodu } from './helpers/miesiac-klienta';

/**
 * Z-086: składka zdrowotna przy skali i podatku liniowym po miesiącu ze stratą
 * (R-0042-v2), a niżej Z-087: bez oznaczonej sprzedaży rzeczy używanych w firmie. Ścieżka jak na ekranie biura: `czytajTenMiesiac` dla pracownika
 * (kwota z pozycji silnika: biuro przy tych formach ma „brak”, Z-102). Atrapy: baza, rola pracownika i odczyt dokumentów; księgi,
 * parametry z podstawionym podpisem, silnik i strażnik są prawdziwe. Kwoty są policzone ręcznie z reguły.
 */

const m = vi.hoisted(() => ({ profil: null as unknown, faktury: [] as unknown[], koszty: [] as unknown[], rozliczenia: [] as unknown[], wpisy: [] as unknown[], tabele: {} as Record<string, Record<string, unknown>[]>, blad: null as unknown }));

vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({
  ...(await orig<typeof import('@/lib/biuro/widok-kwot')>()),
  widziKwotyBiura: async () => true,
  firmaMaBiuro: async () => true,
}));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()),
  czytajWersjeProfilu: async () => [m.profil],
}));
const ksiega = (rok: number) => ({ rok, faktury: m.faktury as FakturaEwidencji[], wersje: [m.profil as WersjaProfilu], kursy: new Map() });
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajEwidencje: async (_c: unknown, _t: string, rok: number) => ({ ok: true, ewidencja: zbudujEwidencje({ ...ksiega(rok), wpisy: m.wpisy as WpisReczny[] }) }),
}));
vi.mock('@/lib/ksiegowosc/kpir-dane', () => ({
  // Bez `zmianyPodzialu`: zmianę podziału składek musi zobaczyć sam silnik.
  czytajKpir: async (_c: unknown, _t: string, rok: number) => ({ ok: true, kpir: zbudujKpir({ ...ksiega(rok), wpisy: m.wpisy as WpisKpir[], koszty: m.koszty as KosztKpir[] }) }),
}));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/vat-dane')>()),
  czytajVat: async () => ({ ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true }),
}));

const Z_PLIKU = { ...PARAMETRY };
const podstaw = (rok: number, p: ParametryRoku) => void ((PARAMETRY as Record<number, ParametryRoku>)[rok] = p);
beforeAll(() => {
  for (const [rok, zPliku] of Object.entries(Z_PLIKU)) {
    const p = structuredClone(zeStopaFunduszuPracy(zPliku, STOPA_FUNDUSZU_PRACY_PB));
    for (const sekcja of Object.values(p)) if (typeof sekcja === 'object') sekcja.sprawdzila = { kto: 'test', data: '2026-12-01' };
    podstaw(Number(rok), p);
  }
});
afterAll(() => {
  for (const [rok, p] of Object.entries(Z_PLIKU)) podstaw(Number(rok), p);
});

/** Rozliczenia bez filtrów; oznaczenia i korekty (Z-087) filtruje jak PostgREST. */
const baza = {
  from: (tabela: string) => {
    let wiersze = (m.tabele[tabela] ?? m.rozliczenia) as Record<string, unknown>[];
    const zawez = (pole: string, lista: unknown[]) => ((wiersze = m.tabele[tabela] ? wiersze.filter((w) => lista.includes(w[pole])) : wiersze), l);
    const l: Record<string, unknown> = { eq: (pole: string, w: unknown) => zawez(pole, [w]), in: zawez };
    for (const metoda of ['select', 'lte', 'or', 'order']) l[metoda] = () => l;
    l.range = async () => (tabela === 'sprzedaz_majatku' && m.blad ? { data: null, count: null, error: m.blad } : { data: wiersze, count: wiersze.length, error: null });
    return l;
  },
} as unknown as SupabaseClient;

const ustaw = (z: Partial<WersjaProfilu>) =>
  void (m.profil = {
    id: 'p1', validFrom: '2026-01-01', forma: 'skala', stawkaDomyslna: null, zusEtap: 'preferencyjny', zusOd: '2026-01-01', chorobowe: true, nrsZus: null, najem: false, ...z,
  } satisfies WersjaProfilu);
const kontrahent = { kraj: 'PL', identyfikator: '1234567890', nazwa: 'Klient', adres: 'ul. Prosta 1, 00-001 Warszawa' };

/** Przychód i koszty miesiąca w złotych. */
function miesiacKsiegi(miesiac: string, przychodZl: number, kosztyZl = 0) {
  const dzien = `${miesiac}-10`;
  if (przychodZl) {
    m.faktury.push({
      id: `f-${dzien}`, numer: `FV/${dzien}`, dataWystawienia: dzien, dataSprzedazy: dzien, rodzaj: 'zwykla', nettoGr: przychodZl * 100, waluta: 'PLN',
      numerKsef: null, fp: false, kontrahent, rozliczoneZaliczkiGr: 0, pozycje: null,
    } satisfies FakturaEwidencji);
  }
  if (kosztyZl) koszt(dzien, kosztyZl);
}
const koszt = (data: string, zl: number, kolumnaAplikacji: string | null = 'col_13') =>
  void m.koszty.push({ id: `k-${data}`, data, dowod: `K/${data}`, numerKsef: null, kontrahent, opis: 'Zakup', kolumnaAplikacji, kwotaGr: zl * 100 } satisfies KosztKpir);
/** Zapłacone składki społeczne: kwota, w tym część bez Funduszu Pracy. */
const zaplata = (okres: string, dzien: string, kwotaGr: number, bezFpGr: number, wersja = 1) =>
  void m.rozliczenia.push({
    id: `r-${okres}-${wersja}`, okres: `${okres}-01`, rodzaj: 'zus_spoleczne', wersja, kwota_gr: kwotaGr, termin: dzien, status: 'zaplacone', wejscia_hash: 'x',
    zatwierdzone_o: `${dzien}T10:00:00Z`, zaplacone_o: dzien, spoleczne_bez_fp: bezFpGr,
  });

const czytaj = (miesiac: string) => czytajTenMiesiac(baza, 't1', miesiac, { odbiorca: { biuro: 'pracownik' } });
async function policz(miesiac: string) {
  const dane = await czytaj(miesiac);
  if (!dane.ok) throw new Error(dane.braki.join(' '));
  const z = dane.pozycje.find((p) => p.rodzaj === 'zdrowotna');
  if (!z) throw new Error('bez pozycji składki zdrowotnej');
  return {
    zdrowotna: z.ok ? { rodzaj: z.rodzaj, stan: 'kwota', kwotaGr: z.kwotaGr, termin: z.termin?.faktyczny } : { rodzaj: z.rodzaj, stan: 'brak', powod: z.brak },
    pozycja: (rodzaj: RodzajRozliczenia) => {
      const p = dane.pozycje.find((x) => x.rodzaj === rodzaj);
      if (!p?.ok) throw new Error(p?.brak ?? `bez pozycji ${rodzaj}`);
      return [p.kwotaGr, p.wejsciaHash.slice(0, 16)];
    },
  };
}
const zdrowotna = async (miesiac: string) => (await policz(miesiac)).zdrowotna;
const kwota = (kwotaGr: number) => expect.objectContaining({ stan: 'kwota', kwotaGr });
const brak = (tekst: string) => ({ rodzaj: 'zdrowotna', stan: 'brak', powod: expect.stringContaining(tekst) });

beforeEach(() => {
  m.faktury = [];
  m.koszty = [];
  m.rozliczenia = [];
  m.wpisy = [];
  m.tabele = { invoices: [], sprzedaz_majatku: [] };
  m.blad = null;
  ustaw({});
});

describe('strata w tym samym roku', () => {
  /** Marzec 2027: strata 5 400 zł; kwiecień: dochód 7 100 zł. */
  const zeStrataWMarcu = (kwiecienZl = 7_100) => {
    miesiacKsiegi('2027-03', 1_000, 6_400);
    miesiacKsiegi('2027-04', kwiecienZl);
  };

  it('skala: brak z nazwą marca, a nie 639 zł', async () => {
    zeStrataWMarcu();
    expect(await zdrowotna('2027-05')).toEqual(brak('marzec 2027'));
  });

  it('podatek liniowy: oba sposoby dają najniższą składkę, więc kwota zostaje', async () => {
    ustaw({ forma: 'liniowy' });
    zeStrataWMarcu();
    expect(await zdrowotna('2027-05')).toEqual(kwota(44_550));
  });

  it('miesiąc po samej stracie: najniższa składka', async () => {
    zeStrataWMarcu();
    expect(await zdrowotna('2027-04')).toEqual(kwota(44_550));
  });

  it('strata zużyta w kwietniu: za czerwiec kwota od dochodu maja', async () => {
    zeStrataWMarcu();
    miesiacKsiegi('2027-05', 10_000);
    expect(await zdrowotna('2027-06')).toEqual(kwota(90_000));
  });

  it.each([
    ['co do złotówki: kwota', 5_400, kwota(90_000)],
    ['bez jednej złotówki: brak', 5_399, brak('marzec 2027')],
  ])('strata zużyta %s', async (_nazwa, kwiecienZl, oczekiwane) => {
    zeStrataWMarcu(kwiecienZl);
    miesiacKsiegi('2027-05', 10_000);
    expect(await zdrowotna('2027-06')).toEqual(oczekiwane);
  });

  it('dochód po 4 000 zł w kwietniu i w maju: za czerwiec najniższa składka', async () => {
    zeStrataWMarcu(4_000);
    miesiacKsiegi('2027-05', 4_000);
    expect(await zdrowotna('2027-06')).toEqual(kwota(44_550));
  });

  it('dwie straty: powód nazywa oba miesiące, a zużytej wcześniej nie', async () => {
    miesiacKsiegi('2027-01', 0, 500);
    miesiacKsiegi('2027-02', 900);
    zeStrataWMarcu(0);
    miesiacKsiegi('2027-04', 0, 100);
    miesiacKsiegi('2027-05', 10_000);
    const wynik = await zdrowotna('2027-06');
    expect(wynik).toEqual(brak('marzec 2027, kwiecień 2027'));
    expect(JSON.stringify(wynik)).not.toContain('styczeń');
  });
});

it('składki społeczne większe niż dochód miesiąca: brak, a nie 900 zł', async () => {
  miesiacKsiegi('2026-03', 1_000);
  miesiacKsiegi('2026-04', 10_000);
  zaplata('2026-02', '2026-03-16', 178_829, 178_829);
  expect(await zdrowotna('2026-05')).toEqual(brak('marzec 2026'));
  // Bez tej zapłaty nie ma czego przenosić.
  m.rozliczenia = [];
  expect(await zdrowotna('2026-05')).toEqual(kwota(90_000));
});

describe('przełom roku', () => {
  const rok2026 = (listopadKosztyZl: number) => {
    miesiacKsiegi('2026-10', 5_000);
    miesiacKsiegi('2026-11', 0, listopadKosztyZl);
    miesiacKsiegi('2026-12', 10_000);
  };

  it('styczeń patrzy na cały poprzedni rok: strata z listopada daje brak, bez niej 900 zł', async () => {
    rok2026(3_000);
    expect(await zdrowotna('2027-01')).toEqual(brak('listopad 2026'));
    m.koszty = [];
    expect(await zdrowotna('2027-01')).toEqual(kwota(90_000));
  });

  it('strata z grudnia nie przechodzi na nowy rok', async () => {
    miesiacKsiegi('2026-12', 0, 3_000);
    miesiacKsiegi('2027-01', 10_000);
    expect(await zdrowotna('2027-02')).toEqual(kwota(90_000));
  });
});

describe('braki od stycznia', () => {
  it('brak w KPiR w lutym daje brak składki za maj, z nazwą lutego', async () => {
    koszt('2027-02-10', 100, null);
    miesiacKsiegi('2027-04', 10_000);
    expect(await zdrowotna('2027-05')).toEqual(brak('KPiR ma braki w miesiącach: luty 2027.'));
  });

  it('brak w KPiR po poprzednim miesiącu składki nie zatrzymuje', async () => {
    koszt('2027-05-10', 100, null);
    miesiacKsiegi('2027-04', 10_000);
    expect(await zdrowotna('2027-05')).toEqual(kwota(90_000));
  });

  it.each([
    ['w tym samym roku', '2026-02', '2026-03-16', '2026-04', '2026-05'],
    ['w poprzednim roku, składka za styczeń', '2026-02', '2026-03-16', '2026-12', '2027-01'],
  ])('zmiana podziału zapłaconych składek %s daje brak', async (_nazwa, okres, dzien, dochodowy, miesiac) => {
    zaplata(okres, dzien, 192_676, 178_829);
    zaplata(okres, dzien, 192_676, 192_676, 2);
    miesiacKsiegi('2026-03', 20_000);
    miesiacKsiegi(dochodowy, 10_000);
    expect(await zdrowotna(miesiac)).toEqual(brak('dzielą kwotę inaczej'));
  });
});

/** Kwoty i początki skrótów (`wejsciaHash`) zapisane na kodzie sprzed Z-086. */
describe('bez zmian wobec kodu sprzed Z-086', () => {
  it.each([
    ['skala', [113_212, '3e208523d576ad73']],
    ['liniowy', [61_638, '140b00e35ddfa1e2']],
  ] as const)('rok bez strat i braków: te same kwoty i skróty (%s)', async (forma, zapisane) => {
    ustaw({ forma });
    for (const nr of ['01', '02', '03', '04', '05']) miesiacKsiegi(`2026-${nr}`, 15_000, 2_000);
    zaplata('2026-02', '2026-03-16', 42_086, 42_086);
    zaplata('2026-03', '2026-04-16', 42_086, 42_086);
    expect((await policz('2026-05')).pozycja('zdrowotna')).toEqual(zapisane);
  });

  it('strata i jej zużycie: skrót kwoty też jest ten sam', async () => {
    miesiacKsiegi('2026-02', 0, 1_000);
    miesiacKsiegi('2026-03', 5_000);
    miesiacKsiegi('2026-04', 10_000);
    expect((await policz('2026-05')).pozycja('zdrowotna')).toEqual([90_000, '735bfc714457c2f6']);
  });

  it('składki społeczne i zaliczka PIT w miesiącu, w którym zdrowotna ma brak', async () => {
    miesiacKsiegi('2026-03', 1_000, 6_400);
    miesiacKsiegi('2026-04', 70_000);
    miesiacKsiegi('2026-05', 10_000);
    const w = await policz('2026-05');
    expect(w.zdrowotna).toEqual(brak('marzec 2026'));
    expect([w.pozycja('zus_spoleczne'), w.pozycja('pit')]).toEqual([[45_618, '6eb083d3051a4013'], [120_000, 'e11549890e60cce9']]);
  });

  it('ryczałt: koszty niczego nie zmieniają', async () => {
    ustaw({ forma: 'ryczalt', stawkaDomyslna: 1200 });
    miesiacKsiegi('2026-03', 1_000, 6_400);
    miesiacKsiegi('2026-04', 70_000);
    miesiacKsiegi('2026-05', 10_000);
    zaplata('2026-02', '2026-03-16', 178_829, 178_829);
    const w = await policz('2026-05');
    expect([w.pozycja('ryczalt'), w.pozycja('zus_spoleczne'), w.pozycja('zdrowotna')]).toEqual([
      [120_000, '8e06caaaddcdb5bf'],
      [45_618, '6eb083d3051a4013'],
      [83_058, '54de1e30cd29bbf9'],
    ]);
  });
});

it('niezmiennik: kwota jest dokładnie wtedy, gdy strata z wcześniejszych miesięcy roku jej nie zmienia', async () => {
  // Wzór niezależny od pętli w silniku: do ostatniego miesiąca wchodzi największa strata łączna z miesięcy tuż przed nim.
  const skladka = (dochodZl: number) => Math.max(44_550, dochodZl * 9);
  const widziane = new Set<string>();
  await fc.assert(
    fc.asyncProperty(fc.array(fc.integer({ min: -8, max: 12 }), { minLength: 1, maxLength: 11 }), async (tysiace) => {
      m.faktury = [];
      m.koszty = [];
      const dochody = tysiace.map((t) => t * 1_000);
      dochody.forEach((zl, i) => miesiacKsiegi(`2027-${String(i + 1).padStart(2, '0')}`, Math.max(0, zl), Math.max(0, -zl)));
      const wczesniejsze = dochody.slice(0, -1);
      const strata = Math.max(0, ...wczesniejsze.map((_, i) => -wczesniejsze.slice(i).reduce((a, b) => a + b, 0)));
      const ostatni = dochody[dochody.length - 1];
      const wynik = await zdrowotna(`2027-${String(dochody.length + 1).padStart(2, '0')}`);
      const pewna = skladka(ostatni) === skladka(ostatni - strata);
      widziane.add(`${pewna} ${strata > 0}`);
      expect(wynik).toEqual(pewna ? kwota(skladka(ostatni)) : brak('ustala księgowa'));
    }),
    { numRuns: 200, seed: 86 },
  );
  // Losowanie trafiło w kwotę bez straty, kwotę mimo straty i brak.
  expect([...widziane].sort()).toEqual(['false true', 'true false', 'true true']);
});

it('powód w kwocie klienta biura spełnia NZ-TRESC-04', async () => {
  miesiacKsiegi('2027-03', 1_000, 6_400);
  miesiacKsiegi('2027-04', 7_100);
  const pozycja = kwotyKlienta(zeStanemPrzychodu(await czytaj('2027-05'))).find((p) => p.rodzaj === 'zdrowotna');
  // Powód silnika zostaje, nie zastępuje go ogólny „brak” z Z-102.
  expect(pozycja).toEqual(await zdrowotna('2027-05'));
  if (pozycja?.stan !== 'brak') throw new Error('oczekiwany brak');
  const { powod } = pozycja;
  // Nazwa braku w pierwszym zdaniu, skutek dla tej składki i kto ustala kwotę (reguły z tests/filtr/niezmienniki/braki.test.ts).
  expect(powod.split(/\.\s+(?=[\p{Lu}„])/u)[0]).toMatch(/KPiR.*marzec 2027/u);
  expect(powod).toMatch(/składki zdrowotnej.*nie liczymy/iu);
  expect(powod).toContain('ustala księgowa');
  expect(powod).not.toMatch(/[—–]/);
  expect(powod).not.toMatch(
    /(?<![\p{L}])(?:zapłać\p{L}*|musisz|musicie|powinieneś|powinnaś|powinniście|należy|zalecamy|radzimy|wybierz\p{L}*|opłaca się|lepiej|uzupełnij|sprawdź|dodaj|wpisz|zmień|kliknij|przejdź|otwórz|zostaw|przygotuj|napisz|zapisz|skontaktuj|pamiętaj|ustaw|podaj|złóż|prześlij|wyślij|popraw|zaznacz)(?![\p{L}])/iu,
  );
});

// ─── Z-087: sprzedaż rzeczy używanych w firmie (R-0002-v1, R-0040-v1, R-0042-v2) ───

type Forma = WersjaProfilu['forma'];
/** `typ`: faktura, wpis w ewidencji albo kolumna KPiR; `ozn`: oznaczony; `do`: korekta tej faktury. */
type Dok = { id: string; dzien: string; zl: number; typ?: 'wpis' | 'k8' | 'k13'; ozn?: boolean; do?: string };

/** Księgi z dokumentami; oznaczenia zapisuje firma `oznacza` (`null`: nikt). */
function ustawKsiegi(forma: Forma, dokumenty: readonly Dok[], oznacza: string | null) {
  m.faktury = [];
  m.wpisy = [];
  m.tabele = { invoices: [], sprzedaz_majatku: [] };
  ustaw({ forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null });
  for (const { id, dzien, zl, typ, ozn, do: pierwotna = null } of dokumenty) {
    const kwotaGr = zl * 100;
    if (typ === 'wpis') m.wpisy.push({ id, dataPrzychodu: dzien, dataWpisu: dzien, dokument: id, kwotaGr, stawkaPb: 300, opis: null, rodzaj: 'inny' } satisfies WpisReczny);
    else if (typ) m.wpisy.push({ id, data: dzien, dokument: id, kolumna: typ, kwotaGr, opis: null, rodzaj: 'inny' } satisfies WpisKpir);
    else {
      m.faktury.push({
        id, numer: id, dataWystawienia: dzien, dataSprzedazy: dzien, rodzaj: pierwotna ? 'korekta' : 'zwykla', nettoGr: kwotaGr, waluta: 'PLN',
        numerKsef: null, fp: false, kontrahent, rozliczoneZaliczkiGr: 0, pozycje: null,
      } satisfies FakturaEwidencji);
      m.tabele.invoices!.push({ id, tenant_id: 't1', parent_invoice_id: pierwotna });
    }
    if (ozn && oznacza) m.tabele.sprzedaz_majatku!.push({ id: `o-${id}`, tenant_id: oznacza, invoice_id: typ ? null : id, ledger_entry_id: typ ? id : null });
  }
}

async function wynikMiesiaca(miesiac: string) {
  const dane = await czytaj(miesiac);
  if (!dane.ok) throw new Error(dane.braki.join(' '));
  const z = dane.pozycje.find((p) => p.rodzaj === 'zdrowotna')!;
  return { zdrowotna: z.ok ? z.kwotaGr : z.brak, skrot: z.ok ? z.wejsciaHash : null, reszta: [dane.pozycje.filter((p) => p !== z), dane.wynik.przychodGr, dane.wynik.kosztyGr] };
}

const zwykla = (dzien: string, zl: number): Dok => ({ id: `zwykla-${dzien}`, dzien, zl });
const maszyna = (dzien: string, zl: number): Dok => ({ id: 'maszyna', dzien, zl, ozn: true });
const czescRzeczy = (dzien: string, zl: number): Dok => ({ id: 'koszt', dzien, zl, typ: 'k13', ozn: true });
const auto: Dok = { id: 'auto', dzien: '2026-05-20', zl: 40_000, ozn: true };
const kwiecien = [zwykla('2026-04-10', 6_000), maszyna('2026-04-20', 4_000)];
const zKosztem = [zwykla('2026-04-10', 10_000), czescRzeczy('2026-04-20', 4_000)];

// Kwoty w groszach; tekst to fragment powodu. Liniowy: 4,9 % z 6 000 zł to 294 zł, więc zostaje najniższa składka roku 2026.
it.each<[string, Forma, string, Dok[], number | string, number | string]>([
  ['R-0040-v1: auto za 40 000 zł przy 45 000 zł zwykłej sprzedaży', 'ryczalt', '2026-05', [...['01', '02', '03', '04', '05'].map((nr) => zwykla(`2026-${nr}-10`, 9_000)), auto], 83_058, 49_835],
  ['wpis ręczny działa jak faktura', 'ryczalt', '2026-05', [zwykla('2026-01-10', 45_000), { ...auto, typ: 'wpis' }], 83_058, 49_835],
  // Zwykła sprzedaż 60 200 zł jest nad progiem; korekty auta (razem -300 zł) nie mogą jej pod niego ściągnąć.
  ['korekta idzie za oznaczoną fakturą, także korekta korekty', 'ryczalt', '2026-06',
    [zwykla('2026-01-10', 60_200), auto, { id: 'kor-1', dzien: '2026-06-10', zl: -200, do: 'auto' }, { id: 'kor-2', dzien: '2026-06-20', zl: -100, do: 'kor-1' }], 83_058, 83_058],
  // Z-111, kryterium 9: sama druga korekta (-300 zł) zeszłaby pod próg, gdyby ją policzyć jak zwykłą sprzedaż.
  ['korekta korekty -300 zł sama nie obniża progu', 'ryczalt', '2026-06',
    [zwykla('2026-01-10', 60_200), auto, { id: 'kor-1', dzien: '2026-06-10', zl: -200, do: 'auto' }, { id: 'kor-2', dzien: '2026-06-20', zl: -300, do: 'kor-1' }], 83_058, 83_058],
  ['R-0042-v2: dochód 10 000 zł, w tym 4 000 zł ze sprzedaży maszyny', 'skala', '2026-05', kwiecien, 90_000, 54_000],
  ['ta sama sprzedaż', 'liniowy', '2026-05', kwiecien, 49_000, 43_254],
  ['koszt niezamortyzowanej części nie obniża dochodu', 'skala', '2026-05', zKosztem, 54_000, 90_000],
  ['ten sam koszt', 'liniowy', '2026-05', zKosztem, 43_254, 49_000],
  ['narastająco (Z-086): strata, którą zakrywała sprzedaż maszyny', 'skala', '2026-05',
    [zwykla('2026-03-10', 1_000), { id: 'towar', dzien: '2026-03-15', zl: 6_000, typ: 'k13' }, maszyna('2026-03-20', 5_000), zwykla('2026-04-10', 10_000)], 90_000, 'marzec 2026'],
  ['narastająco (Z-086): strata z samego oznaczonego kosztu', 'skala', '2026-05', [czescRzeczy('2026-03-15', 6_000), zwykla('2026-04-10', 10_000)], 'marzec 2026', 90_000],
  ['styczeń: oznaczenie z grudnia poprzedniego roku', 'skala', '2027-01', [zwykla('2026-12-10', 6_000), maszyna('2026-12-20', 4_000)], 90_000, 54_000],
])('%s (%s, składka za %s)', async (_nazwa, forma, miesiac, dokumenty, przed, po) => {
  const jak = (v: number | string) => (typeof v === 'number' ? v : expect.stringContaining(v));
  // Oznaczenie innej firmy niczego nie zmienia.
  ustawKsiegi(forma, dokumenty, 'inna-firma');
  const bez = await wynikMiesiaca(miesiac);
  expect(bez.zdrowotna).toEqual(jak(przed));
  ustawKsiegi(forma, dokumenty, 't1');
  const z = await wynikMiesiaca(miesiac);
  expect(z.zdrowotna).toEqual(jak(po));
  // Przychód, koszty, podatek i składki społeczne bez zmian.
  expect(z.reszta).toEqual(bez.reszta);
  // Skrót (D6) zmienia się razem z kwotą, więc zatwierdzony miesiąc dostaje nową wersję; cofnięcie oddaje stary.
  expect(z.skrot === bez.skrot).toBe(przed === po);
  m.tabele.sprzedaz_majatku = [];
  expect(await wynikMiesiaca(miesiac)).toEqual(bez);
});

it('niezmiennik: składka jak z ksiąg bez oznaczonych dokumentów, a reszta jak bez oznaczeń', async () => {
  const dokument = fc.record({
    dzien: fc.integer({ min: 1, max: 8 }).map((nr) => `2026-0${nr}-15`),
    zl: fc.integer({ min: 1, max: 30_000 }),
    typ: fc.constantFrom(undefined, 'k8' as const, 'k13' as const),
    ozn: fc.boolean(),
  });
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('skala' as const, 'liniowy' as const), fc.array(dokument, { minLength: 1, maxLength: 12 }), async (forma, lista) => {
      const dokumenty = lista.map((d, i) => ({ ...d, id: `d${i + 10}` }));
      const licz = (jakie: Dok[], oznacza: string | null) => {
        ustawKsiegi(forma, jakie, oznacza);
        return wynikMiesiaca('2026-09');
      };
      const z = await licz(dokumenty, 't1');
      expect(z.zdrowotna).toEqual((await licz(dokumenty.filter((d) => !d.ozn), null)).zdrowotna);
      expect(z.reszta).toEqual((await licz(dokumenty, null)).reszta);
    }),
    { numRuns: 100 },
  );
});

it('błąd bazy: żadnej kwoty i ponowienie zadania; przed wgraniem 00252 kwota jak bez oznaczeń', async () => {
  ustawKsiegi('skala', [zwykla('2026-04-10', 10_000)], null);
  m.blad = { code: '57014', message: 'timeout' };
  expect(await czytaj('2026-05')).toMatchObject({ ok: false, braki: [BLAD_ODCZYTU_OZNACZEN], bladOdczytu: true });
  m.blad = { code: 'PGRST205', message: 'brak tabeli' };
  expect((await wynikMiesiaca('2026-05')).zdrowotna).toBe(90_000);
});

it('czego program nie wie: uwaga przy składkach z kwotą, każda o swojej podstawie, a zakres modułu mówi o zawieszeniu', async () => {
  const zus = expect.objectContaining({ rodzaj: 'zus_spoleczne', stan: 'kwota', uwaga: UWAGA_ZUS });
  const uwagi = async () => kwotyKlienta(zeStanemPrzychodu(await czytaj('2026-05'))).filter((p) => 'uwaga' in p);
  ustawKsiegi('ryczalt', [zwykla('2026-04-10', 10_000)], null);
  expect(await uwagi()).toEqual([zus, expect.objectContaining({ rodzaj: 'zdrowotna', stan: 'kwota', uwaga: UWAGA_ZDROWOTNEJ })]);
  // Oznaczona sprzedaż auta (Z-087) nie wchodzi do progu także u klienta biura, a uwaga zostaje; bez oznaczenia próg jest wyższy.
  const zAutem = [zwykla('2026-01-10', 45_000), auto];
  for (const [oznacza, kwotaGr] of [['t1', 49_835], [null, 83_058]] as const) {
    ustawKsiegi('ryczalt', zAutem, oznacza);
    expect(await uwagi()).toEqual([zus, expect.objectContaining({ rodzaj: 'zdrowotna', stan: 'kwota', kwotaGr, uwaga: UWAGA_ZDROWOTNEJ })]);
  }
  // Skala i liniowy mają u klienta biura „brak” zdrowotnej, więc bez jej uwagi (Z-102).
  for (const forma of ['skala', 'liniowy'] as const) {
    ustawKsiegi(forma, [zwykla('2026-04-10', 10_000)], null);
    expect(await uwagi()).toEqual([zus]);
  }
  for (const slowo of [/oznaczon/, /zawiesz/]) expect(UWAGA_ZDROWOTNEJ).toMatch(slowo);
  expect(ZAKRES_V1_WARUNKI.join(' ')).toMatch(/zawieszon/);
});
