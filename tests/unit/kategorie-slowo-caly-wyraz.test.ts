import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-043: reguła kategorii po słowie pasuje tylko do całego wyrazu.
 *
 * `classifyByKeyword` szukał słowa przez `includes`, więc „Uber” trafiał
 * w „Huber”, a „Meta” w „Metalurgia”, i koszt dostawał złą kategorię
 * z pewnością 0,88. Reguły globalne czytamy z migracji 00034 (prawdziwa lista),
 * atrapą jest tylko baza.
 */

interface GlobalRule { keyword: string; kpir_column: string; category_label: string }
interface TenantRule { match_value: string; kpir_column: string; category_label: string }

const st = vi.hoisted(() => ({ tenant: [] as unknown[], global: [] as unknown[] }));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const filters: Array<[string, unknown]> = [];
      const rows = () => {
        if (table === 'kpir_global_rules') return st.global;
        // Reguły firmy tylko dla zapytania o słowa (nie o NIP ani o nazwę).
        return filters.some(([k, v]) => k === 'match_type' && v === 'keyword') ? st.tenant : [];
      };
      const q = {
        select: () => q,
        not: () => q,
        gt: () => q,
        order: () => q,
        limit: () => q,
        eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
        maybeSingle: async () => ({ data: null, error: null }),
        then: (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) =>
          Promise.resolve({ data: rows(), error: null }).then(ok, fail),
      };
      return q;
    },
  }),
}));
vi.mock('@/lib/ai/tenant-ai-budget', () => ({
  checkTenantAiBudget: async () => ({ allowed: true }),
  recordTenantAiUsage: vi.fn(),
}));
vi.mock('@/lib/categorization/ai-classifier', () => ({ classifyByAI: async () => null }));

import { categorizeExpense } from '@/lib/categorization';
import { FORMY_SLOW, NOWE_FORMY_SLOW } from '@/lib/categorization/dopasowanie-slowa';
import { classifyByKeyword } from '@/lib/categorization/rule-engine';
import type { ExtractedInvoice } from '@/lib/ocr/schema';

function readGlobalRules(): GlobalRule[] {
  const sql = readFileSync(join(process.cwd(), 'supabase/migrations/00034_expenses_kpir_ocr.sql'), 'utf8');
  const insert = /INSERT INTO public\.kpir_global_rules \(keyword, kpir_column, category_label\) VALUES([\s\S]*?);/.exec(sql);
  if (!insert) throw new Error('brak listy słów w 00034');
  return [...insert[1].matchAll(/\('([^']+)', '([^']+)', '([^']+)'\)/g)].map(
    ([, keyword, kpir_column, category_label]) => ({ keyword, kpir_column, category_label }),
  );
}

const GLOBAL_RULES = readGlobalRules();

const wynikGlobalny = (keyword: string) => {
  const rule = GLOBAL_RULES.find((r) => r.keyword === keyword);
  if (!rule) throw new Error(`brak słowa ${keyword} w 00034`);
  return {
    kpir_column: rule.kpir_column,
    category_label: rule.category_label,
    confidence: 0.88,
    method: 'rule_global_keyword',
  };
};
const regulaFirmy = (match_value: string, category_label = 'Z reguły firmy'): TenantRule => ({
  match_value, kpir_column: 'col_13', category_label,
});
const klasyfikuj = (nazwa: string) => classifyByKeyword('ten-1', nazwa);

beforeEach(() => {
  st.tenant = [];
  st.global = GLOBAL_RULES;
});

