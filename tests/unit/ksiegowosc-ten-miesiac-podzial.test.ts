import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { SupabaseClient } from '@supabase/supabase-js';
import { ESLint, type Linter } from 'eslint';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';

/**
 * Z-096: podział `czytajTenMiesiac` na mniejsze funkcje bez zmiany działania.
 * Migawka powstała na kodzie sprzed podziału (osobny commit) i nie może się
 * zmienić ani o znak. Porównanie jest zielone przed i po, więc nie dowodzi
 * naprawy: pilnuje, że podział niczego nie zmienił.
 *
 * Inwarianty spisane przed zmianą:
 * - P-1: cała odpowiedź, razem ze skrótami, kolejnością pól i polami `undefined`;
 * - P-2: kolejność wyjść: błąd rozliczeń, błąd profilu, wyłączona KPiR, same braki, błąd ksiąg, braki silnika;
 * - P-3: zapytania do bazy, odczyty ksiąg i VAT, pytania o biuro, wpisy w Sentry i w logu: te same, w tej samej kolejności;
 * - P-4: VAT, rozliczenia i profil czytają się naraz, a KPiR dwóch lat też;
 * - P-5: o biuro pyta tylko wtedy, gdy odpowiedź zmienia wynik.
 *
 * Prawdziwe: silnik, strażnik z alarmem, `lib/biuro/widok-kwot.ts`, profil i rozliczenia z bazy.
 * Atrapy: baza (zapisuje zapytania), ewidencja, KPiR i VAT (zapisują wywołania), podpis sekcji, wyłączniki.
 * Parametry 2027 to w teście kopia 2026 z inną składką zdrowotną ryczałtu, żeby ogłoszone później kwoty nie zmieniały migawki.
 * W śladzie `>` to początek odczytu, `<` jego koniec.
 */

const FIRMA = 'firma-1';
type Wiersz = Record<string, unknown>;

const m = vi.hoisted(() => ({
  slad: [] as string[],
  tabele: {} as Record<string, Record<string, unknown>[]>,
  bledy: new Set<string>(),
  bezPodpisu: new Set<string>(),
  brakLiczby: new Set<string>(),
  wylaczone: new Set<string>(),
  profil: {} as Record<string, unknown>,
  ewidencja: null as unknown,
  kpir: {} as Record<number, unknown>,
  vat: null as unknown,
}));

/** Odczyt z atrapy: wynik po dwóch obrotach pętli, więc odczyty po kolei dają inny ślad niż naraz. */
async function odczyt<T>(nazwa: string, wynik: () => T): Promise<T> {
  m.slad.push(`> ${nazwa}`);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  m.slad.push(`< ${nazwa.split(' ')[0]}`);
  return wynik();
}
const doSladu = (co: string) => (...a: unknown[]) => void m.slad.push(`${co} ${JSON.stringify(a.map((x) => (x instanceof Error ? x.message : x)))}`);

vi.mock('@sentry/nextjs', () => ({ captureException: doSladu('Sentry błąd'), captureMessage: doSladu('Sentry alarm') }));
vi.mock('@/lib/ksiegowosc/parametry', async (orig) => {
  const prawdziwe = await orig<typeof import('@/lib/ksiegowosc/parametry')>();
  const { zeStopaFunduszuPracy } = await import('./helpers/fundusz-pracy');
  const powody = [[m.brakLiczby, 'brak_liczby'], [m.bezPodpisu, 'niesprawdzone']] as const;
  return {
    ...prawdziwe,
    brakujace: (rok: number, sekcje: readonly string[]) =>
      sekcje.flatMap((sekcja) =>
        powody.filter(([zbior]) => zbior.has(sekcja) || zbior.has(`${sekcja} ${rok}`)).map(([, powod]) => ({ sekcja, powod, komunikat: `${powod}: ${sekcja} ${rok}`, operator: '' })),
      ),
    parametryRoku: (rok: number) => {
      if (rok !== 2026 && rok !== 2027) return null;
      const p = structuredClone(zeStopaFunduszuPracy(prawdziwe.parametryRoku(2026)));
      if (p && rok === 2027) p.zdrowotna.liczby.ryczaltDo60Tys.wartosc = 51_111;
      return p;
    },
  };
});
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()),
  statusObszaru: (obszar: string) => (m.wylaczone.has(obszar) ? { wlaczony: false, powod: 'nie_zbudowane' } : { wlaczony: true }),
}));
const wersjeW = (opcje: { wersje?: readonly WersjaProfilu[] }) => ({ ...opcje, wersje: opcje.wersje?.map((w) => w.id) });
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajEwidencje: (_c: unknown, t: string, rok: number, opcje: object) => odczyt(`ewidencja ${JSON.stringify([t, rok, wersjeW(opcje)])}`, () => m.ewidencja),
}));
// Z-087: firma nic nie oznaczyła; ten odczyt nie wchodzi do śladu, więc migawka sprzed Z-087 porównuje same odpowiedzi.
vi.mock('@/lib/ksiegowosc/sprzedaz-majatku', async (orig) => ({ ...(await orig<object>()), czytajPozaZdrowotna: async () => null }));
vi.mock('@/lib/ksiegowosc/kpir-dane', () => ({
  czytajKpir: (_c: unknown, t: string, rok: number, opcje: object) => odczyt(`kpir-${rok} ${JSON.stringify([t, wersjeW(opcje)])}`, () => m.kpir[rok]),
}));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/vat-dane')>()),
  czytajVat: (_c: unknown, ...a: unknown[]) =>
    odczyt(`vat ${JSON.stringify(a)}`, () => {
      if (m.vat instanceof Error) throw m.vat;
      return m.vat;
    }),
}));

