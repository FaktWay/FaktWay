// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MemoryTables, Row } from './helpers/baza-w-pamieci';

/**
 * Z-141: styczeń odejmuje nadwyżkę z zatwierdzonego grudnia tylko wtedy, gdy strona VAT dalej podaje kwotę za
 * grudzień. Inaczej nadwyżka jest nieznana i program o nią pyta. Prawdziwe: strona, trasy telefonu, `czytajVat`,
 * `czytajTenMiesiac`, zatwierdzenie i plik JPK_V7M. Atrapa: baza w pamięci i odczyt faktur, który da się zepsuć.
 */
const T = 'firma-a';
const m = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, odczytane: [] as string[], zepsuty: null as string | null }));

async function klient() {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return Object.assign(memoryClient(m.tables as MemoryTables), { rpc: async () => ({ data: false, error: null }) });
}

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => Object.assign(memoryClient(m.tables as MemoryTables), { rpc: async () => ({ data: false, error: null }) }) };
});
vi.mock('@/lib/exports/data-fetcher', async (orig) => {
  const prawdziwy = await orig<typeof import('@/lib/exports/data-fetcher')>();
  const fetchInvoicesForExport: typeof prawdziwy.fetchInvoicesForExport = async (opcje, client) => {
    const miesiac = opcje.periodStart.slice(0, 7);
    m.odczytane.push(miesiac);
    if (miesiac === m.zepsuty) throw new Error('baza nie odpowiada');
    return prawdziwy.fetchInvoicesForExport(opcje, client);
  };
  return { ...prawdziwy, fetchInvoicesForExport };
});
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: async () => ({ tenantId: 'firma-a', role: 'owner', user: { id: 'u-1', email: 'jan@example.test' }, supabase: await klient() }),
}));
vi.mock('@/lib/format/warsaw-date', async (orig) => ({ ...(await orig<typeof import('@/lib/format/warsaw-date')>()), todayInWarsaw: () => '2027-03-10' }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()),
  czyKsiegowoscWlaczona: async (_c: unknown, _t: string, obszar: string) => ({ wlaczony: obszar !== 'wysylka_jpk' }),
}));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({
  ...(await orig<typeof import('@/lib/biuro/widok-kwot')>()), firmaMaBiuro: async () => false, brakVatOdBiura: async () => null,
}));
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: () => null }));
vi.mock('@/components/ksiegowosc/vat-akcje', () => ({
  NadwyzkaPoprzednia: () => <i>pole nadwyżki</i>, JpkV7mPobierz: () => <i>plik do pobrania</i>, JpkV7mWyslij: () => null, SprawdzStatus: () => null, PobierzUpo: () => null,
}));

const { default: VatPage } = await import('@/app/(dashboard)/reports/vat/page');
const { monthForMobile } = await import('@/lib/api/mobile/ksiegowosc');
const { vatForMobile } = await import('@/lib/api/mobile/ksiegowosc-vat');
const { niezaplacone } = await import('@/lib/ksiegowosc/przypomnienia');
const { czytajTenMiesiac, doZatwierdzenia, zaplacono } = await import('@/lib/ksiegowosc/ten-miesiac-dane');
const { zatwierdzMiesiac } = await import('@/lib/ksiegowosc/ten-miesiac-zapis');
const { BLAD_ODCZYTU_VAT, czytajVat } = await import('@/lib/ksiegowosc/vat-dane');
const { pobierzJpkV7m } = await import('@/lib/ksiegowosc/vat-plik');

type Baza = Parameters<typeof czytajVat>[0];
type Caller = Parameters<typeof vatForMobile>[0];
const baza = async () => (await klient()) as unknown as Baza;
const vat = async (miesiac = '2027-01', wpisana: number | null = null) => czytajVat(await baza(), T, miesiac, wpisana);

const strona = async () => {
  const html = renderToStaticMarkup(await VatPage({ searchParams: Promise.resolve({ month: '1', year: '2027', firma: T }) }));
  return new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '';
};
const caller = async () =>
  ({ headers: {}, org: { tenantId: T, role: 'owner' }, db: await klient(), user: { id: 'u-1', email: 'jan@example.test' } }) as unknown as Caller;
