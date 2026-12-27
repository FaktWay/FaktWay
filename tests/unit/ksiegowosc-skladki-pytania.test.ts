import { readdirSync, readFileSync } from 'node:fs';

import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { kwotyKlienta, UWAGA_ZDROWOTNEJ } from '@/lib/biuro/kwoty-miesiaca';
import { zbudujEwidencje, type FakturaEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir } from '@/lib/ksiegowosc/kpir';
import { PARAMETRY, type ParametryRoku } from '@/lib/ksiegowosc/parametry';
import { czytajWersjeProfilu, ETAPY_ZUS, profilSchema, type EtapZus, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { niezaplacone, trescTerminu } from '@/lib/ksiegowosc/przypomnienia';
import type { RodzajRozliczenia } from '@/lib/ksiegowosc/ten-miesiac';
import { czytajTenMiesiac } from '@/lib/ksiegowosc/ten-miesiac-dane';

import { STOPA_FUNDUSZU_PRACY_PB, zeStopaFunduszuPracy } from './helpers/fundusz-pracy';
import { zeStanemPrzychodu } from './helpers/miesiac-klienta';

/**
 * Z-099: składki społeczne tylko przy odpowiedzi „nie” na pytania z ustawień podatkowych.
 * Ścieżka jak na ekranie biura: wiersz `tax_profiles`, prawdziwy `czytajWersjeProfilu`,
 * `czytajTenMiesiac` i `kwotyKlienta`. Atrapy: baza, rola pracownika i dokumenty ksiąg.
 */

type Wiersz = Record<string, unknown>;
const m = vi.hoisted(() => ({ profile: [] as Record<string, unknown>[], brakKolumn: [] as string[], zapytania: [] as string[], faktury: [] as unknown[], rozliczenia: [] as unknown[], oznaczone: [] as string[] }));

vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({
  ...(await orig<typeof import('@/lib/biuro/widok-kwot')>()),
  widziKwotyBiura: async () => true,
  firmaMaBiuro: async () => true,
}));
const ksiega = (rok: number, wersje: readonly WersjaProfilu[]) => ({ rok, faktury: m.faktury as FakturaEwidencji[], wpisy: [], wersje, kursy: new Map() });
type Opcje = { wersje: readonly WersjaProfilu[] };
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajEwidencje: async (_c: unknown, _t: string, rok: number, o: Opcje) => ({ ok: true, ewidencja: zbudujEwidencje(ksiega(rok, o.wersje)) }),
}));
vi.mock('@/lib/ksiegowosc/kpir-dane', () => ({
  czytajKpir: async (_c: unknown, _t: string, rok: number, o: Opcje) => ({ ok: true, kpir: zbudujKpir({ ...ksiega(rok, o.wersje), koszty: [] }) }),
}));
const VAT = { ok: true as const, doZaplatyGr: 123_400, liczbaSprzedazy: 1, liczbaZakupow: 0 };
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/vat-dane')>()),
  czytajVat: async () => ({ ok: true, miesiac: '2026-11', nadwyzka: { zl: 0, zrodlo: 'brak' }, wynik: VAT }),
}));

const Z_PLIKU = { ...PARAMETRY };
const podstaw = (rok: number, p: ParametryRoku) => void ((PARAMETRY as Record<number, ParametryRoku>)[rok] = p);
beforeAll(() => {
  for (const [rok, zPliku] of Object.entries(Z_PLIKU)) {
    const p = structuredClone(zeStopaFunduszuPracy(zPliku, STOPA_FUNDUSZU_PRACY_PB));
    for (const sekcja of Object.values(p)) if (typeof sekcja === 'object') sekcja.sprawdzila = { kto: 'test', data: '2026-12-01' };
    // Zdrowotna przy ryczałcie na 2027 r. nie jest jeszcze ogłoszona, więc ma kwoty z atrapy.
    if (Number(rok) === 2027) {
      const liczby = p.zdrowotna.liczby as Record<string, { wartosc: number | null }>;
      Object.assign(liczby, { ryczaltDo60Tys: { wartosc: 55_000 }, ryczaltDo300Tys: { wartosc: 90_000 }, ryczaltPonad300Tys: { wartosc: 160_000 } });
    }
    podstaw(Number(rok), p);
  }
});
afterAll(() => {
  for (const [rok, p] of Object.entries(Z_PLIKU)) podstaw(Number(rok), p);
});

const baza = {
  from: (tabela: string) => {
    if (tabela === 'tax_profiles') {
      let kolumny: string[] = [];
      const l = {
        select: (k: string) => ((kolumny = k.split(', ')), m.zapytania.push(k), l),
        eq: () => l,
        // Jak PostgREST: nieznana kolumna to błąd, a odpowiedź ma tylko kolumny z zapytania.
        order: async () =>
          kolumny.some((k) => m.brakKolumn.includes(k))
            ? { data: null, error: { code: '42703', message: 'column does not exist' } }
            : { data: m.profile.map((w) => Object.fromEntries(kolumny.map((k) => [k, w[k] ?? null]))), error: null },
      };
      return l;
    }
    const l: Record<string, unknown> = {};
    for (const metoda of ['select', 'eq', 'in', 'lte', 'or', 'order']) l[metoda] = () => l;
    const dane = tabela === 'sprzedaz_majatku' ? m.oznaczone.map((id) => ({ id: `s-${id}`, invoice_id: id, ledger_entry_id: null })) : tabela === 'tax_settlements' ? m.rozliczenia : [];
    l.range = async () => ({ data: dane, count: dane.length, error: null });
    return l;
  },
} as unknown as SupabaseClient;

/** Miesiąc 55 albo 60 lat daleko po rozliczanych: składka na Fundusz Pracy jest. */
const WIEK_POZNIEJ = '2050-05';
const NIE = { zus_inne_osoby: 'nie', zus_wylaczenie_ulg: 'nie', zus_wyzsza_podstawa: 'nie', zus_inne_tytuly: 'bez_tytulow_i_zwolnien', zus_miesiac_wieku: WIEK_POZNIEJ };
const wiersz = (z: Wiersz = {}): Wiersz => ({
  id: 'p1', valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap: 'preferencyjny', zus_od: '2026-01-01', chorobowe: true, nrs_zus: null, najem: false, ...z,
});
const ustaw = (...wiersze: Wiersz[]) => void (m.profile = wiersze.map(wiersz));

