// @vitest-environment jsdom
import type { SupabaseClient } from '@supabase/supabase-js';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Ewidencja } from '@/lib/ksiegowosc/ewidencja';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';

import { zeStanemPrzychodu } from './helpers/miesiac-klienta';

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
  /** Tabela i ile jej odczytów od wyzerowania `odczyty` się udaje; każdy następny pada. */
  bledyPo: new Map<string, number>(),
  odczyty: [] as string[],
  /** Tabele czytane klientem z `createAdminClient`, a nie klientem podanym przez wołającego. */
  odczytySerwisowe: [] as string[],
  bezPodpisu: new Set<string>(),
  modul: true,
  tryb: 'prawdziwe',
  vat: null as unknown,
  pushe: [] as { title: string; body: string }[],
  /** Gotowe maile (HTML) z prawdziwej `sendTerminRozliczeniaEmail`, przechwycone u dostawcy; tylko z kluczem w środowisku. */
  wyslaneHtml: [] as string[],
  maile: [] as { tytul: string; tresc: string; adres: string; bezZdaniaOZaplacie?: true; miesiacBiura?: true }[],
  dzwonki: [] as unknown[],
  sentry: vi.fn(),
  profil: {} as Record<string, unknown>,
  kolejneWersje: [] as Record<string, unknown>[],
  kpirWylaczona: false,
  bladEwidencji: false,
  bezParametrow: new Set<number>(),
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
    parametryRoku: (rok: number) => (m.bezParametrow.has(rok) ? null : prawdziwe.parametryRoku(rok)),
    // Podpis księgowej w atrapie: sekcje z `bezPodpisu` są w stanie sprzed podpisu, reszta ma podpis.
    // Podpisy z pliku, bez atrapy: biuro-zdrowotna-z-podpisem.test.ts.
    brakujace: (rok: number, sekcje: Parameters<typeof prawdziwe.brakujace>[1]) => brakujaceBezPodpisu(prawdziwe, rok, sekcje).filter((b) => m.bezPodpisu.has(b.sekcja)),
  };
});
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => {
  const prawdziwyWylacznik = await orig<typeof import('@/lib/ksiegowosc/wylacznik')>();
  return {
    ...prawdziwyWylacznik,
    czyKsiegowoscWlaczona: async () => ({ wlaczony: m.modul }),
    statusObszaru: (obszar: Parameters<typeof import('@/lib/ksiegowosc/wylacznik').statusObszaru>[0]) =>
      obszar === 'kpir' && m.kpirWylaczona ? { wlaczony: false, powod: 'nie_zbudowane' } : prawdziwyWylacznik.statusObszaru(obszar),
  };
});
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
  czytajWersjeProfilu: async () => [m.profil, ...m.kolejneWersje].map((w) => ({ ...PROFIL_PODSTAWA, ...w })),
}));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajEwidencje: async (_c: unknown, _t: string, rok: number, opcje: unknown) => {
    m.opcjeEwidencji.push(opcje);
    if (m.bladEwidencji) return { ok: false, komunikat: (await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()).KOMUNIKAT_ODCZYT };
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
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: async (mail: { html: string }) => (m.wyslaneHtml.push(mail.html), { data: { id: 'm1' }, error: null }) };
  },
}));
vi.mock('@/lib/email/preferences', () => ({ canSendTo: async () => ({ ok: true }) }));
vi.mock('@/lib/email/send', async (orig) => {
  const prawdziwe = await orig<typeof import('@/lib/email/send')>();
  return {
    ...prawdziwe,
    sendTerminRozliczeniaEmail: async (...a: Parameters<typeof prawdziwe.sendTerminRozliczeniaEmail>) => {
      m.maile.push(a[1]);
      return prawdziwe.sendTerminRozliczeniaEmail(...a);
    },
  };
});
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

/** Baza w pamięci: filtry `eq` i `in` działają, przy `biuro_kwoty` także `not(…, 'is', null)` i kolejność; reszta łańcucha nic nie zmienia. */
function zapytanie(tabela: string) {
  const filtry: ((w: Wiersz) => boolean)[] = [];
  const kolejnosc: [pole: string, rosnaco: boolean][] = [];
  let zmiana: Wiersz | null = null;
  const wynik = () => {
    m.odczyty.push(tabela);
    const kolejny = m.odczyty.filter((t) => t === tabela).length > (m.bledyPo.get(tabela) ?? Infinity);
    if (m.bledy.has(tabela) || kolejny) return { data: null, count: null, error: { code: 'XX000', message: `awaria ${tabela}` } };
    const data = (m.tabele[tabela] ?? []).filter((w) => filtry.every((f) => f(w)));
    for (const [pole, rosnaco] of [...kolejnosc].reverse()) {
      data.sort((a, b) => (a[pole] === b[pole] ? 0 : (a[pole] as string) < (b[pole] as string) === rosnaco ? -1 : 1));
    }
    if (zmiana) for (const w of data) Object.assign(w, zmiana);
    return { data, count: data.length, error: null };
  };
  const l: Record<string, unknown> = {};
  for (const n of ['select', 'lte', 'or', 'order', 'limit', 'gte', 'not']) l[n] = () => l;
  l.eq = (k: string, v: unknown) => (filtry.push((w) => w[k] === v), l);
  l.gt = (k: string, v: string) => (filtry.push((w) => String(w[k]) > v), l);
  l.in = (k: string, v: unknown[]) => (filtry.push((w) => v.includes(w[k])), l);
  if (tabela === 'biuro_kwoty') {
    l.not = (k: string, _is: 'is', v: null) => (filtry.push((w) => w[k] !== v), l);
    l.order = (k: string, o: { ascending: boolean }) => (kolejnosc.push([k, o.ascending]), l);
  }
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
/** Funkcje bazy, z których strona bierze kwoty od biura (Z-166): 00246, 00273, 00250 i 00288. Kwoty i ich zmiany sprawdza `ksiegowosc-ten-miesiac-biuro`. */
const zKlientow = (args: Wiersz, kolumna: (w: Wiersz) => unknown) =>
  m.bledy.has('biuro_klienci')
    ? { data: null, error: { code: 'XX000', message: 'awaria biuro_klienci' } }
    : { data: kolumna((m.tabele.biuro_klienci ?? []).find((w) => w.tenant_id === args.p_tenant) ?? {}), error: null };
const FUNKCJE_BIURA: Record<string, (args: Wiersz) => unknown> = {
  biuro_klienta: (args) => zKlientow(args, (w) => (w.biuro_id ? [{ biuro_id: w.biuro_id, nazwa: 'Biuro testowe', logo_storage_key: null }] : [])),
  biuro_rodzaj_klienta: (args) => zKlientow(args, (w) => w.rodzaj ?? 'dzialalnosc'),
  moje_poprzednio_zaplacone: () => ({ data: [], error: null }),
  moje_wczesniej_wyslane: () => ({ data: [], error: null }),
};
const baza = {
  from: zapytanie,
  rpc: async (fn: string, args: unknown) => (FUNKCJE_BIURA[fn] ? FUNKCJE_BIURA[fn](args as Wiersz) : (m.dzwonki.push(args), { data: 1, error: null })),
  auth: { admin: { getUserById: async () => ({ data: { user: { email: 'wlasciciel@faktway.test' } }, error: null }) } },
} as unknown as SupabaseClient;
const klientSerwisowy = { ...baza, from: (tabela: string) => (m.odczytySerwisowe.push(tabela), zapytanie(tabela)) };
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => klientSerwisowy }));

const { kwotyKlienta } = await import('@/lib/biuro/kwoty-miesiaca');
const { firmaMaBiuro, VAT_BEZ_DOSTEPU, VAT_POLICZY_BIURO, VAT_POLICZYLO_BIURO, widziKwotyBiura } = await import('@/lib/biuro/widok-kwot');
const { progNajmuZParametrow } = await import('@/lib/ksiegowosc/ewidencja-dane');
const { czytajTenMiesiac, doZatwierdzenia } = await import('@/lib/ksiegowosc/ten-miesiac-dane');
const { tenMiesiac } = await import('@/lib/ksiegowosc/ten-miesiac');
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
/** Wiersz `biuro_miesiace` (00244); bez zmian taki, jaki zostaje po „Sprawdzone” przy jednym wyjątku. */
const miesiacBiura = (miesiac: string, zmiany: Wiersz = {}): Wiersz => ({
  id: `bm-${miesiac}`, tenant_id: FIRMA, miesiac: `${miesiac}-01`, sprawdzone_wyjatki: [], dokumenty_komplet_o: null, zatwierdzono_o: null, kwoty_wyslano_o: null, ...zmiany,
});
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
  m.bledyPo = new Map();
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
  m.kolejneWersje = [];
  m.kpirWylaczona = false;
  m.bladEwidencji = false;
  m.bezParametrow = new Set();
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
  m.wyslaneHtml = [];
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

/**
 * Z-071: firma bez VAT i sekcje bez podpisu, więc miesiąc nie ma pozycji, a o końcu ulgi na start (6 miesięcy,
 * art. 18 ust. 1 Prawa przedsiębiorców) mówi silnik składek. Prawdziwe: zadanie, odczyt miesiąca, silnik i treść.
 */