describe('fragment wyrazu nie jest trafieniem', () => {
  it.each(['Huber Sp. z o.o.', 'Metalurgia S.A.', 'Stacjonarna Szkoła Językowa', 'Boltex', 'Bolty i Nakrętki'])(
    '„%s” nie dostaje kategorii z reguły po słowie',
    async (nazwa) => {
      expect(await klasyfikuj(nazwa)).toBeNull();
    },
  );

  it('reguła firmy też nie trafia w środek wyrazu', async () => {
    st.global = [];
    st.tenant = [regulaFirmy('Uber')];
    expect(await klasyfikuj('Huber Sp. z o.o.')).toBeNull();
    expect((await klasyfikuj('Uber Sp. z o.o.'))?.method).toBe('rule_keyword');
  });

  it('cała kategoryzacja kosztu od „Huber” nie kończy się regułą globalną', async () => {
    const wynik = await categorizeExpense('ten-1', {
      seller_name: 'Huber Sp. z o.o.', seller_nip: null, gross_amount: 120, items: [],
    } as unknown as ExtractedInvoice);
    expect(wynik.method).not.toBe('rule_global_keyword');
    expect(wynik.category_label).not.toBe('Podróże służbowe');
  });
});

describe('lista słów z 00034 działa jak dotąd', () => {
  it('ma 19 słów', () => {
    expect(GLOBAL_RULES).toHaveLength(19);
  });

  it.each(GLOBAL_RULES.map((r) => r.keyword))('„%s” trafia w każdym miejscu nazwy', async (slowo) => {
    // „Stacja” sama nie mówi o paliwie (stacja narciarska), więc w nazwie stoi też paliwo.
    const f = slowo === 'Stacja' ? 'Paliwowa Firma' : 'Firma';
    const nazwy = [slowo === 'Stacja' ? 'Stacja Paliw' : slowo, `${slowo} Testowa ${f}`, `${f} ${slowo} Testowa`, `${f} Testowa ${slowo}`, `${f} ${slowo} Testowa`.toUpperCase()];
    for (const nazwa of nazwy) {
      expect(await klasyfikuj(nazwa), nazwa).toEqual(wynikGlobalny(slowo));
    }
  });
});

describe('polskie znaki', () => {
  it.each(['Łuber', 'Uberż', 'Śhotel', 'Hotelą', 'ŻKFC'])('„%s”: litera ze znakiem obok słowa blokuje', async (nazwa) => {
    expect(await klasyfikuj(nazwa)).toBeNull();
    expect(await klasyfikuj(nazwa.normalize('NFD'))).toBeNull();
  });

  it('znak łączący bez gotowej litery też należy do wyrazu', async () => {
    expect(await klasyfikuj('Bolt\u0301 Sklep')).toBeNull();
  });

  it('słowo z polskimi znakami trafia w nazwę zapisaną w NFD i odwrotnie', async () => {
    st.tenant = [regulaFirmy('Żółta Łąka')];
    expect((await klasyfikuj('Sklep ŻÓŁTA ŁĄKA'.normalize('NFD')))?.category_label).toBe('Z reguły firmy');
    st.tenant = [regulaFirmy('Żółta Łąka'.normalize('NFD'))];
    expect((await klasyfikuj('Sklep Żółta Łąka'))?.category_label).toBe('Z reguły firmy');
  });
});

const ODMIANA: Array<[nazwa: string, slowo: string]> = [
  ['Pokoje Hotelu Testowego', 'Hotel'],
  ['Hotele Testowe', 'Hotel'],
  ['Sieć Hoteli', 'Hotel'],
  ['Zarządzanie Hotelem', 'Hotel'],
  ['Kuchnia Restauracji Testowej', 'Restauracja'],
  ['Prowadzę Restaurację', 'Restauracja'],
  ['Restauracje Testowe', 'Restauracja'],
  ['Magazyn Hurtowni Testowej', 'Hurtownia'],
  ['Zapraszamy na Hurtownię', 'Hurtownia'],
  ['Hurtownie Testowe', 'Hurtownia'],
  ['Operator Stacji Paliw', 'Stacja'],
  ['Zapraszamy na Stację Paliw', 'Stacja'],
  ['Stacje Paliw', 'Stacja'],
  ['McDonalds Testowo', 'McDonald'],
  ["McDonald's Testowo", 'McDonald'],
  ['McDonald’s Testowo', 'McDonald'],
  ['Punkt Orlenu', 'Orlen'],
];