async function policz(miesiac = '2026-11') {
  const dane = await czytajTenMiesiac(baza, 't1', miesiac, { odbiorca: { biuro: 'pracownik' } });
  if (!dane.ok) throw new Error(dane.braki.join(' '));
  const pozycja = (rodzaj: RodzajRozliczenia) => dane.pozycje.find((x) => x.rodzaj === rodzaj);
  const spoleczne = pozycja('zus_spoleczne')!;
  return { dane, pozycja, spoleczne, klient: kwotyKlienta(zeStanemPrzychodu(dane)).find((p) => p.rodzaj === 'zus_spoleczne') };
}
const brak = async (miesiac?: string) => {
  const { spoleczne, klient } = await policz(miesiac);
  if (spoleczne.ok) throw new Error(`kwota ${spoleczne.kwotaGr} zamiast braku`);
  expect(klient).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: spoleczne.brak });
  return spoleczne.brak;
};
const kwota = async (miesiac?: string) => {
  const { spoleczne } = await policz(miesiac);
  if (!spoleczne.ok) throw new Error(spoleczne.brak);
  return [spoleczne.kwotaGr, spoleczne.wejsciaHash];
};

beforeEach(() => {
  m.brakKolumn = [];
  m.zapytania = [];
  m.rozliczenia = [];
  m.oznaczone = [];
  m.faktury = ['2026-10-10', '2026-11-10'].map((dzien) => ({
    id: `f-${dzien}`, numer: `FV/${dzien}`, dataWystawienia: dzien, dataSprzedazy: dzien, rodzaj: 'zwykla', nettoGr: 1_000_000, waluta: 'PLN', numerKsef: null, fp: false,
    kontrahent: { kraj: 'PL', identyfikator: '1234567890', nazwa: 'Klient', adres: 'ul. Prosta 1, 00-001 Warszawa' }, rozliczoneZaliczkiGr: 0, pozycje: null,
  }) satisfies FakturaEwidencji);
});

const GDZIE = 'w Księgowości, w zakładce „Ustawienia podatkowe”, w części „Składki ZUS”';
const INNE = 'inne osoby';
const WYLACZENIE = 'inną działalność i byłego pracodawcę';

describe('odpowiedzi na pytania przy składkach społecznych', () => {
  // Kwoty i skróty z kodu sprzed Z-099.
  it.each([
    ['preferencyjne z chorobowym', {}, 45_618, '92ed3f8f517d7b3913349c428a426bf217b6536d5c99a8f1e33f043ef821a0e6'],
    ['pełne z chorobowym', { zus_etap: 'pelny', zus_od: null }, 192_676, 'a96411119d1efde49ccdb0483f75d6d0d3df1b1a75e7fe2c579e0cb994aa195c'],
    ['ulga na start', { zus_etap: 'ulga_na_start', zus_od: '2026-09-01', chorobowe: false }, 0, '5adcb1d1f14449bc74bf030272ca03aac2c5a6764058324f893d0910c4e062bd'],
    ['etat obok', { zus_etap: 'etat_obok', zus_od: null, chorobowe: false }, 0, 'ef7770ac2cff0b808852240c611529aa1a1744b7cce7a39126d71aacc1cf4975'],
  ])('„nie” przy obu: %s bez zmian kwoty i skrótu', async (_nazwa, z, kwotaGr, skrot) => {
    ustaw({ ...NIE, ...z });
    expect(await kwota()).toEqual([kwotaGr, skrot]);
  });

  it('preferencyjne z „nie” dochodzą do kwoty klienta biura: 456,18 zł', async () => {
    ustaw(NIE);
    expect((await policz()).klient).toMatchObject({ stan: 'kwota', kwotaGr: 45_618 });
  });

  const ODPOWIEDZI = [null, 'tak', 'nie_wiem'] as const;
  const Z_WYLACZENIEM: readonly EtapZus[] = ['ulga_na_start', 'preferencyjny'];
  const etapWiersza = (e: EtapZus) => ({ zus_etap: e, zus_od: Z_WYLACZENIEM.includes(e) ? '2026-09-01' : null });

  it.each(ETAPY_ZUS.filter((e) => e !== 'maly_zus_plus').flatMap((e) => ODPOWIEDZI.map((o) => [e, o] as const)))(
    'inne osoby w ZUS, etap %s, odpowiedź %s: brak z powodem i miejscem',
    async (etap, odpowiedz) => {
      ustaw({ ...NIE, ...etapWiersza(etap), zus_inne_osoby: odpowiedz });
      const powod = await brak();
      expect(powod).toContain(INNE);
      expect(powod).toContain('składek społecznych za listopad 2026 nie liczymy');
      expect(powod).toContain(GDZIE);
    },
  );

  it.each(Z_WYLACZENIEM.flatMap((e) => ODPOWIEDZI.map((o) => [e, o] as const)))('wyłączenie ulgi, etap %s, odpowiedź %s: brak z powodem i miejscem', async (etap, odpowiedz) => {
    ustaw({ ...NIE, ...etapWiersza(etap), zus_wylaczenie_ulg: odpowiedz });
    const powod = await brak();
    expect(powod).toContain(WYLACZENIE);
    expect(powod).toContain('składek społecznych za listopad 2026 nie liczymy');
    expect(powod).toContain(GDZIE);
  });

  it('do silnika prowadzi tylko odczyt, który podaje brak odpowiedzi wprost', async () => {
    const pliki = ['app', 'lib', 'components'].flatMap((k) => readdirSync(k, { recursive: true, encoding: 'utf8' }).map((p) => `${k}/${p}`)).filter((p) => /\.tsx?$/.test(p));
    const zawiera = (wzor: RegExp) => pliki.filter((p) => wzor.test(readFileSync(p, 'utf8'))).sort();
    // Zapis w akcji czyta wiersz z powrotem przez `zWiersza`. Biuro demo (Z-041) tylko zapisuje profile zmyślonych firm, z odpowiedzią na każde pytanie.
    expect(zawiera(/from\('tax_profiles'\)/)).toEqual(['app/actions/ksiegowosc-profil.ts', 'lib/demo/biuro/dokumenty.ts', 'lib/ksiegowosc/profil.ts']);
    expect(zawiera(/import [^;]*\bskladkiSpoleczne\b[^;]*from/)).toEqual(['lib/ksiegowosc/ten-miesiac.ts']);
    expect(zawiera(/import [^;]*\btenMiesiac\b[^;]*from/)).toEqual(['lib/ksiegowosc/ten-miesiac-dane.ts']);
    expect(zawiera(/import [^;]*\bniezaplacone\b[^;]*from/)).toEqual(['lib/jobs/runners/ksiegowosc-terminy.ts']);
    ustaw({});
    m.brakKolumn = ['zus_inne_osoby', 'zus_wylaczenie_ulg', 'zus_wyzsza_podstawa', 'zus_najnizsza_pensja', 'zus_inne_tytuly', 'zus_miesiac_wieku'];
    for (const w of await czytajWersjeProfilu(baza, 't1')) expect([w.inneOsoby, w.wylaczenieUlg, w.wyzszaPodstawa, w.najnizszaPensja, w.inneTytuly, w.miesiacWieku]).toEqual([null, null, null, null, null, null]);
  });

  it('wyłączenie ulgi nie zatrzymuje pełnych składek ani etatu obok', async () => {
    for (const etap of ['pelny', 'etat_obok'] as const) {
      ustaw({ ...NIE, ...etapWiersza(etap), zus_wylaczenie_ulg: null });
      expect((await policz()).spoleczne.ok, etap).toBe(true);
    }
  });

  it('odpowiedź w nowszej wersji nie działa wstecz, a powód wskazuje wersję bez odpowiedzi', async () => {
    ustaw({}, { ...NIE, id: 'p2', valid_from: '2026-11-01' });
    expect((await policz()).spoleczne.ok).toBe(true);
    expect(await brak('2026-10')).toContain('W ustawieniach podatkowych od 01.01.2026 brakuje odpowiedzi');
  });

  it('przed migracją: odczyt działa bez nowych kolumn i daje brak, bez 00168 też', async () => {
    // Przed 00272: dawne odpowiedzi zostają, a nowe są puste.
    ustaw({ ...NIE, zus_wyzsza_podstawa: 'tak', zus_najnizsza_pensja: 'nie_wiem' });
    const nowe = async () => (await czytajWersjeProfilu(baza, 't1')).map((w) => [w.inneOsoby, w.wylaczenieUlg, w.wyzszaPodstawa, w.najnizszaPensja]);
    expect(await nowe()).toEqual([['nie', 'nie', 'tak', 'nie_wiem']]);
    m.brakKolumn = ['zus_wyzsza_podstawa', 'zus_najnizsza_pensja'];
    expect(await nowe()).toEqual([['nie', 'nie', null, null]]);
    expect(await brak()).toContain('brakuje odpowiedzi na pytanie o podstawę składek wyższą niż najniższa');
    m.brakKolumn.push('zus_inne_osoby', 'zus_wylaczenie_ulg');
    expect(await brak()).toContain(INNE);
    expect(m.zapytania.at(-1)).toContain('najem');
    m.brakKolumn.push('najem');
    expect(await brak()).toContain(INNE);
  });
});

