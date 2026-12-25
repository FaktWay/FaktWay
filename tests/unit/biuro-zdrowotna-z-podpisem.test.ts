import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrzychodOdStycznia } from '@/lib/biuro/przychod-od-stycznia';

import { zeStanemPrzychodu } from './helpers/miesiac-klienta';

/**
 * Kto widzi składkę zdrowotną po podpisie „księgowa AI, dwa klucze” (Z-018)
 * i kiedy zamiast kwoty jest „brak” (Z-086, Z-087, Z-102). Podpis ma sama
 * zdrowotna, sekcja ZUS jeszcze nie.
 *
 * Prawdziwe: parametry i podpisy z `lib/ksiegowosc/parametry`, bramka
 * `brakujace()`, odczyt `czytajTenMiesiac` z silnikiem i oznaczeniami sprzedaży
 * rzeczy firmy, `kwotyKlienta` (jedyna droga kwoty na ekran biura), sprawdzenie
 * biura `lib/biuro/widok-kwot.ts` i odpowiedź telefonu. Atrapy: baza w pamięci,
 * profil, księgi firmy, VAT i wyłącznik modułu.
 */

const FIRMA = 'firma-1';
type Wiersz = Record<string, unknown>;
const m = vi.hoisted(() => ({ forma: 'ryczalt', etap: 'preferencyjny', przychodGr: 0, majatekGr: 0, miesiac: '10', wpisy: [] as [string, 'k7' | 'k13', number][], tabele: {} as Record<string, Record<string, unknown>[]> }));

const wersje = () => [
  { id: 'p1', validFrom: '2026-01-01', forma: m.forma, stawkaDomyslna: m.forma === 'ryczalt' ? 1200 : null, zusEtap: m.etap, zusOd: '2026-01-01', chorobowe: true, nrsZus: null, najem: false },
];
// Telefon nie pokazuje miesięcy z przyszłości, więc „dziś” jest po rozliczanych miesiącach.
vi.mock('@/lib/format/warsaw-date', async (orig) => ({ ...(await orig<typeof import('@/lib/format/warsaw-date')>()), todayInWarsaw: () => '2027-03-02' }));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({ ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()), czytajWersjeProfilu: async () => wersje() }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/vat-dane')>()),
  czytajVat: async () => ({ ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true }),
}));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajEwidencje: async (_c: unknown, _t: string, rok: number) => ({
    ok: true, wersje: wersje(), wpisy: [],
    ewidencja: {
      rok, braki: [], pominiete: [], ryczaltWRoku: true,
      // Zwykły przychód i sprzedaż auta firmowego (wpis `auto`), oba w rozliczanym miesiącu.
      wiersze: [['sprzedaz', m.przychodGr], ['auto', m.majatekGr]].filter(([, gr]) => gr).map(([id, kwotaGr], lp) => ({
        lp, dataWpisu: `${rok}-${m.miesiac}-05`, dataPrzychodu: `${rok}-${m.miesiac}-05`, dowod: `FV/${lp}`, numerKsef: null, krajKontrahenta: null, idKontrahenta: null,
        kwotaGr, stawkaPb: 1200, uwagi: null, zrodlo: { typ: 'wpis', id },
      })),
    },
  }),
}));
vi.mock('@/lib/ksiegowosc/kpir-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/kpir-dane')>()),
  czytajKpir: async (_c: unknown, _t: string, rok: number) => {
    const { zbudujKpir } = await vi.importActual<typeof import('@/lib/ksiegowosc/kpir')>('@/lib/ksiegowosc/kpir');
    const wpisy = m.wpisy.map(([data, kolumna, kwotaGr], i) => ({ id: `k${i}`, data, dokument: `RK/${i}`, kolumna, kwotaGr, opis: null })).filter((w) => w.data.startsWith(String(rok)));
    return { ok: true, wpisy: [], wersje: wersje(), kpir: zbudujKpir({ rok, faktury: [], koszty: [], wpisy, wersje: wersje() as never, kursy: new Map() }) };
  },
}));

/** Baza w pamięci: filtry `eq` i `in` działają, reszta łańcucha nic nie zmienia. */
function zapytanie(tabela: string) {
  const filtry: ((w: Wiersz) => boolean)[] = [];
  const dane = () => (m.tabele[tabela] ?? []).filter((w) => filtry.every((f) => f(w)));
  const l: Record<string, unknown> = {};
  for (const n of ['select', 'lte', 'or', 'order', 'limit', 'gte', 'not']) l[n] = () => l;
  l.eq = (k: string, v: unknown) => (filtry.push((w) => w[k] === v), l);
  l.in = (k: string, v: unknown[]) => (filtry.push((w) => v.includes(w[k])), l);
  l.range = async () => ({ data: dane(), count: dane().length, error: null });
  l.maybeSingle = async () => ({ data: dane()[0] ?? null, error: null });
  l.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: dane(), count: dane().length, error: null }).then(ok);
  return l;
}
const baza = { from: zapytanie } as unknown as SupabaseClient;
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => baza }));

