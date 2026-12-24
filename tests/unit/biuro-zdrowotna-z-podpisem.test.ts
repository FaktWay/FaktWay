import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Kto widzi składkę zdrowotną i składki ZUS po podpisie „księgowa AI, dwa klucze” (Z-018):
 * klient nie dostaje żadnej kwoty, tylko zdanie o biurze, a kwotę dostaje
 * sprawdzony pracownik biura, które prowadzi firmę.
 *
 * Prawdziwe: parametry i podpisy z `lib/ksiegowosc/parametry`, bramka
 * `brakujace()`, odczyt `czytajTenMiesiac` z silnikiem, sprawdzenie biura
 * `lib/biuro/widok-kwot.ts` i odpowiedź telefonu. Atrapy: baza w pamięci,
 * profil, księgi firmy, VAT i wyłącznik modułu.
 */

const FIRMA = 'firma-1';
type Wiersz = Record<string, unknown>;
const m = vi.hoisted(() => ({ forma: 'ryczalt', etap: 'preferencyjny', chorobowe: true, przychodGr: 0, dzien: '10-05', tabele: {} as Record<string, Record<string, unknown>[]> }));

const wersje = () => [
  { id: 'p1', validFrom: '2026-01-01', forma: m.forma, stawkaDomyslna: m.forma === 'ryczalt' ? 1200 : null, zusEtap: m.etap, zusOd: '2026-01-01', chorobowe: m.chorobowe, nrsZus: null, najem: false },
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
      wiersze: [{
        lp: 1, dataWpisu: `${rok}-${m.dzien}`, dataPrzychodu: `${rok}-${m.dzien}`, dowod: 'FV/1', numerKsef: null, krajKontrahenta: null, idKontrahenta: null,
        kwotaGr: m.przychodGr, stawkaPb: 1200, uwagi: null, zrodlo: { typ: 'wpis', id: 'w1' },
      }],
    },
  }),
}));
vi.mock('@/lib/ksiegowosc/kpir-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/kpir-dane')>()),
  czytajKpir: async (_c: unknown, _t: string, rok: number) => {
    const { zbudujKpir } = await vi.importActual<typeof import('@/lib/ksiegowosc/kpir')>('@/lib/ksiegowosc/kpir');
    const wpisy = [{ id: 'k1', data: `${rok}-01-15`, dokument: 'RK/1', kolumna: 'k7' as const, kwotaGr: m.przychodGr, opis: null }];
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

const TYLKO_BIURO = 'Kwoty z tej części (składka zdrowotna) pokazujemy tylko biuru rachunkowemu, które prowadzi firmę, więc tutaj ich nie pokazujemy.';

beforeEach(() => {
  Object.assign(m, { forma: 'ryczalt', etap: 'preferencyjny', chorobowe: true, przychodGr: 100_000 });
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

async function zdrowotna(miesiac: string, biuro?: string) {
  const dane = await czytajTenMiesiac(baza, FIRMA, miesiac, biuro ? { odbiorca: { biuro } } : {});
  return { dane, pozycja: dane.ok ? dane.pozycje.find((p) => p.rodzaj === 'zdrowotna') : undefined };
}

describe('składka zdrowotna z podpisem z pliku: kto widzi kwotę', () => {
  it('parametry obu lat mają podpis księgowej AI, nie atrapę', () => {
    for (const rok of [2026, 2027]) expect(PARAMETRY[rok]!.zdrowotna.sprawdzila?.kto).toMatch(/^księgowa AI, dwa klucze, R-\d{4}-v\d+$/);
  });

  it.each([
    ['ryczałt, styczeń 2026 z kwot 2026 r.', 'ryczalt', '2026-01', 1_500_000, 49_835],
    ['ryczałt, do 60 tys. zł', 'ryczalt', '2026-10', 4_500_000, 49_835],
    ['ryczałt, do 300 tys. zł', 'ryczalt', '2026-10', 15_000_000, 83_058],
    ['ryczałt, ponad 300 tys. zł', 'ryczalt', '2026-10', 31_000_000, 149_504],
    ['skala, minimum za luty 2027', 'skala', '2027-02', 100_000, 44_550],
  ])('%s: pracownik biura ma kwotę, klient i obcy pracownik nie', async (_opis, forma, miesiac, przychodGr, kwotaGr) => {
    Object.assign(m, { forma, przychodGr, dzien: `${miesiac.slice(5)}-05` });
    expect((await zdrowotna(miesiac, 'pracownik')).pozycja).toMatchObject({ ok: true, kwotaGr });

    for (const osoba of [undefined, 'z-innego-biura']) {
      const { dane, pozycja } = await zdrowotna(miesiac, osoba);
      expect(pozycja?.ok ?? false).toBe(false);
      // Bez żadnej pozycji z kwotą odczyt oddaje same powody braków.
      expect(dane.ok ? [pozycja && !pozycja.ok && pozycja.brak] : dane.braki).toContain(TYLKO_BIURO);
      expect(JSON.stringify(dane)).not.toContain(String(kwotaGr));
    }

    const wywolujacy = { headers: {}, org: { tenantId: FIRMA, role: 'owner' }, db: baza, user: { id: 'wlasciciel' } } as never;
    const telefon = await (await monthForMobile(wywolujacy, new Request(`https://x.test/api/mobile/v1/ksiegowosc?miesiac=${miesiac}`))).text();
    expect(telefon).toContain(TYLKO_BIURO);
    expect(telefon).not.toContain(String(kwotaGr));
    expect(telefon.replace(/[\s\u00a0\u202f]/g, '')).not.toContain((kwotaGr / 100).toFixed(2).replace('.', ','));
  });

  it('przy wyłączonej fladze panelu biura kwoty nie dostaje także pracownik biura', async () => {
    Object.assign(m, { forma: 'ryczalt', przychodGr: 4_500_000 });
    m.tabele.global_feature_flags = [{ flag: 'biuroEnabled', enabled: false }];
    const { dane } = await zdrowotna('2026-10', 'pracownik');
    expect(JSON.stringify(dane)).not.toContain('49835');
    expect(JSON.stringify(dane)).toContain(TYLKO_BIURO);
  });
});

describe('składki ZUS z podpisem z pliku: kto widzi kwotę', () => {
  const zus = async (miesiac: string, biuro?: string) => {
    const dane = await czytajTenMiesiac(baza, FIRMA, miesiac, biuro ? { odbiorca: { biuro } } : {});
    return { dane, pozycja: dane.ok ? dane.pozycje.find((p) => p.rodzaj === 'zus_spoleczne') : undefined };
  };

  it.each([
    ['preferencyjne z chorobową, styczeń 2026', '2026-01', true, 45_618],
    ['preferencyjne z chorobową, październik 2026', '2026-10', true, 45_618],
    ['preferencyjne bez chorobowej, październik 2026', '2026-10', false, 42_086],
    ['preferencyjne bez chorobowej, styczeń 2027', '2027-01', false, 43_347],
  ])('%s: pracownik biura ma kwotę, klient i obcy pracownik nie', async (_opis, miesiac, chorobowe, kwotaGr) => {
    Object.assign(m, { chorobowe, dzien: `${miesiac.slice(5)}-05` });
    expect((await zus(miesiac, 'pracownik')).pozycja).toMatchObject({ ok: true, kwotaGr });
    for (const osoba of [undefined, 'z-innego-biura']) {
      const { dane } = await zus(miesiac, osoba);
      expect(JSON.stringify(dane)).toContain('Kwoty z tej części (składki ZUS) pokazujemy tylko biuru rachunkowemu');
      expect(JSON.stringify(dane)).not.toContain(String(kwotaGr));
    }
    const wywolujacy = { headers: {}, org: { tenantId: FIRMA, role: 'owner' }, db: baza, user: { id: 'wlasciciel' } } as never;
    const telefon = await (await monthForMobile(wywolujacy, new Request(`https://x.test/api/mobile/v1/ksiegowosc?miesiac=${miesiac}`))).text();
    expect(telefon).toContain('(składki ZUS) pokazujemy tylko biuru rachunkowemu');
    expect(telefon).not.toContain(String(kwotaGr));
    expect(telefon.replace(/[\s\u00a0\u202f]/g, '')).not.toContain((kwotaGr / 100).toFixed(2).replace('.', ','));

    m.tabele.global_feature_flags = [{ flag: 'biuroEnabled', enabled: false }];
    expect(JSON.stringify((await zus(miesiac, 'pracownik')).dane)).not.toContain(String(kwotaGr));
  });

  it.each(['2026-10', '2027-01'])('pełne składki za %s: także pracownik biura ma brak, bo nie ma stopy Funduszu Pracy', async (miesiac) => {
    m.etap = 'pelny';
    expect((await zus(miesiac, 'pracownik')).pozycja).toMatchObject({ ok: false, brak: expect.stringContaining('Fundusz Pracy') });
  });
});
