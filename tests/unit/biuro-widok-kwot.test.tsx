// @vitest-environment jsdom
import type { SupabaseClient } from '@supabase/supabase-js';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-018: kwoty modułu działalności widzi tylko pracownik biura, a w firmie
 * z biurem klient nie widzi też VAT. Cała droga od danych do wyjścia: push,
 * mail, dzwonek, strona, telefon, zatwierdzenie i karta „Odłóż na podatek”.
 *
 * Prawdziwe: `czytajTenMiesiac` z silnikiem i parametrami, oba zadania w tle,
 * strona, odpowiedzi telefonu, zapis, `lib/biuro/widok-kwot.ts` i odczyt flagi.
 * Atrapy: baza w pamięci (wiersze i filtry `eq`/`in`), podpis sekcji, ewidencja,
 * odczyt VAT, wysyłka i wyłącznik modułu. RLS tabel biura: `tests/rls-biuro.test.ts`.
 */

const FIRMA = 'firma-1';
const PRACOWNIK = 'pracownik-biura';
type Wiersz = Record<string, unknown>;

const m = vi.hoisted(() => ({
  dzis: '2026-11-02',
  tabele: {} as Record<string, Record<string, unknown>[]>,
  opcjeEwidencji: [] as unknown[],
  bledy: new Set<string>(),
  /** Tabele, których pierwszy odczyt od wyzerowania `odczyty` się udaje, a każdy następny pada. */
  bledyOdDrugiego: new Set<string>(),
  odczyty: [] as string[],
  bezPodpisu: new Set<string>(),
  modul: true,
  tryb: 'prawdziwe',
  vat: null as unknown,
  pushe: [] as { title: string; body: string }[],
  maile: [] as { tytul: string; tresc: string }[],
  dzwonki: [] as unknown[],
  sentry: vi.fn(),
  profil: {} as Record<string, unknown>,
}));

vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry, captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/format/warsaw-date', async (orig) => {
  const prawdziwe = await orig<typeof import('@/lib/format/warsaw-date')>();
  // „Dziś” z atrapy; podana chwila (np. dzień powiązania z biurem) liczy się naprawdę.
  return { ...prawdziwe, todayInWarsaw: (chwila?: Date) => (chwila ? prawdziwe.todayInWarsaw(chwila) : m.dzis) };
});
vi.mock('@/lib/ksiegowosc/parametry', async (orig) => {
  const prawdziwe = await orig<typeof import('@/lib/ksiegowosc/parametry')>();
  const { brakujaceBezPodpisu } = await import('./helpers/bez-podpisu');
  return {
    ...prawdziwe,
    // Podpis księgowej w atrapie: sekcje z `bezPodpisu` są w stanie sprzed podpisu, reszta ma podpis.
    // Podpisy z pliku, bez atrapy: biuro-zdrowotna-z-podpisem.test.ts.
    brakujace: (rok: number, sekcje: Parameters<typeof prawdziwe.brakujace>[1]) => brakujaceBezPodpisu(prawdziwe, rok, sekcje).filter((b) => m.bezPodpisu.has(b.sekcja)),
  };
});
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()),
  czyKsiegowoscWlaczona: async () => ({ wlaczony: m.modul }),
}));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/vat-dane')>()),
  czytajVat: async () => m.vat,
}));
vi.mock('@/lib/invoices/vat-exemption', async (orig) => ({
  ...(await orig<typeof import('@/lib/invoices/vat-exemption')>()),
  readTenantVatExemption: async () => null,
}));
const PROFIL_PODSTAWA = {
  id: 'p1', validFrom: '2026-01-01', forma: 'ryczalt' as const, stawkaDomyslna: 1200, zusEtap: 'preferencyjny' as const,
  zusOd: '2026-01-01', chorobowe: true, nrsZus: null, najem: false,
};
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()),
  czytajWersjeProfilu: async () => [{ ...PROFIL_PODSTAWA, ...m.profil }],
}));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajEwidencje: async (_c: unknown, _t: string, rok: number, opcje: unknown) => {
    m.opcjeEwidencji.push(opcje);
    const dzien = `${rok}-10-20`;
    return {
      ok: true, wersje: [PROFIL_PODSTAWA], wpisy: [],
      ewidencja: {
        rok, braki: [], pominiete: [], ryczaltWRoku: true,
        wiersze: [{
          lp: 1, dataWpisu: dzien, dataPrzychodu: dzien, dowod: 'FV/1', numerKsef: null, krajKontrahenta: null, idKontrahenta: null,
          kwotaGr: 1_500_000, stawkaPb: 1200, uwagi: null, zrodlo: { typ: 'wpis', id: 'w1' },
        }],
      },
    };
  },
}));
vi.mock('@/lib/ksiegowosc/kpir-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/kpir-dane')>()),
  czytajKpir: async (_c: unknown, _t: string, rok: number) => {
    const { zbudujKpir } = await vi.importActual<typeof import('@/lib/ksiegowosc/kpir')>('@/lib/ksiegowosc/kpir');
    const wersje = [{ ...PROFIL_PODSTAWA, ...m.profil }] as never;
    const wpisy = Array.from({ length: 12 }, (_, i) => ({
      id: `k${i}`, data: `${rok}-${String(i + 1).padStart(2, '0')}-15`, dokument: `RK/${i}`, kolumna: 'k7' as const, kwotaGr: 1_234_500, opis: null,
    }));
    return { ok: true, kpir: zbudujKpir({ rok, faktury: [], koszty: [], wpisy, wersje, kursy: new Map() }), wpisy: [], wersje };
  },
}));
vi.mock('@/lib/push/sender', () => ({
  sendPushToTenant: async (_t: string, _typ: string, p: { title: string; body: string }) => {
    m.pushe.push(p);
    return { sent: 1, failed: 0 };
  },
}));
vi.mock('@/lib/email/send', () => ({
  sendTerminRozliczeniaEmail: async (_e: string, p: { tytul: string; tresc: string }) => {
    m.maile.push(p);
    return { sent: true, messageId: 'm1' };
  },
}));
vi.mock('@/lib/dashboard/cash-flow', async (orig) => ({
  ...(await orig<typeof import('@/lib/dashboard/cash-flow')>()),
  getCashFlowData: async () => ({ taxEstimate: { amount: 190, label: 'Szac. podatek od 1 stycznia', subtitle: '19% liniowy', fullYear: true } }),
}));
vi.mock('@/lib/dashboard/inflows', async (orig) => ({ ...(await orig<typeof import('@/lib/dashboard/inflows')>()), getInflows: async () => [] }));
vi.mock('@/lib/dashboard/costs', async (orig) => ({ ...(await orig<typeof import('@/lib/dashboard/costs')>()), getCostsWithKsefPurchases: async () => [] }));
vi.mock('@/lib/demo/tryb-danych', async (orig) => ({
  ...(await orig<typeof import('@/lib/demo/tryb-danych')>()),
  kontekstDanych: async (c: { supabase: unknown; tenantId: string }) => ({ ...c, tryb: m.tryb }),
}));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ tenantId: FIRMA, role: 'owner', supabase: baza }) }));
// Linie pierścienia rysuje wykres (puste w renderze statycznym), więc atrapa karty wypisuje je jako tekst.
vi.mock('@/components/przeplywy/finora-1do1/statistics-savings-goal-card', () => {
  const Karta = (p: { title: string; subtitle: string; lines: string[]; caption: string }) => <p>{[p.title, p.subtitle, ...p.lines, p.caption].join(' | ')}</p>;
  return { default: Karta, StatisticsSavingsGoalCard: Karta };
});
vi.mock('@/components/ksiegowosc/ten-miesiac-akcje', () => ({
  // Pola komponentów przeglądarki idą do klienta w ładunku strony, więc atrapy wypisują je w całości.
  ZatwierdzMiesiac: (p: object) => <button>{JSON.stringify(p)}</button>,
  ZaplaconeRozliczenie: (p: object) => <i>{JSON.stringify(p)}</i>,
  ZaplataReczna: (p: object) => <i>{JSON.stringify(p)}</i>,
}));
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: () => null }));
vi.mock('@/components/ksiegowosc/vat-akcje', () => ({ NadwyzkaPoprzednia: (p: object) => <span data-pole-nadwyzki>{JSON.stringify(p)}</span> }));

