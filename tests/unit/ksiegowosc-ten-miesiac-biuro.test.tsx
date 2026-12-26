// @vitest-environment jsdom
import type { SupabaseClient } from '@supabase/supabase-js';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KwotyBiuraOdpowiedz, KwotyBiuraWyslane } from '@/lib/api/mobile/kontrakt-kwoty-biura';
import type { ZmianaKwoty } from '@/lib/biuro/kwoty-klienta';

import { widokKwot } from '../../mobile/src/lib/kwoty-biura';
import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-166: „Ten miesiąc” klienta biura na stronie pokazuje kwoty wysłane przez biuro. Prawdziwe: strona, odczyt miesiąca
 * z parametrami 2026 (podpisy z pliku), odczyt kwot, trasa `GET /biuro/kwoty` i słowa aplikacji.
 * Atrapy: baza w pamięci z funkcjami 00246, 00250, 00273 i 00288, wyłącznik modułu, odczyt VAT i przyciski.
 * RLS i same funkcje bazy sprawdza `tests/rls-biuro-kwoty.test.ts`.
 */

const FIRMA = 'aaaaaaaa-0000-4000-8000-000000000001';
const BIURO = 'cccccccc-0000-4000-8000-000000000003';
const LISTOPAD = '2026-11';
/** Terminu 20 grudnia 2026 r. (niedziela) nie ma: składki za listopad płaci się do poniedziałku. */
const TERMIN = '2026-12-21';
const STAWKI = /czekają na sprawdzenie przez księgową/;

const m = vi.hoisted(() => ({
  dzis: '2026-12-12',
  rola: 'owner',
  tabele: {} as Record<string, Record<string, unknown>[]>,
  /** Tabele i funkcje, których odczyt pada. */
  awarie: new Set<string>(),
  odczyty: [] as string[],
  vat: null as unknown,
  sentry: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry, captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('@/lib/format/warsaw-date', async (orig) => {
  const prawdziwe = await orig<typeof import('@/lib/format/warsaw-date')>();
  return { ...prawdziwe, todayInWarsaw: (chwila?: Date) => (chwila ? prawdziwe.todayInWarsaw(chwila) : m.dzis) };
});
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({ ...(await orig<object>()), czytajVat: async () => m.vat }));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ tenantId: FIRMA, role: m.rola, supabase: baza }) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => baza }));
vi.mock('@/components/ksiegowosc/ten-miesiac-akcje', () => ({
  ZatwierdzMiesiac: () => <button>Zatwierdź miesiąc</button>,
  ZaplaconeRozliczenie: ({ id }: { id: string }) => <button data-zaplata={id} />,
  ZaplataReczna: () => null,
}));
vi.mock('@/components/ksiegowosc/vat-akcje', () => ({ NadwyzkaPoprzednia: () => null }));
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: () => null }));