/** Baza w pamięci: `eq` filtruje, a każde zapytanie trafia do śladu z całym łańcuchem. */
function baza(nazwa: string) {
  const from = (tabela: string) => {
    const lancuch: string[] = [];
    const filtry: [string, unknown][] = [];
    const wykonaj = () =>
      odczyt(`${nazwa}.${tabela} ${lancuch.join(' ')}`, () => {
        if (m.bledy.has(tabela)) return { data: null, count: null, error: { code: 'XX000', message: `awaria ${tabela}` } };
        const data = (m.tabele[tabela] ?? []).filter((w) => filtry.every(([k, v]) => w[k] === v));
        return { data, count: data.length, error: null };
      });
    const l: Record<string, unknown> = {};
    for (const n of ['select', 'eq', 'lte', 'or', 'order', 'limit', 'range']) {
      l[n] = (...a: unknown[]) => {
        lancuch.push(`${n}(${a.map((x) => JSON.stringify(x)).join(',')})`);
        if (n === 'eq') filtry.push([a[0] as string, a[1]]);
        return l;
      };
    }
    l.maybeSingle = async () => {
      const w = await wykonaj();
      return { data: w.data?.[0] ?? null, error: w.error };
    };
    l.then = (ok: (v: unknown) => unknown, zle: (e: unknown) => unknown) => wykonaj().then(ok, zle);
    return l;
  };
  return { from } as unknown as SupabaseClient;
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => baza('admin') }));

const { czytajTenMiesiac, skrot } = await import('@/lib/ksiegowosc/ten-miesiac-dane');
const { KOMUNIKAT_ODCZYT } = await import('@/lib/ksiegowosc/ewidencja-dane');
const { BLAD_ODCZYTU_VAT } = await import('@/lib/ksiegowosc/vat-dane');
const { zbudujKpir } = await import('@/lib/ksiegowosc/kpir');
type Opcje = NonNullable<Parameters<typeof czytajTenMiesiac>[3]>;

const profil = (forma: string, zmiany: Wiersz = {}): Wiersz => ({
  id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma, stawka_domyslna: forma === 'ryczalt' ? 1200 : null, zus_etap: 'preferencyjny',
  zus_od: '2026-01-01', chorobowe: true, nrs_zus: null, najem: false, zus_inne_osoby: 'nie', zus_wylaczenie_ulg: 'nie', zus_wyzsza_podstawa: 'nie', zus_inne_tytuly: 'bez_tytulow_i_zwolnien', ...zmiany,
});
const ewidencja = () => ({
  ok: true,
  ewidencja: {
    rok: 2026, braki: [], pominiete: [], ryczaltWRoku: true,
    wiersze: ['2026-01-20', '2026-10-20'].map((dzien, i) => ({
      lp: i + 1, dataWpisu: dzien, dataPrzychodu: dzien, dowod: `FV/${i + 1}`, numerKsef: null, krajKontrahenta: null, idKontrahenta: null,
      kwotaGr: 1_500_000, stawkaPb: 1200, uwagi: null, zrodlo: { typ: 'wpis', id: `w${i + 1}` },
    })),
  },
});
function kpir(rok: number) {
  const wpisy = Array.from({ length: 12 }, (_, i) => ({
    id: `k${i}`, data: `${rok}-${String(i + 1).padStart(2, '0')}-15`, dokument: `RK/${i}`, kolumna: 'k7' as const, kwotaGr: 1_234_500, opis: null,
  }));
  const wersje = [{ id: 'p1', validFrom: '2026-01-01', forma: 'skala' }] as WersjaProfilu[];
  return { ok: true, kpir: zbudujKpir({ rok, faktury: [], koszty: [], wpisy, wersje, kursy: new Map() }) };
}

