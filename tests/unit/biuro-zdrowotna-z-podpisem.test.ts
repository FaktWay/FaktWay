import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ZaliczkiBezDnia } from '@/lib/biuro/kwoty-miesiaca';
import type { PrzychodOdStycznia } from '@/lib/biuro/przychod-od-stycznia';

import { dane as miesiacKlienta, zeStanemPrzychodu } from './helpers/miesiac-klienta';

/**
 * Kto widzi składki ZUS i zdrowotną po podpisie „księgowa AI, dwa klucze”
 * (Z-018) i kiedy zamiast kwoty jest „brak” (Z-086, Z-087, Z-099,
 * Z-102, Z-111, Z-121, Z-125, Z-150, Z-155).
 *
 * Prawdziwe: parametry i podpisy z `lib/ksiegowosc/parametry`, bramka
 * `brakujace()`, odczyt ustawień z odpowiedziami na pytania (`tax_profiles`),
 * `czytajTenMiesiac` z silnikiem i oznaczeniami sprzedaży rzeczy firmy,
 * `kwotyKlienta` (jedyna droga kwoty na ekran biura), sprawdzenie biura
 * `lib/biuro/widok-kwot.ts` i odpowiedź telefonu. Atrapy: baza w pamięci,
 * księgi firmy, VAT i wyłącznik modułu.
 */

const FIRMA = 'firma-1';
type Wiersz = Record<string, unknown>;
const m = vi.hoisted(() => ({
  forma: 'ryczalt', etap: 'preferencyjny', zusOd: '2026-01-01' as string | null, chorobowe: true, inneOsoby: 'nie' as string | null, wylaczenieUlg: 'nie' as string | null,
  wyzszaPodstawa: 'nie' as string | null, najnizszaPensja: null as string | null, inneTytuly: 'bez_tytulow_i_zwolnien' as string | null, miesiacWieku: '2050-01' as string | null,
  przychodGr: 0, majatekGr: 0, wczesniejGr: 0, miesiac: '10', wpisy: [] as [string, 'k7' | 'k13', number][], tabele: {} as Record<string, Record<string, unknown>[]>,
}));
const START = { ...m };
const PELNE = { etap: 'pelny', zusOd: null, chorobowe: true };

