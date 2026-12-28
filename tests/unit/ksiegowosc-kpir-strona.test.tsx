// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FakturaEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { zbudujKpir, type KosztKpir } from '@/lib/ksiegowosc/kpir';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';

/**
 * Zakładka „Ewidencja” przy skali i liniowym (plan księgowości JDG, K7):
 * KPiR zamiast ewidencji przychodów, wiersze i sumy miesiąca, braki bez sum,
 * wpisy ręczne z kolumną, karta JPK_PKPIR; ryczałt bez zmian.
 */

const SKALA: WersjaProfilu = {
  id: 'p1',
  validFrom: '2026-01-01',
  forma: 'skala',
  stawkaDomyslna: null,
  zusEtap: 'pelny',
  zusOd: null,
  chorobowe: false,
  nrsZus: null,
  najem: false,
};

const mocks = vi.hoisted(() => ({ rola: 'owner', wersje: [] as unknown[] | null, kpir: null as unknown, ewidencja: vi.fn(), kpirWKodzie: true, spisy: [] as unknown[] }));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ supabase: {}, tenantId: 'firma-1', role: mocks.rola }) }));
vi.mock('@/lib/ksiegowosc/wylacznik', () => ({
  czyKsiegowoscWlaczona: async () => ({ wlaczony: true }),
  statusObszaru: (obszar: string) => ({ wlaczony: obszar !== 'kpir' || mocks.kpirWKodzie }),
}));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()),
  czytajWersjeProfilu: async () => {
    if (mocks.wersje === null) throw new Error('odczyt ustawień');
    return mocks.wersje;
  },
}));
vi.mock('@/lib/ksiegowosc/kpir-dane', () => ({ czytajKpir: async () => mocks.kpir }));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajEwidencje: mocks.ewidencja,
}));
vi.mock('@/lib/format/warsaw-date', async (orig) => ({
  ...(await orig<typeof import('@/lib/format/warsaw-date')>()),
  todayInWarsaw: () => '2026-11-05',
}));
vi.mock('@/app/actions/ksiegowosc-ewidencja', () => ({
  dodajWpisRecznyAction: vi.fn(),
  dodajWpisKpirAction: vi.fn(),
  usunWpisRecznyAction: vi.fn(),
  pobierzJpkEwpAction: vi.fn(),
  pobierzJpkPkpirAction: vi.fn(),
}));
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: () => <span data-wybor-miesiaca /> }));
vi.mock('@/components/ksiegowosc/spis-z-natury-form', () => ({
  SpisZNaturyForm: (p: { domyslnaData: string }) => <form data-spis-formularz={p.domyslnaData} />,
  UsunSpisPrzycisk: (p: { id: string }) => <button data-usun-spis={p.id} />,
}));

const { default: EwidencjaPage } = await import('@/app/(dashboard)/reports/ewidencja/page');

const faktura = (dzien: string, gr: number): FakturaEwidencji => ({
  id: `f-${dzien}`,
  numer: `FV/${dzien}`,
  dataWystawienia: dzien,
  dataSprzedazy: dzien,
  rodzaj: 'zwykla',
  nettoGr: gr,
  waluta: 'PLN',
  numerKsef: '1234567890-20260310-0100001AF629-AF',
  fp: false,
  kontrahent: { kraj: 'PL', identyfikator: '5252241585', nazwa: 'Klient Sp. z o.o.', adres: 'Warszawa' },
  rozliczoneZaliczkiGr: 0,
  pozycje: null,
});
const koszt = (dzien: string, gr: number, kolumna: string | null = 'col_13'): KosztKpir => ({
  id: `k-${dzien}`,
  data: dzien,
  dowod: `FZ/${dzien}`,
  numerKsef: null,
  kontrahent: { nazwa: 'Dostawca', adres: null, kraj: null, identyfikator: null },
  opis: 'Usługi księgowe',
  kolumnaAplikacji: kolumna,
  kwotaGr: gr,
});

function wynik(koszty: KosztKpir[] = [koszt('2026-03-12', 30_000)]) {
  const wpisy = [{ id: 'w1', rodzaj: 'inny' as const, data: '2026-03-20', dokument: 'NOTA/1', kolumna: 'k8' as const, kwotaGr: 5_000, opis: 'Odsetki' }];
  return { ok: true, kpir: zbudujKpir({ rok: 2026, faktury: [faktura('2026-03-10', 1_000_000)], koszty, wpisy, wersje: [SKALA], kursy: new Map() }), wpisy, wersje: [SKALA], spisy: mocks.spisy };
}

const strona = async () => renderToStaticMarkup(await EwidencjaPage({ searchParams: Promise.resolve({ month: '3', year: '2026' }) }));

beforeEach(() => {
  mocks.spisy = [];
  mocks.rola = 'owner';
  mocks.wersje = [SKALA];
  mocks.kpir = wynik();
  mocks.ewidencja.mockReset();
  mocks.kpirWKodzie = true;
});