describe('odmiana z jawnej listy', () => {
  it.each(ODMIANA)('„%s” trafia w regułę „%s”', async (nazwa, slowo) => {
    expect(await klasyfikuj(nazwa)).toEqual(wynikGlobalny(slowo));
  });

  it('każda forma z listy ma przypadek wyżej', () => {
    for (const [slowo, formy] of [...Object.entries(FORMY_SLOW), ...Object.entries(NOWE_FORMY_SLOW)]) {
      const nazwy = ODMIANA.filter(([, s]) => s.toLowerCase() === slowo).map(([nazwa]) => nazwa.toLowerCase().split(' '));
      for (const forma of formy) {
        expect(nazwy.some((wyrazy) => wyrazy.includes(forma)), `${slowo}: ${forma}`).toBe(true);
      }
    }
  });

  it('słowo spoza listy pasuje tylko w podanej formie', async () => {
    st.tenant = [regulaFirmy('Kwiaciarnia')];
    expect(await klasyfikuj('Dostawca Kwiaciarni')).toBeNull();
    expect((await klasyfikuj('Kwiaciarnia Testowa'))?.method).toBe('rule_keyword');
  });
});

describe('granice wyrazu', () => {
  it.each([
    ['P.H.U.Hotel', 'Hotel'],
    // Oba słowa pasują; wygrywa dłuższe, jak przed zmianą.
    ['Hotel-Restauracja', 'Restauracja'],
    ['„Orlen”', 'Orlen'],
    ['Booking.com B.V.', 'Booking.com'],
    ['KFC24', 'KFC'],
    ['Circle  K', 'Circle K'],
    ['Circle\u00a0K Testowo', 'Circle K'],
  ])('„%s” trafia w regułę „%s”', async (nazwa, slowo) => {
    expect(await klasyfikuj(nazwa)).toEqual(wynikGlobalny(slowo));
  });

  it('trafia w dalsze wystąpienie, gdy pierwsze jest fragmentem', async () => {
    expect(await klasyfikuj('Huber Uber')).toEqual(wynikGlobalny('Uber'));
  });

  it('znaki specjalne w słowie nie są wzorcem', async () => {
    expect(await klasyfikuj('BookingXcom')).toBeNull();
    st.tenant = [regulaFirmy('A+B (Test) [x]')];
    expect((await klasyfikuj('Sklep a+b (test) [X]'))?.method).toBe('rule_keyword');
    expect(await klasyfikuj('Sklep aab test x')).toBeNull();
  });

  it('reguła firmy z pustym słowem nie pasuje do niczego', async () => {
    st.tenant = [regulaFirmy(''), regulaFirmy('  ')];
    expect(await klasyfikuj('Sklep  Testowy')).toBeNull();
  });
});

describe('kolejność reguł', () => {
  it('reguła firmy wygrywa z globalną, także gdy globalna jest dłuższa', async () => {
    st.tenant = [regulaFirmy('Hotel')];
    expect(await klasyfikuj('Hotel Restauracja')).toEqual({
      kpir_column: 'col_13', category_label: 'Z reguły firmy', confidence: 0.92, method: 'rule_keyword',
    });
  });

  it('dłuższe słowo wygrywa z krótszym w obu listach', async () => {
    st.tenant = [regulaFirmy('Sklep', 'Krótsze'), regulaFirmy('Sklep Testowy', 'Dłuższe')];
    expect((await klasyfikuj('Sklep Testowy'))?.category_label).toBe('Dłuższe');
    st.tenant = [];
    st.global = [
      { keyword: 'Google', kpir_column: 'col_13', category_label: 'Oprogramowanie' },
      ...GLOBAL_RULES,
    ];
    expect(await klasyfikuj('Google Ads Testowe')).toEqual(wynikGlobalny('Google Ads'));
  });
});

