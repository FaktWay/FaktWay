import type { SupabaseClient } from '@supabase/supabase-js';
import fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { kwotyKlienta, UWAGA_ZDROWOTNEJ } from '@/lib/biuro/kwoty-miesiaca';
import { zbudujEwidencje, type FakturaEwidencji, type WpisReczny } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir, type WpisKpir } from '@/lib/ksiegowosc/kpir';
import { PARAMETRY, type ParametryRoku } from '@/lib/ksiegowosc/parametry';
import { ZAKRES_V1_WARUNKI, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { BLAD_ODCZYTU_OZNACZEN } from '@/lib/ksiegowosc/sprzedaz-majatku';
import { czytajTenMiesiac } from '@/lib/ksiegowosc/ten-miesiac-dane';

import { STOPA_FUNDUSZU_PRACY_PB, zeStopaFunduszuPracy } from './helpers/fundusz-pracy';

/**
 * Z-087: składka zdrowotna bez oznaczonej sprzedaży rzeczy używanych w firmie
 * (R-0002-v1, R-0040-v1, R-0042-v2). Ścieżka jak na ekranie biura:
 * `czytajTenMiesiac` dla pracownika i `kwotyKlienta`. Atrapy: baza (filtruje
 * wiersze jak PostgREST), rola pracownika i odczyt dokumentów; oznaczenia,
 * księgi, silnik i strażnik są prawdziwe. Kwoty policzone ręcznie z reguł.
 */

type Wiersz = Record<string, unknown>;
const m = vi.hoisted(() => ({
  profil: null as unknown,
  faktury: [] as unknown[],
  wpisy: [] as unknown[],
  tabele: {} as Record<string, Record<string, unknown>[]>,
  blad: null as null | { code: string; message: string },
}));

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
  czytajKpir: async (_c: unknown, _t: string, rok: number) => ({ ok: true, kpir: zbudujKpir({ ...ksiega(rok), wpisy: m.wpisy as WpisKpir[], koszty: [] }) }),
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

const baza = {
  from: (tabela: string) => {
    let wiersze = m.tabele[tabela] ?? [];
    const l: Wiersz = {};
    for (const metoda of ['select', 'lte', 'or', 'order']) l[metoda] = () => l;
    l.eq = (pole: string, wartosc: unknown) => ((wiersze = wiersze.filter((w) => w[pole] === wartosc)), l);
    l.in = (pole: string, lista: unknown[]) => ((wiersze = wiersze.filter((w) => lista.includes(w[pole]))), l);
    l.range = async (od: number, doWiersza: number) =>
      tabela === 'sprzedaz_majatku' && m.blad
        ? { data: null, count: null, error: m.blad }
        : { data: wiersze.slice(od, doWiersza + 1), count: wiersze.length, error: null };
    return l;
  },
} as unknown as SupabaseClient;

const ustaw = (z: Partial<WersjaProfilu>) =>
  void (m.profil = {
    id: 'p1', validFrom: '2026-01-01', forma: 'skala', stawkaDomyslna: null, zusEtap: 'preferencyjny', zusOd: '2026-01-01', chorobowe: true, nrsZus: null, najem: false, ...z,
  } satisfies WersjaProfilu);
const ryczalt = () => ustaw({ forma: 'ryczalt', stawkaDomyslna: 1200 });
const kontrahent = { kraj: 'PL', identyfikator: '1234567890', nazwa: 'Klient', adres: 'ul. Prosta 1, 00-001 Warszawa' };

/** Faktura sprzedaży w złotych; `pierwotna` robi z niej korektę tej faktury. */
function faktura(id: string, dzien: string, zl: number, pierwotna: string | null = null) {
  m.faktury.push({
    id, numer: `FV/${id}`, dataWystawienia: dzien, dataSprzedazy: dzien, rodzaj: pierwotna ? 'korekta' : 'zwykla', nettoGr: zl * 100, waluta: 'PLN',
    numerKsef: null, fp: false, kontrahent, rozliczoneZaliczkiGr: 0, pozycje: null,
  } satisfies FakturaEwidencji);
  m.tabele.invoices!.push({ id, tenant_id: 't1', parent_invoice_id: pierwotna });
}
const wpisKpir = (id: string, data: string, kolumna: WpisKpir['kolumna'], zl: number) =>
  void m.wpisy.push({ id, data, dokument: `W/${id}`, kolumna, kwotaGr: zl * 100, opis: null, rodzaj: 'inny' } satisfies WpisKpir);
const oznacz = (co: { faktura?: string; wpis?: string }, firma = 't1') =>
  void m.tabele.sprzedaz_majatku!.push({ id: `o-${m.tabele.sprzedaz_majatku!.length}`, tenant_id: firma, invoice_id: co.faktura ?? null, ledger_entry_id: co.wpis ?? null });

const czytaj = (miesiac: string) => czytajTenMiesiac(baza, 't1', miesiac, { odbiorca: { biuro: 'pracownik' } });
async function policz(miesiac: string) {
  const dane = await czytaj(miesiac);
  if (!dane.ok) throw new Error(dane.braki.join(' '));
  const zdrowotna = dane.pozycje.find((p) => p.rodzaj === 'zdrowotna')!;
  return { zdrowotna: zdrowotna.ok ? zdrowotna.kwotaGr : zdrowotna.brak, skrot: zdrowotna.ok ? zdrowotna.wejsciaHash.slice(0, 16) : null, reszta: dane.pozycje.filter((p) => p !== zdrowotna), dane };
}
const zdrowotna = async (miesiac: string) => (await policz(miesiac)).zdrowotna;

beforeEach(() => {
  m.faktury = [];
  m.wpisy = [];
  m.tabele = { invoices: [], sprzedaz_majatku: [], tax_settlements: [] };
  m.blad = null;
  ustaw({});
});

describe('ryczałt: próg składki (R-0040-v1)', () => {
  const autoWMaju = () => {
    ryczalt();
    for (const nr of ['01', '02', '03', '04', '05']) faktura(`zwykla-${nr}`, `2026-${nr}-10`, 9_000);
    faktura('auto', '2026-05-20', 40_000);
  };

  it('auto za 40 000 zł przy 45 000 zł zwykłej sprzedaży: po oznaczeniu 498,35 zł, a nie 830,58 zł', async () => {
    autoWMaju();
    const przed = await policz('2026-05');
    expect(przed.zdrowotna).toBe(83_058);
    oznacz({ faktura: 'auto' });
    const po = await policz('2026-05');
    expect(po.zdrowotna).toBe(49_835);
    // Ewidencja, ryczałt i składki społeczne bez zmian.
    expect(po.reszta).toEqual(przed.reszta);
    expect(po.dane.ok && przed.dane.ok && po.dane.wynik.przychodGr === przed.dane.wynik.przychodGr).toBe(true);
  });

  it('oznaczony wpis ręczny działa jak faktura, a oznaczenie innej firmy nie', async () => {
    ryczalt();
    faktura('zwykla', '2026-01-10', 45_000);
    m.wpisy.push({ id: 'w1', dataPrzychodu: '2026-05-20', dataWpisu: '2026-05-20', dokument: 'Umowa 1', kwotaGr: 4_000_000, stawkaPb: 300, opis: null, rodzaj: 'inny' });
    oznacz({ wpis: 'w1' }, 'inna-firma');
    expect(await zdrowotna('2026-05')).toBe(83_058);
    oznacz({ wpis: 'w1' });
    expect(await zdrowotna('2026-05')).toBe(49_835);
  });

  it('korekta oznaczonej faktury idzie razem z nią, także korekta korekty', async () => {
    ryczalt();
    // Zwykła sprzedaż 60 200 zł jest nad progiem; korekty auta (razem -300 zł) nie mogą jej pod niego ściągnąć.
    faktura('zwykla', '2026-01-10', 60_200);
    faktura('auto', '2026-05-20', 40_000);
    faktura('kor-1', '2026-06-10', -200, 'auto');
    faktura('kor-2', '2026-06-20', -100, 'kor-1');
    oznacz({ faktura: 'auto' });
    expect(await zdrowotna('2026-06')).toBe(83_058);
  });
});

describe.each([
  ['skala', 90_000, 54_000],
  // 4,9 % z 6 000 zł to 294 zł, więc zostaje najniższa składka roku 2026.
  ['liniowy', 49_000, 43_254],
] as const)('%s: dochód do składki (R-0042-v2)', (forma, zMaszyna, bezMaszyny) => {
  beforeEach(() => ustaw({ forma }));

  it('dochód kwietnia 10 000 zł, w tym 4 000 zł ze sprzedaży maszyny', async () => {
    faktura('zwykla', '2026-04-10', 6_000);
    faktura('maszyna', '2026-04-20', 4_000);
    const przed = await policz('2026-05');
    expect(przed.zdrowotna).toBe(zMaszyna);
    oznacz({ faktura: 'maszyna' });
    const po = await policz('2026-05');
    expect(po.zdrowotna).toBe(bezMaszyny);
    expect(po.reszta).toEqual(przed.reszta);
  });

  it('oznaczony koszt niezamortyzowanej części nie obniża dochodu, a zaliczkę dalej tak', async () => {
    faktura('zwykla', '2026-04-10', 10_000);
    wpisKpir('koszt', '2026-04-20', 'k13', 4_000);
    const przed = await policz('2026-05');
    expect(przed.zdrowotna).toBe(bezMaszyny);
    oznacz({ wpis: 'koszt' });
    const po = await policz('2026-05');
    expect(po.zdrowotna).toBe(zMaszyna);
    expect(po.reszta).toEqual(przed.reszta);
  });
});

describe('liczenie narastająco (Z-086)', () => {
  it('strata, którą zakrywała sprzedaż maszyny, po oznaczeniu daje brak', async () => {
    faktura('zwykla-3', '2026-03-10', 1_000);
    wpisKpir('koszt', '2026-03-15', 'k13', 6_000);
    faktura('maszyna', '2026-03-20', 5_000);
    faktura('zwykla-4', '2026-04-10', 10_000);
    expect(await zdrowotna('2026-05')).toBe(90_000);
    oznacz({ faktura: 'maszyna' });
    expect(await zdrowotna('2026-05')).toContain('marzec 2026');
  });

  it('strata z samego oznaczonego kosztu nie zatrzymuje kwoty', async () => {
    wpisKpir('koszt', '2026-03-15', 'k13', 6_000);
    faktura('zwykla', '2026-04-10', 10_000);
    expect(await zdrowotna('2026-05')).toContain('marzec 2026');
    oznacz({ wpis: 'koszt' });
    expect(await zdrowotna('2026-05')).toBe(90_000);
  });

  it('styczeń: oznaczenie z grudnia działa w roku poprzednim', async () => {
    faktura('zwykla', '2026-12-10', 6_000);
    faktura('maszyna', '2026-12-20', 4_000);
    oznacz({ faktura: 'maszyna' });
    expect(await zdrowotna('2027-01')).toBe(54_000);
  });
});

it('niezmiennik: składka jak z ksiąg bez oznaczonych dokumentów, a reszta jak bez oznaczeń', async () => {
  const dokument = fc.record({
    miesiac: fc.integer({ min: 1, max: 8 }),
    zl: fc.integer({ min: 1, max: 30_000 }),
    typ: fc.constantFrom('faktura', 'k8', 'k13'),
    oznaczony: fc.boolean(),
  });
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('skala' as const, 'liniowy' as const), fc.array(dokument, { minLength: 1, maxLength: 12 }), async (forma, dokumenty) => {
      const licz = async (jakie: typeof dokumenty, zOznaczeniami: boolean) => {
        m.faktury = [];
        m.wpisy = [];
        m.tabele = { invoices: [], sprzedaz_majatku: [], tax_settlements: [] };
        ustaw({ forma });
        jakie.forEach((d, i) => {
          const dzien = `2026-0${d.miesiac}-15`;
          if (d.typ === 'faktura') faktura(`f${i}`, dzien, d.zl);
          else wpisKpir(`w${i}`, dzien, d.typ as 'k8' | 'k13', d.zl);
          if (zOznaczeniami && d.oznaczony) oznacz(d.typ === 'faktura' ? { faktura: `f${i}` } : { wpis: `w${i}` });
        });
        return policz('2026-09');
      };
      const zOznaczeniami = await licz(dokumenty, true);
      expect(zOznaczeniami.zdrowotna).toEqual((await licz(dokumenty.filter((d) => !d.oznaczony), false)).zdrowotna);
      expect(zOznaczeniami.reszta).toEqual((await licz(dokumenty, false)).reszta);
    }),
    { numRuns: 100 },
  );
});