const adres = (trasa: string) => new Request(`https://app.example.test/api/mobile/v1/ksiegowosc/${trasa}?miesiac=2027-01`);
async function telefon() {
  const r = await vatForMobile(await caller(), adres('vat'));
  return (await r.json()) as { kwoty: unknown; komunikat: string | null; nadwyzka: { opis: string | null; pole: boolean; nadwyzka: unknown } | null; plik: { mozna: boolean } };
}
async function tenMiesiac(nadwyzkaVat: number | null = null) {
  const d = await czytajTenMiesiac(await baza(), T, '2027-01', { nadwyzkaVat });
  if (!d.ok) throw new Error(d.braki.join(' '));
  return d;
}
const plik = async (nadwyzka: number | null = null) =>
  pobierzJpkV7m(
    { client: await baza(), tenantId: T, userId: 'u-1' },
    { miesiac: '2027-01', nadwyzka, imie: 'Jan', nazwisko: 'Testowy', dataUrodzenia: '1980-01-01', email: 'jan@example.test' },
  );

const koszt = (id: string, pola: Row = {}): Row => ({
  id, tenant_id: T, source: 'ocr_photo', ksef_invoice_id: null, issue_date: '2026-12-12', document_number: id, document_type: 'invoice',
  seller_name: 'Dostawca', seller_nip: null, seller_address: null, net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 23, vat_rate: '23',
  kpir_column: 'col_13', category_label: 'Usługi obce', is_deductible: true, is_reviewed: true, ocr_extracted_data: { currency: 'PLN', seller_country: 'PL' }, ...pola,
});
/** Przykład z zadania: samochód z Niemiec z fakturą z 28.12.2026 za 30 000 EUR po 4,25 zł. */
const dodajSamochod = (issue_date = '2026-12-28') => {
  m.tables.expenses!.push(koszt('RE-2026-28', {
    issue_date, net_amount: 127_500, vat_amount: 0, gross_amount: 127_500, vat_deductible_amount: 0, vat_rate: 'np',
    ocr_extracted_data: { currency: 'EUR', gross_amount: 30_000, seller_country: 'DE', vehicle_purchase: true, fx: { currency: 'EUR', mid: 4.25 }, pojazd_z_ue: true },
  }));
  m.tables.pojazdy_z_ue = [{ id: 's1', tenant_id: T, expense_id: 'RE-2026-28', stan: 'czeka' }];
};
const dodajReklamy = () => void m.tables.expenses!.push(koszt('IE-77', {
  vat_amount: 0, vat_deductible_amount: 0, vat_rate: 'np', ocr_extracted_data: { currency: 'EUR', gross_amount: 200, seller_country: 'IE', fx: { currency: 'EUR', mid: 4.25 } },
}));
const dodajPrzychodReczny = () => void (m.tables.ledger_manual_entries = [{
  id: 'w1', tenant_id: T, rodzaj: 'raport_kasy', data_przychodu: '2026-12-15', data_wpisu: '2026-12-15', dokument: 'RK/12', kwota_gr: 50_000, stawka_pb: 850, kolumna: null, opis: null,
}]);

/** Zatwierdzone rozliczenie VAT: P_39 i P_62 w złotych oraz źródło P_39. */
const rozliczenie = (miesiac: string, p39: number, p62: number, zrodlo: string, o: string, wersja = 1): Row => ({
  id: `${miesiac}-${wersja}`, tenant_id: T, okres: `${miesiac}-01`, rodzaj: 'vat', wersja, kwota_gr: 0, termin: '2027-02-25', status: 'zatwierdzone', wejscia_hash: 'a'.repeat(64),
  zatwierdzone_o: o, zaplacone_o: null,
  migawka: { wejscia: { nadwyzkaPoprzedniaGr: p39 * 100, nadwyzkaNaNastepnyGr: p62 * 100 }, szczegoly: { zrodloNadwyzki: zrodlo } },
});
const GRUDZIEN = rozliczenie('2026-12', 1200, 1200, 'klient', '2027-01-10T10:00:00Z');
const styczen = (zrodlo: string, zl = 1200, wersja = 1) => rozliczenie('2027-01', zl, zl, zrodlo, `2027-02-0${wersja}T10:00:00Z`, wersja);