/** Cała ścieżka kosztu: reguły po słowie, potem heurystyki; model nic nie odpowiada. */
const kategoria = async (seller_name: string, pozycje: string[] = []) =>
  (await categorizeExpense('ten-1', {
    seller_name, seller_nip: null, gross_amount: 120, line_items: pozycje.map((name) => ({ name })),
  } as unknown as ExtractedInvoice)).category_label;

describe('nocleg wygrywa z posiłkiem na tym samym rachunku', () => {
  it.each([
    ['Pensjonat Testowy', ['Usługa noclegowa', 'Śniadanie'], 'Podróże służbowe'],
    ['Firma Testowa', ['Usługa hotelowa', 'Śniadanie'], 'Podróże służbowe'],
    ['Firma Testowa', ['Pokój 1-osobowy', 'Śniadanie'], 'Podróże służbowe'],
    ['Restauracje Testowe', ['Usługa noclegowa', 'Śniadanie'], 'Podróże służbowe'],
    ['Restauracje Testowe', ['Usługa noclegowa', 'Kolacja'], 'Podróże służbowe'],
    // Restauracja to nie posiłek: rachunek od niej zostaje jak dotąd.
    ['Restauracja Testowa', ['Nocleg', 'Śniadanie'], 'Reprezentacja'],
    ['Restauracja Testowa', [], 'Reprezentacja'],
    ['Firma Testowa', ['Śniadanie firmowe'], 'Reprezentacja'],
  ])('„%s” z pozycjami %j to %s', async (sprzedawca, pozycje, oczekiwana) => {
    expect(await kategoria(sprzedawca, pozycje)).toBe(oczekiwana);
  });
});

describe('nowa forma ustępuje każdemu dawnemu słowu', () => {
  it.each([
    ['Hotele i Restauracje Testowe', [], 'Podróże służbowe'],
    ['Restauracje i Hotel Testowy', [], 'Podróże służbowe'],
    ['Hurtownie i Restauracja', [], 'Reprezentacja'],
    ['Stacje Paliw i Hotele', [], 'Podróże służbowe'],
    ['Hurtownie Testowe Papier', [], 'Materiały biurowe'],
    // Przed „Reprezentacją”, która wyrzuca koszt z KPiR, jest też dawne słowo w pozycji.
    ['Restauracje Testowe', ['Nocleg'], 'Podróże służbowe'],
    // Hurtowni i stacji paliw pojedynczy towar nie zmienia kategorii, tak jak „Hurtowni” i „Stacji”.
    ['Hurtownie Spożywcze', ['Pizza mrożona'], 'Zakupy towarów'],
    ['Hurtownie Testowe', ['Papier ksero'], 'Zakupy towarów'],
    ['Stacje Paliw Testowe', ['Verva 98', 'Kebab'], 'Paliwo'],
    ['Stacje Paliw Testowe', ['Papier toaletowy'], 'Paliwo'],
    ['Restauracje Testowe', ['Zestaw dnia'], 'Reprezentacja'],
    ['Hurtownie Testowe', ['Towar'], 'Zakupy towarów'],
  ])('„%s” z pozycjami %j to %s', async (sprzedawca, pozycje, oczekiwana) => {
    expect(await kategoria(sprzedawca, pozycje)).toBe(oczekiwana);
  });

  it('dawne słowo z heurystyk zapisuje swoją metodę i pewność, a nowa forma metodę listy globalnej', async () => {
    const dane = (nazwa: string, pozycje: Array<{ name: string }>) => classifyByKeyword('ten-1', nazwa, pozycje as never);
    expect(await dane('Restauracje Testowe', [{ name: 'Nocleg' }])).toMatchObject({ confidence: 0.75, method: 'ml_heuristic' });
    expect(await dane('Restauracje Testowe', [])).toEqual(wynikGlobalny('Restauracja'));
  });

  it('własna reguła firmy wygrywa zawsze, także nową formą', async () => {
    st.tenant = [regulaFirmy('Restauracja')];
    expect((await klasyfikuj('Hotele i Restauracje'))?.category_label).toBe('Z reguły firmy');
    expect(await kategoria('Restauracje Testowe', ['Nocleg'])).toBe('Z reguły firmy');
  });
});