describe('odczyt oznaczeń', () => {
  beforeEach(() => faktura('zwykla', '2026-04-10', 10_000));

  it('błąd bazy: żadnej kwoty i ponowienie zadania, a nie kwota bez oznaczeń', async () => {
    m.blad = { code: '57014', message: 'timeout' };
    expect(await czytaj('2026-05')).toMatchObject({ ok: false, braki: [BLAD_ODCZYTU_OZNACZEN], bladOdczytu: true });
  });

  it('przed wgraniem 00252 miesiąc liczy się jak bez oznaczeń', async () => {
    m.blad = { code: 'PGRST205', message: 'brak tabeli' };
    expect(await zdrowotna('2026-05')).toBe(90_000);
  });
});

/** Kwota i początek skrótu zapisane na kodzie sprzed Z-087 (ta sama sytuacja co w teście Z-086). */
it('miesiąc bez oznaczeń: ta sama kwota i ten sam skrót', async () => {
  for (const nr of ['01', '02', '03', '04', '05']) {
    faktura(`f-${nr}`, `2026-${nr}-10`, 15_000);
    wpisKpir(`w-${nr}`, `2026-${nr}-10`, 'k13', 2_000);
  }
  for (const [okres, dzien] of [['2026-02-01', '2026-03-16'], ['2026-03-01', '2026-04-16']]) {
    m.tabele.tax_settlements!.push({
      id: okres, tenant_id: 't1', okres, rodzaj: 'zus_spoleczne', wersja: 1, kwota_gr: 42_086, termin: dzien, status: 'zaplacone', wejscia_hash: 'x',
      zatwierdzone_o: `${dzien}T10:00:00Z`, zaplacone_o: dzien, spoleczne_bez_fp: 42_086,
    });
  }
  const { zdrowotna: kwota, skrot } = await policz('2026-05');
  expect([kwota, skrot]).toEqual([113_212, '3e208523d576ad73']);
});

describe('czego program nie wie', () => {
  it('uwaga stoi tylko przy składce zdrowotnej z kwotą, także bez oznaczeń', async () => {
    faktura('zwykla', '2026-04-10', 10_000);
    const lista = kwotyKlienta(await czytaj('2026-05'));
    expect(lista.filter((p) => 'uwaga' in p)).toEqual([expect.objectContaining({ rodzaj: 'zdrowotna', stan: 'kwota', uwaga: UWAGA_ZDROWOTNEJ })]);
    expect(UWAGA_ZDROWOTNEJ).toMatch(/oznaczon/);
    expect(UWAGA_ZDROWOTNEJ).toMatch(/zawiesz/);

    m.faktury = [];
    faktura('strata-po', '2026-04-10', 10_000);
    wpisKpir('koszt', '2026-03-15', 'k13', 6_000);
    expect(kwotyKlienta(await czytaj('2026-05')).filter((p) => 'uwaga' in p)).toEqual([]);
  });

  it('zakres modułu mówi o zawieszeniu', () => {
    expect(ZAKRES_V1_WARUNKI.join(' ')).toMatch(/zawieszon/);
  });
});