let lp = 0;
const rozliczenie = (miesiac: string, rodzaj: string, kwota: number, zaplacone: string | null, reczna = false): Wiersz => ({
  id: `r${String(++lp).padStart(2, '0')}`, tenant_id: FIRMA, okres: `${miesiac}-01`, rodzaj, wersja: 1, kwota_gr: String(kwota), termin: '2026-11-20',
  status: zaplacone ? 'zaplacone' : 'zatwierdzone', wejscia_hash: 'a'.repeat(64), zatwierdzone_o: '2026-11-03T10:00:00Z', zaplacone_o: zaplacone,
  spoleczne_bez_fp: rodzaj === 'zus_spoleczne' ? kwota - 1_000 : null, reczna: reczna ? true : null,
});

const vatZKwota = (doZaplatyGr = 494_500) => ({
  ok: true, miesiac: '2026-10', nadwyzka: { zl: 0, zrodlo: 'klient' }, wysylki: [],
  wynik: { ok: true, naleznyGr: 690_000, nadwyzkaPoprzedniaGr: 0, naliczonyGr: 195_500, doZaplatyGr, nadwyzkaNaNastepnyGr: 0, liczbaSprzedazy: 1, liczbaZakupow: 1 },
});
const VAT: Record<string, unknown> = {
  'z kwotą': vatZKwota(),
  'z groszami (alarm strażnika)': vatZKwota(494_550),
  'nieznana nadwyżka': { ok: true, miesiac: '2026-10', nadwyzka: null, wysylki: [], wynik: null },
  'brak w danych': { ...vatZKwota(), wynik: { ok: false, brak: 'Faktury z brakami.' } },
  'błąd odczytu': { ok: false, komunikat: BLAD_ODCZYTU_VAT },
  'wyjątek w odczycie': new Error('awaria VAT'),
  'odmowa z danych': { ok: false, komunikat: 'Nie ma podstawy zwolnienia.' },
};
const ZWOLNIONA = { ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true };

const zBiurem = () => void (m.tabele.biuro_klienci = [{ biuro_id: 'biuro-A', tenant_id: FIRMA }]);
const BIURO: Opcje = { odbiorca: { biuro: 'pracownik' } };
const ODBIORCY: [string, () => void, Opcje][] = [
  ['klient bez biura', () => undefined, {}],
  ['klient z biurem', zBiurem, {}],
  ['klient z biurem, przypomnienie', zBiurem, { dlaPrzypomnienia: true }],
  ['biuro', zBiurem, BIURO],
  ['biuro bez dostępu', zBiurem, { odbiorca: { biuro: 'obcy' } }],
];
const FORMY = ['ryczalt', 'skala', 'liniowy'];
const WSZYSTKIE = ['ryczalt', 'skala', 'liniowy', 'zus', 'zdrowotna'];