// Rok składkowy wypadkowej trwa od kwietnia do marca: w styczniu-marcu 2027 liczy się 2025 r., od kwietnia 2026 r.
describe('10 ubezpieczonych a rok składkowy', () => {
  it('pytanie i powód obejmują oba poprzednie lata', async () => {
    const { pytaniaEtapu } = await import('@/lib/ksiegowosc/skladki-pytania');
    ustaw({ ...NIE, zus_inne_osoby: 'tak' });
    for (const tekst of [pytaniaEtapu('pelny')[0]!.pytanie, await brak()]) expect(tekst).toContain('w jednym z dwóch poprzednich lat');
  });

  it.each(['2027-01', '2027-02', '2027-03', '2027-04'])('%s: „tak” to brak, także przy ustawieniach z poprzedniego roku', async (miesiac) => {
    ustaw({ ...NIE, zus_inne_osoby: 'tak' });
    expect(await brak(miesiac)).toContain(INNE);
  });
});

describe('Mały ZUS plus', () => {
  const MALY = { ...NIE, zus_etap: 'maly_zus_plus', zus_od: null };

  it('zapisuje się jako etap, bez daty', () => {
    const w = { validFrom: '2026-01-01', forma: 'ryczalt', stawkaDomyslna: 1200, zusEtap: 'maly_zus_plus', zusOd: null, chorobowe: true, nrsZus: null, inneOsoby: 'nie' };
    expect(profilSchema.safeParse(w).success).toBe(true);
  });

  it.each([null, '2025-01-01', '2026-11-01', '2026-11-15', '2027-01-01'])('zawsze brak, także z datą etapu %s', async (zusOd) => {
    ustaw({ ...MALY, zus_od: zusOd });
    const powod = await brak();
    expect(powod).toContain('Mały ZUS plus');
    expect(powod).toContain('dochodu z poprzedniego roku');
    expect(powod).toContain('składek społecznych za listopad 2026 nie liczymy');
  });

  it.each(['ryczalt', 'skala', 'liniowy'])('zdrowotna, podatek i VAT jak przy innym etapie z tymi samymi zapłatami (%s)', async (forma) => {
    m.rozliczenia = [{
      id: 'r1', okres: '2026-10-01', rodzaj: 'zus_spoleczne', wersja: 1, kwota_gr: 45_618, termin: '2026-11-20', status: 'zaplacone', wejscia_hash: 'x',
      zatwierdzone_o: '2026-11-15T10:00:00Z', zaplacone_o: '2026-11-15', spoleczne_bez_fp: 45_618,
    }];
    const z = { forma, stawka_domyslna: forma === 'ryczalt' ? 1200 : null };
    const reszta = async () => {
      const { dane } = await policz();
      return dane.pozycje.filter((p) => p.rodzaj !== 'zus_spoleczne');
    };
    ustaw({ ...NIE, ...z });
    const wzor = await reszta();
    expect(wzor.map((p) => [p.rodzaj, p.ok])).toEqual([[forma === 'ryczalt' ? 'ryczalt' : 'pit', true], ['zdrowotna', true], ['vat', true]]);
    ustaw({ ...MALY, ...z });
    expect(await reszta()).toEqual(wzor);
    // Tak samo brak odpowiedzi zabiera tylko składki społeczne.
    ustaw({ ...z });
    expect(await reszta()).toEqual(wzor);
  });
});

/**
 * Z-150: składka na Fundusz Pracy i Fundusz Solidarnościowy (R-0096-v2, R-0104-v2 na 2026 r.). Kwoty są z reguł, nie z funkcji modułu:
 * podstawa pełnych 5 652,00 zł × 2,45 % = 138,47 zł. Podpis i stopa są z atrapy.
 */