const PYTANIE = 'Do wyliczenia VAT za styczeń 2027 potrzebna jest nadwyżka z deklaracji za grudzień 2026';
const ZA_GRUDZIEN = 'Nadwyżki z zatwierdzonego rozliczenia za grudzień 2026 nie odejmujemy, bo za grudzień 2026 nie ma teraz kwoty VAT.';

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  vi.stubEnv('JPK_MF_ENV', 'test');
  Object.assign(m, { odczytane: [], zepsuty: null });
  m.tables = {
    tenants: [{ id: T, nip: '1234567890', name: 'Firma testowa', address_json: null, vat_exemption_basis: null, tax_office_code: '1433' }],
    tax_profiles: [{
      id: 'p1', tenant_id: T, valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap: 'preferencyjny', zus_od: '2026-01-01',
      chorobowe: true, nrs_zus: null, najem: false,
    }],
    expenses: [],
    pojazdy_z_ue: [],
    zakupy_z_zagranicy: [],
    tax_settlements: [GRUDZIEN],
  };
});
afterEach(() => vi.unstubAllEnvs());

/** Styczeń pyta o nadwyżkę wszędzie tak samo, z dokumentem w powodzie. */
async function pytaWszedzie(dokument: string) {
  const naStronie = await strona();
  for (const tresc of [PYTANIE, ZA_GRUDZIEN, dokument, 'pole nadwyżki']) expect(naStronie).toContain(tresc);
  expect(naStronie).not.toContain('plik do pobrania');
  expect(naStronie).not.toMatch(/1\s?200,00/);

  const wTelefonie = await telefon();
  expect(wTelefonie).toMatchObject({ kwoty: null, komunikat: null, nadwyzka: { nadwyzka: null, pole: true }, plik: { mozna: false } });
  for (const tresc of [PYTANIE, ZA_GRUDZIEN, dokument]) expect(wTelefonie.nadwyzka?.opis).toContain(tresc);

  const miesiac = await tenMiesiac();
  expect(miesiac.wynik.vat).toMatchObject({ wynik: null, nadwyzka: null, nadwyzkaNieznana: true });
  const pozycja = miesiac.pozycje.find((p) => p.rodzaj === 'vat');
  const brak = pozycja && !pozycja.ok ? pozycja.brak : '';
  for (const tresc of [PYTANIE, ZA_GRUDZIEN, dokument, 'Kwotę wpisuje się przy tej pozycji']) expect(brak).toContain(tresc);
  // Zdanie przy pozycji telefon ucina po czterech liniach, więc dokument musi być w opisie pola, który widać w całości.
  const miesiacTelefonu = (await (await monthForMobile(await caller(), adres('miesiac'))).json()) as { nadwyzkaVat: { opis: string | null; pole: boolean } | null };
  expect(miesiacTelefonu.nadwyzkaVat?.pole).toBe(true);
  for (const tresc of [PYTANIE, ZA_GRUDZIEN, dokument]) expect(miesiacTelefonu.nadwyzkaVat?.opis).toContain(tresc);

  const odmowa = await plik();
  expect(odmowa).toMatchObject({ success: false, error: expect.stringContaining(ZA_GRUDZIEN) });
  expect(odmowa).toMatchObject({ error: expect.stringContaining(dokument) });
}