describe('Z-071: składki społeczne po końcu ulgi na start, firma bez VAT', () => {
  const PO_LIPCU = '2026-08-15'; // 5 dni przed terminem 20.08.2026
  const PO_CZERWCU = '2026-07-15'; // 5 dni przed terminem 20.07.2026
  const OBIE = 'składki społeczne, składka zdrowotna';
  const ulga = (zusOd: string | null = '2026-01-01'): Partial<WersjaProfilu> => ({ zusEtap: 'ulga_na_start', zusOd, chorobowe: false });
  const bezPodpisow = () => void (m.bezPodpisu = new Set(['ryczalt', 'skala', 'liniowy', 'zus', 'zdrowotna']));
  beforeEach(() => {
    firmaBezBiura();
    bezPodpisow();
    m.profil = ulga();
  });
  const zeSkladkami = (tresc: string, sa: boolean) => {
    expect(tresc).toContain('składka zdrowotna');
    expect(tresc.includes(OBIE)).toBe(sa);
    expect(tresc.includes('społeczne')).toBe(sa);
    expect(tresc).not.toMatch(/\d\s*zł/);
  };

  it.each(kanaly)('lipiec 2026 po uldze od 1.01.2026, %s: składki społeczne i zdrowotna, bez kwot', async (_n, tresc) => {
    expect(await przypomnij(PO_LIPCU)).toBe('wyslane');
    zeSkladkami(tresc(), true);
  });

  it.each([
    ['czerwiec 2026, ostatni miesiąc ulgi', PO_CZERWCU, ulga(), false],
    ['etat obok', PO_LIPCU, { zusEtap: 'etat_obok', zusOd: null }, false],
    ['ulga od 15.07.2026, zaczęta w rozliczanym miesiącu', PO_LIPCU, ulga('2026-07-15'), false],
    // Z-155: ulga od 15.01 trwa do 31.07 (R-0047-v2); wcześniej lipiec miał składki społeczne.
    ['ulga od 15.01.2026, lipiec to jej ostatni miesiąc', PO_LIPCU, ulga('2026-01-15'), false],
    ['ulga od 15.12.2025 skończona 30.06.2026', PO_LIPCU, ulga('2025-12-15'), true],
    ['ulga bez daty początku: składek nie da się policzyć', PO_LIPCU, ulga(null), true],
    ['skala (księgi to KPiR), po uldze', PO_LIPCU, { ...ulga(), forma: 'skala', stawkaDomyslna: null }, true],
    ['skala, w trakcie ulgi', PO_CZERWCU, { ...ulga(), forma: 'skala', stawkaDomyslna: null }, false],
  ])('%s', async (_n, dzis, profil, sa) => {
    m.profil = profil;
    expect(await przypomnij(dzis)).toBe('wyslane');
    for (const [, tresc] of kanaly) zeSkladkami(tresc(), sa);
  });

  it.each([['wyliczone przez moduł', false], ['spoza wyliczenia', true]])('składki społeczne oznaczone jako zapłacone nie wracają: %s', async (_n, reczna) => {
    m.tabele.tax_settlements = [{
      id: 'r1', tenant_id: FIRMA, okres: '2026-07-01', rodzaj: 'zus_spoleczne', wersja: 1, kwota_gr: 45_000, termin: '2026-08-20', status: 'zaplacone',
      wejscia_hash: 'a'.repeat(64), zatwierdzone_o: '2026-08-03T10:00:00Z', zaplacone_o: '2026-08-04', spoleczne_bez_fp: 45_000, reczna,
    }];
    expect(await przypomnij(PO_LIPCU)).toBe('wyslane');
    for (const [, tresc] of kanaly) zeSkladkami(tresc(), false);
  });

  // Z-113: sekcja ZUS bez podpisu nie robi z trwającej ulgi należnych składek (wcześniej czerwiec też je wymieniał).
  it.each([
    ['lipiec po uldze', PO_LIPCU, 'Za 5 dni, 20.08.2026, mija termin za lipiec 2026.', OBIE],
    ['czerwiec w uldze', PO_CZERWCU, 'Za 5 dni, 20.07.2026, mija termin za czerwiec 2026.', 'składka zdrowotna'],
  ])('firma z VAT, %s: o składkach społecznych mówi silnik', async (_n, dzis, poczatek, skladki) => {
    m.vat = vatZKwota();
    expect(await przypomnij(dzis)).toBe('wyslane');
    for (const [, tresc] of kanaly) expect(tresc()).toContain(`${poczatek} Bez oznaczonej zapłaty: ryczałt, ${skladki}.`);
  });

  // Z-113: miesiąc firmy z VAT, który się nie liczy (wcześniej lipiec miał samą zdrowotną).
  it.each([
    ['brakiem', () => VAT_Z_BRAKIEM],
    ['błędem odczytu', () => ({ ok: false, komunikat: BLAD_ODCZYTU_VAT })],
  ])('firma z VAT, sekcje z podpisem, VAT z %s: składki społeczne po uldze, a w trakcie ulgi nie, z biurem i bez', async (_n, vat) => {
    m.bezPodpisu = new Set();
    m.vat = vat();
    for (const ustaw of [firmaBezBiura, firmaZBiurem]) {
      for (const [dzis, skladki] of [[PO_LIPCU, OBIE], [PO_CZERWCU, 'składka zdrowotna']] as const) {
        ustaw();
        wyczyscWysylki();
        expect(await przypomnij(dzis)).toBe('wyslane');
        for (const [, tresc] of kanaly) expect(tresc()).toContain(`Bez oznaczonej zapłaty: ryczałt, ${skladki}.`);
      }
    }
  });

  // Dwa inne miesiące bez pozycji: wyłączona KPiR i ewidencja, która nie odczytała się w ostatniej próbie.
  it.each([
    ['KPiR wyłączona', { forma: 'skala', stawkaDomyslna: null }, (): void => { m.kpirWylaczona = true; }],
    ['błąd ewidencji w ostatniej próbie', {}, (): void => { m.bladEwidencji = true; }],
  ])('%s: składki społeczne po uldze, a w trakcie ulgi nie', async (_n, zmiany, ustaw) => {
    m.bezPodpisu = new Set();
    m.profil = { ...ulga(), ...zmiany };
    ustaw();
    for (const [dzis, sa] of [[PO_LIPCU, true], [PO_CZERWCU, false]] as const) {
      wyczyscWysylki();
      expect(await przypomnij(dzis, { ostatniaProba: true })).toBe('wyslane');
      for (const [, tresc] of kanaly) zeSkladkami(tresc(), sa);
    }
  });

  // Zmiana ustawień ZUS 10.07.2026: liczy się każda wersja z lipca, za swoje dni (Z-113).
  const ETAT: Partial<WersjaProfilu> = { zusEtap: 'etat_obok', zusOd: null };
  const PELNE: Partial<WersjaProfilu> = { zusEtap: 'pelny', zusOd: null };
  it.each([
    ['etat obok, potem ulga', ETAT, ulga('2026-07-10'), false],
    ['ulga trwająca do 14.07, potem etat obok', ulga('2026-01-15'), ETAT, false],
    ['data ulgi poprawiona z 15.01 na 1.02', ulga('2026-01-15'), ulga('2026-02-01'), false],
    ['pełny ZUS do 9.07, potem etat obok (Z-113)', { zusEtap: 'pelny', zusOd: null }, ETAT, true],
    ['składki preferencyjne do 9.07, potem etat obok', { zusEtap: 'preferencyjny', zusOd: '2026-01-01' }, ETAT, true],
    ['ulga od 1.01 skończona 30.06, od 10.07 etat obok', ulga('2026-01-01'), ETAT, true],
    // Z-155: ulga zaczęta w trakcie stycznia obejmuje cały lipiec (R-0047-v2); wcześniej składek za 5-9.07 nie dało się wykluczyć.
    ['ulga od 5.01, od 10.07 etat obok: tak jak przy jednej wersji ustawień', ulga('2026-01-05'), ETAT, false],
    ['data ulgi poprawiona z 1.01 na 1.02: ulga trwa', ulga('2026-01-01'), ulga('2026-02-01'), false],
    ['po uldze od 1.01 nowa ulga od 10.07: 1-9.07 są po pierwszej', ulga('2026-01-01'), ulga('2026-07-10'), true],
    ['ulga bez odpowiedzi, potem etat z odpowiedzią: pytanie o wyłączenie ulgi zostaje otwarte', { ...ulga('2026-06-01'), inneOsoby: null, wylaczenieUlg: null }, { ...ETAT, inneOsoby: 'nie', wylaczenieUlg: null }, true],
    ['odpowiedź o inne osoby w ZUS uzupełniona na „nie”', { ...ETAT, inneOsoby: null }, { ...ETAT, inneOsoby: 'nie' }, false],
    ['inne osoby w ZUS do 9.07', { ...ETAT, inneOsoby: 'tak' }, { ...ETAT, inneOsoby: 'nie' }, true],
    ['data ulgi poprawiona z 1.02 na 1.01: ulga minęła', ulga('2026-02-01'), ulga('2026-01-01'), true],
  ])('zmiana w trakcie miesiąca: %s', async (_n, przed, po, sa) => {
    m.profil = przed;
    m.kolejneWersje = [{ id: 'p2', validFrom: '2026-07-10', ...po }];
    expect(await przypomnij(PO_LIPCU)).toBe('wyslane');
    for (const [, tresc] of kanaly) zeSkladkami(tresc(), sa);
  });

  it.each([
    ['po uldze, etat obok od 1.08.2026: nie zmienia lipca', ulga(), ETAT, '2026-08-01', true],
    ['po uldze, etat obok od 31.07.2026: składki za 1-30.07 zostają (Z-113)', ulga(), ETAT, '2026-07-31', true],
    ['ulga od 15.01.2026, etat obok od 15.07.2026: wszystkie dni przed etatem są w uldze', ulga('2026-01-15'), ETAT, '2026-07-15', false],
    // Z-155: 15-30.07 to też dni ulgi od 15.01.2026 (R-0047-v2); wcześniej nie dało się ich wykluczyć.
    ['ulga od 15.01.2026, etat obok od 16.07.2026: 15.07 jest w uldze', ulga('2026-01-15'), ETAT, '2026-07-16', false],
    ['ulga od 15.01.2026, etat obok od 31.07.2026: 15-30.07 są w uldze', ulga('2026-01-15'), ETAT, '2026-07-31', false],
    ['w trakcie ulgi, pełne składki od 1.08.2026: nie zmieniają lipca', ulga('2026-06-01'), PELNE, '2026-08-01', false],
    ['w trakcie ulgi, pełne składki od 31.07.2026, ostatniego dnia miesiąca', ulga('2026-06-01'), PELNE, '2026-07-31', true],
    ['pełne składki do 30.06.2026: w lipcu już ich nie ma', PELNE, ETAT, '2026-07-01', false],
    ['pełne składki tylko 1.07.2026', PELNE, ETAT, '2026-07-02', true],
  ])('granica miesiąca: %s', async (_n, przed, po, validFrom, sa) => {
    m.profil = przed;
    m.kolejneWersje = [{ id: 'p2', validFrom, ...po }];
    expect(await przypomnij(PO_LIPCU)).toBe('wyslane');
    for (const [, tresc] of kanaly) zeSkladkami(tresc(), sa);
  });

  // Z-155 (R-0047-v2): ulga od 5.05.2026 trwa do 30.11.2026.
  const PO_LISTOPADZIE = '2026-12-16'; // 5 dni przed terminem 21.12.2026
  const PO_GRUDNIU = '2027-01-15'; // 5 dni przed terminem 20.01.2027
  it.each([['bez VAT', false], ['z VAT', true]])('Z-155: ulga od 5.05.2026, firma %s: za listopad sama zdrowotna, za grudzień obie', async (_n, zVat) => {
    if (zVat) m.vat = vatZKwota();
    m.profil = ulga('2026-05-05');
    for (const [dzis, miesiac, sa] of [[PO_LISTOPADZIE, 'listopad 2026', false], [PO_GRUDNIU, 'grudzień 2026', true]] as const) {
      wyczyscWysylki();
      expect(await przypomnij(dzis)).toBe('wyslane');
      for (const [, tresc] of kanaly) {
        expect(tresc()).toContain(miesiac);
        zeSkladkami(tresc(), sa);
      }
    }
  });

  it.each([['bez VAT', false], ['z VAT', true]])('Z-155: ulgę od 5.05.2026 zastąpił 10.11.2026 etat obok, firma %s: za listopad sama zdrowotna', async (_n, zVat) => {
    if (zVat) m.vat = vatZKwota();
    m.profil = ulga('2026-05-05');
    m.kolejneWersje = [{ id: 'p2', validFrom: '2026-11-10', ...ETAT }];
    expect(await przypomnij(PO_LISTOPADZIE)).toBe('wyslane');
    for (const [, tresc] of kanaly) {
      expect(tresc()).toContain('listopad 2026');
      zeSkladkami(tresc(), false);
    }
  });

  it('Z-113: pełne składki do 9.07.2026, potem etat obok: za sierpień sama zdrowotna, a zapłacone za lipiec nie wracają', async () => {
    m.profil = { zusEtap: 'pelny', zusOd: null };
    m.kolejneWersje = [{ id: 'p2', validFrom: '2026-07-10', ...ETAT }];
    expect(await przypomnij('2026-09-16')).toBe('wyslane'); // 5 dni przed terminem 21.09.2026
    for (const [, tresc] of kanaly) zeSkladkami(tresc(), false);
    wyczyscWysylki();
    m.tabele.tax_settlements = [{
      id: 'r1', tenant_id: FIRMA, okres: '2026-07-01', rodzaj: 'zus_spoleczne', wersja: 1, kwota_gr: 45_000, termin: '2026-08-20', status: 'zaplacone',
      wejscia_hash: 'a'.repeat(64), zatwierdzone_o: '2026-08-03T10:00:00Z', zaplacone_o: '2026-08-04', spoleczne_bez_fp: 45_000, reczna: true,
    }];
    expect(await przypomnij(PO_LIPCU)).toBe('wyslane');
    for (const [, tresc] of kanaly) zeSkladkami(tresc(), false);
  });

  // Z-113, układ 1: firma z VAT w trakcie ulgi. Podpis sekcji ZUS i biuro nie zmieniają tego, że składek społecznych nie ma.
  it.each([
    ['sekcja ZUS bez podpisu, bez biura', ['zus'], firmaBezBiura],
    ['sekcja ZUS bez podpisu, z biurem', ['zus'], firmaZBiurem],
    ['wszystkie sekcje z podpisem', [], firmaBezBiura],
  ])('Z-113: firma z VAT, ulga od 1.06.2026, %s: za lipiec sama zdrowotna', async (_n, bez, ustaw) => {
    ustaw();
    m.bezPodpisu = new Set(bez);
    m.vat = vatZKwota();
    m.profil = ulga('2026-06-01');
    expect(await przypomnij(PO_LIPCU)).toBe('wyslane');
    for (const [, tresc] of kanaly) zeSkladkami(tresc(), false);
  });

  // Z-113, układ 2: kolejka czyta VAT na nowo; dopiero ostatnia próba (dzień VAT) wysyła przypomnienie mimo błędu.
  it('Z-113: firma z VAT, po uldze, odczyt VAT zawiódł w ostatniej próbie: obie składki', async () => {
    m.bezPodpisu = new Set();
    m.vat = { ok: false, komunikat: BLAD_ODCZYTU_VAT };
    expect(await przypomnij(PO_LIPCU, { ostatniaProba: true })).toBe('wyslane');
    for (const [, tresc] of kanaly) zeSkladkami(tresc(), true);
  });

  it('Z-113: firma z VAT, po uldze, składki społeczne wpisane ręcznie jako zapłacone nie wracają', async () => {
    m.tabele.tax_settlements = [{
      id: 'r1', tenant_id: FIRMA, okres: '2026-07-01', rodzaj: 'zus_spoleczne', wersja: 1, kwota_gr: 45_000, termin: '2026-08-20', status: 'zaplacone',
      wejscia_hash: 'a'.repeat(64), zatwierdzone_o: '2026-08-03T10:00:00Z', zaplacone_o: '2026-08-04', spoleczne_bez_fp: 45_000, reczna: true,
    }];
    for (const vat of [vatZKwota(), VAT_Z_BRAKIEM]) {
      m.vat = vat;
      wyczyscWysylki();
      expect(await przypomnij(PO_LIPCU)).toBe('wyslane');
      for (const [, tresc] of kanaly) zeSkladkami(tresc(), false);
    }
  });

  it.each([
    ['ulga, potem etat obok: żadna wersja ich nie ma', ulga('2026-06-01'), ETAT, false],
    ['pełne składki do 9.07, potem etat obok', PELNE, ETAT, true],
    ['ulga od 5.01, potem etat obok: cały lipiec w uldze (Z-155)', ulga('2026-01-05'), ETAT, false],
    ['po uldze od 1.01 nowa ulga od 10.07', ulga('2026-01-01'), ulga('2026-07-10'), true],
  ])('Z-113: firma z VAT, zmiana w trakcie miesiąca: %s', async (_n, przed, po, sa) => {
    m.vat = vatZKwota();
    m.profil = przed;
    m.kolejneWersje = [{ id: 'p2', validFrom: '2026-07-10', ...po }];
    expect(await przypomnij(PO_LIPCU)).toBe('wyslane');
    for (const [, tresc] of kanaly) zeSkladkami(tresc(), sa);
    // Bez kwoty: miesiąc ze zmianą etapu silnik zawsze oddaje jako brak, nigdy jako kwotę pełnego miesiąca albo 0 zł.
    const wersje: WersjaProfilu[] = [{ ...PROFIL_PODSTAWA, ...przed }, { ...PROFIL_PODSTAWA, id: 'p2', ...po, validFrom: '2026-07-10' }];
    const ewidencja: Ewidencja = { rok: 2026, braki: [], pominiete: [], ryczaltWRoku: true, wiersze: [] };
    const silnik = tenMiesiac({ miesiac: '2026-07', wersje, platnosci: [], parametry: (await import('@/lib/ksiegowosc/parametry')).parametryRoku, ewidencja });
    expect(silnik.ok && silnik.wynik.pozycje.find((p) => p.rodzaj === 'zus_spoleczne')?.ok).toBe(false);
  });

  // Spisane na kodzie sprzed Z-113: etapy ze składkami społecznymi wymieniają je zawsze.
  it.each([
    ['pełne', { zusEtap: 'pelny', zusOd: null }],
    ['preferencyjne', { zusEtap: 'preferencyjny', zusOd: '2026-01-01' }],
  ])('Z-113: firma z VAT, składki %s: treść jak przed zmianą', async (_n, profil) => {
    m.vat = vatZKwota();
    m.profil = profil;
    for (const bez of [[], ['zus'], ['ryczalt', 'zus', 'zdrowotna']]) {
      m.bezPodpisu = new Set(bez);
      wyczyscWysylki();
      expect(await przypomnij(PO_LIPCU)).toBe('wyslane');
      for (const [, tresc] of kanaly) expect(tresc()).toContain(`Za 5 dni, 20.08.2026, mija termin za lipiec 2026. Bez oznaczonej zapłaty: ryczałt, ${OBIE}.`);
    }
  });

  it.each([['firma z biurem', firmaZBiurem], ['firma bez biura', firmaBezBiura]])('sekcje z podpisem, kwoty widzi tylko biuro, %s: tak samo', async (_n, ustaw) => {
    m.bezPodpisu = new Set();
    ustaw();
    for (const [dzis, sa] of [[PO_LIPCU, true], [PO_CZERWCU, false]] as const) {
      wyczyscWysylki();
      expect(await przypomnij(dzis)).toBe('wyslane');
      for (const [, tresc] of kanaly) zeSkladkami(tresc(), sa);
    }
  });

  // Przypomnienie czyta miesiąc jak klient, więc firma bez VAT nigdy nie ma w nim pozycji, a odpowiedź silnika nie zależy od podpisów.
  it.each(['ryczalt', 'skala', 'liniowy'].flatMap((forma) => [[forma, 'z biurem', firmaZBiurem], [forma, 'bez biura', firmaBezBiura]] as const))(
    'firma bez VAT, %s, %s: przy każdym układzie podpisów miesiąc bez pozycji i ta sama odpowiedź o składkach społecznych',
    async (forma, _n, ustaw) => {
      ustaw();
      m.profil = { ...ulga(), forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null };
      const sekcje = [forma, 'zus', 'zdrowotna'];
      for (let uklad = 0; uklad < 2 ** sekcje.length; uklad++) {
        m.bezPodpisu = new Set(sekcje.filter((_s, i) => uklad & (2 ** i)));
        const dane = await czytajTenMiesiac(baza, FIRMA, '2026-07', { dlaPrzypomnienia: true });
        expect(dane, [...m.bezPodpisu].join()).toMatchObject({ ok: false, brakSkladekSpolecznych: true });
        expect(await czytajTenMiesiac(baza, FIRMA, '2026-06', { dlaPrzypomnienia: true })).not.toHaveProperty('brakSkladekSpolecznych');
      }
    },
  );

  it('klient, telefon i strona nie dostają nowego pola', async () => {
    expect(await czytajTenMiesiac(baza, FIRMA, '2026-07', { dlaPrzypomnienia: true })).toMatchObject({ ok: false, brakSkladekSpolecznych: true });
    expect(await czytajTenMiesiac(baza, FIRMA, '2026-07')).not.toHaveProperty('brakSkladekSpolecznych');
    expect(JSON.stringify(await telefon()) + (await strona())).not.toContain('brakSkladekSpolecznych');
  });

  // Styczeń 2027 przy atrapie bez parametrów 2027: długość ulgi jest w parametrach roku, w którym się zaczęła.
  it.each([
    ['ulga od 1.10.2026 trwa', ulga('2026-10-01'), false],
    ['ulga od 1.03.2026 minęła', ulga('2026-03-01'), true],
    // Z-155: ostatni dzień tej ulgi to 31.01.2027 (R-0047-v2).
    ['ulga od 15.07.2026, styczeń to jej ostatni miesiąc', ulga('2026-07-15'), false],
    ['ulga bez daty początku', ulga(null), true],
    ['etat obok', { zusEtap: 'etat_obok', zusOd: null }, false],
  ])('rok bez parametrów, %s', async (_n, profil, sa) => {
    m.bezParametrow = new Set([2027]);
    m.profil = profil;
    expect(await przypomnij('2027-02-17')).toBe('wyslane'); // 5 dni przed terminem 22.02.2027
    for (const [, tresc] of kanaly) zeSkladkami(tresc(), sa);
  });

  it.each(['ryczalt', 'skala', 'liniowy'] as const)('silnik bez ksiąg, %s: o składkach społecznych mówi zawsze', async (forma) => {
    const { parametryRoku } = await import('@/lib/ksiegowosc/parametry');
    const wersje = [{ ...PROFIL_PODSTAWA, forma, zusEtap: 'ulga_na_start' as const }];
    const brak = (miesiac: string) => {
      const w = tenMiesiac({ miesiac, wersje, platnosci: [], parametry: parametryRoku });
      return w.brakSpolecznych;
    };
    expect([brak('2026-06'), brak('2026-07')]).toEqual([false, true]);
  });
});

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

  // Z-131: o biurze czyta tylko firma, która je ma. Przy błędzie odczytu nie wiadomo, czy je ma, więc zdanie też o nim nie mówi.
  it.each<[string, () => void, boolean]>([
    ['firma z biurem', firmaZBiurem, true],
    ['firma bez biura', firmaBezBiura, false],
    ['firma z biurem przy wyłączonej fladze', biuroPrzyWylaczonejFladze, false],
    ['błąd odczytu flagi', () => m.bledy.add('global_feature_flags'), false],
    ['błąd odczytu biura', () => m.bledy.add('biuro_klienci'), false],
  ])('%s: strona, telefon i zatwierdzenie bez kwot', async (_n, ustaw, zdanieOBiurze) => {
    const { teksty, gr } = await kwotyBiura();
    ustaw();
    const html = await strona();
    expect(kwotyW(html, teksty)).toEqual([]);
    expect(html).toContain('nie pokazujemy');
    expect(html).not.toContain('nie liczymy');
    const odpowiedz = await telefon();
    // Z-166: w firmie z biurem strona mówi, że kwot jeszcze nie wysłało, a przy błędzie, że składek nie odczytano.
    const zeSkladkami = html.includes('Kwot z tej części (składki ZUS)');
    expect(zeSkladkami).toBe(!zdanieOBiurze && m.bledy.size === 0);
    expect(html.split('Biuro jeszcze nie wysłało kwot za październik 2026.')).toHaveLength(zdanieOBiurze ? 3 : 1);
    expect(html.split('Nie udało się odczytać kwoty tej składki')).toHaveLength(m.bledy.size > 0 ? 3 : 1);
    expect(html.includes('Podatek dochodowy policzy biuro')).toBe(zdanieOBiurze);
    for (const tresc of [html, JSON.stringify(odpowiedz)]) {
      const sekcje = tresc !== html || zeSkladkami ? ['ryczałt', 'składki ZUS', 'składka zdrowotna'] : zdanieOBiurze ? [] : ['ryczałt'];
      for (const sekcja of sekcje) {
        expect(tresc).toContain(zdanieOBiurze
          ? `Kwoty z tej części (${sekcja}) pokazujemy tylko biuru rachunkowemu, które prowadzi firmę, więc tutaj ich nie pokazujemy.`
          : `Kwot z tej części (${sekcja}) tutaj nie pokazujemy.`);
      }
      expect(/biur/i.test(tresc)).toBe(zdanieOBiurze);
    }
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

  it.each([
    ['miesiąc bez żadnej kwoty', ['ryczalt', 'zus', 'zdrowotna'], ['(składki ZUS)', '(składka zdrowotna)']],
    ['miesiąc z kwotą zdrowotnej', ['zus'], ['(składki ZUS)']],
  ])('%s: biuro czyta, że stawki sprawdza FaktWay, a klient ma zdanie jak dotąd (Z-114)', async (_opis, sekcje, nazwy) => {
    m.bezPodpisu = new Set(sekcje);
    const powody = kwotyKlienta(zeStanemPrzychodu(await dlaBiura())).flatMap((p) => (p.stan === 'brak' ? [p.powod] : []));
    expect(powody).toEqual(nazwy.map((nazwa) => expect.stringContaining(`${nazwa} sprawdza jeszcze FaktWay`)));
    expect(powody.join()).not.toMatch(/księgow/i);
    // Klient firmy z biurem czyta od Z-166, że biuro nie wysłało jeszcze kwot; zdanie o stawkach ma firma bez biura.
    firmaBezBiura();
    expect(await strona()).toContain('(składki ZUS) czekają na sprawdzenie przez księgową');
  });

  it('o biuro pyta tylko wtedy, gdy zmienia to wynik, i najwyżej raz', async () => {
    m.vat = vatZKwota();
    await czytajTenMiesiac(baza, FIRMA, MIESIAC);
    expect(m.odczyty.filter((t) => t === 'biuro_klienci')).toHaveLength(1);
    // Firma bez VAT: o zdaniu przy sekcjach z podpisem też decyduje to jedno pytanie.
    m.vat = ZWOLNIONA;
    m.odczyty = [];
    await czytajTenMiesiac(baza, FIRMA, MIESIAC);
    expect(m.odczyty.filter((t) => t === 'biuro_klienci')).toHaveLength(1);
    m.odczyty = [];
    m.bezPodpisu = new Set(['ryczalt', 'zus', 'zdrowotna']);
    await czytajTenMiesiac(baza, FIRMA, MIESIAC);
    await dlaBiura();
    expect(m.odczyty.filter((t) => t !== 'tax_settlements')).toEqual([]);
  });
});