describe('Fundusz Pracy (Z-150)', () => {
  const PELNE = { ...NIE, zus_etap: 'pelny', zus_od: null };
  const WIEK = 'ukończenia 55 albo 60 lat';
  const TYTULY = 'inne tytuły do ubezpieczeń';
  /** „Nie” na pytanie sprzed 00297, bez zwolnienia ze składki na Fundusz Pracy. */
  const DAWNE_NIE = 'nie';
  const naEkranie = async (z: Wiersz, miesiac?: string) => {
    ustaw(z);
    const { klient } = await policz(miesiac);
    if (klient?.stan !== 'kwota') throw new Error(klient?.stan === 'brak' ? klient.powod : 'bez pozycji');
    return klient.kwotaGr;
  };

  it.each([[true, 192_676], [false, 178_829]])('pełne składki, wiek w przyszłości, chorobowe %s: biuro widzi kwotę ze składką 138,47 zł', async (chorobowe, kwotaGr) => {
    expect(await naEkranie({ ...PELNE, chorobowe })).toBe(kwotaGr);
    const { dane } = await policz();
    expect(dane.ok && dane.wynik.skladki?.funduszPracyGr).toBe(13_847);
  });

  it.each([
    ['2026-10', true, 178_829],
    ['2026-10', false, 164_982],
    ['2026-12', true, 192_676],
    ['2026-12', false, 178_829],
    ['2010-01', true, 178_829],
  ])('wiek w miesiącu %s, chorobowe %s: za listopad %i gr', async (zus_miesiac_wieku, chorobowe, kwotaGr) => {
    expect(await naEkranie({ ...PELNE, zus_miesiac_wieku, chorobowe })).toBe(kwotaGr);
  });

  it.each([
    ['2026-11', 'Na listopad 2026 przypada'],
    [null, 'brakuje odpowiedzi'],
    ['nie_wiem', 'odpowiedź „nie wiem”'],
  ])('wiek %s: „brak” z powodem, a przy preferencyjnych tego pytania nie ma', async (zus_miesiac_wieku, slowa) => {
    ustaw({ ...PELNE, zus_miesiac_wieku });
    const powod = await brak();
    expect(powod).toContain(slowa);
    expect(powod).toContain(WIEK);
    expect(powod).toContain(GDZIE);
    expect(await naEkranie({ ...NIE, zus_miesiac_wieku })).toBe(45_618);
  });

  it.each([[true, 45_618], [false, 42_086]])('preferencyjne i „nie” na inne tytuły, chorobowe %s: %i gr', async (chorobowe, kwotaGr) => {
    expect(await naEkranie({ ...NIE, chorobowe })).toBe(kwotaGr);
  });

  it.each([PELNE, NIE].flatMap((etap) => [null, 'tak', 'nie_wiem', DAWNE_NIE].map((o) => [etap === PELNE ? 'pełne' : 'preferencyjne', o, etap] as const)))(
    '%s, inne tytuły: %s: „brak” z powodem i miejscem, bez żadnej kwoty', async (_etap, odpowiedz, etap) => {
      ustaw({ ...etap, zus_inne_tytuly: odpowiedz });
      const powod = await brak();
      expect(powod).toContain(odpowiedz === 'tak' ? 'inny tytuł do ubezpieczeń' : TYTULY);
      // Osoby z art. 259 ust. 1 pkt 4 lit. a–n ustawy o rynku pracy tej składki nie płacą (R-0096-v2, warunek W3).
      expect(powod).toContain(odpowiedz === 'tak' ? 'jest zwolniony ze składki na Fundusz Pracy' : 'zwolnienie ze składki na Fundusz Pracy');
      expect(powod).toContain(GDZIE);
      expect(powod).not.toMatch(/\d zł/);
    });

  it('pytanie o inne tytuły obejmuje osoby, za które nie płaci się Funduszu Pracy, z przykładami i bez wieku', async () => {
    const { pytaniaEtapu } = await import('@/lib/ksiegowosc/skladki-pytania');
    for (const etap of ['pelny', 'preferencyjny'] as const) {
      const p = pytaniaEtapu(etap).find(({ pole }) => pole === 'inneTytuly')!;
      // Bez tego zdania każdy klient z preferencyjnymi odpowiadałby „tak”, a miałby „brak” zamiast 456,18 zł: tej składki przy niskiej podstawie nie płaci nikt.
      expect(p.pytanie).toContain('Wiek i niska podstawa składek się tu nie liczą.');
      for (const slowa of ['inny tytuł do ubezpieczeń', 'emerytury lub renty', 'Fundusz Pracy', 'pielęgnacyjne', 'przedemerytalne', 'urlopie wychowawczym', 'duchown']) expect(p.pytanie).toContain(slowa);
      expect(p.pytanie.match(/\?/g)).toHaveLength(1);
    }
  });

  it('po osiągnięciu wieku emerytura i inne tytuły dalej dają „brak”', async () => {
    ustaw({ ...PELNE, zus_miesiac_wieku: '2026-10', zus_inne_tytuly: 'tak' });
    expect(await brak()).toContain('prawo do emerytury lub renty');
  });

  it('ustawienia sprzed tego zadania nie mają odpowiedzi, więc mają „brak”, także przed migracją 00294', async () => {
    const { zus_inne_tytuly: _tytuly, zus_miesiac_wieku: _wiek, ...dawne } = PELNE;
    for (const w of [dawne, { ...dawne, zus_etap: 'preferencyjny', zus_od: '2026-01-01' }]) {
      ustaw(w);
      expect(await brak()).toContain(TYTULY);
    }
    ustaw(PELNE);
    m.brakKolumn = ['zus_inne_tytuly', 'zus_miesiac_wieku'];
    expect(await brak()).toContain(TYTULY);
    expect((await czytajWersjeProfilu(baza, 't1'))[0]).toMatchObject({ inneOsoby: 'nie', wyzszaPodstawa: 'nie', inneTytuly: null, miesiacWieku: null });
  });

  it('ulga na start bez nowych pytań: 0,00 zł', async () => {
    expect(await naEkranie({ zus_etap: 'ulga_na_start', zus_od: '2026-09-01', zus_inne_osoby: 'nie', zus_wylaczenie_ulg: 'nie' })).toBe(0);
  });

  it('etat obok: w kwotach biura „brak”, a w module dalej zero i ta sama składka zdrowotna', async () => {
    ustaw({ zus_etap: 'etat_obok', zus_od: null, zus_inne_osoby: 'nie', zus_najnizsza_pensja: 'nie' });
    const { spoleczne, klient } = await policz();
    expect(spoleczne).toMatchObject({ ok: true, kwotaGr: 0 });
    expect(klient).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: expect.stringContaining('ile klient zarobił na etacie') });
    // Przychód od stycznia to 20 000 zł, więc najniższy próg.
    expect(await zdrowotna('2026-11')).toMatchObject({ stan: 'kwota', kwotaGr: 49_835 });
  });

  it('bez podpisu sekcji zus i bez stopy (także w 2027 r.) biuro widzi „brak”, choć warunku w kwotach biura już nie ma', async () => {
    const podpisane = { ...PARAMETRY };
    const klient = async (miesiac: string) => {
      const dane = await czytajTenMiesiac(baza, 't1', miesiac, { odbiorca: { biuro: 'pracownik' } });
      return kwotyKlienta(zeStanemPrzychodu(dane)).find((p) => p.rodzaj === 'zus_spoleczne');
    };
    try {
      // Po osiągnięciu wieku też: bez stopy roku nie ma reguły, która to rozstrzyga.
      for (const zus_miesiac_wieku of [WIEK_POZNIEJ, '2026-02']) {
        ustaw({ ...PELNE, zus_miesiac_wieku });
        podstaw(2026, { ...podpisane[2026]!, zus: { ...podpisane[2026]!.zus, sprawdzila: null } });
        expect(await klient('2026-11')).toMatchObject({ stan: 'brak', powod: expect.stringContaining('sprawdza jeszcze FaktWay') });
        for (const rok of [2026, 2027]) podstaw(rok, zeStopaFunduszuPracy(podpisane[rok]!, null));
        // Prognozowanego wynagrodzenia na 2027 r. nie ma jeszcze w pliku, więc tu jest z atrapy, żeby zatrzymywała sama stopa.
        Object.assign(PARAMETRY[2027]!.zus.liczby, { prognozowanePrzecietneWynagrodzenie: { ...PARAMETRY[2027]!.zus.liczby.prognozowanePrzecietneWynagrodzenie, wartosc: 1_000_000 } });
        for (const miesiac of ['2026-11', '2027-01']) expect(await klient(miesiac)).toMatchObject({ stan: 'brak', powod: expect.stringContaining('Fundusz Pracy czeka na potwierdzenie') });
        for (const [rok, p] of Object.entries(podpisane)) podstaw(Number(rok), p);
      }
    } finally {
      for (const [rok, p] of Object.entries(podpisane)) podstaw(Number(rok), p);
    }
  });
});