/** Baza w pamięci: filtry `eq` i `in` działają, reszta łańcucha nic nie zmienia. */
function zapytanie(tabela: string) {
  const filtry: ((w: Wiersz) => boolean)[] = [];
  let zmiana: Wiersz | null = null;
  const wynik = () => {
    m.odczyty.push(tabela);
    const kolejny = m.odczyty.filter((t) => t === tabela).length > 1;
    if (m.bledy.has(tabela) || (kolejny && m.bledyOdDrugiego.has(tabela))) return { data: null, count: null, error: { code: 'XX000', message: `awaria ${tabela}` } };
    const data = (m.tabele[tabela] ?? []).filter((w) => filtry.every((f) => f(w)));
    if (zmiana) for (const w of data) Object.assign(w, zmiana);
    return { data, count: data.length, error: null };
  };
  const l: Record<string, unknown> = {};
  for (const n of ['select', 'lte', 'or', 'order', 'limit', 'gte', 'not']) l[n] = () => l;
  l.eq = (k: string, v: unknown) => (filtry.push((w) => w[k] === v), l);
  l.in = (k: string, v: unknown[]) => (filtry.push((w) => v.includes(w[k])), l);
  l.update = (z: Wiersz) => ((zmiana = z), l);
  l.insert = async (w: Wiersz | Wiersz[]) => {
    (m.tabele[tabela] ??= []).push(...(Array.isArray(w) ? w : [w]));
    return { error: null };
  };
  l.range = async () => wynik();
  l.maybeSingle = async () => {
    const w = wynik();
    if ((w.data?.length ?? 0) > 1) return { data: null, error: { code: 'PGRST116', message: 'więcej niż jeden wiersz' } };
    return { data: w.data?.[0] ?? null, error: w.error };
  };
  l.then = (ok: (v: unknown) => unknown) => Promise.resolve(wynik()).then(ok);
  return l;
}
const baza = {
  from: zapytanie,
  rpc: async (_fn: string, args: unknown) => (m.dzwonki.push(args), { data: 1, error: null }),
  auth: { admin: { getUserById: async () => ({ data: { user: { email: 'wlasciciel@faktway.test' } }, error: null }) } },
} as unknown as SupabaseClient;
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => baza }));

const { firmaMaBiuro, VAT_BEZ_DOSTEPU, VAT_POLICZY_BIURO, widziKwotyBiura } = await import('@/lib/biuro/widok-kwot');
const { progNajmuZParametrow } = await import('@/lib/ksiegowosc/ewidencja-dane');
const { czytajTenMiesiac } = await import('@/lib/ksiegowosc/ten-miesiac-dane');
const { BLAD_ODCZYTU_VAT } = await import('@/lib/ksiegowosc/vat-dane');
const { terminyNaDzis } = await import('@/lib/ksiegowosc/przypomnienia');
const { zatwierdzMiesiac } = await import('@/lib/ksiegowosc/ten-miesiac-zapis');
const { powiadomOWyliczeniu } = await import('@/lib/jobs/runners/ksiegowosc-miesiac');
const { przypomnijOTerminie } = await import('@/lib/jobs/runners/ksiegowosc-terminy');
const { monthForMobile } = await import('@/lib/api/mobile/ksiegowosc');
const { cashFlowForMobile } = await import('@/lib/api/mobile/przeplywy');
const { PierscienSlot } = await import('@/components/przeplywy/finora-1do1/sloty');
const { default: TenMiesiacPage } = await import('@/app/(dashboard)/reports/ten-miesiac/page');
const { formatPlMoney } = await import('@/lib/format/pl');

const MIESIAC = '2026-10';
const VAT_GR = 494_500;
const vatZKwota = (doZaplatyGr = VAT_GR) => ({
  ok: true, miesiac: MIESIAC, nadwyzka: { zl: 0, zrodlo: 'klient' }, wysylki: [],
  wynik: { ok: true, naleznyGr: 690_000, nadwyzkaPoprzedniaGr: 0, naliczonyGr: 195_500, doZaplatyGr, nadwyzkaNaNastepnyGr: 0, liczbaSprzedazy: 1, liczbaZakupow: 1 },
});
const VAT_NADWYZKA = { ok: true, miesiac: MIESIAC, nadwyzka: null, wysylki: [], wynik: null };
const VAT_Z_BRAKIEM = { ...vatZKwota(), wynik: { ok: false, brak: 'Faktury z brakami.' } };
const ZWOLNIONA = { ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true };

/** Domyślnie biuro prowadzi firmę od sierpnia, więc październik z testów niżej jest już jego miesiącem. */
const firmaZBiurem = (powiazanoO: unknown = '2026-09-10T08:00:00Z') => {
  m.tabele.global_feature_flags = [{ flag: 'biuroEnabled', enabled: true }];
  m.tabele.biuro_klienci = [{ biuro_id: 'biuro-A', tenant_id: FIRMA, created_at: powiazanoO }];
};
const firmaBezBiura = () => {
  m.tabele.global_feature_flags = [{ flag: 'biuroEnabled', enabled: true }];
  m.tabele.biuro_klienci = [{ biuro_id: 'biuro-A', tenant_id: 'inna-firma', created_at: '2026-09-10T08:00:00Z' }];
};
const biuroPrzyWylaczonejFladze = () => {
  firmaZBiurem();
  m.tabele.global_feature_flags = [{ flag: 'biuroEnabled', enabled: false }];
};

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  m.dzis = '2026-11-02';
  m.tabele = {
    biuro_pracownicy: [
      { id: 'bp1', biuro_id: 'biuro-A', user_id: PRACOWNIK },
      { id: 'bp2', biuro_id: 'biuro-B', user_id: 'z-innego-biura' },
      { id: 'bp3', biuro_id: 'biuro-A', user_id: 'bez-czlonkostwa' },
      { id: 'bp4', biuro_id: 'biuro-A', user_id: 'zawieszony' },
    ],
    memberships: [
      { id: 'c1', organization_id: FIRMA, user_id: 'wlasciciel', role: 'owner', status: 'active' },
      { id: 'c2', organization_id: FIRMA, user_id: PRACOWNIK, role: 'accountant', status: 'active' },
      { id: 'c3', organization_id: FIRMA, user_id: 'z-innego-biura', role: 'accountant', status: 'active' },
      { id: 'c4', organization_id: FIRMA, user_id: 'zawieszony', role: 'accountant', status: 'suspended' },
      { id: 'c5', organization_id: 'inna-firma', user_id: 'bez-czlonkostwa', role: 'accountant', status: 'active' },
    ],
    tenants: [{ id: FIRMA, nip: '1234563218' }],
    tax_settlements: [],
    tax_notifications: [],
  };
  firmaZBiurem();
  m.bledy = new Set();
  m.bledyOdDrugiego = new Set();
  m.odczyty = [];
  m.opcjeEwidencji = [];
  m.bezPodpisu = new Set();
  m.modul = true;
  m.tryb = 'prawdziwe';
  m.vat = ZWOLNIONA;
  m.pushe = [];
  m.maile = [];
  m.dzwonki = [];
  m.profil = {};
  m.sentry.mockClear();
});

const dlaBiura = (userId = PRACOWNIK) => czytajTenMiesiac(baza, FIRMA, MIESIAC, { odbiorca: { biuro: userId } });
/** Wszystkie kwoty miesiąca, jakie widzi pracownik biura (tekst jak w pushu i na stronie). */
async function kwotyBiura(): Promise<{ gr: number[]; teksty: string[] }> {
  const dane = await dlaBiura();
  if (!dane.ok) throw new Error(dane.braki.join(' '));
  const gr = dane.pozycje.flatMap((p) => (p.ok && p.kwotaGr > 0 ? [p.kwotaGr] : []));
  return { gr, teksty: gr.map((k) => formatPlMoney(k / 100)) };
}
const bezBialych = (t: string) => t.replace(/[\s\u00a0\u202f]/g, '');
const kwotyW = (tekst: string, teksty: string[]) => teksty.filter((k) => bezBialych(tekst).includes(bezBialych(k)));
const strona = async (miesiac = MIESIAC) =>
  renderToStaticMarkup(await TenMiesiacPage({ searchParams: Promise.resolve({ month: String(Number(miesiac.slice(5))), year: miesiac.slice(0, 4) }) } as never));