describe('grudzień zatwierdzony z nadwyżką 1 200 zł, a potem bez kwoty VAT', () => {
  it('bez nowego dokumentu styczeń odejmuje 1 200 zł i ma plik', async () => {
    expect(await vat()).toMatchObject({ nadwyzka: { zl: 1200, zrodlo: 'zatwierdzone' }, wynik: { ok: true } });
    expect(await strona()).toContain('plik do pobrania');
    expect(await plik()).toMatchObject({ success: true });
  });

  it.each([
    ['samochód z Niemiec z 28.12.2026', () => dodajSamochod(), 'RE-2026-28'],
    ['zakup od firmy z zagranicy', dodajReklamy, 'IE-77'],
    ['przychód wpisany ręcznie', dodajPrzychodReczny, 'RK/12'],
  ])('%s: strona, telefon i „Ten miesiąc” pytają o nadwyżkę, pliku nie ma', async (_nazwa, dodaj, dokument) => {
    dodaj();
    await pytaWszedzie(dokument);
    // Styczeń zatwierdzony z tą samą nadwyżką niczego nie zmienia, także po ponownym zatwierdzeniu.
    m.tables.tax_settlements = [GRUDZIEN, styczen('zatwierdzone')];
    await pytaWszedzie(dokument);
    m.tables.tax_settlements = [GRUDZIEN, styczen('zatwierdzone'), styczen('ten_miesiac', 1200, 2)];
    await pytaWszedzie(dokument);
    expect(await vat()).toMatchObject({ nadwyzka: null, wynik: null, powodNadwyzki: { miesiac: '2026-12', tresc: expect.stringContaining(dokument) } });
  });

  it('nadwyżka wpisana przez klienta: w polu i w zatwierdzonym styczniu, także w kolejnej wersji', async () => {
    dodajSamochod();
    expect(await vat('2027-01', 900)).toMatchObject({ nadwyzka: { zl: 900, zrodlo: 'klient' }, wynik: { ok: true } });
    expect(await plik(900)).toMatchObject({ success: true });
    for (const wersje of [[styczen('klient', 900)], [styczen('klient', 900), styczen('ten_miesiac', 900, 2)]]) {
      m.tables.tax_settlements = [GRUDZIEN, ...wersje];
      const dane = await vat();
      expect(dane).toMatchObject({ nadwyzka: { zl: 900, zrodlo: 'ten_miesiac' }, wynik: { ok: true } });
      expect(dane).not.toHaveProperty('powodNadwyzki');
    }
    // Grudzień zatwierdzony ponownie po wpisie klienta, a potem bez kwoty: zostaje wpis klienta.
    m.tables.tax_settlements = [{ ...GRUDZIEN, zatwierdzone_o: '2027-02-20T10:00:00Z' }, styczen('klient', 900)];
    expect(await vat()).toMatchObject({ nadwyzka: { zl: 900, zrodlo: 'ten_miesiac' } });
  });

  describe('zatwierdzenie nadwyżki wpisanej przez klienta', () => {
    /** Styczeń ze sprzedażą 10 000 zł i 2 300 zł VAT: po odjęciu 1 200 zł do zapłaty jest 1 100 zł. */
    beforeEach(() => {
      m.tables.invoices = [{
        id: 'f1', tenant_id: T, direction: 'outgoing', invoice_kind: 'regular', ksef_status: 'accepted', ksef_environment: 'test', origin: 'faktway', internal_number: 'FV/1/01',
        ksef_number: '1234567890-20270115-0100A0B0C0D1-AF', currency: 'PLN', issue_date: '2027-01-15', sale_date: '2027-01-15',
        buyer_data: { name: 'Klient', nip: '5252241585' }, seller_data: {}, net_total: 10_000, vat_total: 2_300, gross_total: 12_300, fa3_data: null,
      }];
      m.tables.invoice_line_items = [{
        id: 'li1', invoice_id: 'f1', tenant_id: T, ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1, unit_price_net: 10_000, net_amount: 10_000, vat_rate: '23', vat_amount: 2_300,
      }];
    });
    const zatwierdz = async (nadwyzkaVat: number | null) => {
      const dane = await tenMiesiac(nadwyzkaVat);
      const skroty = Object.fromEntries(dane.pozycje.flatMap((p) => (p.ok ? [[p.rodzaj, p.wejsciaHash]] : [])));
      const przed = m.tables.tax_settlements!.length;
      const wynik = await zatwierdzMiesiac({ client: await baza(), tenantId: T, userId: 'u-1' }, { miesiac: '2027-01', skroty, nadwyzkaVat });
      // Czas i status nadaje baza (DEFAULT), której tu nie ma; że tak robi, sprawdza rls-ksiegowosc-rozliczenia.test.ts.
      for (const w of m.tables.tax_settlements!.slice(przed)) Object.assign(w, { zatwierdzone_o: `2027-02-0${String(w.wersja)}T10:00:00Z`, status: 'zatwierdzone', zaplacone_o: null });
      return wynik;
    };
    const vatDoZatwierdzenia = async (zl: number | null) => doZatwierdzenia(await tenMiesiac(zl)).some((p) => p.rodzaj === 'vat');
    const wersjeVat = () => m.tables.tax_settlements!.filter((w) => w.rodzaj === 'vat' && w.okres === '2027-01-01');

    it.each([1200, 900])('klient wpisuje %d zł i zatwierdza: styczeń i luty już nie pytają', async (zl) => {
      expect(await zatwierdz(null)).toMatchObject({ success: true });
      dodajSamochod();
      expect(await vat()).toMatchObject({ nadwyzka: null });
      expect(await vat('2027-02')).toMatchObject({ nadwyzka: null, powodNadwyzki: { miesiac: '2026-12' } });
      expect(await vatDoZatwierdzenia(zl)).toBe(true);
      expect(await zatwierdz(zl)).toEqual({ success: true, nowe: 1 });
      expect(await vat()).toMatchObject({ nadwyzka: { zl, zrodlo: 'ten_miesiac' }, wynik: { ok: true, doZaplatyGr: (2_300 - zl) * 100 } });
      expect(await vat('2027-02')).toMatchObject({ nadwyzka: { zl: 0, zrodlo: 'zatwierdzone' }, wynik: { ok: true } });
      // Ponowny wpis tej samej kwoty niczego nie dopisuje.
      expect([await vatDoZatwierdzenia(zl), await vatDoZatwierdzenia(null)]).toEqual([false, false]);
      expect(await zatwierdz(zl)).toEqual({ success: true, nowe: 0 });
      expect(wersjeVat()).toHaveLength(2);
      // Także po wersji, która przepisała kwotę klienta.
      m.tables.tax_settlements!.push({ ...wersjeVat()[1]!, id: 'v3', wersja: 3, migawka: { ...(wersjeVat()[1]!.migawka as Row), szczegoly: { zrodloNadwyzki: 'ten_miesiac' } } });
      expect(await vatDoZatwierdzenia(zl)).toBe(false);
    });

    it('zapłacony VAT: po zatwierdzeniu tej samej kwoty zapłata zostaje, a do dopłaty i do przypomnienia nie ma nic', async () => {
      await zatwierdz(null);
      Object.assign(wersjeVat()[0]!, { status: 'zaplacone', zaplacone_o: '2027-02-20' });
      dodajSamochod();
      expect(await zatwierdz(1200)).toEqual({ success: true, nowe: 1 });
      expect(wersjeVat().map((w) => [w.wersja, w.kwota_gr, w.status, w.zaplacone_o])).toEqual([[1, 110_000, 'zaplacone', '2027-02-20'], [2, 110_000, 'zatwierdzone', null]]);
      const dane = await tenMiesiac();
      expect(zaplacono(dane.rozliczenia, 'vat')).toBe(110_000);
      expect(niezaplacone({ grupy: ['vat'], rozliczenia: dane.rozliczenia, pozycje: dane.pozycje, profil: dane.wynik.profil })).toEqual([]);
    });

    it('zwykły miesiąc: wpisana kwota równa zatwierdzonej nie daje nic do zatwierdzenia', async () => {
      await zatwierdz(null);
      expect(await vatDoZatwierdzenia(1200)).toBe(false);
      expect(await zatwierdz(1200)).toEqual({ success: true, nowe: 0 });
      expect(wersjeVat()).toHaveLength(1);
    });
  });

  it('plik za grudzień przyjęty przez MF: nadwyżka z deklaracji, a grudnia nie czytamy', async () => {
    dodajSamochod();
    m.tables.jpk_submissions = [{
      id: 'w1', tenant_id: T, rodzaj: 'JPK_V7M', okres: '2026-12-01', cel: 1, srodowisko: 'test', skrot_pliku: 'x', deklaracja: { P_62: 1100 }, stan: 'przyjeta',
      utworzono_o: '2027-01-12T10:00:00Z', zakonczono_o: '2027-01-12T11:00:00Z',
    }];
    expect(await vat()).toMatchObject({ nadwyzka: { zl: 1100, zrodlo: 'mf' }, wynik: { ok: true } });
    expect(m.odczytane).toEqual(['2027-01']);
  });

  it('nadwyżka od klienta i grudzień bez zatwierdzenia: grudnia nie czytamy', async () => {
    dodajSamochod();
    await vat('2027-01', 0);
    m.tables.tax_settlements = [GRUDZIEN, styczen('klient', 900)];
    await vat();
    m.tables.tax_settlements = [styczen('zatwierdzone', 700)];
    expect(await vat()).toMatchObject({ nadwyzka: { zl: 700, zrodlo: 'ten_miesiac' } });
    m.tables.tax_settlements = [];
    const dane = await vat();
    expect(dane).toMatchObject({ ok: true, nadwyzka: null, wynik: null });
    expect(dane).not.toHaveProperty('powodNadwyzki');
    expect(m.odczytane).toEqual(Array(4).fill('2027-01'));
  });

  it('koszt okazał się zwykły: nadwyżka z zatwierdzenia wraca', async () => {
    dodajSamochod();
    expect(await vat()).toMatchObject({ nadwyzka: null });
    m.tables.pojazdy_z_ue![0]!.stan = 'zwykly';
    m.tables.zakupy_z_zagranicy = [{ id: 'o1', expense_id: 'RE-2026-28', tenant_id: T, odpowiedz: 'nie', dzien_uslugi: null }];
    expect(await vat()).toMatchObject({ nadwyzka: { zl: 1200, zrodlo: 'zatwierdzone' }, wynik: { ok: true } });
  });

  it('grudzień z kwotą inną niż zatwierdzona: styczeń dalej bierze zatwierdzone 1 200 zł', async () => {
    m.tables.expenses = [koszt('PL-1')];
    expect(await vat('2026-12')).toMatchObject({ wynik: { ok: true, nadwyzkaNaNastepnyGr: 122_300 } });
    expect(await vat()).toMatchObject({ nadwyzka: { zl: 1200, zrodlo: 'zatwierdzone' }, wynik: { ok: true } });
  });

  it('nieudany odczyt grudnia: błąd odczytu, bez kwoty i bez pytania', async () => {
    m.zepsuty = '2026-12';
    expect(await vat()).toEqual({ ok: false, komunikat: BLAD_ODCZYTU_VAT });
    const naStronie = await strona();
    expect(naStronie).toContain(BLAD_ODCZYTU_VAT);
    expect(naStronie).not.toContain(PYTANIE);
    expect(await telefon()).toMatchObject({ kwoty: null, komunikat: BLAD_ODCZYTU_VAT, nadwyzka: null });
    expect((await tenMiesiac()).pozycje.find((p) => p.rodzaj === 'vat')).toMatchObject({ ok: false, brak: BLAD_ODCZYTU_VAT });
    expect(await plik()).toEqual({ success: false, error: BLAD_ODCZYTU_VAT });
  });

  it('dokument z listopada: grudzień sam nie zna nadwyżki, więc styczeń też pyta i podaje ten dokument', async () => {
    m.tables.tax_settlements = [
      rozliczenie('2026-11', 0, 2000, 'klient', '2026-12-10T10:00:00Z'),
      rozliczenie('2026-12', 2000, 1200, 'zatwierdzone', '2027-01-10T10:00:00Z'),
    ];
    expect(await vat()).toMatchObject({ nadwyzka: { zl: 1200, zrodlo: 'zatwierdzone' } });
    dodajSamochod('2026-11-20');
    expect(await vat()).toMatchObject({ nadwyzka: null, wynik: null, powodNadwyzki: { miesiac: '2026-11', tresc: expect.stringContaining('RE-2026-28') } });
    expect(await strona()).toContain('Nadwyżki z zatwierdzonego rozliczenia za grudzień 2026 nie odejmujemy, bo za listopad 2026 nie ma teraz kwoty VAT.');
  });

  it('rok zatwierdzonych miesięcy z rzędu: każdy czytamy raz, a łańcuch kończy się na kwocie od klienta', async () => {
    const miesiace = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`);
    m.tables.tax_settlements = miesiace.map((mies, i) => rozliczenie(mies, 1200, 1200, i === 0 ? 'klient' : 'zatwierdzone', `${mies}-28T10:00:00Z`));
    expect(await vat()).toMatchObject({ nadwyzka: { zl: 1200, zrodlo: 'zatwierdzone' }, wynik: { ok: true } });
    expect(m.odczytane).toEqual(['2027-01', ...[...miesiace].reverse()]);
  });

  it('zatwierdzony grudzień bez P_39 w zapisie sam nie ma kwoty, więc styczeń pyta, a nie zgaduje', async () => {
    m.tables.tax_settlements = [{ ...GRUDZIEN, migawka: { wejscia: { nadwyzkaNaNastepnyGr: 120_000 } } }];
    expect(await vat()).toMatchObject({ ok: true, nadwyzka: null, wynik: null, powodNadwyzki: { miesiac: '2026-12' } });
  });
});