/** Faktury roku w złotych; dzień 10. każdego miesiąca. */
const sprzedaz = (zl: Record<string, number>) =>
  void (m.faktury = Object.entries(zl).map(([miesiac, kwotaZl]) => ({ ...(m.faktury[0] as FakturaEwidencji), id: miesiac, numer: miesiac, dataWystawienia: `${miesiac}-10`, dataSprzedazy: `${miesiac}-10`, nettoGr: Math.round(kwotaZl * 100) })));
const zdrowotna = async (miesiac: string) => kwotyKlienta(zeStanemPrzychodu((await policz(miesiac)).dane)).find((p) => p.rodzaj === 'zdrowotna')!;
const powodZdrowotnej = async (miesiac: string) => {
  const p = await zdrowotna(miesiac);
  if (p.stan !== 'brak') throw new Error('kwota zamiast braku');
  return p.powod;
};
const BEZ_NIE = [null, 'tak', 'nie_wiem'] as const;

describe('podstawa wyższa niż najniższa (Z-111)', () => {
  const PELNE = { ...NIE, zus_etap: 'pelny', zus_od: null };
  const PODSTAWA = 'podstawę składek wyższą niż najniższa';

  it.each(BEZ_NIE)('przychód 80 000 zł, odpowiedź %s: „brak” składek społecznych i zdrowotnej, także w samym module', async (odpowiedz) => {
    ustaw({ ...PELNE, zus_wyzsza_podstawa: odpowiedz });
    sprzedaz({ '2026-10': 80_000 });
    const spoleczne = await brak('2026-10');
    expect(spoleczne).toContain(PODSTAWA);
    expect(spoleczne).toContain('składek społecznych za październik 2026 nie liczymy');
    expect(spoleczne).toContain(GDZIE);

    const powod = await powodZdrowotnej('2026-10');
    expect(powod).toContain(PODSTAWA);
    expect(powod).toContain('ponad próg 60 000,00 zł');
    expect(powod).toContain('składki zdrowotnej za październik 2026 nie liczymy');
    expect(powod).toContain(GDZIE);
    // Firma bez biura czyta pozycje modułu, bez `kwotyKlienta`.
    expect((await policz('2026-10')).pozycja('zdrowotna')).toMatchObject({ ok: false, brak: powod });
  });

  it('przychód 80 000 zł i „nie”: zdrowotna 830,58 zł, a składki społeczne liczy moduł', async () => {
    ustaw(PELNE);
    sprzedaz({ '2026-10': 80_000 });
    expect(await zdrowotna('2026-10')).toMatchObject({ stan: 'kwota', kwotaGr: 83_058 });
    expect((await policz('2026-10')).spoleczne).toMatchObject({ ok: true, kwotaGr: 192_676 });
  });

  it.each(['nie', ...BEZ_NIE])('zdrowotna do 60 000 zł włącznie to 498,35 zł przy odpowiedzi %s', async (odpowiedz) => {
    ustaw({ ...PELNE, zus_wyzsza_podstawa: odpowiedz });
    for (const zl of [50_000, 60_000]) {
      sprzedaz({ '2026-10': zl });
      expect(await zdrowotna('2026-10')).toMatchObject({ stan: 'kwota', kwotaGr: 49_835 });
    }
  });

  it('nie zależy od roku i działa też przy składkach preferencyjnych', async () => {
    ustaw(NIE);
    expect((await policz('2027-01')).spoleczne.ok).toBe(true);
    ustaw({ ...NIE, zus_wyzsza_podstawa: null });
    expect(await brak()).toContain(PODSTAWA);
  });

  it('próg zdrowotnej zależy od składek z całego roku, więc liczy się też odpowiedź z wcześniejszej wersji', async () => {
    const [stara, nowa] = [{ ...PELNE, zus_wyzsza_podstawa: 'tak' }, { ...PELNE, id: 'p2', valid_from: '2026-09-01' }];
    sprzedaz({ '2026-10': 80_000 });
    ustaw(stara, nowa);
    expect((await policz('2026-10')).spoleczne.ok).toBe(true);
    expect(await powodZdrowotnej('2026-10')).toContain('W ustawieniach podatkowych od 01.01.2026');
    // Późniejsza zmiana niczego nie zmienia w październiku.
    ustaw(PELNE, { ...stara, id: 'p2', valid_from: '2026-11-01' });
    expect(await zdrowotna('2026-10')).toMatchObject({ stan: 'kwota', kwotaGr: 83_058 });
  });

  it('w nowym roku liczą się jeszcze składki za grudzień, płacone w styczniu, a wcześniejsze nie', async () => {
    const wersje = (nowaOd: string) => ustaw({ ...PELNE, zus_wyzsza_podstawa: 'tak' }, { ...PELNE, id: 'p2', valid_from: nowaOd });
    sprzedaz({ '2027-02': 90_000 });
    wersje('2027-01-01');
    expect(await powodZdrowotnej('2027-02')).toContain(PODSTAWA);
    wersje('2026-12-01');
    // Sam moduł: kwoty biura czekają jeszcze na prognozowane wynagrodzenie na 2027 r.
    expect((await policz('2027-02')).pozycja('zdrowotna')).toMatchObject({ ok: true, kwotaGr: 90_000 });
  });

  it('etap bez tego pytania: odpowiedź z innego etapu niczego nie zatrzymuje', async () => {
    sprzedaz({ '2026-10': 80_000 });
    ustaw({ ...NIE, zus_etap: 'etat_obok', zus_od: null, zus_wyzsza_podstawa: 'tak' });
    expect((await policz('2026-10')).spoleczne).toMatchObject({ ok: true, kwotaGr: 0 });
    expect((await policz('2026-10')).pozycja('zdrowotna')).toMatchObject({ ok: true, kwotaGr: 83_058 });
  });
});