const wywolujacy = { headers: {}, org: { tenantId: FIRMA, role: 'owner' }, db: baza, user: { id: 'wlasciciel' } } as never;
const telefon = async (miesiac = MIESIAC) => (await monthForMobile(wywolujacy, new Request(`https://x.test/api/mobile/v1/ksiegowosc?miesiac=${miesiac}`))).json();
const kartaStrony = async (tryb: 'prawdziwe' | 'przyklad' = 'prawdziwe') =>
  renderToStaticMarkup(await PierscienSlot({ supabase: baza as never, tenantId: FIRMA, nowIso: '2026-10-31T10:00:00Z', tryb, kosztyKsefOd: null }));
const kartaTelefonu = async () => (await (await cashFlowForMobile(wywolujacy, new Date('2026-10-31T10:00:00Z'))).json()).pierscien;
/** Pozycja VAT z kwotą i skrótem, jaką widzi firma bez biura; po niej firma znów ma biuro. */
const vatJawny = async () => {
  firmaBezBiura();
  const dane = await czytajTenMiesiac(baza, FIRMA, MIESIAC);
  firmaZBiurem();
  const vat = dane.ok ? dane.pozycje.find((p) => p.rodzaj === 'vat') : undefined;
  return vat?.ok ? vat : null;
};
const zatwierdz = (skroty: Record<string, string> = {}) => zatwierdzMiesiac({ client: baza, tenantId: FIRMA, userId: 'wlasciciel' }, { miesiac: MIESIAC, skroty });
const wyczyscWysylki = () => {
  m.tabele.tax_notifications = [];
  m.pushe = [];
  m.maile = [];
  m.dzwonki = [];
};
const przypomnij = async (dzis: string, opcje = {}) => {
  m.dzis = dzis;
  const [t] = terminyNaDzis(dzis);
  return przypomnijOTerminie(baza, FIRMA, t, opcje);
};
const kanaly: [string, () => string][] = [
  ['push', () => JSON.stringify(m.pushe)],
  ['mail', () => JSON.stringify(m.maile)],
  ['dzwonek', () => JSON.stringify(m.dzwonki)],
];
const PIEC_DNI_PRZED_ZUS = '2026-11-15';
const PIEC_DNI_PRZED_VAT = '2026-11-20';

describe('sekcje z podpisem: właściciel nie dostaje kwot podatku i składek', () => {
  it('kontrola: pracownik biura widzi trzy kwoty, więc testy niżej mają czego szukać', async () => {
    expect((await kwotyBiura()).gr).toHaveLength(3);
  });

  it.each([['firma z biurem', firmaZBiurem], ['firma bez biura', firmaBezBiura]])('%s: push o wyliczonym miesiącu nie wychodzi', async (_n, ustaw) => {
    ustaw();
    expect(await powiadomOWyliczeniu(baza, FIRMA, MIESIAC)).toBe('pominiete');
    expect(m.pushe).toEqual([]);
  });

  it.each(kanaly.flatMap(([kanal, tresc]) => [
    { kanal, tresc, firma: 'firma z biurem', ustaw: firmaZBiurem },
    { kanal, tresc, firma: 'firma bez biura', ustaw: firmaBezBiura },
  ]))('przypomnienie o terminie, $firma, $kanal: wychodzi bez żadnej z kwot', async ({ tresc, ustaw }) => {
    const { teksty } = await kwotyBiura();
    ustaw();
    expect(await przypomnij(PIEC_DNI_PRZED_ZUS)).toBe('wyslane');
    expect(tresc()).toContain('składki społeczne');
    expect(kwotyW(tresc(), teksty)).toEqual([]);
    expect(tresc()).not.toMatch(/\d zł/);
  });

  it.each([['firma z biurem', firmaZBiurem], ['firma bez biura', firmaBezBiura]])('%s: strona, telefon i zatwierdzenie bez kwot', async (_n, ustaw) => {
    const { teksty, gr } = await kwotyBiura();
    ustaw();
    const html = await strona();
    expect(kwotyW(html, teksty)).toEqual([]);
    expect(html).toContain('pokazujemy tylko biuru rachunkowemu');
    expect(html).not.toContain('nie liczymy');
    const odpowiedz = await telefon();
    expect(odpowiedz.wlaczona).toBe(true);
    for (const k of gr) expect(JSON.stringify(odpowiedz)).not.toContain(String(k));
    expect(await zatwierdz()).toMatchObject({ success: false });
    expect(m.tabele.tax_settlements).toEqual([]);
  });
});

describe('Z-021: styczeń 2027 w stanie sprzed podpisu zdrowotnej, od danych do strony i telefonu', () => {
  const STYCZEN = '2027-01';
  const ekrany = async () => [
    renderToStaticMarkup(await TenMiesiacPage({ searchParams: Promise.resolve({ month: '1', year: '2027' }) } as never)),
    await (await monthForMobile(wywolujacy, new Request(`https://x.test/api/mobile/v1/ksiegowosc?miesiac=${STYCZEN}`))).text(),
  ];
  beforeEach(() => {
    m.dzis = '2027-02-02';
    m.vat = vatZKwota();
    firmaBezBiura();
    m.bezPodpisu = new Set(['zdrowotna']);
  });

  it('ryczałt: brak z rokiem 2027, bez roku składkowego i bez kwoty z 2026 r.; pracownik biura też ma brak', async () => {
    for (const ekran of await ekrany()) {
      expect(ekran).toContain('Stawki na 2027 r. (składka zdrowotna)');
      expect(ekran).toContain('stawek na 2027 r.');
      expect(ekran).not.toMatch(/roku składkowego|Stawki na 2026|498,35|49835/);
    }
    m.bezPodpisu = new Set();
    firmaZBiurem();
    const dane = await czytajTenMiesiac(baza, FIRMA, STYCZEN, { odbiorca: { biuro: PRACOWNIK } });
    expect(dane.ok && dane.pozycje.find((p) => p.rodzaj === 'zdrowotna')).toMatchObject({ ok: false, brak: expect.stringContaining('nie są jeszcze ogłoszone') });
  });

  it.each(['skala', 'liniowy'])('%s: dalej rok składkowy od lutego 2026 r.', async (forma) => {
    m.profil = { forma, stawkaDomyslna: null };
    for (const ekran of await ekrany()) {
      expect(ekran).toContain('Stawki na 2026 r. (składka zdrowotna)');
      expect(ekran).toContain('roku składkowego od lutego 2026 r. do stycznia 2027 r.');
    }
  });
});

describe.each(['skala', 'liniowy'])('forma %s: zaliczka PIT i zdrowotna od dochodu', (forma) => {
  beforeEach(() => {
    m.profil = { forma, stawkaDomyslna: null };
  });

  it('pracownik biura widzi kwoty, a klient nie: strona, telefon, push o miesiącu i przypomnienie', async () => {
    const dane = await dlaBiura();
    expect(dane.ok && dane.pozycje.map((p) => [p.rodzaj, p.ok])).toEqual([['pit', true], ['zus_spoleczne', true], ['zdrowotna', true]]);
    const { teksty, gr } = await kwotyBiura();
    expect(gr).toHaveLength(3);
    // Z VAT firmy bez biura strona ma pozycje z brakami i stopki, a nie sam komunikat miesiąca.
    for (const [ustaw, vat] of [[firmaZBiurem, ZWOLNIONA], [firmaZBiurem, vatZKwota()], [firmaBezBiura, vatZKwota()]] as const) {
      ustaw();
      m.vat = vat;
      expect(kwotyW(await strona(), teksty)).toEqual([]);
      const odpowiedz = JSON.stringify(await telefon());
      for (const k of gr) expect(odpowiedz).not.toContain(String(k));
      await powiadomOWyliczeniu(baza, FIRMA, MIESIAC);
      expect(kwotyW(JSON.stringify(m.pushe), teksty)).toEqual([]);
    }
    m.tabele.tax_notifications = [];
    expect(await przypomnij(PIEC_DNI_PRZED_ZUS)).toBe('wyslane');
    for (const [, tresc] of kanaly) expect(kwotyW(tresc(), teksty)).toEqual([]);
  });
});