beforeEach(() => {
  lp = 0;
  m.slad = [];
  m.tabele = {
    global_feature_flags: [{ flag: 'biuroEnabled', enabled: true }],
    biuro_klienci: [],
    biuro_pracownicy: [{ id: 'bp1', biuro_id: 'biuro-A', user_id: 'pracownik' }],
    memberships: [{ id: 'c1', organization_id: FIRMA, user_id: 'pracownik', status: 'active' }],
    tax_profiles: [profil('ryczalt')],
    tax_settlements: [],
  };
  for (const zbior of [m.bledy, m.bezPodpisu, m.brakLiczby, m.wylaczone]) zbior.clear();
  m.ewidencja = ewidencja();
  m.kpir = { 2025: kpir(2025), 2026: kpir(2026), 2027: kpir(2027) };
  m.vat = ZWOLNIONA;
  vi.spyOn(console, 'error').mockImplementation(doSladu('log'));
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Cała odpowiedź z kolejnością pól i pełny ślad. `undefined` zostaje widoczne, bo zwykły JSON je gubi. */
async function pelny(miesiac: string, opcje: Opcje = {}) {
  const dane = await czytajTenMiesiac(baza('klient'), FIRMA, miesiac, opcje);
  // Odpowiedzi z Z-099, Z-111 i Z-150 są nowsze niż migawka. Wycięte tylko przy „nie”, więc reszta zgadza się z nią co do znaku.
  const slad = m.slad.join('\n').replaceAll(/, zus_inne_osoby, zus_wylaczenie_ulg(, zus_wyzsza_podstawa, zus_najnizsza_pensja)?(, zus_inne_tytuly, zus_miesiac_wieku)?/g, '');
  const json = JSON.stringify(dane, (_k, v) => (v === undefined ? '(undefined)' : v));
  if (dane.ok) expect(dane.wynik.profil).toMatchObject({ inneOsoby: 'nie', wylaczenieUlg: 'nie', wyzszaPodstawa: 'nie', najnizszaPensja: null, inneTytuly: 'nie', miesiacWieku: null });
  return { dane, slad, json: json.replaceAll('"inneOsoby":"nie","wylaczenieUlg":"nie","wyzszaPodstawa":"nie","najnizszaPensja":null,"inneTytuly":"nie","miesiacWieku":null,', '') };
}

/**
 * Zapis przypadku do migawki: początek skrótu SHA-256 pełnego śladu i pełnej odpowiedzi (każdy znak), a obok kwoty pozycji po
 * kolei albo liczba braków, żeby czerwony test mówił, co się zmieniło. Całość bez skrótów waży 420 kB; jeden przypadek stoi w migawce w całości.
 */
async function zapis(miesiac: string, opcje: Opcje = {}): Promise<string> {
  const { dane, slad, json } = await pelny(miesiac, opcje);
  const opis = dane.ok ? dane.pozycje.map((p) => (p.ok ? p.kwotaGr : 'brak')) : [`braki: ${dane.braki.length}`];
  return `ślad ${skrot(slad).slice(0, 16)}, odpowiedź ${skrot(json).slice(0, 16)}: ${opis.join(', ')}`;
}

describe('migawka', () => {
  it('w całości: ryczałt, biuro', async () => {
    m.vat = VAT['z groszami (alarm strażnika)'];
    zBiurem();
    const { slad, json } = await pelny('2026-10', BIURO);
    expect(`${slad}\n${json}`).toMatchSnapshot();
  });

  describe.each(FORMY)('forma %s', (forma) => {
    it.each(ODBIORCY.flatMap(([kto, ustaw, opcje]) => ['2026-10', '2027-01'].map((mies) => [kto, mies, ustaw, opcje] as const)))('%s, %s', async (_kto, mies, ustaw, opcje) => {
      m.tabele.tax_profiles = [profil(forma)];
      m.vat = vatZKwota();
      ustaw();
      expect(await zapis(mies, opcje)).toMatchSnapshot();
    });
  });

  it.each(Object.keys(VAT).flatMap((stan) => ODBIORCY.map(([kto, ustaw, opcje]) => [stan, kto, ustaw, opcje] as const)))('VAT %s, %s', async (stan, _kto, ustaw, opcje) => {
    m.vat = VAT[stan];
    ustaw();
    expect(await zapis('2026-10', { nadwyzkaVat: 12, ...opcje })).toMatchSnapshot();
  });

  it.each([
    ['firma zwolniona, klient', () => undefined, {}],
    ['firma zwolniona, biuro', zBiurem, BIURO],
    ['obszar VAT wyłączony', () => m.wylaczone.add('vat'), {}],
  ] as [string, () => void, Opcje][])('bez pozycji VAT: %s', async (_n, ustaw, opcje) => {
    ustaw();
    expect(await zapis('2026-10', opcje)).toMatchSnapshot();
  });

  const PODPISY: [string, string[]][] = [
    ['żadna sekcja', WSZYSTKIE],
    ['bez podatku', ['ryczalt', 'skala', 'liniowy']],
    ['bez ZUS i zdrowotnej', ['zus', 'zdrowotna']],
  ];
  it.each(PODPISY.flatMap(([n, bez]) => [ODBIORCY[0], ODBIORCY[2], ODBIORCY[3]].flatMap(([kto, ustaw, opcje]) => ['zwolniona', 'z kwotą', 'brak w danych'].map((vat) => [n, kto, vat, bez, ustaw, opcje] as const))))(
    'podpisy: %s, %s, VAT %s',
    async (_n, _kto, vat, bez, ustaw, opcje) => {
      bez.forEach((s) => m.bezPodpisu.add(s));
      m.brakLiczby.add('zus');
      m.vat = VAT[vat] ?? ZWOLNIONA;
      ustaw();
      expect(await zapis('2026-10', opcje)).toMatchSnapshot();
    },
  );

  it('klient, nieudane sprawdzenie biura: brak VAT i wpis w Sentry', async () => {
    m.vat = vatZKwota();
    m.bledy.add('biuro_klienci');
    expect(await zapis('2026-10')).toMatchSnapshot();
    expect(m.slad.filter((s) => s.startsWith('Sentry'))).toEqual([expect.stringContaining('vat-firma-z-biurem')]);
  });

  it.each([['ulga_na_start', []], ['etat_obok', []], ['ulga_na_start', ['zus']]])('przypomnienie, składki 0 zł: %s, bez podpisu: %j', async (zus_etap, bez) => {
    bez.forEach((s) => m.bezPodpisu.add(s));
    m.vat = vatZKwota();
    m.tabele.tax_profiles = [profil('ryczalt', { zus_etap, zus_od: '2026-08-01', chorobowe: false })];
    zBiurem();
    const { dane } = await pelny('2026-10', { dlaPrzypomnienia: true });
    // Z-113: podpis sekcji nie zmienia odpowiedzi silnika, że składek społecznych nie ma.
    expect(dane).not.toHaveProperty('brakSkladekSpolecznych');
    m.slad = [];
    expect(await zapis('2026-10', { dlaPrzypomnienia: true })).toMatchSnapshot();
    // Ulga od 1.02.2026 skończyła się przed październikiem: ta sama ścieżka mówi wtedy „tak”.
    m.tabele.tax_profiles = [profil('ryczalt', { zus_etap: 'ulga_na_start', zus_od: '2026-02-01', chorobowe: false })];
    expect((await pelny('2026-10', { dlaPrzypomnienia: true })).dane).toHaveProperty('brakSkladekSpolecznych', true);
  });

  describe('zapisane rozliczenia i zapłaty spoza wyliczenia', () => {
    const wiersze = (mies: string) => [
      rozliczenie('2025-12', 'zus_spoleczne', 40_000, '2025-12-30', true),
      rozliczenie('2026-09', 'zus_spoleczne', 50_000, `${mies}-08`),
      rozliczenie('2026-09', 'zdrowotna', 46_000, `${mies}-09`, true),
      ...['ryczalt', 'pit', 'zus_spoleczne', 'zdrowotna', 'vat'].map((r) => rozliczenie(mies, r, 70_000, null)),
      { ...rozliczenie(mies, 'ryczalt', 71_000, null, true), wersja: 2 },
      { ...rozliczenie(mies, 'vat', 72_000, '2026-12-01', true), wersja: 2 },
    ];
    it.each([
      ['podpisane', '2026-10', []],
      ['styczeń 2026: zapłata sprzed pierwszego miesiąca', '2026-01', []],
      ['styczeń 2027: podpis ma tylko poprzedni rok', '2027-01', ['ryczalt', 'skala', 'liniowy', 'zus', 'zdrowotna 2027']],
      ['PIT z podpisem samego liniowego', '2026-10', ['ryczalt', 'skala', 'zus', 'zdrowotna']],
      ['bez podpisu', '2026-10', WSZYSTKIE],
    ])('klient, %s', async (_n, mies, bez) => {
      bez.forEach((s) => m.bezPodpisu.add(s));
      m.tabele.tax_settlements = wiersze(mies);
      expect(await zapis(mies)).toMatchSnapshot();
    });

    it.each(FORMY)('biuro, %s: zapłaty idą do odliczeń', async (forma) => {
      m.tabele.tax_profiles = [profil(forma)];
      m.tabele.tax_settlements = wiersze('2026-10');
      zBiurem();
      expect(await zapis('2026-10', BIURO)).toMatchSnapshot();
    });
  });

  it.each<[string, string, () => void]>([
    ['rozliczenia', '2026-10', () => m.bledy.add('tax_settlements')],
    ['profil', '2026-10', () => m.bledy.add('tax_profiles')],
    ['rozliczenia przed profilem', '2026-10', () => ['tax_settlements', 'tax_profiles'].forEach((t) => m.bledy.add(t))],
    ['profil przed wyłączoną KPiR', '2026-10', () => (m.bledy.add('tax_profiles'), m.wylaczone.add('kpir'))],
    ['wyłączona KPiR przy ryczałcie: bez błędu', '2026-10', () => m.wylaczone.add('kpir')],
    ['wyłączona KPiR', '2026-10', () => (m.tabele.tax_profiles = [profil('skala')], m.wylaczone.add('kpir'))],
    ['ewidencja: odczyt', '2026-10', () => (m.ewidencja = { ok: false, komunikat: KOMUNIKAT_ODCZYT })],
    ['ewidencja: dane', '2026-10', () => (m.ewidencja = { ok: false, komunikat: 'Koszt jest zdublowany.' })],
    ['KPiR: odczyt', '2026-10', () => (m.tabele.tax_profiles = [profil('skala')], m.kpir[2026] = { ok: false, komunikat: KOMUNIKAT_ODCZYT })],
    ['KPiR: dane', '2026-10', () => (m.tabele.tax_profiles = [profil('skala')], m.kpir[2026] = { ok: false, komunikat: 'Koszt jest zdublowany.' })],
    ['KPiR poprzedniego roku: odczyt', '2027-01', () => (m.tabele.tax_profiles = [profil('liniowy')], m.kpir[2026] = { ok: false, komunikat: KOMUNIKAT_ODCZYT })],
    ['KPiR poprzedniego roku: dane', '2027-01', () => (m.tabele.tax_profiles = [profil('liniowy')], m.kpir[2026] = { ok: false, komunikat: 'Waluta.' })],
    ['biuro', '2026-10', () => m.bledy.add('biuro_klienci')],
    ['braki silnika: firma bez ustawień', '2026-10', () => (m.tabele.tax_profiles = [])],
  ])('błędy: %s', async (_n, mies, ustaw) => {
    m.tabele.tax_settlements = [rozliczenie(mies, 'vat', 70_000, null), rozliczenie('2026-09', 'zdrowotna', 46_000, null, true)];
    m.vat = vatZKwota();
    zBiurem();
    ustaw();
    expect(await zapis(mies, BIURO)).toMatchSnapshot();
  });
});

describe('odczyty idą naraz', () => {
  it('VAT, rozliczenia i profil zaczynają się, zanim skończy się pierwszy z nich; KPiR dwóch lat też', async () => {
    m.tabele.tax_profiles = [profil('skala')];
    m.vat = vatZKwota();
    zBiurem();
    expect((await czytajTenMiesiac(baza('klient'), FIRMA, '2027-01', BIURO)).ok).toBe(true);
    const kroki = m.slad.map((s) => s.split(' ').slice(0, 2).join(' '));
    expect(kroki.slice(0, 3)).toEqual(['> vat', '> klient.tax_settlements', '> klient.tax_profiles']);
    expect(kroki.slice(-4, -2)).toEqual(['> kpir-2027', '> kpir-2026']);
  });
});

/**
 * Regułę włącza komentarz w samym pliku, więc `pnpm lint` pilnuje jej na zwykłej konfiguracji. `eslint.config.mjs` to maszyneria
 * filtra i zmienia się tylko z gałęzi `ustawienia/*`. Drugi test podaje regułę sam, więc usunięcie komentarza nic nie daje.
 */
describe('złożoność funkcji najwyżej 25', () => {
  const PLIK = 'lib/ksiegowosc/ten-miesiac-dane.ts';
  const cwd = resolve(__dirname, '../..');
  const zrodlo = readFileSync(resolve(cwd, PLIK), 'utf8');
  const zlozonosc = async (kod: string, rules: Linter.RulesRecord = {}, allowInlineConfig = true) => {
    const [wynik] = await new ESLint({ cwd, allowInlineConfig, overrideConfig: { rules } }).lintText(kod, { filePath: PLIK });
    return wynik.messages.filter((w) => w.fatal || (w.ruleId === 'complexity' && w.severity === 2)).map((w) => w.message);
  };

  it('zwykła konfiguracja (`pnpm lint`) zatrzymuje w tym pliku funkcję o złożoności 26, a 25 przepuszcza', async () => {
    const funkcja = (n: number) => `${zrodlo}\nexport function proba(x: number) {\n${'  if (x) x += 1;\n'.repeat(n - 1)}  return x;\n}\n`;
    expect(await zlozonosc(funkcja(26))).toEqual([expect.stringContaining("'proba' has a complexity of 26")]);
    expect(await zlozonosc(funkcja(25))).toEqual([]);
  }, 60_000);

  it('żadna funkcja w pliku nie przekracza 25, także bez komentarza', async () => {
    expect(await zlozonosc(zrodlo, { complexity: ['error', 25] }, false)).toEqual([]);
  }, 60_000);
});