describe('inne osoby w ZUS a próg składki zdrowotnej', () => {
  const PELNE = { ...NIE, zus_etap: 'pelny', zus_od: null };
  const OSOBY = 'inne osoby w ZUS';
  const ETAPY = [
    ['pełne', PELNE],
    ['preferencyjne', NIE],
    ['ulga na start', { ...NIE, zus_etap: 'ulga_na_start', zus_od: '2026-08-01' }],
    ['mały ZUS plus', { ...NIE, zus_etap: 'maly_zus_plus', zus_od: null }],
    ['etat obok', { ...NIE, zus_etap: 'etat_obok', zus_od: null }],
  ] as const;

  // Osoba współpracująca na pełnych składkach: 80 000 zł minus 2 × 17 882,90 zł to ok. 44 234 zł, czyli niższy próg.
  it.each(ETAPY.flatMap(([etap, z]) => BEZ_NIE.map((odpowiedz) => [etap, odpowiedz, z] as const)))(
    '%s, przychód 80 000 zł, odpowiedź %s: „brak” zdrowotnej, także w samym module',
    async (_etap, odpowiedz, z) => {
      ustaw({ ...z, zus_inne_osoby: odpowiedz });
      sprzedaz({ '2026-10': 80_000 });
      const powod = await powodZdrowotnej('2026-10');
      for (const fragment of [OSOBY, 'za osoby współpracujące', 'ponad próg 60 000,00 zł', 'składki zdrowotnej za październik 2026 nie liczymy', GDZIE]) expect(powod).toContain(fragment);
      expect((await policz('2026-10')).pozycja('zdrowotna')).toMatchObject({ ok: false, brak: powod });
    },
  );

  it.each(ETAPY)('%s, przychód 80 000 zł i „nie”: 830,58 zł', async (_etap, z) => {
    ustaw({ ...z, zus_najnizsza_pensja: 'nie' });
    sprzedaz({ '2026-10': 80_000 });
    expect(await zdrowotna('2026-10')).toMatchObject({ stan: 'kwota', kwotaGr: 83_058 });
  });

  it.each(['nie', ...BEZ_NIE])('do 60 000 zł włącznie 498,35 zł przy odpowiedzi %s, a grosz wyżej „brak”', async (odpowiedz) => {
    ustaw({ ...PELNE, zus_inne_osoby: odpowiedz });
    for (const zl of [50_000, 60_000]) {
      sprzedaz({ '2026-10': zl });
      expect(await zdrowotna('2026-10')).toMatchObject({ stan: 'kwota', kwotaGr: 49_835 });
    }
    sprzedaz({ '2026-10': 60_000.01 });
    expect(await zdrowotna('2026-10')).toMatchObject({ stan: 'brak' });
  });

  it('ponad 300 000 zł przy „tak” też „brak”, a przy „nie” 1 495,04 zł', async () => {
    sprzedaz({ '2026-10': 400_000 });
    ustaw({ ...PELNE, zus_inne_osoby: 'tak' });
    expect(await powodZdrowotnej('2026-10')).toContain(OSOBY);
    ustaw(PELNE);
    expect(await zdrowotna('2026-10')).toMatchObject({ stan: 'kwota', kwotaGr: 149_504 });
  });

  it('w nowym roku „tak” do grudnia jeszcze się liczy, bo te składki płaci się w styczniu, a do listopada już nie', async () => {
    const wersje = (nowaOd: string) => ustaw({ ...PELNE, zus_inne_osoby: 'tak' }, { ...PELNE, id: 'p2', valid_from: nowaOd });
    sprzedaz({ '2027-02': 90_000 });
    wersje('2027-01-01');
    expect(await powodZdrowotnej('2027-02')).toContain(OSOBY);
    wersje('2026-12-01');
    expect((await policz('2027-02')).pozycja('zdrowotna')).toMatchObject({ ok: true, kwotaGr: 90_000 });
  });

  it('liczy się też „tak” z wcześniejszej wersji ustawień w tym roku, a z późniejszej nie', async () => {
    sprzedaz({ '2026-10': 80_000 });
    const nowa = { ...PELNE, id: 'p2', valid_from: '2026-09-01' };
    ustaw({ ...PELNE, zus_inne_osoby: 'tak' }, nowa);
    expect((await policz('2026-10')).spoleczne.ok).toBe(true);
    expect(await powodZdrowotnej('2026-10')).toContain('W ustawieniach podatkowych od 01.01.2026');
    ustaw(PELNE, { ...nowa, valid_from: '2026-11-01', zus_inne_osoby: 'tak' });
    expect(await zdrowotna('2026-10')).toMatchObject({ stan: 'kwota', kwotaGr: 83_058 });
  });
});