describe('stacja to paliwo tylko z paliwem obok', () => {
  it.each([
    'Stacja Paliw', 'Stacje Paliw', 'Stacja paliwowa', 'STACJA BENZYNOWA', 'Stacje Benzynowe Testowe', 'Stacja LPG',
    'Paliwa Testowe Stacja nr 3', 'Stacja Orlen', 'Stacje Orlen', 'Stacja Lotos', 'Stacja Shell', 'Stacja Circle K',
    'Stacja BP 12', 'Stacja AMIC', 'Stacja CircleK',
    'Stacja Moya', 'Stacja Avia Testowo', 'Stacje MOL', 'Stacja Lukoil', 'Stacja Huzar',
  ])('„%s” to Paliwo', async (nazwa) => {
    expect(await kategoria(nazwa)).toBe('Paliwo');
  });

  it.each([
    'Stacje Narciarskie Testowe', 'Stacja Narciarska', 'Stacja Kontroli Pojazdów', 'Okręgowa Stacja Testowa', 'Zapraszamy na Stację',
    'Operator Stacji Narciarskiej', 'Stacja Bezpaliwowa', 'Stacja ABP',
  ])('„%s” nie dostaje paliwa', async (nazwa) => {
    expect(await klasyfikuj(nazwa)).toBeNull();
    expect(await kategoria(nazwa, ['Karnet'])).toBe('Pozostałe wydatki');
  });

  it.each(['Eurosuper 95', 'Pb 95', 'PB98', 'Pb-95', 'Ekodiesel', 'ON-Ekodiesel', 'Efecta 95', 'Dynamic 95', 'E95', 'AdBlue', 'EUROSUPER95', 'VERVA98', 'Benzyna95', 'EFECTA95', 'Verva ON', 'ON 40 l', 'ON (B7)', 'ON: 40 l', 'ON.', 'Tankowanie ON', 'Olej napędowy', 'Diesel', 'Autogaz', 'Sprzedaż paliwa', 'Benzyny'])(
    'stacja bez paliwa w nazwie z pozycjami „%s” i „Kebab” to Paliwo',
    async (pozycja) => {
      expect(await kategoria('Stacja Testowa 24', [pozycja, 'Kebab'])).toBe('Paliwo');
      expect(await kategoria('Stacje Testowe', ['Kebab', pozycja])).toBe('Paliwo');
    },
  );

  it.each(['On-line', 'Online', 'Karnet dynamic', 'Molo', 'E950', 'Szafka E10', 'Dezodorant roll on', 'Bilet', 'Karnet 95'])('pozycja „%s” to nie paliwo', async (pozycja) => {
    expect(await kategoria('Stacja Narciarska', [pozycja])).not.toBe('Paliwo');
  });

  it('reguła „Stacja” nie bierze „On” ze zdania za olej napędowy', async () => {
    for (const name of ['On Air wstęp', 'On the go kawa']) {
      expect(await classifyByKeyword('ten-1', 'Stacja Narciarska', [{ name }] as never), name).toBeNull();
    }
  });

  it('paliwo w pozycji dalej daje Paliwo, a inne słowo swoją kategorię', async () => {
    expect(await kategoria('Stacja Testowa', ['ON'])).toBe('Paliwo');
    expect(await kategoria('Stacja Testowa', ['Benzyna'])).toBe('Paliwo');
    expect(await kategoria('Stacja Narciarska', ['Nocleg'])).toBe('Podróże służbowe');
    expect(await kategoria('Stacja Narciarska i Hotel')).toBe('Podróże służbowe');
  });

  it('własna reguła firmy ze słowem „Stacja” działa bez paliwa', async () => {
    st.tenant = [regulaFirmy('Stacja')];
    expect((await klasyfikuj('Stacja Narciarska'))?.category_label).toBe('Z reguły firmy');
  });
});