describe('kwoty podatku i składek zapisane wcześniej w rozliczeniach', () => {
  const RODZAJE = ['ryczalt', 'pit', 'zus_spoleczne', 'zdrowotna'];
  const KWOTY = [111_101, 222_202, 333_303, 444_404];
  const TEKSTY = KWOTY.map((k) => formatPlMoney(k / 100));
  const zapisane = (status: string, reczna = false) => {
    m.tabele.tax_settlements = RODZAJE.map((rodzaj, i) => ({
      id: `z${i}`, tenant_id: FIRMA, okres: `${MIESIAC}-01`, rodzaj, wersja: 1, kwota_gr: KWOTY[i], termin: '2026-11-20', status, wejscia_hash: 'a'.repeat(64),
      zatwierdzone_o: '2026-11-03T10:00:00Z', zaplacone_o: status === 'zaplacone' ? '2026-11-04' : null, spoleczne_bez_fp: 0, reczna,
    }));
  };
  const przypadki = ([['z biurem', firmaZBiurem], ['bez biura', firmaBezBiura]] as const).flatMap(([firma, ustaw]) =>
    ['ryczalt', 'liniowy'].flatMap((forma) => ['zatwierdzone', 'zaplacone'].map((status) => ({ firma, ustaw, forma, status }))),
  );

  it.each(przypadki)('firma $firma, $forma, $status: nie ma ich na stronie, w telefonie, pushu, mailu ani dzwonku', async ({ ustaw, forma, status }) => {
    if (forma === 'liniowy') m.profil = { forma, stawkaDomyslna: null };
    ustaw();
    zapisane(status);
    // Miesiąc bez żadnej kwoty i miesiąc z kwotą VAT: dwie różne gałęzie strony i telefonu.
    for (const vat of [ZWOLNIONA, vatZKwota()]) {
      m.vat = vat;
      const wyjscia = (await strona()) + JSON.stringify(await telefon());
      expect(kwotyW(wyjscia, TEKSTY)).toEqual([]);
      for (const k of KWOTY) expect(wyjscia).not.toContain(String(k));
      wyczyscWysylki();
      const wynik = await przypomnij(PIEC_DNI_PRZED_ZUS);
      if (status === 'zatwierdzone') expect(wynik).toBe('wyslane');
      for (const [, tresc] of kanaly) expect(tresc()).not.toMatch(/\d zł/);
    }
  });

  it.each([
    ['zapłata, którą klient sam wpisał z PUE ZUS', () => zapisane('zaplacone', true)],
    // Od Z-065 tylko w firmie bez biura: w miesiącu biura znika każda wersja z wyliczenia modułu.
    ['wersja przy sekcji bez podpisu w firmie bez biura, jak przed Z-018', () => (firmaBezBiura(), zapisane('zaplacone'), (m.bezPodpisu = new Set(['ryczalt', 'skala', 'liniowy', 'zus', 'zdrowotna'])))],
  ])('zostaje na stronie i w telefonie: %s', async (_n, ustaw) => {
    ustaw();
    expect(kwotyW(await strona(), TEKSTY)).toEqual(TEKSTY);
    expect((await telefon()).historia.map((h: { kwotaGr: number }) => h.kwotaGr).sort()).toEqual(KWOTY);
  });
});

describe('odbiorca „biuro”', () => {
  it('pracownik biura firmy z aktywnym członkostwem dostaje kwoty, a ewidencja próg najmu', async () => {
    const dane = await dlaBiura();
    expect(dane.ok && dane.pozycje.map((p) => p.ok)).toEqual([true, true, true]);
    expect(m.opcjeEwidencji).toEqual([expect.objectContaining({ kwotyDlaBiura: true })]);
  });

  it.each([['z innego biura', 'z-innego-biura'], ['bez członkostwa w firmie', 'bez-czlonkostwa'], ['z zawieszonym członkostwem', 'zawieszony'], ['właściciel firmy', 'wlasciciel']])(
    'nie dostaje kwot: %s',
    async (_n, userId) => {
      expect(await dlaBiura(userId)).toMatchObject({ ok: false });
      m.vat = vatZKwota();
      const zVat = await dlaBiura(userId);
      expect(zVat.ok && zVat.pozycje.some((p) => p.ok)).toBe(false);
      expect(zVat.ok && zVat.pozycje.find((p) => p.rodzaj === 'vat')).toMatchObject({ brak: VAT_BEZ_DOSTEPU });
      expect(m.opcjeEwidencji.every((o) => (o as { kwotyDlaBiura: boolean }).kwotyDlaBiura === false)).toBe(true);
    },
  );

  it('wyłączona flaga: pracownik biura nie dostaje kwot', async () => {
    biuroPrzyWylaczonejFladze();
    expect(await dlaBiura()).toMatchObject({ ok: false });
    m.vat = vatZKwota();
    const zVat = await dlaBiura();
    expect(zVat.ok && zVat.pozycje.some((p) => p.ok)).toBe(false);
  });

  it.each(['global_feature_flags', 'biuro_klienci', 'biuro_pracownicy', 'memberships'])('błąd odczytu %s: bez kwot, bez wyjątku, z wpisem w Sentry', async (tabela) => {
    m.bledy.add(tabela);
    expect(await dlaBiura()).toMatchObject({ ok: false });
    expect(m.sentry).toHaveBeenCalledTimes(1);
    expect(await widziKwotyBiura(FIRMA, PRACOWNIK)).toBe(false);
  });

  it('sekcja bez podpisu nie daje kwoty także pracownikowi biura', async () => {
    m.bezPodpisu.add('zus');
    const dane = await dlaBiura();
    if (!dane.ok) throw new Error(dane.braki.join(' '));
    expect(dane.pozycje.find((p) => p.rodzaj === 'zus_spoleczne')).toMatchObject({ ok: false, brak: expect.stringContaining('czekają na sprawdzenie przez księgową') });
    expect(dane.pozycje.filter((p) => p.ok).map((p) => p.rodzaj)).toEqual(['ryczalt', 'zdrowotna']);
    expect(dane.wynik.skladki).toBeNull();
  });

  it('o biuro pyta tylko wtedy, gdy zmienia to wynik', async () => {
    await czytajTenMiesiac(baza, FIRMA, MIESIAC);
    m.bezPodpisu = new Set(['ryczalt', 'zus', 'zdrowotna']);
    await dlaBiura();
    expect(m.odczyty.filter((t) => t !== 'tax_settlements')).toEqual([]);
  });
});

describe('przychód z najmu', () => {
  it('próg najmu z podpisaną sekcją: klient dostaje brak, pracownik biura próg', () => {
    expect(progNajmuZParametrow(2026)).toEqual({ brak: expect.stringContaining('pokazujemy tylko biuru rachunkowemu'), zasloniety: true });
    expect(progNajmuZParametrow(2026, true)).toMatchObject({ progGr: expect.any(Number) });
    m.bezPodpisu.add('ryczalt');
    expect(progNajmuZParametrow(2026, true)).toEqual({ brak: expect.stringContaining('czekają na sprawdzenie') });
  });
});