describe('przychód z najmu', () => {
  it('próg najmu z podpisaną sekcją: klient dostaje brak, pracownik biura próg', () => {
    expect(progNajmuZParametrow(2026)).toEqual({ brak: 'Kwot z tej części (ryczałt) tutaj nie pokazujemy.', zasloniety: true });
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
    for (const slad of ['vatBiura', 'brakSkladekSpolecznych', 'kwotaGr', String(VAT_GR), vat.wejsciaHash]) expect(caly).not.toContain(slad);
    const wyjscia = (await strona()) + JSON.stringify(await telefon());
    for (const slad of ['vatBiura', String(VAT_GR), vat.wejsciaHash]) expect(wyjscia).not.toContain(slad);
    // Kontrola: te pola istnieją, ale tylko na prośbę zadania o terminach.
    expect(await czytajTenMiesiac(baza, FIRMA, MIESIAC, { dlaPrzypomnienia: true })).toMatchObject({ vatBiura: { kwotaGr: VAT_GR } });
    // Ulga minęła 31.07.2026, a przypomnienie dostaje samo „tak”; w odczycie klienta wyżej pola nie ma.
    m.profil = { zusEtap: 'ulga_na_start', zusOd: '2026-02-01', chorobowe: false };
    expect(await czytajTenMiesiac(baza, FIRMA, MIESIAC, { dlaPrzypomnienia: true })).toHaveProperty('brakSkladekSpolecznych', true);
    expect(await czytajTenMiesiac(baza, FIRMA, MIESIAC)).not.toHaveProperty('brakSkladekSpolecznych');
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
      // Z-112: miesiąc prowadzi biuro, więc o zapłacie VAT przypomnienie nie pisze w żadnym stanie.
      expect(tresc()).toContain('Kwotę podaje biuro: VAT.');
      expect(tresc()).not.toMatch(/oznaczon/i);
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

  it('firma bez biura, VAT z kwotą: pełna treść pozycji dla klienta', async () => {
    firmaBezBiura();
    const dane = await czytajTenMiesiac(baza, FIRMA, MIESIAC);
    expect(dane.ok && dane.pozycje.map((p) => (p.ok ? [p.rodzaj, p.kwotaGr] : [p.rodzaj, p.brak]))).toEqual([
      ['ryczalt', 'Kwot z tej części (ryczałt) tutaj nie pokazujemy.'],
      ['zus_spoleczne', 'Kwot z tej części (składki ZUS) tutaj nie pokazujemy.'],
      ['zdrowotna', 'Kwot z tej części (składka zdrowotna) tutaj nie pokazujemy.'],
      ['vat', VAT_GR],
    ]);
  });

  it('firma bez biura z brakiem w danych VAT: strona podaje powód obok zasłoniętych kwot, bez słowa o biurze', async () => {
    firmaBezBiura();
    m.vat = VAT_Z_BRAKIEM;
    const html = await strona();
    expect(html).toContain('Faktury z brakami.');
    expect(html).toContain('(ryczałt) tutaj nie pokazujemy');
    expect(html).not.toMatch(/biur/i);
  });

  it('ulga na start: przypomnienie nie wymienia składek społecznych, a klient nie dowiaduje się, że zasłonięta kwota to 0 zł', async () => {
    m.profil = { zusEtap: 'ulga_na_start', zusOd: '2026-08-01', chorobowe: false };
    const dane = await czytajTenMiesiac(baza, FIRMA, MIESIAC);
    if (!dane.ok) throw new Error(dane.braki.join(' '));
    expect(Object.keys(dane.pozycje.find((p) => p.rodzaj === 'zus_spoleczne')!).sort()).toEqual(['brak', 'ok', 'rodzaj', 'termin']);
    const odpowiedz = await telefon();
    expect(odpowiedz.pozycje.map((p: { kwotaGr: unknown }) => p.kwotaGr)).toEqual([null, null, null, null]);
    expect(JSON.stringify(odpowiedz)).not.toContain('SkladekSpolecznych');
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

  // Składki społeczne w dniu ZUS przy etapie bez nich: ani podpis sekcji, ani VAT nie zmieniają tego, że ich nie ma (Z-113).
  it.each(['ulga_na_start', 'etat_obok'].flatMap((etap) =>
    ([['kwotą', () => vatZKwota()], ['brakiem', () => VAT_Z_BRAKIEM], ['błędem odczytu', () => ({ ok: false, komunikat: BLAD_ODCZYTU_VAT })]] as const).flatMap(([opis, vat]) => [
      { etap, opis, vat, podpis: 'z podpisem' },
      { etap, opis, vat, podpis: 'bez podpisu' },
    ]),
  ))('dzień ZUS, $etap, ZUS $podpis, VAT z $opis: ta sama treść w firmie z biurem i bez', async ({ etap, vat, podpis }) => {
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
    // Z-112: te same pozycje, a w miesiącu biura inne jest tylko zdanie przed nimi.
    expect(tresci[1]).toBe(tresci[0].replace('Bez oznaczonej zapłaty:', 'Kwotę podaje biuro:'));
    expect(tresci[1]).not.toBe(tresci[0]);
    expect(tresci[0]).toContain('składka zdrowotna');
    expect(tresci[0]).not.toContain('składki społeczne');
  });

  // Z-113 (kryterium 1) zmienia tu regułę z Z-018: przypomnienie nie podaje kwoty, więc nie czeka na podpis parametrów, a wymienianie
  // składek, których firma w uldze nie płaci, było nieprawdą.
  it('ulga na start i sekcja ZUS bez podpisu: przypomnienie wymienia samą zdrowotną', async () => {
    m.profil = { zusEtap: 'ulga_na_start', zusOd: '2026-08-01', chorobowe: false };
    m.bezPodpisu.add('zus');
    expect(await przypomnij(PIEC_DNI_PRZED_ZUS)).toBe('wyslane');
    for (const [, tresc] of kanaly) expect(tresc()).toContain('składka zdrowotna');
    for (const [, tresc] of kanaly) expect(tresc()).not.toContain('składki społeczne');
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
    expect((await kartaTelefonu()).dane.podpis).toBe('Szacunek: liniowy, bez ZUS i VAT');
    expect(await kartaStrony()).toContain('Szacunek: liniowy, bez ZUS i VAT');
  });

  // Z-122: brak to nie zero. Powód idzie osobnym polem z odczytu VAT, więc jest ten sam co na stronie VAT.
  it.each([['z podpisem stawek', []], ['bez podpisu stawek', ['ryczalt', 'zus', 'zdrowotna']]])('VAT wstrzymany, firma bez biura %s: „Brak kwoty” i powód ze strony VAT, na stronie i w telefonie', async (_n, bezPodpisu) => {
    const powod = 'Samochód z innego kraju UE: zakupu RE-18 z 10.10.2026 FaktWay nie wykazuje w JPK_V7M.';
    firmaBezBiura();
    m.bezPodpisu = new Set(bezPodpisu);
    m.vat = { ok: false, komunikat: powod };
    expect(await kartaStrony()).toContain(`Brak kwoty | bez szacunku | ${powod}`);
    expect(await kartaStrony()).not.toMatch(/0%|0 zł/);
    expect((await kartaTelefonu()).dane).toMatchObject({ procent: 0, linie: ['', 'Brak kwoty', 'bez szacunku'], podpis: powod });
    firmaZBiurem();
    expect((await kartaTelefonu()).dane).toMatchObject({ linie: ['', 'Liczy biuro', 'bez szacunku'], podpis: 'Podatki policzy biuro' });
  });

  it('nieznana nadwyżka i firma zwolniona bez podpisu stawek: podpis jak dotąd, a zera nie ma', async () => {
    firmaBezBiura();
    m.bezPodpisu = new Set(['ryczalt', 'zus', 'zdrowotna']);
    for (const vat of [VAT_NADWYZKA, ZWOLNIONA]) {
      m.vat = vat;
      expect((await kartaTelefonu()).dane).toMatchObject({ linie: ['', 'Brak kwoty', 'bez szacunku'], podpis: 'Szacunku jeszcze nie liczymy; powód jest w „Ten miesiąc”.' });
    }
  });

  it('tryb przykładowy: karta z danymi przykładowymi, bez pytania o biuro', async () => {
    m.tryb = 'przyklad';
    m.odczyty = [];
    expect(await kartaStrony('przyklad')).toContain('Szacunek: liniowy, bez ZUS i VAT');
    expect((await kartaTelefonu()).dane.podpis).toBe('Szacunek: liniowy, bez ZUS i VAT');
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
    // Firmę z biurem przy tym samym błędzie sprawdza `ksiegowosc-ten-miesiac-biuro` (Z-166).
    firmaBezBiura();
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
    m.tabele.biuro_miesiace.push(miesiacBiura(MIESIAC, { zatwierdzono_o: '2026-12-11T10:00:00Z' }));
    expect(await dawnaKwota(MIESIAC)).toEqual(UKRYTA);
  });

  // Z-119: „Sprawdzone” zakłada wiersz (`biuro_sprawdz_wyjatek`, 00244), a biuro niczego jeszcze nie rozliczyło.
  it.each(['zatwierdzono_o', 'dokumenty_komplet_o'])('„Sprawdzone” przy jednym koszcie z października zostawia własny zapłacony VAT, a chowa go dopiero %s', async (kolumna) => {
    m.tabele.biuro_miesiace = [miesiacBiura(MIESIAC, { sprawdzone_wyjatki: ['koszt:x:12300'] })];
    expect(await dawnaKwota(MIESIAC)).toEqual(jakDzis(MIESIAC));
    m.tabele.biuro_miesiace[0][kolumna] = '2026-12-11T10:00:00Z';
    expect(await dawnaKwota(MIESIAC)).toEqual(UKRYTA);
    // Cofnięty komplet zostawia wiersz z pustą datą.
    m.tabele.biuro_miesiace[0][kolumna] = null;
    expect(await dawnaKwota(MIESIAC)).toEqual(jakDzis(MIESIAC));
  });

  // Z-132: miesiąc zatwierdzony przez biuro, które odeszło, zostaje przy zasadach biura (testy przy Z-112 niżej). Sam komplet dokumentów albo „Sprawdzone” to nie rozliczenie.
  it.each([
    ['firma bez biura', firmaBezBiura, { dokumenty_komplet_o: '2026-12-11T10:00:00Z', sprawdzone_wyjatki: ['koszt:x:12300'] }],
    ['wyłączona flaga', biuroPrzyWylaczonejFladze, { zatwierdzono_o: '2026-12-11T10:00:00Z' }],
  ])('%s: oba miesiące jak dziś, także z wierszem w biuro_miesiace', async (_n, ustaw, wierszBiura) => {
    ustaw();
    m.tabele.biuro_miesiace = [MIESIAC, LISTOPAD].map((miesiac) => miesiacBiura(miesiac, wierszBiura));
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
        // Na stronie dwa pierwsze odczyty flagi należą do kwot od biura (Z-166), a dopiero trzeci do pozycji VAT.
        m.bledyPo = new Map([[tabela, ekran === strona && tabela === 'global_feature_flags' ? 3 : 1]]);
        const wynik = await ekran(MIESIAC);
        const tresc = typeof wynik === 'string' ? wynik : JSON.stringify(wynik);
        // Kwota VAT stoi na ekranie, więc obok musi stać też zapłata.
        expect(tresc).toContain(typeof wynik === 'string' ? 'Zapłacono 04.12.2026' : `"zaplaconoGr":${KWOTY[MIESIAC]}`);
        expect(tresc).not.toContain('Niezatwierdzone');
      }
    },
  );

  it('przypomnienie o VAT wychodzi z datą i bez kwoty, gdy ekran ukrywa dawną wersję i gdy ją pokazuje', async () => {
    m.tabele.tax_settlements = [wiersz(MIESIAC, { status: 'zatwierdzone', zaplacone_o: null })];
    const tresci: string[][] = [];
    const sprawdzony = miesiacBiura(MIESIAC, { sprawdzone_wyjatki: ['koszt:x:12300'] });
    for (const [miesiaceBiura, widac] of [[[], 1], [[miesiacBiura(MIESIAC, { zatwierdzono_o: '2026-12-11T10:00:00Z' })], 0], [[sprawdzony], 1]] as const) {
      m.tabele.biuro_miesiace = [...miesiaceBiura];
      m.dzis = '2026-12-12';
      expect((await telefon()).historia).toHaveLength(widac);
      wyczyscWysylki();
      expect(await przypomnij(PIEC_DNI_PRZED_VAT)).toBe('wyslane');
      tresci.push(kanaly.map(([, tresc]) => tresc()));
    }
    // Z-112: październik zatwierdzony przez biuro prowadzi biuro, więc zmienia się samo zdanie o VAT.
    // Z-138: adresem jest wtedy Pulpit, a mail niesie znak, że zamiast przycisku ma zdanie o aplikacji.
    expect(tresci[1].map((t) => t.replace(',"miesiacBiura":true', ''))).toEqual(
      tresci[0].map((t) => t.replace('Bez oznaczonej zapłaty: VAT.', 'Kwotę podaje biuro: VAT.').replace('/reports/ten-miesiac?month=10&year=2026', '/dashboard')),
    );
    expect(tresci[1]).not.toEqual(tresci[0]);
    // Z-119: po samym „Sprawdzone” miesiąc dalej jest klienta, więc przypomnienie też.
    expect(tresci[2]).toEqual(tresci[0]);
    for (const tresc of tresci.flat()) {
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

describe('Z-112: przypomnienie o terminie w miesiącu, który prowadzi biuro', () => {
  const LISTOPAD = '2026-11';
  const PIEC_DNI_PRZED_21_12 = '2026-12-16'; // ryczałt, zaliczka PIT i składki za listopad: termin 21.12.2026
  const PIEC_DNI_PRZED_28_12 = '2026-12-23'; // VAT za listopad: termin 28.12.2026
  const POCZATEK = 'Za 5 dni, 21.12.2026, mija termin za listopad 2026.';
  const BRAK_ZAPLATY = 'Bez oznaczonej zapłaty';
  /** Z-161: klient zapłacił poprzednią kwotę, więc przypomnienie nie wzywa do zapłaty nowej. */
  const ZMIANA_PO_ZAPLACIE = 'Biuro zmieniło kwotę po zapłacie: składka zdrowotna. O dopłatę albo zwrot można zapytać biuro.';
  const ZAPLACONO = '2026-12-12T10:00:00Z';
  type Kwota = { gr?: number; zaplacono?: string | null; wyslano?: string | null };
  /** Wersja kwot biura w kształcie `biuro_kwoty` (00245); domyślnie wysłana i niezapłacona. */
  const wersjaKwot = (wersja: number, kwoty: { zus_spoleczne?: Kwota; zdrowotna?: Kwota }, miesiac = LISTOPAD) => {
    (m.tabele.biuro_kwoty ??= []).push(...Object.entries(kwoty).map(([rodzaj, k]) => ({
      id: `${rodzaj}-${wersja}`, biuro_id: 'biuro-A', tenant_id: FIRMA, miesiac: `${miesiac}-01`, wersja, rodzaj, kwota_gr: k.gr ?? 83_058, termin: '2026-12-21',
      zatwierdzil: PRACOWNIK, zatwierdzono_o: '2026-12-10T10:00:00Z', wyslano_o: k.wyslano === undefined ? '2026-12-11T10:00:00Z' : k.wyslano,
      zaplacono_o: k.zaplacono ?? null, zaplacil: k.zaplacono ? 'wlasciciel' : null,
    })));
  };
  const wierszModulu = (rodzaj: string, zmiany: Wiersz = {}) => ({
    id: `m-${rodzaj}`, tenant_id: FIRMA, okres: `${LISTOPAD}-01`, rodzaj, wersja: 1, kwota_gr: 83_058, termin: '2026-12-21', status: 'zaplacone',
    wejscia_hash: 'a'.repeat(64), zatwierdzone_o: '2026-12-02T10:00:00Z', zaplacone_o: '2026-12-04', spoleczne_bez_fp: 0, reczna: true, ...zmiany,
  });
  /** Treść przypomnienia, ta sama w pushu, mailu i dzwonku; `null`, gdy nie wyszło. Kwoty w niej nie ma nigdy. */
  const tresc = async (dzis = PIEC_DNI_PRZED_21_12, opcje = {}): Promise<string | null> => {
    wyczyscWysylki();
    const wynik = await przypomnij(dzis, opcje);
    if (wynik === 'pominiete') {
      for (const [, wyslane] of kanaly) expect(wyslane()).toBe('[]');
      expect(m.tabele.tax_notifications).toEqual([]);
      return null;
    }
    expect(wynik).toBe('wyslane');
    const push = m.pushe[0].body;
    expect(m.maile[0].tresc).toBe(push);
    expect(JSON.stringify(m.dzwonki)).toContain(push);
    expect(push).not.toMatch(/\d\s*zł/);
    // Cały mail z szablonu: poza treścią przypomnienia nie pisze o oznaczaniu zapłaty w „Ten miesiąc”.
    expect(stopkaOZaplacie()).toBe(false);
    // Z-138: w miesiącu biura push i dzwonek otwierają Pulpit, a mail zamiast przycisku mówi o aplikacji. Gdy nie wiadomo, czyj jest miesiąc,
    // albo rozliczyło go biuro, które odeszło (Z-132), adres jest jak dotąd: zapłaty po dawnym biurze nie oznacza się już na telefonie.
    const biura = !/Rozliczenia (z tym terminem|za ten miesiąc przygotowało biuro)/.test(push);
    expect((m.pushe[0] as { url?: string }).url).toBe(biura ? '/dashboard' : '/reports/ten-miesiac?month=11&year=2026');
    expect(m.wyslaneHtml[0].includes('ten-miesiac')).toBe(!biura);
    expect(m.wyslaneHtml[0].includes('są w aplikacji FaktWay na telefonie')).toBe(biura);
    return push;
  };

  /** Mail, który naprawdę wychodzi z `lib/email/send.ts` (atrapą jest dopiero dostawca). */
  const stopkaOZaplacie = () => {
    expect(m.wyslaneHtml).toHaveLength(1);
    expect(m.wyslaneHtml[0]).toContain('mija termin za listopad 2026');
    return m.wyslaneHtml[0].includes('oznaczanie zapłaty');
  };

  beforeEach(() => {
    vi.stubEnv('RESEND_API_KEY', 'klucz-testowy');
    m.wyslaneHtml = [];
    firmaZBiurem('2026-12-10T09:00:00Z');
    m.tabele.biuro_miesiace = [];
    m.tabele.biuro_kwoty = [];
  });

  it('obie składki zapłacone w aplikacji: nie ma ich w przypomnieniu, a po cofnięciu zdrowotnej jest sama zdrowotna', async () => {
    wersjaKwot(1, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: { zaplacono: ZAPLACONO } });
    expect(await tresc()).toBe(`${POCZATEK} Kwotę podaje biuro: ryczałt.`);
    m.tabele.biuro_kwoty.find((k) => k.rodzaj === 'zdrowotna')!.zaplacono_o = null;
    expect(await tresc()).toBe(`${POCZATEK} Bez oznaczonej zapłaty: składka zdrowotna. Kwotę podaje biuro: ryczałt.`);
  });

  describe.each(kanaly)('przed wysłaniem kwot, %s', (_n, wyslane) => {
    it.each([
      ['ryczałt', {}],
      ['zaliczka PIT', { forma: 'skala', stawkaDomyslna: null }],
      ['zaliczka PIT', { forma: 'liniowy', stawkaDomyslna: null }],
    ])('składki i %s: kwotę podaje biuro, bez słów o oznaczonej zapłacie', async (podatek, profil) => {
      m.profil = profil;
      // Zatwierdzone, ale niewysłane kwoty nie zmieniają treści: klient ich nie widzi.
      wersjaKwot(1, { zus_spoleczne: { wyslano: null }, zdrowotna: { wyslano: null } });
      expect(await przypomnij(PIEC_DNI_PRZED_21_12)).toBe('wyslane');
      expect(wyslane()).toContain(`${POCZATEK} Kwotę podaje biuro: ${podatek}, składki społeczne, składka zdrowotna.`);
      expect(wyslane()).not.toMatch(/oznaczon/i);
    });

    it.each([['bez wersji w module', []], ['zatwierdzony w module, zanim firma miała biuro', [wierszModulu('vat', { status: 'zatwierdzone', zaplacone_o: null, reczna: false })]]])(
      'VAT %s: kwotę podaje biuro, bez słów o oznaczonej zapłacie',
      async (_v, wersje) => {
        m.vat = vatZKwota();
        m.tabele.tax_settlements = wersje;
        // Wysłane i niezapłacone składki nie wchodzą do przypomnienia o VAT.
        wersjaKwot(1, { zus_spoleczne: {}, zdrowotna: {} });
        expect(await przypomnij(PIEC_DNI_PRZED_28_12)).toBe('wyslane');
        expect(wyslane()).toContain('Za 5 dni, 28.12.2026, mija termin za listopad 2026. Kwotę podaje biuro: VAT.');
        expect(wyslane()).not.toMatch(/oznaczon/i);
      },
    );
  });

  it('podatek zatwierdzony w module przed przyjściem biura też stoi w zdaniu o biurze', async () => {
    m.tabele.tax_settlements = [wierszModulu('ryczalt', { status: 'zatwierdzone', zaplacone_o: null, reczna: false })];
    wersjaKwot(1, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: { zaplacono: ZAPLACONO } });
    expect(await tresc()).toBe(`${POCZATEK} Kwotę podaje biuro: ryczałt.`);
  });

  it('składka 0,00 zł nie jest wymieniona, a niezapłacona obok niej jest', async () => {
    wersjaKwot(1, { zus_spoleczne: { gr: 0 }, zdrowotna: {} });
    expect(await tresc()).toBe(`${POCZATEK} Bez oznaczonej zapłaty: składka zdrowotna. Kwotę podaje biuro: ryczałt.`);
  });

  it('nowa kwota po zapłaconej poprzedniej ma zdanie o zmianie (Z-161), ale dopiero po wysłaniu', async () => {
    wersjaKwot(1, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: { zaplacono: ZAPLACONO } });
    wersjaKwot(2, { zus_spoleczne: { zaplacono: ZAPLACONO, wyslano: null }, zdrowotna: { gr: 90_000, wyslano: null } });
    expect(await tresc()).not.toContain(BRAK_ZAPLATY);
    for (const k of m.tabele.biuro_kwoty) k.wyslano_o ??= '2026-12-14T10:00:00Z';
    expect(await tresc()).toBe(`${POCZATEK} ${ZMIANA_PO_ZAPLACIE} Kwotę podaje biuro: ryczałt.`);
  });

  it('o składkach decyduje wersja wysłana przez biuro, także gdy moduł w tym etapie ZUS by ich nie wymienił', async () => {
    m.profil = { zusEtap: 'ulga_na_start', zusOd: '2026-09-01', chorobowe: false };
    expect(await tresc()).toBe(`${POCZATEK} Kwotę podaje biuro: ryczałt, składka zdrowotna.`);
    wersjaKwot(1, { zus_spoleczne: {}, zdrowotna: {} });
    expect(await tresc()).toContain(`${BRAK_ZAPLATY}: składki społeczne, składka zdrowotna.`);
  });

  it('zapłata wpisana ręcznie w module liczy się przed wysłaniem kwot i po nim, o ile pokrywa kwotę od biura', async () => {
    m.tabele.tax_settlements = [wierszModulu('zdrowotna')];
    expect(await tresc()).toBe(`${POCZATEK} Kwotę podaje biuro: ryczałt, składki społeczne.`);
    wersjaKwot(1, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: {} });
    expect(await tresc()).toBe(`${POCZATEK} Kwotę podaje biuro: ryczałt.`);
    wersjaKwot(2, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: { gr: 83_059 } });
    // Zapłata ręczna pokryła pierwszą kwotę, a druga jest o grosz wyższa (Z-161).
    expect(await tresc()).toBe(`${POCZATEK} ${ZMIANA_PO_ZAPLACIE} Kwotę podaje biuro: ryczałt.`);
  });

  it('dawna zapłata składki wyliczonej w module nie zastępuje zapłaty kwoty od biura, bo klient jej nie widzi (Z-065)', async () => {
    m.tabele.tax_settlements = [wierszModulu('zdrowotna', { reczna: false })];
    expect(await tresc()).toContain('Kwotę podaje biuro: ryczałt, składki społeczne, składka zdrowotna.');
    wersjaKwot(1, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: {} });
    expect(await tresc()).toContain(`${BRAK_ZAPLATY}: składka zdrowotna. `);
  });

  it('o miesiąc biura pyta klientem serwisowym, bo zadanie w tle nie ma sesji, a RLS nie pokazuje klientowi tych tabel', async () => {
    firmaZBiurem('2027-01-10T09:00:00Z');
    m.tabele.biuro_miesiace = [miesiacBiura(LISTOPAD, { dokumenty_komplet_o: '2027-01-11T10:00:00Z' })];
    m.odczyty = [];
    m.odczytySerwisowe = [];
    expect(await tresc()).toContain('Kwotę podaje biuro');
    for (const tabela of ['global_feature_flags', 'biuro_klienci', 'biuro_miesiace']) {
      expect(m.odczytySerwisowe).toContain(tabela);
      expect(m.odczyty.filter((t) => t === tabela)).toHaveLength(m.odczytySerwisowe.filter((t) => t === tabela).length);
    }
  });

  it('dwie zapłaty ręczne tej samej składki: liczy się wyższa, a nie ich suma', async () => {
    m.tabele.tax_settlements = [wierszModulu('zdrowotna', { kwota_gr: 50_000 }), wierszModulu('zdrowotna', { id: 'm-zdrowotna-2', wersja: 2, kwota_gr: 60_000 })];
    wersjaKwot(1, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: { gr: 83_058 } });
    expect(await tresc()).toContain(`${BRAK_ZAPLATY}: składka zdrowotna. `);
    m.tabele.biuro_kwoty.find((k) => k.rodzaj === 'zdrowotna')!.kwota_gr = 60_000;
    expect(await tresc()).not.toContain(BRAK_ZAPLATY);
  });

  it('gdy nie zostaje żadna pozycja, przypomnienia nie ma', async () => {
    m.tabele.tax_settlements = [wierszModulu('ryczalt', { reczna: false })];
    wersjaKwot(1, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: { gr: 0 } });
    expect(await tresc()).toBeNull();
  });

  it.each<[string, () => void]>([
    ['firma bez biura', firmaBezBiura],
    ['wyłączona flaga biuroEnabled', biuroPrzyWylaczonejFladze],
    ['miesiąc sprzed biura', () => firmaZBiurem('2027-01-10T09:00:00Z')],
  ])('%s: treść co do znaku jak przed zmianą', async (_n, ustaw) => {
    ustaw();
    m.vat = vatZKwota();
    wersjaKwot(1, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: { zaplacono: ZAPLACONO } });
    expect(await przypomnij(PIEC_DNI_PRZED_21_12)).toBe('wyslane');
    const oczekiwana = `${POCZATEK} ${BRAK_ZAPLATY}: ryczałt, składki społeczne, składka zdrowotna.`;
    expect([m.pushe[0].body, m.maile[0].tresc]).toEqual([oczekiwana, oczekiwana]);
    expect(kanaly[2][1]()).toContain(oczekiwana);
    expect(stopkaOZaplacie()).toBe(true);
    expect((m.pushe[0] as { url?: string }).url).toBe('/reports/ten-miesiac?month=11&year=2026');
    expect(m.wyslaneHtml[0]).toContain('/reports/ten-miesiac?month=11&amp;year=2026');
    expect(m.wyslaneHtml[0]).not.toContain('w aplikacji FaktWay');
    expect(m.odczyty).not.toContain('biuro_kwoty');
  });

  it('firma z biurem, miesiąc sprzed biura: VAT po oznaczonej zapłacie i z dopłatą dalej ma zdanie o oznaczonej zapłacie', async () => {
    firmaZBiurem('2027-01-10T09:00:00Z');
    m.vat = vatZKwota();
    m.tabele.tax_settlements = [wierszModulu('vat', { reczna: false })];
    expect(await przypomnij(PIEC_DNI_PRZED_28_12)).toBe('wyslane');
    for (const [, wyslane] of kanaly) {
      expect(wyslane()).toContain('Z oznaczoną zapłatą');
      expect(wyslane()).not.toContain('podaje biuro');
    }
  });

  describe('Z-132: biuro odeszło po rozliczeniu listopada', () => {
    const GRUDZIEN = '2026-12';
    /** Powiązania z biurem już nie ma; po usunięciu konta biura `biuro_id` w obu tabelach jest puste (ON DELETE SET NULL). */
    const biuroOdeszlo = () => {
      firmaBezBiura();
      for (const w of [...m.tabele.biuro_miesiace, ...m.tabele.biuro_kwoty]) w.biuro_id = null;
    };
    const pozycjaVat = async (miesiac: string) => (await telefon(miesiac)).pozycje.find((p: { rodzaj: string }) => p.rodzaj === 'vat');
    const vatDoZatwierdzenia = async (miesiac: string) => {
      const dane = await czytajTenMiesiac(baza, FIRMA, miesiac);
      return dane.ok ? doZatwierdzenia(dane).filter((p) => p.rodzaj === 'vat').map((p) => p.kwotaGr) : 'miesiąc bez kwot';
    };

    beforeEach(() => {
      m.vat = vatZKwota();
      m.tabele.biuro_miesiace = [miesiacBiura(LISTOPAD, { zatwierdzono_o: '2026-12-11T10:00:00Z', kwoty_wyslano_o: '2026-12-11T11:00:00Z' })];
    });

    it('składki zapłacone przy kwotach od biura nie wracają jako niezapłacone, a przypomnienie o VAT nie ma kwoty', async () => {
      wersjaKwot(1, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: { zaplacono: ZAPLACONO } });
      biuroOdeszlo();
      const DAWNE = 'Rozliczenia za ten miesiąc przygotowało biuro, które prowadziło wtedy firmę';
      expect(await tresc()).toBe(`${POCZATEK} ${DAWNE}: ryczałt.`);
      expect(await tresc(PIEC_DNI_PRZED_28_12)).toBe(`Za 5 dni, 28.12.2026, mija termin za listopad 2026. ${DAWNE}: VAT.`);
      m.tabele.biuro_kwoty.find((k) => k.rodzaj === 'zdrowotna')!.zaplacono_o = null;
      expect(await tresc()).toContain(`${BRAK_ZAPLATY}: składka zdrowotna. `);
    });

    it('„Ten miesiąc” za listopad: VAT bez kwoty i nie do zatwierdzenia, na stronie i w telefonie, z dawną wersją modułu schowaną', async () => {
      m.tabele.tax_settlements = [wierszModulu('vat', { reczna: false, kwota_gr: 511_105 })];
      biuroOdeszlo();
      m.dzis = '2026-12-12';
      expect(await pozycjaVat(LISTOPAD)).toMatchObject({ kwotaGr: null, brak: VAT_POLICZYLO_BIURO, rozliczenie: null, zaplaconoGr: 0 });
      expect((await telefon(LISTOPAD)).historia).toEqual([]);
      expect(await vatDoZatwierdzenia(LISTOPAD)).toEqual([]);
      const ekran = await strona(LISTOPAD);
      expect(ekran).toContain(VAT_POLICZYLO_BIURO);
      // Z-131: biura już nie ma, więc zdanie przy składkach o nim nie mówi, choć VAT tego miesiąca policzyło dawne biuro.
      expect(ekran).toContain('Kwot z tej części (składki ZUS) tutaj nie pokazujemy.');
      expect(ekran).not.toContain('pokazujemy tylko biuru rachunkowemu');
      expect(kwotyW(ekran, [formatPlMoney(VAT_GR / 100), formatPlMoney(5_111.05)])).toEqual([]);
    });

    it.each([['samo zatwierdzenie', { zatwierdzono_o: '2026-12-11T10:00:00Z' }], ['samo wysłanie', { kwoty_wyslano_o: '2026-12-11T11:00:00Z' }]])('%s wystarcza', async (_n, zmiany) => {
      m.tabele.biuro_miesiace = [miesiacBiura(LISTOPAD, zmiany)];
      biuroOdeszlo();
      m.dzis = '2026-12-12';
      expect(await vatDoZatwierdzenia(LISTOPAD)).toEqual([]);
    });

    it('grudzień jest jak w firmie, która nigdy nie miała biura, także z samym kompletem dokumentów od biura', async () => {
      const grudzien = async () => {
        wyczyscWysylki();
        const tresci: string[] = [];
        for (const dzis of ['2027-01-15', '2027-01-20']) {
          m.tabele.tax_notifications = [];
          m.pushe = [];
          expect(await przypomnij(dzis)).toBe('wyslane');
          tresci.push(m.pushe[0].body);
        }
        m.dzis = '2027-01-12';
        return { tresci, vat: await pozycjaVat(GRUDZIEN), doZatwierdzenia: await vatDoZatwierdzenia(GRUDZIEN) };
      };
      m.tabele.biuro_miesiace.push(miesiacBiura(GRUDZIEN, { dokumenty_komplet_o: '2027-01-02T10:00:00Z' }));
      wersjaKwot(1, { zus_spoleczne: { zaplacono: ZAPLACONO }, zdrowotna: { zaplacono: ZAPLACONO } });
      biuroOdeszlo();
      const poOdejsciu = await grudzien();
      Object.assign(m.tabele, { biuro_miesiace: [], biuro_kwoty: [] });
      expect(poOdejsciu).toEqual(await grudzien());
      expect(poOdejsciu).toMatchObject({ vat: { kwotaGr: VAT_GR }, doZatwierdzenia: [VAT_GR] });
      expect(poOdejsciu.tresci[0]).toContain(`${BRAK_ZAPLATY}: ryczałt, składki społeczne, składka zdrowotna.`);
      expect(poOdejsciu.tresci.join()).not.toContain('biuro');
    });

    it('wyłączony panel biura: firma nie ma biura, pracownik nie widzi kwot, a miesiąc rozliczony przez biuro jest jak bez niego', async () => {
      m.dzis = '2026-12-12';
      biuroPrzyWylaczonejFladze();
      expect([await firmaMaBiuro(FIRMA), await widziKwotyBiura(FIRMA, PRACOWNIK)]).toEqual([false, false]);
      expect(await pozycjaVat(LISTOPAD)).toMatchObject({ kwotaGr: VAT_GR });
    });

    it('firma bez biura: dochodzi jeden odczyt miesiąca biura, i nic więcej', async () => {
      const odczytyBiura = async () => {
        m.odczyty = [];
        await czytajTenMiesiac(baza, FIRMA, LISTOPAD);
        return m.odczyty.filter((t) => t.startsWith('biuro_'));
      };
      firmaZBiurem();
      expect(await odczytyBiura()).toEqual(['biuro_klienci']);
      biuroOdeszlo();
      expect(await odczytyBiura()).toEqual(['biuro_klienci', 'biuro_miesiace']);
    });

    it('błąd odczytu miesięcy biura: VAT bez kwoty, a zadanie ponawia próbę', async () => {
      biuroOdeszlo();
      m.bledy.add('biuro_miesiace');
      m.dzis = '2026-12-12';
      expect(await pozycjaVat(LISTOPAD)).toMatchObject({ kwotaGr: null, brak: BLAD_ODCZYTU_VAT });
      await expect(przypomnij(PIEC_DNI_PRZED_28_12)).rejects.toThrow('Nie udało się');
    });
  });

  const SENTRY = (krok: string) => expect.objectContaining({ tags: { area: 'ksiegowosc.terminy' }, extra: expect.objectContaining({ krok }) });

  it('błąd odczytu kwot biura ponawia zadanie, a ostatnia próba przypomina bez zdania o zapłacie', async () => {
    wersjaKwot(1, { zus_spoleczne: {}, zdrowotna: {} });
    m.bledy.add('biuro_kwoty');
    await expect(przypomnij(PIEC_DNI_PRZED_21_12)).rejects.toThrow('Nie udało się odczytać kwot biura');
    expect([m.pushe, m.maile, m.dzwonki, m.tabele.tax_notifications]).toEqual([[], [], [], []]);
    expect(await tresc(PIEC_DNI_PRZED_21_12, { ostatniaProba: true })).toBe(`${POCZATEK} Kwotę podaje biuro: ryczałt, składki społeczne, składka zdrowotna.`);
    expect(m.sentry).toHaveBeenCalledWith(expect.anything(), SENTRY('kwoty-biura-ostatnia-proba'));
  });

  it.each(['global_feature_flags', 'biuro_klienci', 'biuro_miesiace'])('nie wiadomo, czy miesiąc prowadzi biuro (%s): ponowienie, a ostatnia próba nie pisze ani o zapłacie, ani o biurze', async (tabela) => {
    firmaZBiurem('2027-01-10T09:00:00Z');
    m.bledy.add(tabela);
    await expect(przypomnij(PIEC_DNI_PRZED_21_12)).rejects.toThrow('Nie udało się');
    expect(m.pushe).toEqual([]);
    expect(await tresc(PIEC_DNI_PRZED_21_12, { ostatniaProba: true })).toBe(`${POCZATEK} Rozliczenia z tym terminem: ryczałt, składki społeczne, składka zdrowotna.`);
    expect(m.sentry).toHaveBeenCalledWith(expect.anything(), SENTRY('kwoty-biura-ostatnia-proba'));
  });

  it('firma bez biura, VAT 0 zł z przyjętym JPK_V7M: ostatnia próba milczy także wtedy, gdy pada dopiero pytanie o miesiąc biura', async () => {
    vi.stubEnv('JPK_MF_ENV', 'test');
    firmaBezBiura();
    m.vat = vatZKwota(0);
    m.bledyPo.set('biuro_klienci', 1);
    // Bez pliku wychodzi sam termin, bez kwoty 0 zł.
    m.odczyty = [];
    expect(await tresc(PIEC_DNI_PRZED_28_12, { ostatniaProba: true })).toContain('Rozliczenia z tym terminem: VAT.');
    m.tabele.jpk_submissions = [{
      id: 'w1', tenant_id: FIRMA, rodzaj: 'JPK_V7M', okres: `${LISTOPAD}-01`, cel: 1, srodowisko: 'test', skrot_pliku: 'x', stan: 'przyjeta',
      deklaracja: { P_38: 0, P_48: 0, P_51: 0, P_62: 0 }, utworzono_o: '2026-12-10T10:00:00Z', zakonczono_o: '2026-12-10T10:05:00Z',
    }];
    m.odczyty = [];
    expect(await tresc(PIEC_DNI_PRZED_28_12, { ostatniaProba: true })).toBeNull();
  });
});