describe('KPiR w zakładce „Ewidencja”', () => {
  it('skala: KPiR za miesiąc z kontrahentem, kolumną i sumami; ewidencji przychodów nie czyta', async () => {
    const html = await strona();
    expect(html).toContain('KPiR, marzec 2026');
    expect(html).toContain('Klient Sp. z o.o.');
    expect(html).toContain('1234567890-20260310-0100001AF629-AF');
    expect(html).toContain('Pozostałe wydatki (13)');
    // Fundusz Pracy dopisuje FaktWay (K7.3, D21), składki społeczne odlicza zaliczka (bez podwójnego odliczenia).
    expect(html).toContain('Fundusz Pracy i Fundusz Solidarnościowy FaktWay dopisuje do KPiR sam (kolumna 13) w dniu zapłaty składek');
    expect(html).toContain('Składek społecznych (a przy liniowym także zdrowotnej) KPiR nie zawiera');
    // Przychód 10 000 + 50 zł, koszty 300 zł, dochód 9 750 zł.
    expect(html).toMatch(/Razem w miesiącu.*10\s050,00 zł/);
    expect(html).toMatch(/Dochód w miesiącu.*9750,00 zł/);
    expect(html).toContain('Plik JPK_PKPIR');
    expect(html).toContain('Wpisy ręczne w KPiR');
    expect(html).toContain('Przychód: pozostałe przychody (8)');
    expect(mocks.ewidencja).not.toHaveBeenCalled();
  });

  it('brak w miesiącu: komunikat z wyjściem, bez sum i bez pliku', async () => {
    mocks.kpir = wynik([koszt('2026-03-12', 30_000, null)]);
    const html = await strona();
    expect(html).toContain('Braki w KPiR za marzec 2026');
    expect(html).toContain('Kolumnę KPiR ustawia się w Kosztach');
    expect(html).not.toContain('Razem w miesiącu');
    expect(html).toContain('powstanie, gdy KPiR nie będzie mieć braków');
  });

  it('miesiąc z samymi brakami nie mówi, że nie ma wpisów, a pusty miesiąc bez braków dalej tak (Z-177)', async () => {
    const BEZ_WPISOW = 'W tym miesiącu KPiR nie ma wpisów.';
    const PO_WYJASNIENIU = 'Dokumenty z tej listy mogą wejść do KPiR dopiero po wyjaśnieniu.';
    const zKosztami = (koszty: KosztKpir[]) => ({ ok: true, kpir: zbudujKpir({ rok: 2026, faktury: [], koszty, wpisy: [], wersje: [SKALA], kursy: new Map() }), wpisy: [], wersje: [SKALA], spisy: [] });
    // Jedyny koszt marca nie ma kolumny KPiR: jest brakiem, a wierszy nie ma.
    mocks.kpir = zKosztami([koszt('2026-03-12', 30_000, null)]);
    const zBrakami = await strona();
    expect(zBrakami).toContain('Braki w KPiR za marzec 2026');
    expect(zBrakami).toContain(PO_WYJASNIENIU);
    expect(zBrakami).not.toContain(BEZ_WPISOW);
    // Z wpisem obok braku zdania nie ma: część pozycji z listy może już być w księdze.
    mocks.kpir = zKosztami([koszt('2026-03-12', 30_000, null), koszt('2026-03-13', 10_000)]);
    const zWpisem = await strona();
    expect(zWpisem).toContain('Braki w KPiR za marzec 2026');
    expect(zWpisem).not.toContain(PO_WYJASNIENIU);
    expect(zWpisem).not.toContain(BEZ_WPISOW);
    mocks.kpir = zKosztami([]);
    const pusty = await strona();
    expect(pusty).toContain(BEZ_WPISOW);
    expect(pusty).not.toContain(PO_WYJASNIENIU);
  });

  it('członek firmy: bez formularza wpisu i bez pobrania pliku', async () => {
    mocks.rola = 'member';
    const html = await strona();
    expect(html).toContain('Wpisy dodaje i usuwa właściciel albo administrator firmy.');
    expect(html).toContain('Plik pobiera właściciel, administrator albo księgowa firmy.');
  });

  it('błąd odczytu ustawień podatkowych: komunikat zamiast ewidencji ryczałtu dla firmy, której formy nie znamy', async () => {
    mocks.wersje = null;
    const html = await strona();
    expect(html).toContain('Ewidencja jest chwilowo niedostępna');
    expect(html).toContain('Nie udało się odczytać danych ewidencji');
    expect(mocks.ewidencja).not.toHaveBeenCalled();
  });

  it('obszar `kpir` zablokowany w kodzie: przy skali komunikat z odesłaniem do raportu KPiR, bez księgi i bez ewidencji', async () => {
    mocks.kpirWKodzie = false;
    const html = await strona();
    expect(html).toContain('KPiR w module księgowości jest chwilowo wyłączona');
    expect(html).not.toContain('Wpisy ręczne w KPiR');
    expect(mocks.ewidencja).not.toHaveBeenCalled();
  });

  it('spis z natury (K7.4): lista z usuwaniem, formularz z datą spisu na początek roku, w karcie pliku wartości P_1 i P_2', async () => {
    mocks.spisy = [{ id: 's1', data: '2025-12-31', kwotaGr: 500_000, opis: 'Towar w magazynie' }];
    mocks.kpir = wynik();
    const html = await strona();
    const t = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(t).toContain('Spis z natury');
    expect(t).toContain('31.12.2025');
    expect(t).toContain('Towar w magazynie');
    expect(html).toContain('data-usun-spis="s1"');
    // Spis na początek roku już jest, więc formularz proponuje koniec roku (nie późniejszy niż dziś).
    expect(html).toContain('data-spis-formularz="2026-11-05"');
    expect(t).toContain('Spis z natury w pliku: na początek roku 5000,00 zł (spis z 31.12.2025), na koniec roku w pliku za cały rok.');

    mocks.spisy = [];
    mocks.kpir = wynik();
    expect(await strona()).toContain('data-spis-formularz="2025-12-31"');
  });
});