describe('VAT klienta w firmie z biurem', () => {
  const VAT_TEKST = '4 945,00';
  type Wersja = { gr: number; status: string; hash?: string; reczna?: boolean };
  const wersjeVat = (...wersje: Wersja[]) => {
    m.tabele.tax_settlements = wersje.map((w, i) => ({
      id: `r${i + 1}`, tenant_id: FIRMA, okres: `${MIESIAC}-01`, rodzaj: 'vat', wersja: i + 1, kwota_gr: w.gr, termin: '2026-11-25', status: w.status,
      wejscia_hash: w.hash ?? String(i).repeat(64), zatwierdzone_o: '2026-11-03T10:00:00Z',
      zaplacone_o: w.status === 'zaplacone' ? '2026-11-04' : null, spoleczne_bez_fp: 0, reczna: w.reczna ?? false,
    }));
  };
  const zapl = (gr: number) => ({ gr, status: 'zaplacone' });
  const zatw = (gr: number) => ({ gr, status: 'zatwierdzone' });
  beforeEach(() => {
    m.vat = vatZKwota();
  });

  it('pozycja VAT zostaje z terminem i brakiem, bez kwot deklaracji i pola nadwyżki', async () => {
    const dane = await czytajTenMiesiac(baza, FIRMA, MIESIAC);
    if (!dane.ok) throw new Error(dane.braki.join(' '));
    expect(dane.pozycje.find((p) => p.rodzaj === 'vat')).toMatchObject({ ok: false, brak: VAT_POLICZY_BIURO, termin: { faktyczny: '2026-11-25' } });
    expect(dane.wynik.vat).toEqual({ wynik: null, nadwyzka: null, nadwyzkaNieznana: false });
    expect(await strona()).not.toContain('data-pole-nadwyzki');
    expect((await telefon()).nadwyzkaVat).toBeNull();
  });

  it('odczyt strony, telefonu i zatwierdzenia nie ma w sobie kwoty VAT, skrótu ani znaku, że zasłonięta składka to 0 zł', async () => {
    m.profil = { zusEtap: 'ulga_na_start', zusOd: '2026-08-01', chorobowe: false };
    const vat = (await vatJawny())!;
    expect(vat.kwotaGr).toBe(VAT_GR);
    const caly = JSON.stringify(await czytajTenMiesiac(baza, FIRMA, MIESIAC));
    for (const slad of ['vatBiura', 'bezSkladekSpolecznych', 'kwotaGr', String(VAT_GR), vat.wejsciaHash]) expect(caly).not.toContain(slad);
    const wyjscia = (await strona()) + JSON.stringify(await telefon());
    for (const slad of ['vatBiura', String(VAT_GR), vat.wejsciaHash]) expect(wyjscia).not.toContain(slad);
    // Kontrola: te pola istnieją, ale tylko na prośbę zadania o terminach.
    expect(await czytajTenMiesiac(baza, FIRMA, MIESIAC, { dlaPrzypomnienia: true })).toMatchObject({ vatBiura: { kwotaGr: VAT_GR }, bezSkladekSpolecznych: true });
  });

  it('push o wyliczonym miesiącu: VAT był jedyną kwotą, więc nie wychodzi', async () => {
    expect(await powiadomOWyliczeniu(baza, FIRMA, MIESIAC)).toBe('pominiete');
    expect(m.pushe).toEqual([]);
  });

  it.each(kanaly)('przypomnienie o VAT, %s: z datą i bez kwoty, także po wcześniejszym zatwierdzeniu z kwotą', async (_n, tresc) => {
    for (const przed of [() => undefined, () => wersjeVat(zatw(VAT_GR))]) {
      przed();
      wyczyscWysylki();
      expect(await przypomnij(PIEC_DNI_PRZED_VAT)).toBe('wyslane');
      expect(tresc()).toContain('VAT');
      expect(tresc()).toContain('25.11.2026');
      expect(tresc()).not.toMatch(/\d zł/);
    }
  });

  const przyjetyPlik = (srodowisko: string) => {
    m.tabele.jpk_submissions = [{
      id: 'w1', tenant_id: FIRMA, rodzaj: 'JPK_V7M', okres: `${MIESIAC}-01`, cel: 1, srodowisko, skrot_pliku: 'x', stan: 'przyjeta',
      deklaracja: { P_38: 0, P_48: 0, P_51: 0, P_62: 0 }, utworzono_o: '2026-11-10T10:00:00Z', zakonczono_o: '2026-11-10T10:05:00Z',
    }];
  };
  /**
   * Stany VAT przed terminem: wersje rozliczenia, wynik silnika, plik i to, czy przypomnienie wychodzi (`poZaplacie`: zdaniem
   * po oznaczonej zapłacie). Każdy stan idzie najpierw jako firma bez biura, więc tabela opisuje zachowanie sprzed Z-018.
   */
  type Stan = [stan: string, wersje: Wersja[], silnik: number | 'nadwyzka' | 'brak', plik: '' | 'test' | 'produkcja', wychodzi: 'nie' | 'tak' | 'poZaplacie'];
  const STANY: Stan[] = [
    ['z kwotą, bez wersji', [], VAT_GR, '', 'tak'],
    ['z kwotą, bez wersji, mimo przyjętego pliku', [], VAT_GR, 'test', 'tak'],
    ['0 zł, bez wersji i pliku', [], 0, '', 'tak'],
    ['0 zł, bez wersji, plik przyjęty', [], 0, 'test', 'nie'],
    ['0 zł, bez wersji, plik przyjęty w innym środowisku', [], 0, 'produkcja', 'tak'],
    ['zapłacony, bez zmiany danych', [{ ...zapl(VAT_GR), hash: 'bieżący' }], VAT_GR, '', 'nie'],
    ['zapłacony, inne dane i ta sama kwota', [zapl(VAT_GR)], VAT_GR, '', 'nie'],
    ['zapłacony, potem kwota wzrosła', [zapl(VAT_GR)], 600_000, '', 'poZaplacie'],
    ['zapłacony, potem kwota spadła', [zapl(VAT_GR)], 300_000, '', 'nie'],
    ['nowsza wersja niższa od zapłaty', [zapl(VAT_GR), zatw(300_000)], 300_000, '', 'nie'],
    ['nowsza wersja 0 zł po zapłacie', [zapl(VAT_GR), zatw(0)], 0, '', 'nie'],
    ['nowsza wersja wyższa od zapłaty', [zapl(VAT_GR), zatw(600_000)], 600_000, '', 'tak'],
    ['0 zł oznaczone jako zapłacone, bez pliku', [zapl(0)], 0, '', 'poZaplacie'],
    ['0 zł oznaczone jako zapłacone, plik przyjęty', [zapl(0)], 0, 'test', 'nie'],
    ['0 zł zatwierdzone, bez pliku', [zatw(0)], 0, '', 'tak'],
    ['0 zł zatwierdzone, plik przyjęty', [zatw(0)], 0, 'test', 'nie'],
    ['0 zł zatwierdzone, plik przyjęty, potem doszła kwota', [zatw(0)], VAT_GR, 'test', 'tak'],
    ['nieznana nadwyżka po zapłacie', [zapl(VAT_GR)], 'nadwyzka', '', 'poZaplacie'],
    ['nieznana nadwyżka po zapłacie spoza wyliczenia', [{ ...zapl(VAT_GR), reczna: true }], 'nadwyzka', '', 'nie'],
    ['nieznana nadwyżka, 0 zł zatwierdzone, plik przyjęty', [zatw(0)], 'nadwyzka', 'test', 'tak'],
    ['bez wyniku po zapłacie', [zapl(VAT_GR)], 'brak', '', 'nie'],
    ['bez wyniku, 0 zł zatwierdzone, plik przyjęty', [zatw(0)], 'brak', 'test', 'nie'],
    ['bez wyniku, 0 zł zatwierdzone, bez pliku', [zatw(0)], 'brak', '', 'tak'],
  ];
  it.each(STANY)('przypomnienie o VAT (push, mail, dzwonek) jak w firmie bez biura, tylko bez kwoty: %s', async (_n, wersje, silnik, plik, wychodzi) => {
    vi.stubEnv('JPK_MF_ENV', 'test');
    m.vat = silnik === 'nadwyzka' ? VAT_NADWYZKA : silnik === 'brak' ? VAT_Z_BRAKIEM : vatZKwota(silnik);
    if (plik) przyjetyPlik(plik);
    const jawny = await vatJawny();
    wersjeVat(...wersje.map((w) => (w.hash ? { ...w, hash: jawny!.wejsciaHash } : w)));
    const wynik = wychodzi === 'nie' ? 'pominiete' : 'wyslane';
    const czytaWysylki = async () => {
      m.odczyty = [];
      expect(await przypomnij(PIEC_DNI_PRZED_VAT)).toBe(wynik);
      return m.odczyty.includes('jpk_submissions');
    };
    firmaBezBiura();
    const bezBiura = await czytaWysylki();
    firmaZBiurem();
    wyczyscWysylki();
    // Wysyłki JPK_V7M też czyta tylko tam, gdzie firma bez biura: przy VAT 0 zł albo miesiącu bez kwot.
    expect(await czytaWysylki()).toBe(bezBiura);
    for (const [, tresc] of kanaly) {
      if (wychodzi === 'nie') {
        expect(tresc()).toBe('[]');
        continue;
      }
      expect(tresc()).toContain('25.11.2026');
      expect(tresc()).toContain(wychodzi === 'poZaplacie' ? 'Z oznaczoną zapłatą' : 'Bez oznaczonej zapłaty: VAT');
      if (wychodzi === 'poZaplacie') expect(tresc()).not.toContain('Bez oznaczonej zapłaty');
      expect(tresc()).not.toMatch(/\d zł/);
    }
  });

  it('zatwierdzenie: firma z biurem nie zapisuje VAT i słyszy o zmianie, firma bez biura zapisuje kwotę', async () => {
    const vat = (await vatJawny())!;
    expect(vat.kwotaGr).toBe(VAT_GR);
    expect(await zatwierdz({ vat: vat.wejsciaHash })).toMatchObject({ success: false, error: expect.stringContaining('zmieniły się od otwarcia') });
    expect(m.tabele.tax_settlements).toEqual([]);
    firmaBezBiura();
    expect(await zatwierdz({ vat: vat.wejsciaHash })).toEqual({ success: true, nowe: 1 });
    expect(m.tabele.tax_settlements).toEqual([expect.objectContaining({ rodzaj: 'vat', kwota_gr: VAT_GR })]);
  });

  it.each([
    ['flagi', () => m.bledy.add('global_feature_flags')],
    ['biura', () => m.bledy.add('biuro_klienci')],
    ['VAT', () => { m.vat = { ok: false, komunikat: BLAD_ODCZYTU_VAT }; }],
  ])('zatwierdzenie karty z kwotą VAT przy błędzie odczytu %s: odmowa z powodem i bez zapisu', async (_n, zepsuj) => {
    const vat = (await vatJawny())!;
    expect(vat.kwotaGr).toBe(VAT_GR);
    firmaBezBiura();
    zepsuj();
    expect(await zatwierdz({ vat: vat.wejsciaHash })).toEqual({ success: false, error: BLAD_ODCZYTU_VAT });
    expect(m.tabele.tax_settlements).toEqual([]);
  });

  it('firma bez biura z brakiem w danych VAT: strona podaje powód obok zasady biura', async () => {
    firmaBezBiura();
    m.vat = VAT_Z_BRAKIEM;
    const html = await strona();
    expect(html).toContain('Faktury z brakami.');
    expect(html).toContain('pokazujemy tylko biuru rachunkowemu');
  });

  it('ulga na start: przypomnienie nie wymienia składek społecznych, a klient nie dowiaduje się, że zasłonięta kwota to 0 zł', async () => {
    m.profil = { zusEtap: 'ulga_na_start', zusOd: '2026-08-01', chorobowe: false };
    const dane = await czytajTenMiesiac(baza, FIRMA, MIESIAC);
    if (!dane.ok) throw new Error(dane.braki.join(' '));
    expect(Object.keys(dane.pozycje.find((p) => p.rodzaj === 'zus_spoleczne')!).sort()).toEqual(['brak', 'ok', 'rodzaj', 'termin']);
    const odpowiedz = await telefon();
    expect(odpowiedz.pozycje.map((p: { kwotaGr: unknown }) => p.kwotaGr)).toEqual([null, null, null, null]);
    expect(JSON.stringify(odpowiedz)).not.toContain('bezSkladekSpolecznych');
    expect(await strona()).not.toMatch(/(?<!\d)0,00\s*zł/);
    expect(await przypomnij(PIEC_DNI_PRZED_ZUS)).toBe('wyslane');
    expect(m.pushe[0].body).toContain('składka zdrowotna');
    expect(m.pushe[0].body).not.toContain('składki społeczne');
  });

  it.each(
    [['VAT', () => { m.vat = { ok: false, komunikat: BLAD_ODCZYTU_VAT }; }], ['flagi', () => m.bledy.add('global_feature_flags')], ['biura', () => m.bledy.add('biuro_klienci')]] as [string, () => void][],
  )('ostatnia próba po błędzie odczytu %s: VAT 0 zł z przyjętym plikiem milczy, bez pliku przypomina bez kwoty', async (_n, zepsuj) => {
    vi.stubEnv('JPK_MF_ENV', 'test');
    m.vat = vatZKwota(0);
    wersjeVat(zatw(0));
    zepsuj();
    expect(await przypomnij(PIEC_DNI_PRZED_VAT, { ostatniaProba: true })).toBe('wyslane');
    for (const [, tresc] of kanaly) expect(tresc()).not.toMatch(/\d zł/);
    wyczyscWysylki();
    przyjetyPlik('test');
    expect(await przypomnij(PIEC_DNI_PRZED_VAT, { ostatniaProba: true })).toBe('pominiete');
    expect(m.pushe).toEqual([]);
  });

  // Składki społeczne w dniu ZUS przy etapie bez nich: miesiąc bez żadnej kwoty (brak albo błąd VAT) nie potwierdza, że się zaczęły.
  it.each(['ulga_na_start', 'etat_obok'].flatMap((etap) =>
    ([['kwotą', () => vatZKwota(), true], ['brakiem', () => VAT_Z_BRAKIEM, false], ['błędem odczytu', () => ({ ok: false, komunikat: BLAD_ODCZYTU_VAT }), false]] as const).flatMap(([opis, vat, liczySie]) => [
      { etap, opis, vat, podpis: 'z podpisem', skladki: false },
      { etap, opis, vat, podpis: 'bez podpisu', skladki: liczySie },
    ]),
  ))('dzień ZUS, $etap, ZUS $podpis, VAT z $opis: ta sama treść w firmie z biurem i bez', async ({ etap, vat, podpis, skladki }) => {
    m.profil = { zusEtap: etap, zusOd: '2026-08-01', chorobowe: false };
    m.vat = vat();
    if (podpis === 'bez podpisu') m.bezPodpisu = new Set(['ryczalt', 'zus', 'zdrowotna']);
    const tresci: string[] = [];
    for (const ustaw of [firmaBezBiura, firmaZBiurem]) {
      ustaw();
      wyczyscWysylki();
      expect(await przypomnij(PIEC_DNI_PRZED_ZUS)).toBe('wyslane');
      tresci.push(m.pushe[0].body);
    }
    expect(tresci[1]).toBe(tresci[0]);
    expect(tresci[0]).toContain('składka zdrowotna');
    expect(tresci[0].includes('składki społeczne')).toBe(skladki);
  });

  it('ulga na start i sekcja ZUS bez podpisu: silnik liczy na niesprawdzonych parametrach, więc przypomnienie dalej wymienia składki', async () => {
    m.profil = { zusEtap: 'ulga_na_start', zusOd: '2026-08-01', chorobowe: false };
    m.bezPodpisu.add('zus');
    expect(await przypomnij(PIEC_DNI_PRZED_ZUS)).toBe('wyslane');
    for (const [, tresc] of kanaly) expect(tresc()).toContain('składki społeczne');
  });

  it.each([['włączony', true], ['wyłączony', false]])('„Odłóż na podatek”, moduł %s: strona bez kwoty VAT i bez szacunku', async (_n, modul) => {
    m.modul = modul;
    const html = await kartaStrony();
    expect(html).toContain('Podatki policzy biuro');
    expect(html).toContain('Liczy biuro');
    expect(html).not.toMatch(/Szacunek|\d/);
  });

  it.each([['włączony', true], ['wyłączony', false]])('„Odłóż na podatek”, moduł %s: Przepływy aplikacji bez kwoty VAT i bez szacunku', async (_n, modul) => {
    m.modul = modul;
    expect(await kartaTelefonu()).toEqual({
      ok: true,
      dane: { tytul: 'Odłóż na podatek', podtytul: 'Firma ma biuro rachunkowe', procent: 0, linie: ['', 'Liczy biuro', 'bez szacunku'], podpis: 'Podatki policzy biuro' },
    });
  });

  it.each([['firma bez biura', firmaBezBiura], ['firma z biurem przy wyłączonej fladze', biuroPrzyWylaczonejFladze]])('%s: kwota VAT jak dziś na każdej drodze', async (_n, ustaw) => {
    ustaw();
    expect(await powiadomOWyliczeniu(baza, FIRMA, MIESIAC)).toBe('wyslane');
    expect(kwotyW(m.pushe[0].body, [VAT_TEKST])).toHaveLength(1);
    m.pushe = [];
    expect(await przypomnij(PIEC_DNI_PRZED_VAT)).toBe('wyslane');
    for (const [, tresc] of kanaly) expect(kwotyW(tresc(), [VAT_TEKST])).toHaveLength(1);
    expect(kwotyW(await strona(), [VAT_TEKST])).toHaveLength(1);
    expect((await telefon()).pozycje.find((p: { rodzaj: string }) => p.rodzaj === 'vat')).toMatchObject({ kwotaGr: VAT_GR });
    m.dzis = '2026-10-31';
    expect((await kartaTelefonu()).dane).toMatchObject({ linie: ['33%', expect.stringContaining('4,9'), 'do odłożenia'] });
    expect(await kartaStrony()).toContain('Szacunek za październik 2026');
    m.modul = false;
    expect((await kartaTelefonu()).dane.podpis).toBe('Szacunek: liniowy, bez ZUS');
    expect(await kartaStrony()).toContain('Szacunek: liniowy, bez ZUS');
  });

  it('tryb przykładowy: karta z danymi przykładowymi, bez pytania o biuro', async () => {
    m.tryb = 'przyklad';
    m.odczyty = [];
    expect(await kartaStrony('przyklad')).toContain('Szacunek: liniowy, bez ZUS');
    expect((await kartaTelefonu()).dane.podpis).toBe('Szacunek: liniowy, bez ZUS');
    expect(m.odczyty).toEqual([]);
  });

  it('pracownik biura widzi VAT jak dziś', async () => {
    const dane = await dlaBiura();
    if (!dane.ok) throw new Error(dane.braki.join(' '));
    expect(dane.pozycje.find((p) => p.rodzaj === 'vat')).toMatchObject({ ok: true, kwotaGr: VAT_GR });
    expect(dane.wynik.vat).toMatchObject({ nadwyzka: { zl: 0 } });
  });

  it.each(['global_feature_flags', 'biuro_klienci'])('błąd odczytu %s: kwoty VAT nie ma nigdzie, a oba zadania ponawiają próbę', async (tabela) => {
    m.bledy.add(tabela);
    await expect(firmaMaBiuro(FIRMA)).rejects.toThrow();
    const dane = await czytajTenMiesiac(baza, FIRMA, MIESIAC);
    expect(dane.ok && dane.pozycje.find((p) => p.rodzaj === 'vat')).toMatchObject({ ok: false, brak: BLAD_ODCZYTU_VAT });
    expect(m.sentry).toHaveBeenCalled();
    expect(kwotyW(await strona(), [VAT_TEKST])).toEqual([]);
    expect(JSON.stringify(await telefon())).not.toContain(String(VAT_GR));
    expect(await kartaTelefonu()).toMatchObject({ ok: false });
    expect(kwotyW(await kartaStrony(), [VAT_TEKST])).toEqual([]);
    await expect(powiadomOWyliczeniu(baza, FIRMA, MIESIAC)).rejects.toThrow('Nie udało się odczytać');
    await expect(przypomnij(PIEC_DNI_PRZED_VAT)).rejects.toThrow('Nie udało się odczytać danych VAT');
    expect(m.pushe).toEqual([]);
    // Wyjście: ostatnia próba przypomina o terminie bez kwoty.
    expect(await przypomnij(PIEC_DNI_PRZED_VAT, { ostatniaProba: true })).toBe('wyslane');
    expect(m.pushe[0].body).not.toMatch(/\d zł/);
  });

  it('sekcje bez podpisu i błąd odczytu VAT: strona dalej podaje powód przy każdej pozycji, bez kwot', async () => {
    const { teksty } = await kwotyBiura();
    expect(teksty).toHaveLength(4);
    m.bezPodpisu = new Set(['ryczalt', 'zus', 'zdrowotna']);
    m.vat = { ok: false, komunikat: BLAD_ODCZYTU_VAT };
    const html = await strona();
    for (const sekcja of ['ryczałt', 'składki ZUS', 'składka zdrowotna']) expect(html).toContain(`(${sekcja}) czekają na sprawdzenie przez księgową`);
    expect(html).toContain('Nie udało się odczytać faktur, kosztów albo rozliczeń miesiąca');
    expect(kwotyW(html, teksty)).toEqual([]);
  });

  it.each([['z podpisem', []], ['bez podpisu', ['ryczalt', 'zus', 'zdrowotna']]])('błąd samego odczytu VAT, sekcje %s: oba zadania ponawiają próbę (firma bez biura)', async (_n, bezPodpisu) => {
    firmaBezBiura();
    m.bezPodpisu = new Set(bezPodpisu);
    m.vat = { ok: false, komunikat: BLAD_ODCZYTU_VAT };
    await expect(powiadomOWyliczeniu(baza, FIRMA, MIESIAC)).rejects.toThrow('Nie udało się odczytać');
    await expect(przypomnij(PIEC_DNI_PRZED_VAT)).rejects.toThrow('Nie udało się odczytać danych VAT');
    expect(m.pushe).toEqual([]);
  });
});

