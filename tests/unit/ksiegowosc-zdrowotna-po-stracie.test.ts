import type { SupabaseClient } from '@supabase/supabase-js';
import fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { kwotyKlienta } from '@/lib/biuro/kwoty-miesiaca';
import { zbudujEwidencje, type FakturaEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir, type KosztKpir } from '@/lib/ksiegowosc/kpir';
import { PARAMETRY, type ParametryRoku } from '@/lib/ksiegowosc/parametry';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import type { RodzajRozliczenia } from '@/lib/ksiegowosc/ten-miesiac';
import { czytajTenMiesiac } from '@/lib/ksiegowosc/ten-miesiac-dane';

import { STOPA_FUNDUSZU_PRACY_PB, zeStopaFunduszuPracy } from './helpers/fundusz-pracy';

/**
 * Z-086: składka zdrowotna przy skali i podatku liniowym po miesiącu ze stratą
 * (R-0042-v2). Ścieżka jak na ekranie biura: `czytajTenMiesiac` dla pracownika
 * i `kwotyKlienta`. Atrapy: baza, rola pracownika i odczyt dokumentów; księgi,
 * parametry z podstawionym podpisem, silnik i strażnik są prawdziwe. Kwoty są policzone ręcznie z reguły.
 */

const m = vi.hoisted(() => ({ profil: null as unknown, faktury: [] as unknown[], koszty: [] as unknown[], rozliczenia: [] as unknown[] }));

vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({
  ...(await orig<typeof import('@/lib/biuro/widok-kwot')>()),
  widziKwotyBiura: async () => true,
  firmaMaBiuro: async () => true,
}));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()),
  czytajWersjeProfilu: async () => [m.profil],
}));
const ksiega = (rok: number) => ({ rok, faktury: m.faktury as FakturaEwidencji[], wpisy: [], wersje: [m.profil as WersjaProfilu], kursy: new Map() });
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajEwidencje: async (_c: unknown, _t: string, rok: number) => ({ ok: true, ewidencja: zbudujEwidencje(ksiega(rok)) }),
}));
vi.mock('@/lib/ksiegowosc/kpir-dane', () => ({
  // Bez `zmianyPodzialu`: zmianę podziału składek musi zobaczyć sam silnik.
  czytajKpir: async (_c: unknown, _t: string, rok: number) => ({ ok: true, kpir: zbudujKpir({ ...ksiega(rok), koszty: m.koszty as KosztKpir[] }) }),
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

const baza = (() => {
  const l: Record<string, unknown> = {};
  for (const metoda of ['select', 'eq', 'lte', 'or', 'order']) l[metoda] = () => l;
  l.range = async () => ({ data: m.rozliczenia, count: m.rozliczenia.length, error: null });
  return { from: () => l } as unknown as SupabaseClient;
})();

const ustaw = (z: Partial<WersjaProfilu>) =>
  void (m.profil = {
    id: 'p1', validFrom: '2026-01-01', forma: 'skala', stawkaDomyslna: null, zusEtap: 'preferencyjny', zusOd: '2026-01-01', chorobowe: true, nrsZus: null, najem: false, inneOsoby: 'nie', wylaczenieUlg: 'nie', ...z,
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

async function policz(miesiac: string) {
  const dane = await czytajTenMiesiac(baza, 't1', miesiac, { odbiorca: { biuro: 'pracownik' } });
  if (!dane.ok) throw new Error(dane.braki.join(' '));
  return {
    zdrowotna: kwotyKlienta(dane).find((p) => p.rodzaj === 'zdrowotna'),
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
  const pozycja = await zdrowotna('2027-05');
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