/** Wiersz ustawień podatkowych firmy; czyta go prawdziwe `czytajWersjeProfilu`. */
const ustawienia = () => ({
  id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: m.forma, stawka_domyslna: m.forma === 'ryczalt' ? 1200 : null, zus_etap: m.etap, zus_od: m.zusOd,
  chorobowe: m.chorobowe, nrs_zus: null, najem: false, zus_inne_osoby: m.inneOsoby, zus_wylaczenie_ulg: m.wylaczenieUlg, zus_wyzsza_podstawa: m.wyzszaPodstawa, zus_najnizsza_pensja: m.najnizszaPensja,
  zus_inne_tytuly: m.inneTytuly, zus_miesiac_wieku: m.miesiacWieku,
});
const wersje = async () => {
  const { zWiersza } = await vi.importActual<typeof import('@/lib/ksiegowosc/profil')>('@/lib/ksiegowosc/profil');
  return [zWiersza(ustawienia() as never)];
};
// Telefon nie pokazuje miesięcy z przyszłości, więc „dziś” jest po rozliczanych miesiącach.
vi.mock('@/lib/format/warsaw-date', async (orig) => ({ ...(await orig<typeof import('@/lib/format/warsaw-date')>()), todayInWarsaw: () => '2027-03-02' }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/vat-dane')>()),
  czytajVat: async () => ({ ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true }),
}));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajEwidencje: async (_c: unknown, _t: string, rok: number) => ({
    ok: true, wersje: await wersje(), wpisy: [],
    ewidencja: {
      rok, braki: [], pominiete: [], ryczaltWRoku: true,
      // Przychód ze stycznia, a w rozliczanym miesiącu zwykły przychód i sprzedaż auta firmowego (wpis `auto`).
      wiersze: ([['styczen', m.wczesniejGr, '01'], ['sprzedaz', m.przychodGr, m.miesiac], ['auto', m.majatekGr, m.miesiac]] as const).filter(([, gr]) => gr).map(([id, kwotaGr, mc], lp) => ({
        lp, dataWpisu: `${rok}-${mc}-05`, dataPrzychodu: `${rok}-${mc}-05`, dowod: `FV/${lp}`, numerKsef: null, krajKontrahenta: null, idKontrahenta: null,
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
    return { ok: true, wpisy: [], wersje: await wersje(), kpir: zbudujKpir({ rok, faktury: [], koszty: [], wpisy, wersje: await wersje(), kursy: new Map() }) };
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
const { BRAK_PRZY_ETACIE, BRAK_ZDROWOTNEJ_OD_DOCHODU, kwotyKlienta, UWAGA_ZDROWOTNEJ, UWAGA_ZUS } = await import('@/lib/biuro/kwoty-miesiaca');

const { kwotyDoZapisu, odmowaZOdpowiedzi, pytaniaDoBiura } = await import('@/lib/biuro/zatwierdzenie');

const TYLKO_BIURO = 'Kwoty z tej części (składka zdrowotna) pokazujemy tylko biuru rachunkowemu, które prowadzi firmę, więc tutaj ich nie pokazujemy.';
const TYLKO_BIURO_ZUS = TYLKO_BIURO.replace('składka zdrowotna', 'składki ZUS');

beforeEach(() => {
  Object.assign(m, START);
  m.tabele = {
    tax_profiles: [],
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
async function odczyt(miesiac: string, biuro?: string, o: { przychod?: PrzychodOdStycznia; zaliczki?: ZaliczkiBezDnia } = {}) {
  m.miesiac = miesiac.slice(5);
  m.tabele.tax_profiles = [ustawienia()];
  const dane = await czytajTenMiesiac(baza, FIRMA, miesiac, biuro ? { odbiorca: { biuro } } : {});
  const wyliczenie = zeStanemPrzychodu(dane, o.przychod);
  const lista = kwotyKlienta(wyliczenie.ok && o.zaliczki ? { ...wyliczenie, zaliczkiBezDnia: o.zaliczki } : wyliczenie);
  return { dane, wyliczenie, naEkranie: lista.find((p) => p.rodzaj === 'zdrowotna'), zus: lista.find((p) => p.rodzaj === 'zus_spoleczne') };
}
async function telefon(miesiac: string): Promise<string> {
  const wywolujacy = { headers: {}, org: { tenantId: FIRMA, role: 'owner' }, db: baza, user: { id: 'wlasciciel' } } as never;
  return (await monthForMobile(wywolujacy, new Request(`https://x.test/api/mobile/v1/ksiegowosc?miesiac=${miesiac}`))).text();
}

it('podpisy w pliku: zdrowotna w obu latach, składki ZUS tylko na 2026 r.', () => {
  for (const p of [PARAMETRY[2026]!.zdrowotna, PARAMETRY[2026]!.zus, PARAMETRY[2027]!.zdrowotna]) expect(p.sprawdzila?.kto).toMatch(/^księgowa AI, dwa klucze, R-\d{4}-v\d+(?:(?:, | i )R-\d{4}-v\d+)*$/);
  expect(PARAMETRY[2027]!.zus.sprawdzila).toBeNull();
});

describe('kwotę ma tylko pracownik biura', () => {
  it.each([
    ['ryczałt, styczeń 2026 z kwot 2026 r.', '2026-01', 1_500_000],
    ['ryczałt, październik 2026', '2026-10', 4_500_000],
    ['ryczałt, równo 60 000 zł', '2026-10', 6_000_000],
  ])('%s: 498,35 zł na ekranie biura, klient i obcy pracownik bez kwoty', async (_opis, miesiac, przychodGr) => {
    m.przychodGr = przychodGr;
    expect((await odczyt(miesiac, 'pracownik')).naEkranie).toMatchObject({ stan: 'kwota', kwotaGr: 49_835, uwaga: UWAGA_ZDROWOTNEJ });
    for (const slowa of [/tylko przychód zapisany w FaktWay/, /zawieszona/, /poprzedniego roku/, /emeryturę/, /etat/]) expect(UWAGA_ZDROWOTNEJ).toMatch(slowa);

    for (const osoba of [undefined, 'z-innego-biura']) {
      const { dane, naEkranie } = await odczyt(miesiac, osoba);
      expect(naEkranie).toMatchObject({ stan: 'brak', powod: expect.stringContaining(TYLKO_BIURO) });
      expect(JSON.stringify(dane)).not.toContain('49835');
    }
    const naTelefonie = await telefon(miesiac);
    expect(naTelefonie).toContain(TYLKO_BIURO);
    expect(naTelefonie).not.toMatch(/49835|498,35/);
  });

  it.each([
    ['preferencyjne z chorobową, styczeń 2026', '2026-01', { chorobowe: true }, 45_618, /45618|456,18/],
    ['preferencyjne bez chorobowej, październik 2026', '2026-10', { chorobowe: false }, 42_086, /42086|420,86/],
    // R-0096-v2 i R-0104-v2: z Funduszem Pracy i Funduszem Solidarnościowym 138,47 zł, a po 55 albo 60 latach bez nich.
    ['pełne z chorobową, listopad 2026', '2026-11', PELNE, 192_676, /192676|1.926,76/],
    ['pełne bez chorobowej, styczeń 2026', '2026-01', { ...PELNE, chorobowe: false }, 178_829, /178829|1.788,29/],
    ['pełne z chorobową po 55 albo 60 latach, październik 2026', '2026-10', { ...PELNE, miesiacWieku: '2026-01' }, 178_829, /178829|1.788,29/],
  ])('składki ZUS %s: kwota na ekranie biura, klient i obcy pracownik bez kwoty', async (_opis, miesiac, z, kwotaGr, zapis) => {
    Object.assign(m, z);
    expect((await odczyt(miesiac, 'pracownik')).zus).toMatchObject({ stan: 'kwota', kwotaGr, uwaga: UWAGA_ZUS });
    for (const osoba of [undefined, 'z-innego-biura']) {
      const { dane, zus } = await odczyt(miesiac, osoba);
      expect(zus).toMatchObject({ stan: 'brak', powod: expect.stringContaining(TYLKO_BIURO_ZUS) });
      expect(JSON.stringify(dane)).not.toMatch(zapis);
    }
    const naTelefonie = await telefon(miesiac);
    expect(naTelefonie).toContain(TYLKO_BIURO_ZUS);
    expect(naTelefonie).not.toMatch(zapis);
  });

  it('ulga na start: 0,00 zł to kwota; etat obok: „brak”, bo pensji nie znamy (Z-150)', async () => {
    Object.assign(m, { etap: 'ulga_na_start', zusOd: '2026-06-01' });
    expect((await odczyt('2026-10', 'pracownik')).zus).toMatchObject({ stan: 'kwota', kwotaGr: 0 });
    Object.assign(m, { etap: 'etat_obok', zusOd: null });
    expect((await odczyt('2026-10', 'pracownik')).zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: BRAK_PRZY_ETACIE });
  });

  it('składka ZUS wpisana przez biuro przed podpisem dalej idzie do zatwierdzenia, a nie kwota programu; bez wpisu idzie kwota programu', async () => {
    const { wyliczenie } = await odczyt('2026-10', 'pracownik');
    const doZapisu = (wpisaneGr: number[]) => kwotyDoZapisu({
      miesiac: '2026-10', wyliczenie: { ok: true, dane: wyliczenie },
      kwotyBiura: { ok: true, dane: wpisaneGr.map((kwotaGr) => ({ rodzaj: 'zus_spoleczne' as const, kwotaGr, kto: 'Pracownik', kiedy: '2026-11-05T10:00:00Z' })) },
    }).find((k) => k.rodzaj === 'zus_spoleczne');
    expect(doZapisu([40_000])).toMatchObject({ kwota_gr: 40_000, zrodlo: 'biuro' });
    expect(doZapisu([])).toMatchObject({ kwota_gr: 45_618, zrodlo: 'program' });
  });

  it('przy wyłączonej fladze panelu biura kwoty nie dostaje także pracownik biura', async () => {
    m.przychodGr = 4_500_000;
    m.tabele.global_feature_flags = [{ flag: 'biuroEnabled', enabled: false }];
    const { dane, naEkranie } = await odczyt('2026-10', 'pracownik');
    expect(naEkranie).toMatchObject({ stan: 'brak' });
    expect(JSON.stringify(dane)).not.toContain('49835');
  });
});

describe('„brak” zamiast kwoty, także dla pracownika biura', () => {
  // Pełne składki z chorobową od stycznia do października 2026 r. to 10 × 1 788,29 zł (R-0001-v1): o tyle przychód może być niższy.
  it.each([
    ['tuż nad 60 000 zł', 6_000_001, 'ponad próg'],
    ['60 000 zł i pełne składki', 6_000_000 + 1_788_290, 'ponad próg'],
    ['grosz dalej', 6_000_000 + 1_788_291, 83_058],
    ['300 000 zł', 30_000_000, 83_058],
    ['tuż nad 300 000 zł', 30_000_001, 'ponad próg'],
    ['300 000 zł i pełne składki', 30_000_000 + 1_788_290, 'ponad próg'],
    ['grosz dalej niż drugi próg', 30_000_000 + 1_788_291, 149_504],
  ])('ryczałt, przychód od stycznia %s: brak blisko progu, kwota z dala od niego', async (_opis, przychodGr, oczekiwane) => {
    m.przychodGr = przychodGr;
    expect((await odczyt('2026-10', 'pracownik')).naEkranie).toMatchObject(
      typeof oczekiwane === 'number' ? { stan: 'kwota', kwotaGr: oczekiwane, uwaga: UWAGA_ZDROWOTNEJ } : { stan: 'brak', powod: expect.stringContaining(oczekiwane) },
    );
    expect(await telefon('2026-10')).not.toMatch(/83058|830,58|149504|1.495,04/);
  });

  // Zapas to pełne składki za każdy miesiąc od stycznia, więc wystarcza też przy niższych i po zmianie rodzaju. W styczniu płaci się za grudzień 2025, a te były niższe.
  it.each([['pelny', null], ['preferencyjny', '2026-01-01'], ['ulga_na_start', '2026-01-01']])('zapas przy obu progach w każdym miesiącu 2026 r., etap %s', async (etap, zusOd) => {
    for (let nr = 1; nr <= 12; nr++) {
      for (const [progGr, kwotaGr] of [[6_000_000, 83_058], [30_000_000, 149_504]] as const) {
        const miesiac = `2026-${String(nr).padStart(2, '0')}`;
        const poZapasieGr = progGr + nr * 178_829;
        for (const [przychodGr, oczekiwane] of [[poZapasieGr, { stan: 'brak' }], [poZapasieGr + 1, { stan: 'kwota', kwotaGr }]] as const) {
          Object.assign(m, { etap, zusOd, przychodGr });
          expect((await odczyt(miesiac, 'pracownik')).naEkranie, `${miesiac}, ${przychodGr}`).toMatchObject(oczekiwane);
        }
      }
    }
  });

  // Zaległych i zapłaconych z góry składek program nie zna (Z-102), a mogą zmieścić w progu także przychód tuż za zapasem.
  // Biuro widzi więc kwotę z uwagą i zatwierdza ją dopiero po „nie” na pytanie o takie składki.
  it.each([[6_000_000 + 1_788_291, 83_058], [30_000_000 + 1_788_291, 149_504]])('przychód %i gr, tuż za zapasem: bez „nie” o zaległych i wyższych składkach kwoty nie da się zatwierdzić', async (przychodGr, kwotaGr) => {
    m.przychodGr = przychodGr;
    const { naEkranie, wyliczenie } = await odczyt('2026-10', 'pracownik');
    expect(naEkranie).toMatchObject({ stan: 'kwota', kwotaGr, uwaga: expect.stringMatching(/zaległe, zapłacone z góry.*mogą obniżyć próg/) });
    const pytania = pytaniaDoBiura(miesiacKlienta({ miesiac: '2026-10', wyliczenie: { ok: true, dane: wyliczenie } }));
    expect(pytania.find((p) => p.id === 'wyzsze_skladki')?.tresc).toMatch(/zaległe, z góry/);
    const nie = { sprzedaz_albo_zawieszenie: 'nie', wakacje_albo_zasilek: 'nie' } as const;
    expect(odmowaZOdpowiedzi(pytania, nie)).not.toBeNull();
    expect(odmowaZOdpowiedzi(pytania, { ...nie, wyzsze_skladki: 'tak' })).toContain('mogą obniżyć próg składki zdrowotnej');
    expect(odmowaZOdpowiedzi(pytania, { ...nie, wyzsze_skladki: 'nie' })).toBeNull();
  });

  // Art. 82 ust. 9b ustawy o świadczeniach, t.j. Dz.U. 2025 poz. 1461: przychody „w wysokości nie wyższej niż 50 % minimalnego wynagrodzenia”.
  it('zdrowotna przy etacie obok: do połowy płacy minimalnej (2 403,00 zł) może jej nie być, grosz dalej kwota', async () => {
    Object.assign(m, { etap: 'etat_obok', zusOd: null, przychodGr: 240_300 });
    expect((await odczyt('2026-10', 'pracownik')).naEkranie).toMatchObject({ stan: 'brak', powod: expect.stringContaining('najniższej pensji na etacie') });
    m.przychodGr = 240_301;
    expect((await odczyt('2026-10', 'pracownik')).naEkranie).toMatchObject({ stan: 'kwota', kwotaGr: 49_835 });
    // Liczy się przychód rozliczanego miesiąca (R-0107-v1 pkt 1), a nie od stycznia.
    for (const [przychodGr, stan] of [[0, 'brak'], [240_300, 'brak'], [240_301, 'kwota']] as const) {
      Object.assign(m, { przychodGr, wczesniejGr: 4_000_000 });
      expect((await odczyt('2026-10', 'pracownik')).naEkranie, `ze styczniem, ${przychodGr}`).toMatchObject({ stan });
    }
    m.wczesniejGr = 0;
    // R-0107-v1: ponad połowę dopiero z oznaczoną sprzedażą auta to też „brak”.
    m.tabele.sprzedaz_majatku = [{ id: 's1', tenant_id: FIRMA, invoice_id: null, ledger_entry_id: 'auto' }];
    for (const [przychodGr, stan] of [[100_000, 'brak'], [240_300, 'brak'], [240_301, 'kwota']] as const) {
      Object.assign(m, { przychodGr, majatekGr: 2_000_000 });
      expect((await odczyt('2026-10', 'pracownik')).naEkranie, String(przychodGr)).toMatchObject({ stan });
    }
  });

  it.each([
    ['inne osoby w ZUS albo co najmniej 10 ubezpieczonych (art. 28 ust. 2 ustawy wypadkowej)', { inneOsoby: 'tak' }, 'co najmniej 10 ubezpieczonych'],
    ['inne osoby: „nie wiem”', { inneOsoby: 'nie_wiem' }, 'odpowiedź „nie wiem”'],
    ['inne osoby: bez odpowiedzi', { inneOsoby: null }, 'brakuje odpowiedzi'],
    ['wyłączenie z preferencji (art. 18a ust. 2 ustawy o sus)', { wylaczenieUlg: 'tak' }, 'nie przysługują'],
    ['wyłączenie z ulgi na start', { wylaczenieUlg: 'tak', etap: 'ulga_na_start', zusOd: '2026-06-01' }, 'nie przysługują'],
    ['wyłączenie: bez odpowiedzi', { wylaczenieUlg: null }, 'brakuje odpowiedzi'],
    ['podstawa wyższa niż najniższa', { wyzszaPodstawa: 'tak' }, 'podstawę składek wyższą niż najniższa'],
    ['podstawa: „nie wiem”', { wyzszaPodstawa: 'nie_wiem' }, 'odpowiedź „nie wiem”'],
    ['podstawa: bez odpowiedzi', { wyzszaPodstawa: null }, 'brakuje odpowiedzi'],
    // Etat 3 500 zł i podstawa 1 441,80 zł to razem ponad płacę minimalną, więc należy się też Fundusz Pracy: 491,50 zł, a nie 456,18 zł (R-0096-v2).
    ['inny tytuł do ubezpieczeń, emerytura albo renta', { inneTytuly: 'tak' }, 'inny tytuł do ubezpieczeń'],
    ['inny tytuł: „nie wiem”', { inneTytuly: 'nie_wiem' }, 'odpowiedź „nie wiem”'],
    ['inny tytuł: bez odpowiedzi', { inneTytuly: null }, 'brakuje odpowiedzi'],
    ['Mały ZUS plus (art. 18c ustawy o sus)', { etap: 'maly_zus_plus' }, 'Mały ZUS plus'],
    // Osoba zwolniona z Funduszu Pracy (art. 259 ust. 1 pkt 4 ustawy o rynku pracy) płaci 1 788,29 zł, a nie 1 926,76 zł (R-0096-v2, warunek W3).
    ['pełne: inny tytuł, emerytura, renta albo zwolnienie ze składki na Fundusz Pracy', { ...PELNE, inneTytuly: 'tak' }, 'jest zwolniony ze składki na Fundusz Pracy'],
    ['pełne, to samo pytanie: „nie wiem”', { ...PELNE, inneTytuly: 'nie_wiem' }, 'zwolnienie ze składki na Fundusz Pracy jest odpowiedź „nie wiem”'],
    // W bazie samo „nie” to odpowiedź na wcześniejsze pytanie, bez zwolnienia ze składki, więc kwoty z niej nie ma (00297).
    ['pełne, „nie” na wcześniejsze, węższe pytanie', { ...PELNE, inneTytuly: 'nie' }, 'brakuje odpowiedzi na pytanie o inne tytuły do ubezpieczeń'],
    ['preferencyjne, „nie” na wcześniejsze, węższe pytanie', { inneTytuly: 'nie' }, 'brakuje odpowiedzi na pytanie o inne tytuły do ubezpieczeń'],
    ['pełne, to samo pytanie: bez odpowiedzi', { ...PELNE, inneTytuly: null }, 'brakuje odpowiedzi na pytanie o inne tytuły do ubezpieczeń'],
    ['pełne, wiek: „nie wiem”', { ...PELNE, miesiacWieku: 'nie_wiem' }, 'odpowiedź „nie wiem”'],
    ['pełne, wiek: bez odpowiedzi', { ...PELNE, miesiacWieku: null }, 'brakuje odpowiedzi'],
    ['pełne, miesiąc ukończenia 55 albo 60 lat', { ...PELNE, miesiacWieku: '2026-10' }, 'Na październik 2026 przypada'],
    ['koniec 24 miesięcy preferencji', { zusOd: '2024-10-01' }, 'trwał do 30.09.2026'],
    ['start preferencji w trakcie miesiąca', { zusOd: '2026-10-15' }, 'w trakcie miesiąca'],
  ])('składki ZUS, %s: brak', async (_opis, z, powod) => {
    Object.assign(m, z);
    expect((await odczyt('2026-10', 'pracownik')).zus).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: expect.stringContaining(powod) });
  });

  it.each([
    ['preferencyjne, styczeń', '2027-01', {}], ['preferencyjne, marzec', '2027-03', { chorobowe: false }], ['preferencyjne, kwiecień', '2027-04', {}],
    ['ulga na start, styczeń', '2027-01', { etap: 'ulga_na_start', zusOd: '2026-12-01' }], ['pełne, styczeń', '2027-01', PELNE],
  ])('składki ZUS 2027, %s: brak, bo rok nie ma podpisu', async (_opis, miesiac, z) => {
    Object.assign(m, z);
    const { dane, zus } = await odczyt(miesiac, 'pracownik');
    expect(zus).toMatchObject({ stan: 'brak', stawki: [{ rok: 2027, sekcja: 'zus' }] });
    expect(JSON.stringify(dane)).not.toMatch(/46985|469,85|43347|433,47|192676|1.926,76/);
  });

  // Z osobą współpracującą odejmuje się 2 × 17 882,90 zł, zostaje 44 234,20 zł, więc należy się 498,35 zł.
  it.each(['tak', 'nie_wiem', null])('sprzedaż 80 000 zł i odpowiedź o innych osobach w ZUS „%s”: brak zamiast 830,58 zł', async (inneOsoby) => {
    Object.assign(m, { przychodGr: 8_000_000, etap: 'pelny', zusOd: null, inneOsoby });
    expect((await odczyt('2026-10', 'pracownik')).naEkranie).toMatchObject({ stan: 'brak', powod: expect.stringContaining('za osoby współpracujące') });
  });

  /**
   * Podstawa 7 000 zł: składki od stycznia do października to 22 148 zł, zostaje 57 852 zł, więc należy się 498,35 zł.
   */
  it.each(['tak', 'nie_wiem', null])('sprzedaż 80 000 zł i odpowiedź o wyższej podstawie „%s”: brak obu składek zamiast 830,58 zł', async (wyzszaPodstawa) => {
    Object.assign(m, { przychodGr: 8_000_000, etap: 'pelny', zusOd: null, wyzszaPodstawa });
    const { dane, naEkranie, zus } = await odczyt('2026-10', 'pracownik');
    expect(naEkranie).toMatchObject({ stan: 'brak', powod: expect.stringContaining('ponad próg 60 000,00 zł') });
    expect(zus).toMatchObject({ stan: 'brak', powod: expect.stringContaining('podstawę składek wyższą niż najniższa') });
    expect(JSON.stringify(dane)).not.toMatch(/83058|830,58/);
  });

  it('zaliczka bez dnia wykonania (Z-125): brak, gdy próg byłby z nią inny; w ewidencji to kwota', async () => {
    m.przychodGr = 5_000_000;
    const zaliczka = { id: 'z1', numer: 'ZAL/1', dzien: '2026-05-10', nettoGr: 4_000_000, waluta: 'PLN', zamowienieGr: 4_000_000, zImportu: false, calaCena: true, przychodDoGr: 4_000_000, klucz: 'k', trwa: false };
    const czeka: ZaliczkiBezDnia = { stan: 'odczytane', niesprawdzone: [zaliczka] };
    expect((await odczyt('2026-10', 'pracownik', { zaliczki: czeka })).naEkranie).toMatchObject({ stan: 'brak', powod: expect.stringMatching(/ZAL\/1.*nie ma dnia wykonania/) });
    m.przychodGr = 9_000_000;
    expect((await odczyt('2026-10', 'pracownik')).naEkranie).toMatchObject({ stan: 'kwota', kwotaGr: 83_058 });
  });

  // R-0047-v2 (Z-155): start 5 maja, ulga do 30 listopada; start 1 stycznia, ulga do 30 czerwca.
  it.each([
    ['2026-05-05', '2026-05', 0], ['2026-05-05', '2026-10', 0], ['2026-05-05', '2026-11', 0], ['2026-05-05', '2026-12', 'trwał do 30.11.2026'],
    ['2026-01-01', '2026-06', 0], ['2026-01-01', '2026-07', 'trwał do 30.06.2026'],
  ])('ulga na start od %s, składki za %s: %s', async (zusOd, miesiac, oczekiwane) => {
    Object.assign(m, { etap: 'ulga_na_start', zusOd });
    expect((await odczyt(miesiac, 'pracownik')).zus).toMatchObject(oczekiwane === 0 ? { stan: 'kwota', kwotaGr: 0 } : { stan: 'brak', powod: expect.stringContaining(String(oczekiwane)) });
  });

  it('przychód sprzed współpracy nieznany (Z-121): silnik ma 498,35 zł, a klient biura „brak”; ponad 300 000 zł kwota zostaje', async () => {
    const niepewny: PrzychodOdStycznia = { stan: 'niepewny', rok: '2026', odMiesiaca: '2026-10', klucz: 'k' };
    m.przychodGr = 5_000_000;
    const { dane, naEkranie } = await odczyt('2026-10', 'pracownik', { przychod: niepewny });
    expect(dane.ok && dane.pozycje.find((p) => p.rodzaj === 'zdrowotna')).toMatchObject({ ok: true, kwotaGr: 49_835 });
    expect(naEkranie).toMatchObject({ stan: 'brak', doPotwierdzenia: niepewny });

    m.przychodGr = 40_000_000;
    expect((await odczyt('2026-10', 'pracownik', { przychod: niepewny })).naEkranie).toMatchObject({ stan: 'kwota', kwotaGr: 149_504 });
  });

  it('sprzedaż auta firmowego: nieoznaczona ponad progiem to brak, oznaczona nie wchodzi do progu', async () => {
    Object.assign(m, { przychodGr: 4_500_000, majatekGr: 2_000_000 });
    expect((await odczyt('2026-10', 'pracownik')).naEkranie).toMatchObject({ stan: 'brak', powod: expect.stringContaining('ponad próg') });
    m.tabele.sprzedaz_majatku = [{ id: 's1', tenant_id: FIRMA, invoice_id: null, ledger_entry_id: 'auto' }];
    expect((await odczyt('2026-10', 'pracownik')).naEkranie).toMatchObject({ stan: 'kwota', kwotaGr: 49_835 });
  });

  it.each(['skala', 'liniowy'].flatMap((forma) => [
    [forma, 'dochód', '2026-05', [['2026-04-10', 'k7', 1_000_000]]],
    [forma, 'strata w marcu, dochód w kwietniu', '2026-05', [['2026-03-10', 'k13', 500_000], ['2026-04-10', 'k7', 1_000_000]]],
    [forma, 'składka najniższa za luty 2027', '2027-02', [['2027-01-10', 'k7', 100_000]]],
  ] as const))('%s, %s: brak, bo program nie zna wszystkich składek i kosztów', async (forma, _opis, miesiac, wpisy) => {
    Object.assign(m, { forma, wpisy });
    const { dane, naEkranie } = await odczyt(miesiac, 'pracownik');
    const silnik = dane.ok ? dane.pozycje.find((p) => p.rodzaj === 'zdrowotna') : undefined;
    // Po stracie brak daje już silnik (Z-086), w pozostałych miesiącach ekran biura (Z-102).
    expect(naEkranie).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: silnik && !silnik.ok ? silnik.brak : BRAK_ZDROWOTNEJ_OD_DOCHODU });
    if (_opis.startsWith('strata')) expect(silnik).toMatchObject({ ok: false, brak: expect.stringContaining('marzec') });
  });
});