const tenSam = (a: Row, b: Row) => a.tenant_id === b.tenant_id && a.miesiac === b.miesiac && a.rodzaj === b.rodzaj;
/** Ostatnia wcześniejsza wysłana wersja spełniająca `pasuje`, jak w 00250 i 00288. */
const wczesniejszeKwoty = ({ p_miesiac, p_wersja }: Row, pasuje: (w: Row, k: Row, wszystkie: Row[]) => boolean) => {
  const wyslane = (m.tabele.biuro_kwoty ?? []).filter((k) => k.tenant_id === FIRMA && k.wyslano_o !== null);
  return wyslane.filter((k) => k.miesiac === p_miesiac && k.wersja === p_wersja).flatMap((k) =>
    wyslane.filter((w) => tenSam(w, k) && (w.wersja as number) < (k.wersja as number) && pasuje(w, k, wyslane)).sort((a, b) => (b.wersja as number) - (a.wersja as number)).slice(0, 1)
      .map((w) => ({ w, k })));
};
const FUNKCJE: Record<string, (args: Row) => unknown> = {
  biuro_klienta: () => (m.tabele.biuro_klienci ?? []).map((w) => ({ biuro_id: w.biuro_id, nazwa: 'Biuro testowe', logo_storage_key: null })),
  biuro_rodzaj_klienta: () => m.tabele.biuro_klienci?.[0]?.rodzaj ?? null,
  moje_poprzednio_zaplacone: (args) => wczesniejszeKwoty(args, (w, k, wszystkie) => w.zaplacono_o !== null
    && !wszystkie.some((c) => tenSam(c, w) && c.kwota_gr === w.kwota_gr && (c.wersja as number) > (w.wersja as number) && (c.wersja as number) <= (k.wersja as number) && c.zaplacono_o === null))
    .filter(({ w, k }) => w.kwota_gr !== k.kwota_gr).map(({ w }) => ({ rodzaj: w.rodzaj, kwota_gr: w.kwota_gr, zaplacono_o: w.zaplacono_o })),
  moje_wczesniej_wyslane: (args) => wczesniejszeKwoty(args, (w, k) => w.kwota_gr !== k.kwota_gr)
    .map(({ w }) => ({ rodzaj: w.rodzaj, kwota_gr: w.kwota_gr, wyslano_o: w.wyslano_o, zaplacono_o: w.zaplacono_o })),
};
const awaria = { data: null, count: null, error: { code: 'XX000', message: 'awaria' } };
const zepsute = () => {
  const q: Record<string, unknown> = { then: (ok: (v: unknown) => unknown) => Promise.resolve(awaria).then(ok), maybeSingle: async () => awaria };
  for (const n of ['select', 'eq', 'in', 'not', 'or', 'lte', 'gte', 'order', 'limit', 'range']) q[n] = () => q;
  return q;
};
const baza = {
  from: (tabela: string) => (m.odczyty.push(tabela), m.awarie.has(tabela) ? zepsute() : memoryClient(m.tabele as MemoryTables).from(tabela)),
  rpc: (nazwa: string, args: Row) => {
    m.odczyty.push(nazwa);
    if (m.awarie.has(nazwa)) return Promise.resolve(awaria);
    // `moi_klienci_biura` jest pytany z filtrem: klient nie jest pracownikiem biura.
    return nazwa === 'moi_klienci_biura' ? memoryClient({ w: [] }).from('w').select() : Promise.resolve({ data: FUNKCJE[nazwa]!(args), error: null });
  },
} as unknown as SupabaseClient;

const { officeAmountsForMobile } = await import('@/lib/api/mobile/kwoty-biura');
const { VAT_POLICZY_BIURO, VAT_POLICZYLO_BIURO } = await import('@/lib/biuro/widok-kwot');
const { formatujRachunek, mikrorachunekZNip } = await import('@/lib/ksiegowosc/mikrorachunek');
const { zmianaKwoty } = await import('@/lib/biuro/kwoty-klienta');
const { BLAD_ODCZYTU_VAT } = await import('@/lib/ksiegowosc/vat-dane');
const { default: TenMiesiacPage } = await import('@/app/(dashboard)/reports/ten-miesiac/page');