describe('Z-065: dawne kwoty z modułu w miesiącu, który prowadzi biuro', () => {
  const LISTOPAD = '2026-11';
  const KWOTY: Record<string, number> = { [MIESIAC]: 511_105, [LISTOPAD]: 622_206 };
  const POWIAZANO = '2026-12-10T09:00:00Z';
  const wiersz = (miesiac: string, zmiany: Wiersz = {}) => ({
    id: `vat-${miesiac}`, tenant_id: FIRMA, okres: `${miesiac}-01`, rodzaj: 'vat', wersja: 1, kwota_gr: KWOTY[miesiac], termin: '2026-12-28', status: 'zaplacone',
    wejscia_hash: 'a'.repeat(64), zatwierdzone_o: `${miesiac}-28T10:00:00Z`, zaplacone_o: '2026-12-04', spoleczne_bez_fp: 0, reczna: false, ...zmiany,
  });
  /** Co widzi klient: tekst przy pozycjach i w historii strony oraz te same dwa miejsca odpowiedzi telefonu. */
  const widok = async (miesiac: string) => {
    const dom = new DOMParser().parseFromString(await strona(miesiac), 'text/html');
    const { pozycje, historia, ...reszta } = await telefon(miesiac);
    const vat = pozycje.find((p: { rodzaj: string }) => p.rodzaj === 'vat');
    return {
      calaStrona: dom.body.textContent ?? '',
      stronaPozycje: dom.querySelector('[aria-label="Rozliczenia do zapłaty"]')!.textContent ?? '',
      stronaHistoria: dom.querySelector('[aria-label="Wersje rozliczeń miesiąca"]')?.textContent ?? null,
      telefonPozycja: { rozliczenie: vat.rozliczenie, zaplaconoGr: vat.zaplaconoGr },
      telefonHistoria: historia as { rodzaj: string; kwotaGr: number }[],
      telefonReszta: JSON.stringify(reszta),
    };
  };
  const tekst = (gr: number) => formatPlMoney(gr / 100);
  /** Gdzie widać dawną kwotę VAT miesiąca, osobno przy pozycji i w historii; pozycja VAT ma stać na liście zawsze. */
  const dawnaKwota = async (miesiac: string) => {
    const w = await widok(miesiac);
    const widac = (tresc: string | null) => kwotyW(tresc ?? '', [tekst(KWOTY[miesiac])]).length > 0;
    return {
      pozycjaVatNaStronie: w.stronaPozycje.includes('VAT'),
      stronaPozycja: widac(w.stronaPozycje) || w.stronaPozycje.includes('Zapłacono'),
      stronaHistoria: widac(w.stronaHistoria),
      strona: widac(w.calaStrona),
      telefonPozycja: { kwotaGr: w.telefonPozycja.rozliczenie?.kwotaGr ?? null, zaplaconoGr: w.telefonPozycja.zaplaconoGr },
      telefonHistoria: w.telefonHistoria.map((h) => h.kwotaGr),
      telefonReszta: w.telefonReszta.includes(String(KWOTY[miesiac])),
    };
  };
  const UKRYTA = {
    pozycjaVatNaStronie: true, stronaPozycja: false, stronaHistoria: false, strona: false,
    telefonPozycja: { kwotaGr: null, zaplaconoGr: 0 }, telefonHistoria: [], telefonReszta: false,
  };
  const jakDzis = (miesiac: string) => ({
    pozycjaVatNaStronie: true, stronaPozycja: true, stronaHistoria: true, strona: true,
    telefonPozycja: { kwotaGr: KWOTY[miesiac], zaplaconoGr: KWOTY[miesiac] }, telefonHistoria: [KWOTY[miesiac]], telefonReszta: false,
  });

  beforeEach(() => {
    m.dzis = '2026-12-12';
    m.vat = vatZKwota();
    m.tabele.tax_settlements = [wiersz(MIESIAC), wiersz(LISTOPAD)];
    m.tabele.biuro_miesiace = [];
    firmaZBiurem(POWIAZANO);
  });

  it('firma powiązana 10 grudnia: listopad bez dawnej kwoty przy pozycji i w historii', async () => {
    expect(await dawnaKwota(LISTOPAD)).toEqual(UKRYTA);
  });

  it('firma powiązana 10 grudnia: październik jak dziś, bo to historia sprzed biura', async () => {
    expect(await dawnaKwota(MIESIAC)).toEqual(jakDzis(MIESIAC));
  });

  // 30 listopada o 23:30 UTC to w Polsce już 1 grudnia, więc biuro zaczyna od listopada, a nie od października.
  it.each([
    ['30 listopada w południe', '2026-11-30T12:00:00Z', UKRYTA],
    ['30 listopada o 23:30 UTC', '2026-11-30T23:30:00Z', jakDzis(MIESIAC)],
  ])('pierwszy miesiąc biura liczy się według czasu polskiego: %s', async (_n, powiazano, oczekiwane) => {
    firmaZBiurem(powiazano);
    expect(await dawnaKwota(MIESIAC)).toEqual(oczekiwane);
  });

  it('październik z wierszem w biuro_miesiace też nie ma dawnej kwoty, a wiersz innej firmy albo miesiąca nic nie zmienia', async () => {
    m.tabele.biuro_miesiace = [
      { id: 'bm1', tenant_id: 'inna-firma', miesiac: `${MIESIAC}-01` },
      { id: 'bm2', tenant_id: FIRMA, miesiac: '2026-09-01' },
    ];
    expect(await dawnaKwota(MIESIAC)).toEqual(jakDzis(MIESIAC));
    m.tabele.biuro_miesiace.push({ id: 'bm3', tenant_id: FIRMA, miesiac: `${MIESIAC}-01` });
    expect(await dawnaKwota(MIESIAC)).toEqual(UKRYTA);
  });

  it.each([['firma bez biura', firmaBezBiura], ['wyłączona flaga', biuroPrzyWylaczonejFladze]])('%s: oba miesiące jak dziś, także z wierszem w biuro_miesiace', async (_n, ustaw) => {
    ustaw();
    m.tabele.biuro_miesiace = [MIESIAC, LISTOPAD].map((miesiac) => ({ id: miesiac, tenant_id: FIRMA, miesiac: `${miesiac}-01` }));
    expect(await dawnaKwota(MIESIAC)).toEqual(jakDzis(MIESIAC));
    expect(await dawnaKwota(LISTOPAD)).toEqual(jakDzis(LISTOPAD));
  });

  it('zapłata wpisana ręcznie zostaje na liście i w historii, a wersja modułu obok niej znika', async () => {
    const reczna = wiersz(LISTOPAD, { id: 'wpisana-recznie', rodzaj: 'zus_spoleczne', kwota_gr: 733_307, zaplacone_o: '2026-11-30', reczna: true });
    m.tabele.tax_settlements.push(reczna);
    const w = await widok(LISTOPAD);
    expect(kwotyW(w.stronaHistoria ?? '', [tekst(733_307), tekst(KWOTY[LISTOPAD])])).toEqual([tekst(733_307)]);
    expect(w.calaStrona).toContain('Zapłacone 30.11.2026');
    expect(w.telefonHistoria.map((h) => [h.rodzaj, h.kwotaGr])).toEqual([['zus_spoleczne', 733_307]]);
    expect(JSON.parse(w.telefonReszta).zaplatyReczne).toEqual([expect.objectContaining({ id: 'wpisana-recznie' })]);
    expect(w.calaStrona + w.telefonReszta).not.toContain(String(KWOTY[LISTOPAD]));
    expect(kwotyW(w.calaStrona, [tekst(KWOTY[LISTOPAD])])).toEqual([]);
  });

  it.each(['ryczalt', 'pit', 'zus_spoleczne', 'zdrowotna'])('sekcja bez podpisu, %s: wersja z wyliczenia modułu też znika z miesiąca biura', async (rodzaj) => {
    m.bezPodpisu = new Set(['ryczalt', 'skala', 'liniowy', 'zus', 'zdrowotna']);
    m.tabele.tax_settlements = [wiersz(MIESIAC, { rodzaj }), wiersz(LISTOPAD, { rodzaj })];
    expect((await telefon(MIESIAC)).historia).toEqual([expect.objectContaining({ rodzaj, kwotaGr: KWOTY[MIESIAC] })]);
    expect((await telefon(LISTOPAD)).historia).toEqual([]);
    expect(kwotyW(await strona(LISTOPAD), [tekst(KWOTY[LISTOPAD])])).toEqual([]);
  });

  it.each([
    ['flagi', () => m.bledy.add('global_feature_flags')],
    ['powiązania z biurem', () => m.bledy.add('biuro_klienci')],
    ['miesięcy biura', () => m.bledy.add('biuro_miesiace')],
    ['dnia powiązania', () => firmaZBiurem('nie-data')],
  ])('błąd odczytu %s: bez dawnej kwoty także za październik, strona i trasa działają, a w Sentry jest wpis', async (_n, zepsuj) => {
    zepsuj();
    expect(await dawnaKwota(MIESIAC)).toEqual(UKRYTA);
    expect(m.sentry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ extra: expect.objectContaining({ krok: 'miesiac-biura' }) }));
  });

  it.each([['flagi', 'global_feature_flags'], ['powiązania z biurem', 'biuro_klienci']])(
    'firma bez biura, pada tylko kolejny odczyt %s: zapłacony VAT dalej jest zapłacony, a nie do zapłaty drugi raz',
    async (_n, tabela) => {
      firmaBezBiura();
      const wzor = await widok(MIESIAC);
      expect(wzor.stronaPozycje).toContain('Zapłacono 04.12.2026');
      for (const ekran of [strona, telefon]) {
        m.odczyty = [];
        m.bledyOdDrugiego = new Set([tabela]);
        const wynik = await ekran(MIESIAC);
        const tresc = typeof wynik === 'string' ? wynik : JSON.stringify(wynik);
        // Kwota VAT stoi na ekranie, więc obok musi stać też zapłata.
        expect(tresc).toContain(typeof wynik === 'string' ? 'Zapłacono 04.12.2026' : `"zaplaconoGr":${KWOTY[MIESIAC]}`);
        expect(tresc).not.toContain('Niezatwierdzone');
      }
    },
  );

  it('przypomnienie o VAT wychodzi z datą i bez kwoty tak samo, gdy ekran ukrywa dawną wersję i gdy ją pokazuje', async () => {
    m.tabele.tax_settlements = [wiersz(MIESIAC, { status: 'zatwierdzone', zaplacone_o: null })];
    const tresci: string[][] = [];
    for (const miesiaceBiura of [[], [{ id: 'bm1', tenant_id: FIRMA, miesiac: `${MIESIAC}-01` }]]) {
      m.tabele.biuro_miesiace = miesiaceBiura;
      m.dzis = '2026-12-12';
      expect((await telefon()).historia).toHaveLength(miesiaceBiura.length === 0 ? 1 : 0);
      wyczyscWysylki();
      expect(await przypomnij(PIEC_DNI_PRZED_VAT)).toBe('wyslane');
      tresci.push(kanaly.map(([, tresc]) => tresc()));
    }
    expect(tresci[1]).toEqual(tresci[0]);
    for (const tresc of tresci[0]) {
      expect(tresc).toContain('25.11.2026');
      expect(tresc).not.toMatch(/\d zł/);
    }
  });

  it('o miesiąc biura pyta tylko wtedy, gdy jest wersja do ukrycia', async () => {
    m.odczyty = [];
    await telefon(MIESIAC);
    expect(m.odczyty).toContain('biuro_miesiace');
    m.tabele.tax_settlements = [];
    m.odczyty = [];
    await telefon(MIESIAC);
    expect(m.odczyty).not.toContain('biuro_miesiace');
  });
});