// Płaca minimalna 2026 r.: 4 806 zł, połowa 2 403 zł; 2027 r.: 4 950 zł, połowa 2 475 zł.
describe('najniższa pensja na etacie (Z-111)', () => {
  const ETAT = { ...NIE, zus_etap: 'etat_obok', zus_od: null, zus_wyzsza_podstawa: null };
  const PENSJA = 'najniższą pensję na etacie';
  const KWOTA = { stan: 'kwota', kwotaGr: 49_835, uwaga: UWAGA_ZDROWOTNEJ };
  /** Październik 2026 r. z podanym przychodem, od stycznia 32 000 zł razem z 2 000 zł października. */
  const pazdziernik = (odpowiedz: string | null, zl = 2_000) => {
    ustaw({ ...ETAT, zus_najnizsza_pensja: odpowiedz });
    sprzedaz({ '2026-03': 30_000, '2026-10': zl });
  };

  it('mały przychód i „nie”: 498,35 zł z uwagą, a składki społeczne bez zmian', async () => {
    pazdziernik('nie');
    expect(await zdrowotna('2026-10')).toMatchObject(KWOTA);
    expect((await policz('2026-10')).spoleczne).toMatchObject({ ok: true, kwotaGr: 0 });
  });

  it.each([
    [null, 'W ustawieniach podatkowych od 01.01.2026 brakuje odpowiedzi'],
    ['tak', 'pensja brutto z umowy o pracę to najniższa krajowa, a program nie rozstrzyga, czy zwolnienie ze składki przysługuje'],
    ['nie_wiem', 'jest odpowiedź „nie wiem”'],
  ])('mały przychód i odpowiedź %s: „brak” z powodem i miejscem, a moduł i składki społeczne bez zmian', async (odpowiedz, fragment) => {
    pazdziernik(odpowiedz);
    const powod = await powodZdrowotnej('2026-10');
    expect(powod).toContain('tej składki może nie być');
    expect(powod).toContain(fragment);
    expect(powod).toContain(GDZIE);
    const { spoleczne, pozycja } = await policz('2026-10');
    expect(spoleczne).toMatchObject({ ok: true, kwotaGr: 0 });
    expect(pozycja('zdrowotna')).toMatchObject({ ok: true, kwotaGr: 49_835 });
  });

  it.each(['nie', ...BEZ_NIE])('przychód 2 403,01 zł przy odpowiedzi %s: kwota', async (odpowiedz) => {
    pazdziernik(odpowiedz, 2_403.01);
    expect(await zdrowotna('2026-10')).toMatchObject(KWOTA);
    if (odpowiedz === 'nie') return;
    pazdziernik(odpowiedz, 2_403);
    expect(await zdrowotna('2026-10')).toMatchObject({ stan: 'brak' });
  });

  // R-0107-v1 pkt 2: gdy ponad połowę płacy minimalnej przychód podnosi dopiero sprzedaż rzeczy używanej w firmie, rozstrzyga biuro.
  describe('oznaczona sprzedaż rzeczy używanej w firmie', () => {
    const [AUTO, KOREKTA] = ['2026-10-auto', '2026-10-kor'];
    /** Październik: zwykły przychód i oznaczone dokumenty (sprzedaż auta, korekta) w złotych. */
    const zAutem = (odpowiedz: string | null, zl: number, oznaczone: Record<string, number>) => {
      pazdziernik(odpowiedz, zl);
      const wzor = m.faktury[1] as FakturaEwidencji;
      m.faktury.push(...Object.entries(oznaczone).map(([id, kwotaZl]) => ({ ...wzor, id, numer: id, nettoGr: Math.round(kwotaZl * 100) })));
      m.oznaczone = Object.keys(oznaczone);
    };

    it.each(BEZ_NIE)('zwykły przychód 1 000 zł i auto za 20 000 zł, odpowiedź %s: „brak” z obiema kwotami', async (odpowiedz) => {
      zAutem(odpowiedz, 1_000, { [AUTO]: 20_000 });
      const powod = await powodZdrowotnej('2026-10');
      expect(powod).toContain('bez oznaczonej sprzedaży rzeczy używanych w firmie to 1 000,00 zł, a z nią 21 000,00 zł');
      expect(powod).toContain('połowa płacy minimalnej (2 403,00 zł)');
      expect(powod).toContain(GDZIE);
      // Moduł bez zmian: kwota i skrót zatwierdzonej pozycji zostają.
      const zOznaczeniem = (await policz('2026-10')).pozycja('zdrowotna');
      pazdziernik(odpowiedz, 1_000);
      expect(zOznaczeniem).toMatchObject({ ok: true, kwotaGr: 49_835 });
      expect(zOznaczeniem).toEqual((await policz('2026-10')).pozycja('zdrowotna'));
    });

    it.each(BEZ_NIE)('granica przy odpowiedzi %s: 2 403,00 zł bez auta to „brak”, a 2 403,01 zł kwota', async (odpowiedz) => {
      zAutem(odpowiedz, 2_403, { [AUTO]: 20_000 });
      expect(await zdrowotna('2026-10')).toMatchObject({ stan: 'brak' });
      zAutem(odpowiedz, 2_403.01, { [AUTO]: 20_000 });
      expect(await zdrowotna('2026-10')).toMatchObject(KWOTA);
    });

    it('pensja wyższa niż najniższa: kwota, bo zwolnienia nie ma', async () => {
      zAutem('nie', 1_000, { [AUTO]: 20_000 });
      expect(await zdrowotna('2026-10')).toMatchObject(KWOTA);
    });

    it('oznaczona korekta, która sama obniża przychód do połowy płacy minimalnej, to dalej „brak”', async () => {
      zAutem(null, 5_000, { [KOREKTA]: -4_000 });
      const powod = await powodZdrowotnej('2026-10');
      expect(powod).toContain('przychód z działalności w tym miesiącu to 1 000,00 zł');
    });

    it('ujemny zwykły przychód i auto: „brak”', async () => {
      zAutem(null, -500, { [AUTO]: 20_000 });
      expect(await powodZdrowotnej('2026-10')).toContain('a z nią 19 500,00 zł');
    });

    it('oznaczona sprzedaż z innego miesiąca nie zmienia października', async () => {
      pazdziernik(null, 10_000);
      m.oznaczone = ['2026-03'];
      expect(await zdrowotna('2026-10')).toMatchObject(KWOTA);
    });
  });

  it('płaca minimalna roku bez podpisu: „nie” daje kwotę, bez odpowiedzi jest „brak”', async () => {
    const zus = PARAMETRY[2026]!.zus as { sprawdzila: unknown };
    const podpis = zus.sprawdzila;
    zus.sprawdzila = null;
    try {
      for (const zl of [2_000, 10_000]) {
        pazdziernik('nie', zl);
        expect(await zdrowotna('2026-10')).toMatchObject(KWOTA);
        pazdziernik(null, zl);
        expect(await powodZdrowotnej('2026-10')).toContain('płaca minimalna na ten rok czeka u nas na potwierdzenie');
      }
    } finally {
      zus.sprawdzila = podpis;
    }
  });

  it('odpowiedź liczy się tylko w roku, w którym zaczyna się wersja ustawień', async () => {
    sprzedaz({ '2026-10': 2_000, '2027-01': 2_000 });
    const wersja = { ...ETAT, valid_from: '2026-06-01', zus_najnizsza_pensja: 'nie' };
    ustaw(wersja);
    expect(await zdrowotna('2026-10')).toMatchObject(KWOTA);
    const powod = await powodZdrowotnej('2027-01');
    expect(powod).toContain(`potrzebna jest odpowiedź na pytanie o ${PENSJA} na 2027 r., w ustawieniach od 01.01.2027`);
    expect(powod).toContain(GDZIE);
    ustaw(wersja, { ...wersja, id: 'p2', valid_from: '2027-01-01' });
    expect(await zdrowotna('2027-01')).toMatchObject({ stan: 'kwota', kwotaGr: 55_000 });
  });

  it.each([
    ['skala', ETAT],
    ['liniowy', ETAT],
    ['ryczalt', { ...ETAT, zus_etap: 'pelny', zus_wyzsza_podstawa: 'nie' }],
    ['ryczalt', { ...ETAT, zus_etap: 'preferencyjny', zus_od: '2026-01-01', zus_wyzsza_podstawa: 'nie' }],
    ['ryczalt', { ...ETAT, zus_etap: 'ulga_na_start', zus_od: '2026-08-01' }],
    ['ryczalt', { ...ETAT, zus_etap: 'maly_zus_plus' }],
  ])('%s, %o: odpowiedź o pensji niczego nie zmienia', async (forma, z) => {
    sprzedaz({ '2026-03': 30_000, '2026-10': 2_000 });
    const lista = async (odpowiedz: string | null) => {
      ustaw({ ...z, forma, stawka_domyslna: forma === 'ryczalt' ? 1200 : null, zus_najnizsza_pensja: odpowiedz });
      return kwotyKlienta(zeStanemPrzychodu((await policz('2026-10')).dane));
    };
    const wzor = await lista(null);
    expect(wzor.find((p) => p.rodzaj === 'zdrowotna')).toMatchObject(forma === 'ryczalt' ? KWOTA : { stan: 'brak' });
    for (const odpowiedz of ['nie', 'tak', 'nie_wiem']) expect(await lista(odpowiedz)).toEqual(wzor);
  });
});