const V1 = '2026-12-10T10:00:00+00:00';
const V2 = '2026-12-11T10:00:00+00:00';
const kwota = (rodzaj: 'zus_spoleczne' | 'zdrowotna', kwota_gr: number, pola: Row = {}): Row => ({
  id: `${rodzaj}-${String(pola.wersja ?? 1)}`, biuro_id: BIURO, tenant_id: FIRMA, miesiac: `${LISTOPAD}-01`, wersja: 1, rodzaj, kwota_gr, termin: TERMIN,
  zatwierdzil: 'pracownik', zatwierdzono_o: '2026-12-10T09:00:00+00:00', wyslano_o: V1, zaplacono_o: null, zaplacil: null, zrodlo: 'biuro', ...pola,
});
/** Kwoty z kryterium zadania. */
const SPOLECZNE = 120_000;
const ZDROWOTNA = 61_220;
/** Jedna wysłana wersja, bez zmian i bez zapłaty. */
function wyslaneRaz(): Row[] {
  return [kwota('zus_spoleczne', SPOLECZNE), kwota('zdrowotna', ZDROWOTNA)];
}
/** Biuro wysłało za listopad 1 000,00 zł społecznych, a potem 1 200,00 zł. */
const poprawka = (zaplacono_o: string | null) => [
  kwota('zus_spoleczne', 100_000, { zaplacono_o }), kwota('zdrowotna', ZDROWOTNA),
  kwota('zus_spoleczne', SPOLECZNE, { wersja: 2, wyslano_o: V2 }), kwota('zdrowotna', ZDROWOTNA, { wersja: 2, wyslano_o: V2 }),
];
const zBiurem = (pola: Row = {}) => void (m.tabele.biuro_klienci = [{ id: 'bk', biuro_id: BIURO, tenant_id: FIRMA, rodzaj: 'dzialalnosc', created_at: '2026-10-05T10:00:00Z', ...pola }]);
/** Koniec współpracy to usunięty wiersz; usunięte konto biura zostawia kwoty bez biura (00245). */
const biuroOdeszlo = () => {
  m.tabele.biuro_klienci = [];
  for (const k of m.tabele.biuro_kwoty ?? []) k.biuro_id = null;
};

const norm = (t: string) => t.replace(/[\s\u00a0\u202f]+/g, ' ').trim();
/** Zdania o zmianie bez różnicy między zwykłą a twardą spacją. */
const slowa = (z: ZmianaKwoty | null) => z && { ...z, poprzednia: norm(z.poprzednia), zdanie: norm(z.zdanie) };
async function strona(miesiac = LISTOPAD) {
  const html = renderToStaticMarkup(await TenMiesiacPage({ searchParams: Promise.resolve({ month: String(Number(miesiac.slice(5))), year: miesiac.slice(0, 4) }) }));
  const dom = new DOMParser().parseFromString(html, 'text/html');
  const pozycje = [...dom.querySelectorAll('ul[aria-label="Rozliczenia do zapłaty"] > li')].map((li) => norm([...li.children].map((d) => d.textContent).join(' ')));
  return { html, tekst: norm(dom.body.textContent ?? ''), pozycje, pozycja: (nazwa: string) => pozycje.find((p) => p.startsWith(nazwa)) ?? '' };
}
const zAplikacji = async (miesiac = LISTOPAD) => {
  const caller = { db: baza, headers: {}, requestId: 'r', user: { id: 'u' }, org: { tenantId: FIRMA, role: 'owner' } } as never;
  return (await (await officeAmountsForMobile(caller, new Request(`https://x.test/api/mobile/v1/biuro/kwoty?miesiac=${miesiac}`))).json()) as KwotyBiuraOdpowiedz;
};
/** To, co z tej samej odpowiedzi pokazuje aplikacja. */
const ekranAplikacji = (dane: KwotyBiuraOdpowiedz) => {
  const widok = widokKwot({ stan: 'gotowe', dane, swiezy: true }, null, LISTOPAD, m.dzis);
  if (widok.rodzaj !== 'kwoty') throw new Error(`aplikacja nie pokazuje kwot: ${widok.rodzaj}`);
  return widok;
};