const { PARAMETRY } = await import('@/lib/ksiegowosc/parametry');
const { czytajTenMiesiac } = await import('@/lib/ksiegowosc/ten-miesiac-dane');
const { monthForMobile } = await import('@/lib/api/mobile/ksiegowosc');
const { BRAK_ZDROWOTNEJ_OD_DOCHODU, kwotyKlienta, UWAGA_ZDROWOTNEJ } = await import('@/lib/biuro/kwoty-miesiaca');

const TYLKO_BIURO = 'Kwoty z tej części (składka zdrowotna) pokazujemy tylko biuru rachunkowemu, które prowadzi firmę, więc tutaj ich nie pokazujemy.';

beforeEach(() => {
  Object.assign(m, { forma: 'ryczalt', etap: 'preferencyjny', przychodGr: 0, majatekGr: 0, miesiac: '10', wpisy: [] });
  m.tabele = {
    global_feature_flags: [{ flag: 'biuroEnabled', enabled: true }],
    biuro_klienci: [{ biuro_id: 'biuro-A', tenant_id: FIRMA }],
    biuro_pracownicy: [
      { id: 'bp1', biuro_id: 'biuro-A', user_id: 'pracownik' },
      { id: 'bp2', biuro_id: 'biuro-B', user_id: 'z-innego-biura' },
    ],
    memberships: ['pracownik', 'z-innego-biura'].map((user_id) => ({ id: user_id, organization_id: FIRMA, user_id, role: 'accountant', status: 'active' })),
    tenants: [{ id: FIRMA, nip: '1234563218' }],
    tax_settlements: [],
  };
});

/** Odczyt dla osoby i to, co z niego pokazuje ekran biura. */
async function zdrowotna(miesiac: string, biuro?: string, przychodOdStycznia?: PrzychodOdStycznia) {
  m.miesiac = miesiac.slice(5);
  const dane = await czytajTenMiesiac(baza, FIRMA, miesiac, biuro ? { odbiorca: { biuro } } : {});
  return { dane, naEkranie: kwotyKlienta(zeStanemPrzychodu(dane, przychodOdStycznia)).find((p) => p.rodzaj === 'zdrowotna') };
}

it('podpis ma zdrowotna w obu latach (księgowa AI, nie atrapa), a sekcja ZUS jeszcze nie', () => {
  for (const rok of [2026, 2027]) {
    expect(PARAMETRY[rok]!.zdrowotna.sprawdzila?.kto).toMatch(/^księgowa AI, dwa klucze, R-\d{4}-v\d+$/);
    expect(PARAMETRY[rok]!.zus.sprawdzila).toBeNull();
  }
});

describe('kwotę ma tylko pracownik biura', () => {
  it.each([
    ['ryczałt, styczeń 2026 z kwot 2026 r.', '2026-01', 1_500_000],
    ['ryczałt, październik 2026', '2026-10', 4_500_000],
    ['ryczałt, równo 60 000 zł', '2026-10', 6_000_000],
  ])('%s: 498,35 zł na ekranie biura, klient i obcy pracownik bez kwoty', async (_opis, miesiac, przychodGr) => {
    m.przychodGr = przychodGr;
    expect((await zdrowotna(miesiac, 'pracownik')).naEkranie).toMatchObject({ stan: 'kwota', kwotaGr: 49_835, uwaga: UWAGA_ZDROWOTNEJ });
    for (const slowa of [/tylko przychód zapisany w FaktWay/, /zawieszona/, /poprzedniego roku/, /emeryturę/, /etat/]) expect(UWAGA_ZDROWOTNEJ).toMatch(slowa);

    for (const osoba of [undefined, 'z-innego-biura']) {
      const { dane, naEkranie } = await zdrowotna(miesiac, osoba);
      expect(naEkranie).toMatchObject({ stan: 'brak', powod: expect.stringContaining(TYLKO_BIURO) });
      expect(JSON.stringify(dane)).not.toContain('49835');
    }
    const wywolujacy = { headers: {}, org: { tenantId: FIRMA, role: 'owner' }, db: baza, user: { id: 'wlasciciel' } } as never;
    const telefon = await (await monthForMobile(wywolujacy, new Request(`https://x.test/api/mobile/v1/ksiegowosc?miesiac=${miesiac}`))).text();
    expect(telefon).toContain(TYLKO_BIURO);
    expect(telefon).not.toMatch(/49835|498,35/);
  });

  it('przy wyłączonej fladze panelu biura kwoty nie dostaje także pracownik biura', async () => {
    m.przychodGr = 4_500_000;
    m.tabele.global_feature_flags = [{ flag: 'biuroEnabled', enabled: false }];
    const { dane, naEkranie } = await zdrowotna('2026-10', 'pracownik');
    expect(naEkranie).toMatchObject({ stan: 'brak' });
    expect(JSON.stringify(dane)).not.toContain('49835');
  });
});