describe('treść powodów (NZ-TRESC-04)', () => {
  // Te same zasady co w tests/filtr/niezmienniki/braki.test.ts, który odpowiedzi nie zna.
  const ZAKAZANE = /(?<![\p{L}])(?:zapłać\p{L}*|musisz|powinieneś|powinnaś|należy|zalecamy|radzimy|wybierz\p{L}*|lepiej|uzupełnij|sprawdź|dodaj|wpisz|zmień|przejdź|ustaw|podaj|popraw|zaznacz)(?![\p{L}])/iu;

  it('każdy powód ma nazwę braku w pierwszym zdaniu i skutek, bez trybu rozkazującego i długich myślników', async () => {
    const powody = new Set<string>();
    for (const zus_etap of ETAPY_ZUS) {
      for (const pole of ['zus_inne_osoby', 'zus_wylaczenie_ulg', 'zus_wyzsza_podstawa', 'zus_inne_tytuly', 'zus_miesiac_wieku']) {
        for (const odpowiedz of [null, pole === 'zus_miesiac_wieku' ? '2026-11' : 'tak', 'nie_wiem']) {
          ustaw({ ...NIE, zus_etap, zus_od: '2026-09-01', [pole]: odpowiedz });
          const { spoleczne } = await policz();
          if (!spoleczne.ok) powody.add(spoleczne.brak);
        }
      }
    }
    // Po trzy na każde z pięciu pytań i jeden o Małym ZUS plus.
    expect(powody.size).toBe(16);
    for (const powod of powody) {
      expect(powod.split(/\.\s+(?=[\p{Lu}„])/u)[0]).toMatch(/ustawie|etap/iu);
      expect(powod).toMatch(/składek społecznych za listopad 2026 nie liczymy/);
      expect(powod).not.toMatch(ZAKAZANE);
      expect(powod).not.toMatch(/[—–]/);
    }
  });

  it('powody braku składki zdrowotnej (Z-111)', async () => {
    const powody = new Set<string>();
    for (const odpowiedz of [null, 'tak', 'nie_wiem']) {
      sprzedaz({ '2026-10': 80_000 });
      ustaw({ ...NIE, zus_etap: 'pelny', zus_wyzsza_podstawa: odpowiedz });
      powody.add(await powodZdrowotnej('2026-10'));
      sprzedaz({ '2026-10': 2_000, '2027-01': 2_000 });
      ustaw({ ...NIE, zus_etap: 'etat_obok', zus_najnizsza_pensja: odpowiedz });
      for (const miesiac of ['2026-10', '2027-01']) powody.add(await powodZdrowotnej(miesiac));
    }
    // Trzy o podstawie, trzy o pensji i jeden o nowym roku.
    expect(powody.size).toBe(7);
    for (const powod of powody) {
      expect(powod.split(/\.\s+(?=[\p{Lu}„])/u)[0]).toMatch(/ustawie|kwot[ay]/iu);
      expect(powod).toMatch(/składki zdrowotnej (?:za październik 2026 nie liczymy|nie pokazujemy)/);
      expect(powod).not.toMatch(ZAKAZANE);
      expect(powod).not.toMatch(/[—–]/);
    }
  });
});

describe('zmiana odpowiedzi w trakcie miesiąca', () => {
  const zmiana = (z: Wiersz) => ustaw(NIE, { ...NIE, id: 'p2', valid_from: '2026-11-15', ...z });

  it.each([{ zus_inne_osoby: 'tak' }, { zus_wylaczenie_ulg: 'nie_wiem' }, { zus_wyzsza_podstawa: 'tak' }, { zus_inne_tytuly: 'tak' }])('%o: brak tego miesiąca, a poprzedni bez zmian', async (z) => {
    zmiana(z);
    expect(await brak()).toContain('zmieniają się w trakcie miesiąca (od 15.11.2026)');
    expect((await policz('2026-10')).spoleczne.ok).toBe(true);
  });

  it('zmiana miesiąca wieku w trakcie miesiąca liczy się tylko przy pełnych składkach', async () => {
    zmiana({ zus_miesiac_wieku: '2026-10' });
    expect((await policz()).spoleczne).toMatchObject({ ok: true, kwotaGr: 45_618 });
    const PELNE = { ...NIE, zus_etap: 'pelny', zus_od: null };
    ustaw(PELNE, { ...PELNE, id: 'p2', valid_from: '2026-11-15', zus_miesiac_wieku: '2026-10' });
    expect(await brak()).toContain('zmieniają się w trakcie miesiąca (od 15.11.2026)');
  });

  it('nowa wersja z tymi samymi odpowiedziami niczego nie zatrzymuje', async () => {
    zmiana({ stawka_domyslna: 850 });
    expect((await policz()).spoleczne).toMatchObject({ ok: true, kwotaGr: 45_618 });
  });
});

describe('przypomnienie o terminie', () => {
  it.each(['ulga_na_start', 'preferencyjny', 'maly_zus_plus'])('etap %s: składki społeczne bez kwoty, zdrowotna z kwotą', async (etap) => {
    ustaw({ zus_etap: etap, zus_od: '2026-09-01' });
    const { dane } = await policz();
    const wynik = niezaplacone({ grupy: ['zus'], rozliczenia: [], pozycje: dane.pozycje, profil: dane.ok ? dane.wynik.profil : (null as never) });
    expect(wynik).toEqual([{ rodzaj: 'zus_spoleczne', kwotaGr: null }, { rodzaj: 'zdrowotna', kwotaGr: expect.any(Number) }]);
    const { tresc } = trescTerminu({ miesiac: '2026-11', termin: dane.pozycje.find((p) => p.rodzaj === 'zus_spoleczne')!.termin!, dni: 5, pozycje: wynik });
    expect(tresc).toMatch(/składki społeczne, składka zdrowotna \d/);
  });
});