beforeEach(() => {
  Object.assign(m, { dzis: '2026-12-12', rola: 'owner', awarie: new Set(), odczyty: [], vat: { ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true } });
  m.tabele = {
    global_feature_flags: [{ flag: 'biuroEnabled', enabled: true }],
    tenants: [{ id: FIRMA, nip: '1234563218' }],
    tax_profiles: [{ id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap: 'pelny', zus_od: null, chorobowe: true, nrs_zus: null, najem: false }],
    biuro_kwoty: wyslaneRaz(),
  };
  zBiurem();
  m.sentry.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('kwoty wysłane przez biuro', () => {
  it('listopad 2026: obie kwoty, termin, nazwa biura i dzień wysłania zamiast zdań o stawkach; podatek policzy biuro', async () => {
    const s = await strona();
    for (const [nazwa, zl] of [['Składki społeczne', '1200,00 zł'], ['Składka zdrowotna', '612,20 zł']]) {
      expect(s.pozycja(nazwa)).toContain(zl);
      expect(s.pozycja(nazwa)).toContain('Kwotę wysłało Biuro testowe 10.12.2026.');
      expect(s.pozycja(nazwa)).toContain('Termin: 21.12.2026.');
      expect(s.pozycja(nazwa)).toContain('Zapłaty tej kwoty jeszcze nie oznaczono.');
    }
    expect(s.pozycja('Podatek dochodowy')).toBe('Podatek dochodowy Podatek dochodowy policzy biuro, więc kwoty tutaj nie pokazujemy.');
    expect(s.tekst).toContain('Zapłatę oznacza się w aplikacji FaktWay na telefonie.');
    expect(s.tekst).not.toMatch(STAWKI);
    expect(s.html).not.toContain('<button');
  });

  it.each<[string, () => Row[]]>([
    ['bez zmian', wyslaneRaz],
    ['jedna zapłacona', () => [kwota('zus_spoleczne', SPOLECZNE, { zaplacono_o: '2026-12-11T23:30:00+00:00' }), kwota('zdrowotna', ZDROWOTNA)]],
    ['poprawka bez oznaczonej zapłaty', () => poprawka(null)],
    ['poprawka po zapłacie', () => poprawka(V1)],
    ['poprawka zapłacona drugi raz', () => poprawka(null).map((k) => (k.wersja === 2 ? { ...k, zaplacono_o: V2 } : k))],
    ['druga poprawka po zapłacie', () => [...poprawka(V1), kwota('zus_spoleczne', 130_000, { wersja: 3, wyslano_o: V2 }), kwota('zdrowotna', 0, { wersja: 3, wyslano_o: V2 })]],
  ])('te same kwoty, terminy, zmiana i stan zapłaty co w aplikacji: %s', async (_n, kwoty) => {
    m.tabele.biuro_kwoty = kwoty();
    const odpowiedz = await zAplikacji();
    const aplikacja = ekranAplikacji(odpowiedz);
    const s = await strona();
    expect(aplikacja.skladki).toHaveLength(2);
    for (const skladka of aplikacja.skladki) {
      const pozycja = s.pozycja(skladka.nazwa);
      expect(pozycja).toContain(`${(skladka.kwotaGr / 100).toFixed(2).replace('.', ',')} zł`);
      expect(pozycja).toContain(`Termin: ${skladka.termin.split('-').reverse().join('.')}.`);
      expect(pozycja.includes(`Zapłacone ${skladka.zaplacono?.split('-').reverse().join('.')}.`)).toBe(skladka.zaplacono !== null);
      expect(pozycja.includes(norm(skladka.przelew))).toBe(skladka.kwotaGr > 0);
      if (skladka.zmiana) expect(pozycja).toContain(norm(`${skladka.zmiana.poprzednia}. ${skladka.zmiana.zdanie}`));
      else expect(pozycja).not.toMatch(/Biuro zmieniło|Poprzednia:/);
      // Pełne porównanie słów, także pola, od którego zależy termin.
      const zOdpowiedzi = (odpowiedz as KwotyBiuraWyslane).pozycje.find((p) => p.stan === 'kwota' && p.id === skladka.id) as never;
      const zmiana = zmianaKwoty(zOdpowiedzi, false);
      expect(slowa(zmiana)).toEqual(slowa(skladka.zmiana));
    }
  });

  it('po terminie: niezapłacona kwota mówi, że termin minął, a zmieniona po zapłacie każe zapytać biuro', async () => {
    m.dzis = '2026-12-22';
    expect((await strona()).pozycja('Składki społeczne')).toContain('Termin minął, a zapłaty jeszcze nie oznaczono.');
    m.tabele.biuro_kwoty = poprawka(V1);
    const zmieniona = (await strona()).pozycja('Składki społeczne');
    expect(zmieniona).toContain('Poprzednia: 1000,00 zł, zapłacona 10 grudnia 2026. Biuro zmieniło tę kwotę. O dopłatę albo zwrot zapytaj biuro.');
    expect(zmieniona).not.toContain('Termin minął');
  });

  it('kwoty zapisane przez poprzednie biuro nie dostają nazwy obecnego', async () => {
    for (const k of m.tabele.biuro_kwoty!) k.biuro_id = null;
    const s = await strona();
    expect(s.pozycja('Składki społeczne')).toContain('Kwotę wysłało poprzednie biuro firmy 10.12.2026.');
    expect(s.tekst).not.toContain('Biuro testowe');
    expect(s.tekst).toContain('Kwoty składek podało poprzednie biuro firmy.');
    expect(s.tekst).not.toContain('podaje biuro, które prowadzi firmę');
    // Zapłatę tych kwot przyjmuje aplikacja, więc zdanie, że oznacza się ją tam, jest prawdziwe.
    expect(await zAplikacji()).toMatchObject({ mozeOznaczycZaplate: true, zatwierdzono: { przezObecneBiuro: false } });
    expect(s.tekst).toContain('Zapłatę oznacza się w aplikacji FaktWay na telefonie.');
  });

  it.each([
    ['miesiąc sprzed obecnego biura: podatek i zatwierdzanie jak dziś', [], false],
    ['miesiąc zatwierdzony w biurze: podatek policzy biuro', [{ tenant_id: FIRMA, miesiac: '2026-11-01', zatwierdzono_o: V1, kwoty_wyslano_o: V1, dokumenty_komplet_o: null }], true],
  ])('kwoty poprzedniego biura, %s', async (_n, miesiace, prowadzi) => {
    zBiurem({ created_at: '2027-01-05T10:00:00Z' });
    for (const k of m.tabele.biuro_kwoty!) k.biuro_id = null;
    m.tabele.biuro_miesiace = miesiace;
    const s = await strona();
    expect(s.pozycja('Składki społeczne')).toContain('1200,00 zł');
    expect(s.tekst.includes('Podatek dochodowy policzy biuro')).toBe(prowadzi);
    expect(s.tekst.includes('Stawki na 2026 r. (ryczałt) czekają')).toBe(!prowadzi);
    // Miesiąc z pozycjami z modułu: zdanie o zatwierdzaniu dostaje ten, kto nie może zatwierdzać.
    m.vat = { ok: false, komunikat: BLAD_ODCZYTU_VAT };
    m.rola = 'member';
    expect((await strona()).tekst.includes('Miesiąc zatwierdza i zapłaty oznacza właściciel albo administrator firmy.')).toBe(!prowadzi);
  });
});

describe('kiedy kwot nie ma', () => {
  const NIE_WYSLALO = 'Biuro jeszcze nie wysłało kwot za listopad 2026.';
  const NIE_ODCZYTANO = 'Nie udało się odczytać kwoty tej składki';
  const JAK_DZIS = 'jak dziś';

  // Pracownik biura widzi w bazie także niewysłane wersje, więc atrapa oddaje je tu każdemu.
  it.each<[string, () => void, string]>([
    ['przed wysłaniem', () => void (m.tabele.biuro_kwoty = []), NIE_WYSLALO],
    ['kwota zatwierdzona i niewysłana, właściciel', () => void (m.tabele.biuro_kwoty = wyslaneRaz().map((k) => ({ ...k, wyslano_o: null }))), NIE_WYSLALO],
    ['kwota zatwierdzona i niewysłana, pracownik biura', () => { m.rola = 'accountant'; m.tabele.biuro_kwoty = wyslaneRaz().map((k) => ({ ...k, wyslano_o: null })); }, NIE_WYSLALO],
    ['spółka', () => zBiurem({ rodzaj: 'spolka' }), JAK_DZIS],
    ['miesiąc sprzed biura', () => { m.tabele.biuro_kwoty = []; zBiurem({ created_at: '2027-01-05T10:00:00Z' }); }, JAK_DZIS],
    ['firma bez biura', () => { m.tabele.biuro_kwoty = []; m.tabele.biuro_klienci = []; }, JAK_DZIS],
    ['wyłączony panel biura', () => void (m.tabele.global_feature_flags = []), JAK_DZIS],
    ...['biuro_klienta', 'biuro_rodzaj_klienta', 'biuro_kwoty', 'moje_poprzednio_zaplacone', 'moje_wczesniej_wyslane', 'global_feature_flags']
      .map((zrodlo): [string, () => void, string] => [`nieudany odczyt: ${zrodlo}`, () => void m.awarie.add(zrodlo), NIE_ODCZYTANO]),
    ['nieudane sprawdzenie, czy miesiąc prowadzi biuro', () => { m.tabele.biuro_kwoty = []; m.awarie.add('biuro_klienci'); }, NIE_ODCZYTANO],
  ])('%s', async (_n, ustaw, oczekiwane) => {
    ustaw();
    const s = await strona();
    for (const zdanie of [NIE_WYSLALO, NIE_ODCZYTANO]) {
      const przySkladkach = ['Składki społeczne', 'Składka zdrowotna'].map((nazwa) => s.pozycja(nazwa).includes(zdanie));
      expect(przySkladkach, zdanie).toEqual([zdanie === oczekiwane, zdanie === oczekiwane]);
    }
    // Obie sekcje mają podpis, więc powodem jest ukrycie przed klientem, a nie czekanie na księgową.
    const zBiurem = m.tabele.biuro_klienci!.length > 0 && m.tabele.global_feature_flags!.length > 0;
    for (const sekcja of ['składki ZUS', 'składka zdrowotna']) {
      const powod = zBiurem ? `Kwoty z tej części (${sekcja}) pokazujemy tylko biuru rachunkowemu` : `Kwot z tej części (${sekcja}) tutaj nie pokazujemy.`;
      expect(s.tekst.includes(powod), powod).toBe(oczekiwane === JAK_DZIS);
      expect(s.tekst).not.toContain(`(${sekcja}) czekają`);
    }
    expect(s.pozycje).toHaveLength(oczekiwane === JAK_DZIS ? 0 : oczekiwane === NIE_WYSLALO ? 3 : 2);
    // Ani wysłanej, ani zatwierdzonej kwoty.
    expect(s.tekst).not.toMatch(/1200,00|612,20/);
    expect(m.sentry.mock.calls.some(([, o]) => (o as { tags: { area: string } }).tags.area === 'biuro.kwoty-klienta')).toBe(oczekiwane === NIE_ODCZYTANO);
  });

  it('miesiąc starszy niż poprzedni: strona niczego nie obiecuje, jak aplikacja', async () => {
    m.dzis = '2027-01-02';
    m.tabele.biuro_kwoty = [];
    const s = await strona();
    expect(s.pozycja('Składki społeczne')).toBe('Składki społeczne Biuro nie wysłało kwot za listopad 2026.');
    const widok = widokKwot({ stan: 'gotowe', dane: await zAplikacji(), swiezy: true }, null, LISTOPAD, m.dzis);
    expect(widok).toMatchObject({ rodzaj: 'czeka', zdanie: 'Biuro nie wysłało kwot za listopad 2026', dopisek: null });
  });

  it('wyłączony panel biura: o kwoty nie pyta', async () => {
    m.tabele.global_feature_flags = [];
    await strona();
    expect(m.odczyty.filter((t) => t.includes('biuro') || t.startsWith('moje_'))).toEqual([]);
  });

  it('po wysłanej wersji zatwierdzona poprawka czeka: strona dalej ma kwotę wysłaną', async () => {
    m.tabele.biuro_kwoty = poprawka(null).map((k) => (k.wersja === 2 ? { ...k, wyslano_o: null } : k));
    const s = await strona();
    expect(s.pozycja('Składki społeczne')).toContain('1000,00 zł');
    expect(s.tekst).not.toMatch(/1200,00|Biuro zmieniło/);
  });
});

describe('biuro odeszło', () => {
  it('wysłane kwoty zostają do odczytu, bez nazwy biura i bez jego zdania o podatku, jak w aplikacji', async () => {
    m.tabele.biuro_kwoty = poprawka(V1);
    biuroOdeszlo();
    const s = await strona();
    const aplikacja = await zAplikacji();
    expect(aplikacja).toMatchObject({ biuro: null, wyslane: { pozycje: [{ kwotaGr: SPOLECZNE }, { kwotaGr: ZDROWOTNA }] } });
    expect(s.pozycja('Składki społeczne')).toContain('1200,00 zł');
    expect(s.pozycja('Składki społeczne')).toContain('Kwotę wysłało biuro, które wcześniej prowadziło firmę, 11.12.2026.');
    expect(s.pozycja('Składki społeczne')).toContain(norm(ekranAplikacji(aplikacja).skladki[0]!.zmiana!.zdanie));
    expect(s.tekst).toContain('Zapłaty tych składek nie da się już oznaczyć, bo firma nie ma teraz tego biura.');
    expect(s.tekst).not.toMatch(/Biuro testowe|zapytaj biuro|policzy biuro/);
    // Podatek jak dziś: zdanie o stawkach ryczałtu zostaje, a o stawkach składek już nie.
    expect(s.tekst).toContain('Poza składkami kwot za listopad 2026 nie liczymy');
    expect(s.tekst.match(new RegExp(STAWKI, 'g'))).toHaveLength(1);
  });
});

describe('pozycja VAT i reszta strony', () => {
  const VAT = { ok: true, miesiac: LISTOPAD, nadwyzka: { zl: 0, zrodlo: 'klient' }, wysylki: [], wynik: { ok: true, naleznyGr: 690_000, nadwyzkaPoprzedniaGr: 0, naliczonyGr: 195_500, doZaplatyGr: 494_500, nadwyzkaNaNastepnyGr: 0, liczbaSprzedazy: 1, liczbaZakupow: 1 } };
  const MIKRO = formatujRachunek(mikrorachunekZNip('1234563218')!);
  // Teksty spisane ze strony sprzed Z-166.
  const RESZTA = `Termin: 28.12.2026 (ustawowo 25.12.2026, przesunięty na dzień roboczy). Mikrorachunek podatkowy ${MIKRO}, symbol formularza JPK-V7M, okres 26M11, identyfikator NIP 1234563218.`;

  it.each<[string, () => void, string]>([
    ['z biurem', () => {}, `Podatek VAT ${VAT_POLICZY_BIURO} ${RESZTA}`],
    ['przed wysłaniem kwot', () => void (m.tabele.biuro_kwoty = []), `Podatek VAT ${VAT_POLICZY_BIURO} ${RESZTA}`],
    ['nieudany odczyt VAT', () => void (m.vat = { ok: false, komunikat: BLAD_ODCZYTU_VAT }), `Podatek VAT ${BLAD_ODCZYTU_VAT} ${RESZTA}`],
    ['po odejściu biura', () => { m.tabele.biuro_miesiace = [{ tenant_id: FIRMA, miesiac: '2026-11-01', zatwierdzono_o: V1, kwoty_wyslano_o: V1, dokumenty_komplet_o: null }]; biuroOdeszlo(); }, `Podatek VAT ${VAT_POLICZYLO_BIURO} ${RESZTA}`],
  ])('%s: VAT co do znaku jak przed zmianą, a składki obok od biura', async (_n, ustaw, oczekiwane) => {
    m.vat = VAT;
    ustaw();
    const s = await strona();
    expect(s.pozycja('Podatek VAT')).toBe(norm(oczekiwane));
    expect(s.pozycje).toHaveLength(4);
  });

  it('miesiąc z pozycjami: kafle mają kwoty od biura, a podpis nie mówi o stawkach', async () => {
    m.vat = VAT;
    const s = await strona();
    expect(s.html).toMatch(/1200,00 zł<\/h4><p[^>]*>Składki społeczne/);
    expect(s.html).toMatch(/612,20 zł<\/h4><p[^>]*>Składka zdrowotna/);
    expect(s.pozycja('Ryczałt')).toContain('Podatek dochodowy policzy biuro');
    expect(s.tekst).not.toMatch(/stawek na 2026|Zatwierdź miesiąc|Miesiąc zatwierdza/);
    m.tabele.biuro_kwoty = [];
    expect((await strona()).tekst).toContain('Składki społeczneKwoty nie pokazujemy; powód jest niżej');
  });

  describe('zapłata społecznych wpisana na stronie', () => {
    const reczna = (zaplacone_o: string, kwota_gr = 50_000) => [{
      id: 'reczna', tenant_id: FIRMA, okres: '2026-11-01', rodzaj: 'zus_spoleczne', wersja: 1, kwota_gr, termin: TERMIN, status: 'zaplacone',
      wejscia_hash: 'a'.repeat(64), zatwierdzone_o: V1, zaplacone_o, migawka: { reczna: true, spoleczneBezFpGr: 50_000 },
    }];

    const ZAPIS = 'W „Zapłaty spoza wyliczenia” zapisano zapłatę tej składki: ';
    it.each([
      ['niedopłata po terminie', '2026-12-22', 50_000, `${ZAPIS}500,00 zł, 04.12.2026. Do kwoty od biura brakuje 700,00 zł, a termin minął.`],
      ['niedopłata przed terminem', '2026-12-12', 50_000, `${ZAPIS}500,00 zł, 04.12.2026. Do kwoty od biura brakuje 700,00 zł.`],
      ['cała kwota po terminie', '2026-12-22', SPOLECZNE, `${ZAPIS}1200,00 zł, 04.12.2026. Kwoty od biura jeszcze nie oznaczono jako zapłaconej.`],
    ])('stoi przy kwocie od biura: %s', async (_n, dzis, gr, zdanie) => {
      m.dzis = dzis;
      m.tabele.tax_settlements = reczna('2026-12-04', gr);
      const s = await strona();
      expect(s.pozycja('Składki społeczne').endsWith(zdanie)).toBe(true);
      expect(s.pozycja('Składka zdrowotna')).not.toContain('Zapłaty spoza wyliczenia');
    });

    it.each([
      ['miesiąc z pozycjami, kwoty wysłane', VAT, wyslaneRaz(), '2026-12-04'],
      ['miesiąc z pozycjami, przed wysłaniem', VAT, [], '2026-12-04'],
      ['miesiąc bez pozycji, kwoty wysłane', null, wyslaneRaz(), '2026-11-28'],
      ['miesiąc bez pozycji, przed wysłaniem', null, [], '2026-11-28'],
    ])('ma dokładnie jedną kontrolkę: %s', async (_n, vat, kwoty, dzien) => {
      if (vat) m.vat = vat;
      m.tabele.biuro_kwoty = kwoty;
      m.tabele.tax_settlements = reczna(dzien);
      expect((await strona()).html.match(/data-zaplata="reczna"/g)).toHaveLength(1);
    });
  });
});