describe('„brak” zamiast kwoty, także dla pracownika biura', () => {
  it.each([[6_000_001], [15_000_000], [31_000_000]])('ryczałt z przychodem %i gr: bez podpisu sekcji ZUS nie wiadomo, czy próg jest dobry', async (przychodGr) => {
    m.przychodGr = przychodGr;
    expect((await zdrowotna('2026-10', 'pracownik')).naEkranie).toMatchObject({ stan: 'brak', powod: expect.stringContaining('ponad próg') });
  });

  it.each([[200_000], [4_500_000]])('etat obok, przychód %i gr: składki może nie być (art. 82 ust. 9b), a płaca minimalna stoi w sekcji ZUS bez podpisu', async (przychodGr) => {
    Object.assign(m, { etap: 'etat_obok', przychodGr });
    expect((await zdrowotna('2026-10', 'pracownik')).naEkranie).toMatchObject({ stan: 'brak', powod: expect.stringContaining('najniższej pensji na etacie') });
  });

  it('przychód sprzed współpracy nieznany (Z-121): silnik ma 498,35 zł, a klient biura „brak”; ponad 300 000 zł kwota zostaje', async () => {
    const niepewny: PrzychodOdStycznia = { stan: 'niepewny', rok: '2026', odMiesiaca: '2026-10', klucz: 'k' };
    m.przychodGr = 5_000_000;
    const { dane, naEkranie } = await zdrowotna('2026-10', 'pracownik', niepewny);
    expect(dane.ok && dane.pozycje.find((p) => p.rodzaj === 'zdrowotna')).toMatchObject({ ok: true, kwotaGr: 49_835 });
    expect(naEkranie).toMatchObject({ stan: 'brak', doPotwierdzenia: niepewny });

    const { zus } = PARAMETRY[2026]!;
    zus.sprawdzila = { kto: 'test', data: '2026-12-01' };
    try {
      m.przychodGr = 40_000_000;
      expect((await zdrowotna('2026-10', 'pracownik', niepewny)).naEkranie).toMatchObject({ stan: 'kwota', kwotaGr: 149_504 });
    } finally {
      zus.sprawdzila = null;
    }
  });

  it('sprzedaż auta firmowego: nieoznaczona ponad progiem to brak, oznaczona nie wchodzi do progu', async () => {
    Object.assign(m, { przychodGr: 4_500_000, majatekGr: 2_000_000 });
    expect((await zdrowotna('2026-10', 'pracownik')).naEkranie).toMatchObject({ stan: 'brak', powod: expect.stringContaining('ponad próg') });
    m.tabele.sprzedaz_majatku = [{ id: 's1', tenant_id: FIRMA, invoice_id: null, ledger_entry_id: 'auto' }];
    expect((await zdrowotna('2026-10', 'pracownik')).naEkranie).toMatchObject({ stan: 'kwota', kwotaGr: 49_835 });
  });

  it.each(['skala', 'liniowy'].flatMap((forma) => [
    [forma, 'dochód', '2026-05', [['2026-04-10', 'k7', 1_000_000]]],
    [forma, 'strata w marcu, dochód w kwietniu', '2026-05', [['2026-03-10', 'k13', 500_000], ['2026-04-10', 'k7', 1_000_000]]],
    [forma, 'składka najniższa za luty 2027', '2027-02', [['2027-01-10', 'k7', 100_000]]],
  ] as const))('%s, %s: brak, bo program nie zna wszystkich składek i kosztów', async (forma, _opis, miesiac, wpisy) => {
    Object.assign(m, { forma, wpisy });
    const { dane, naEkranie } = await zdrowotna(miesiac, 'pracownik');
    const silnik = dane.ok ? dane.pozycje.find((p) => p.rodzaj === 'zdrowotna') : undefined;
    // Po stracie brak daje już silnik (Z-086), w pozostałych miesiącach ekran biura (Z-102).
    expect(naEkranie).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: silnik && !silnik.ok ? silnik.brak : BRAK_ZDROWOTNEJ_OD_DOCHODU });
    if (_opis.startsWith('strata')) expect(silnik).toMatchObject({ ok: false, brak: expect.stringContaining('marzec') });
  });
});
