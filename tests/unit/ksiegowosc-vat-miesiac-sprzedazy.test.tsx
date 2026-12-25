// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MemoryTables } from './helpers/baza-w-pamieci';

/**
 * Z-072: VAT należny w miesiącu sprzedaży (reguły R-0019-v3 i R-0101-v1), tak
 * samo na stronie VAT, w „Ten miesiąc”, w trasie telefonu i w pliku JPK_V7M
 * z modułu i z kolejki eksportu.
 *
 * Prawdziwe: `czytajVat` z odczytem eksportu, `czytajTenMiesiac` z silnikiem
 * i ewidencją, strony, odpowiedź telefonu, runner eksportu, generator pliku,
 * XSD i strażnik. Atrapy: baza w pamięci, magazyn plików, wyłącznik modułu,
 * biuro firmy, audyt i Sentry. Eksport JPK_V7M jest w Centrum eksportu
 * wstrzymany, więc test udaje jego odblokowanie (jak `exports-jpk-v7m-job`).
 */

const T = 'firma-a';
const NIP = '1234567890';

const m = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, dzis: '2027-03-10', sentry: vi.fn(), pliki: [] as string[] }));

vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry, captureMessage: m.sentry, addBreadcrumb: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return {
    createAdminClient: () => ({
      // Runner eksportu dopisuje plik do rejestru `upsert`, którego baza w pamięci nie ma.
      from: (tabela: string) => Object.assign(memoryClient(m.tables as MemoryTables).from(tabela), { upsert: async () => ({ error: null }) }),
      auth: { admin: { getUserById: async () => ({ data: { user: { email: 'jan@example.test' } }, error: null }) } },
    }),
  };
});
vi.mock('@/lib/storage/r2', async (orig) => ({
  ...(await orig<typeof import('@/lib/storage/r2')>()),
  r2ObjectExists: async () => false,
  uploadToR2IfAbsent: async (_klucz: string, plik: Buffer) => {
    m.pliki.push(plik.toString('utf8'));
    return true;
  },
}));
vi.mock('@/lib/exports/suspended-formats', async (orig) => ({
  ...(await orig<typeof import('@/lib/exports/suspended-formats')>()),
  isExportFormatSuspended: () => false,
}));
vi.mock('@/lib/supabase/page-context', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return { getPageContext: async () => ({ tenantId: 'firma-a', role: 'owner', user: { id: 'u-1', email: 'jan@example.test' }, supabase: memoryClient(m.tables as MemoryTables) }) };
});
vi.mock('@/lib/format/warsaw-date', async (orig) => ({ ...(await orig<typeof import('@/lib/format/warsaw-date')>()), todayInWarsaw: () => m.dzis }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()),
  czyKsiegowoscWlaczona: async (_c: unknown, _t: string, obszar: string) => ({ wlaczony: obszar !== 'wysylka_jpk' }),
}));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<typeof import('@/lib/biuro/widok-kwot')>()), firmaMaBiuro: async () => false }));
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: () => null }));
vi.mock('@/components/ksiegowosc/vat-akcje', () => ({
  NadwyzkaPoprzednia: () => null, JpkV7mPobierz: () => <i>plik do pobrania</i>, JpkV7mWyslij: () => null, SprawdzStatus: () => null, PobierzUpo: () => null,
}));
vi.mock('@/components/ksiegowosc/ten-miesiac-akcje', () => ({ ZatwierdzMiesiac: () => null, ZaplaconeRozliczenie: () => null, ZaplataReczna: () => null }));

const { memoryClient } = await import('./helpers/baza-w-pamieci');
const { default: VatPage } = await import('@/app/(dashboard)/reports/vat/page');
const { default: TenMiesiacPage } = await import('@/app/(dashboard)/reports/ten-miesiac/page');
const { vatForMobile } = await import('@/lib/api/mobile/ksiegowosc-vat');
const { fetchInvoicesForExport } = await import('@/lib/exports/data-fetcher');
const { JpkV7mOkresVatError } = await import('@/lib/exports/okres-vat');
const { czytajEwidencje } = await import('@/lib/ksiegowosc/ewidencja-dane');
const { czytajTenMiesiac, doZatwierdzenia } = await import('@/lib/ksiegowosc/ten-miesiac-dane');
const { czytajVat, KOMUNIKAT_SRODOWISKO_VAT } = await import('@/lib/ksiegowosc/vat-dane');
const { pobierzJpkV7m } = await import('@/lib/ksiegowosc/vat-plik');
const { runExportsGenerate } = await import('@/lib/jobs/runners/exports-generate');

type Row = Record<string, unknown>;
type Klient = Parameters<typeof czytajVat>[0];
type Caller = Parameters<typeof vatForMobile>[0];
const db = () => memoryClient(m.tables as MemoryTables) as unknown as Klient;

let n = 0;
function faktura(numer: string, issue: string, sale: string | null, o: Row = {}): void {
  n += 1;
  const id = `inv-${n}`;
  (m.tables.invoices ??= []).push({
    id, tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', invoice_kind: 'regular', origin: 'faktway',
    internal_number: numer, ksef_number: `${NIP}-20270203-0100A0B0C0D${n}-AF`, currency: 'PLN', issue_date: issue, sale_date: sale,
    buyer_data: { name: 'Klient', nip: '5252241585' }, seller_data: {}, net_total: 1000, vat_total: 230, gross_total: 1230, fa3_data: null, ...o,
  });
  (m.tables.invoice_line_items ??= []).push({
    id: `li-${n}`, invoice_id: id, tenant_id: T, ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1, unit_price_net: 1000, net_amount: 1000, vat_rate: '23', vat_amount: 230,
  });
}
/** Przykład z zadania: usługa z 30.01.2027, faktura z 3.02.2027, 1 000 zł netto i 230 zł VAT. */
const spozniona = (o: Row = {}) => faktura('FV/1/02', '2027-02-03', '2027-01-30', o);

const vat = async (miesiac: string) => {
  const d = await czytajVat(db(), T, miesiac, 0);
  if (!d.ok) throw new Error(d.komunikat);
  return d;
};
const p38 = async (miesiac: string) => {
  const { wynik } = await vat(miesiac);
  return wynik?.ok ? wynik.naleznyGr / 100 : wynik;
};
const adres = (miesiac: string) => ({ searchParams: Promise.resolve({ month: String(Number(miesiac.slice(5))), year: miesiac.slice(0, 4), nadwyzka: '0', firma: T }) });
const stronaVat = async (miesiac: string) => renderToStaticMarkup(await VatPage(adres(miesiac)));
const stronaMiesiaca = async (miesiac: string) => renderToStaticMarkup(await TenMiesiacPage(adres(miesiac) as never));
async function telefon(miesiac: string) {
  const caller = { headers: {}, org: { tenantId: T, role: 'owner' }, db: db(), user: { id: 'u-1', email: 'jan@example.test' } } as unknown as Caller;
  const r = await vatForMobile(caller, new Request(`https://app.example.test/api/mobile/v1/ksiegowosc/vat?miesiac=${miesiac}&nadwyzka=0`));
  return (await r.json()) as { kwoty: { naleznyGr: number } | null; podpis: string | null; komunikat: string | null; plik: { mozna: boolean; powod: string | null } };
}
async function miesiacDane(miesiac: string) {
  const d = await czytajTenMiesiac(db(), T, miesiac, { nadwyzkaVat: 0 });
  if (!d.ok) throw new Error(d.braki.join(' '));
  return d;
}
async function pozycjaVat(miesiac: string) {
  const p = (await miesiacDane(miesiac)).pozycje.find((x) => x.rodzaj === 'vat');
  if (!p?.ok) throw new Error(p ? p.brak : 'bez pozycji VAT');
  return p;
}
const plikModulu = (miesiac: string) =>
  pobierzJpkV7m({ client: db(), tenantId: T, userId: 'u-1' }, { miesiac, nadwyzka: 0, imie: 'Jan', nazwisko: 'Testowy', dataUrodzenia: '1980-01-01', email: 'jan@example.test' });
/** Plik z prawdziwego runnera kolejki eksportu (`exports-generate`), taki jak trafia do magazynu. */
async function plikKolejki(od: string, doDnia: string): Promise<string> {
  m.pliki = [];
  m.tables.memberships = [{ id: 'm1', user_id: 'u-1', organization_id: T, tenant_id: T, role: 'owner', status: 'active' }];
  m.tables.export_jobs = [{
    id: 'job-1', tenant_id: T, format: 'jpk_v7m', period_start: od, period_end: doDnia, include_issued: true, include_received: true, include_corrections: true, status: 'pending',
  }];
  await runExportsGenerate({ exportJobId: 'job-1' }, {
    attempt: 0,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    step: { run: async (_nazwa, krok) => krok(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
  });
  if (m.pliki.length !== 1) throw new Error(`kolejka: plików ${m.pliki.length}, ${JSON.stringify(m.tables.export_jobs[0])}`);
  return m.pliki[0]!;
}
function koszt(data: string): void {
  (m.tables.expenses ??= []).push({
    id: `k-${data}`, tenant_id: T, source: 'manual', ksef_invoice_id: null, issue_date: data, document_number: `K/${data}`, document_type: 'invoice', seller_name: 'Sklep',
    seller_nip: '5252241585', seller_address: null, net_amount: 250.22, vat_amount: 57.55, gross_amount: 307.77, vat_deductible_amount: 57.55, kpir_column: 'col_13',
    category_label: null, is_deductible: true, is_reviewed: true, ocr_extracted_data: null,
  });
}
const bezSpacji = (t: string) => t.replace(/[\s\u00a0\u202f]/g, '');
const pole = (xml: string, nazwa: string) => Number(new RegExp(`<${nazwa}>([^<]*)</${nazwa}>`).exec(xml)?.[1]);

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  vi.stubEnv('JPK_MF_ENV', '');
  n = 0;
  m.sentry.mockReset();
  m.tables = {
    tenants: [{ id: T, nip: NIP, name: 'Firma testowa', address_json: null, vat_exemption_basis: null, tax_office_code: '1433' }],
    tax_profiles: [{
      id: 'p1', tenant_id: T, valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap: 'preferencyjny', zus_od: '2026-01-01',
      chorobowe: true, nrs_zus: null, najem: false,
    }],
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('VAT należny w miesiącu sprzedaży (R-0019-v3, R-0101-v1)', () => {
  it('usługa z 30.01.2027 z fakturą z 3.02.2027: P_38 = 230 za styczeń i 0 za luty, wszędzie tak samo', async () => {
    spozniona();
    // Miesiąc bez żadnego dokumentu nie daje w kolejce pliku, więc luty ma koszt.
    koszt('2027-02-12');
    expect([await p38('2027-01'), await p38('2027-02')]).toEqual([230, 0]);

    expect(await stronaVat('2027-01')).toMatch(/Podatek należny \(P_38\)[\s\S]*?230,00 zł/);
    expect(await stronaVat('2027-02')).not.toContain('230,00 zł');

    expect((await pozycjaVat('2027-01')).kwotaGr).toBe(23_000);
    expect((await pozycjaVat('2027-02')).kwotaGr).toBe(0);

    expect((await telefon('2027-01')).kwoty?.naleznyGr).toBe(23_000);
    expect((await telefon('2027-02')).kwoty?.naleznyGr).toBe(0);

    for (const [miesiac, od, doDnia, kwota] of [['2027-01', '2027-01-01', '2027-01-31', 230], ['2027-02', '2027-02-01', '2027-02-28', 0]] as const) {
      const modul = await plikModulu(miesiac);
      if (!modul.success) throw new Error(modul.error);
      for (const xml of [modul.xml, await plikKolejki(od, doDnia)]) {
        expect(pole(xml, 'P_38')).toBe(kwota);
        expect(pole(xml, 'PodatekNalezny')).toBe(kwota);
        expect(xml.includes('FV/1/02')).toBe(kwota > 0);
      }
    }
  });

  it('przełom roku: sprzedaż z 30.12.2026 z fakturą z 4.01.2027 należy do grudnia', async () => {
    faktura('FV/1/01', '2027-01-04', '2026-12-30');
    expect([await p38('2026-12'), await p38('2027-01')]).toEqual([230, 0]);
  });

  it('zaliczka, faktura rozliczająca, korekta i faktura do paragonu zostają w miesiącu wystawienia', async () => {
    for (const invoice_kind of ['advance', 'final', 'correction']) {
      m.tables.invoices = [];
      faktura('FV/2/02', '2027-02-03', '2027-01-30', { invoice_kind });
      expect([invoice_kind, (await vat('2027-01')).dane.issuedInvoices.length, (await vat('2027-02')).dane.issuedInvoices.length]).toEqual([invoice_kind, 0, 1]);
    }
    m.tables.invoices = [];
    faktura('FV/3/02', '2027-02-03', '2027-01-30', { fa3_data: { ksefMarkers: { fp: true } } });
    const numery = async (miesiac: string) => (await vat(miesiac)).dane.issuedInvoices.map((i) => i.invoiceNumber);
    const fp = (await vat('2027-02')).dane.issuedInvoices[0]?.ksefMarkers?.fp;
    expect(fp).toBe(true);
    expect([await numery('2027-01'), await numery('2027-02')]).toEqual([[], ['FV/3/02']]);
  });

  it('ewidencja przychodów bierze tę samą fakturę jak dotąd: dzień przychodu 30.01.2027', async () => {
    spozniona();
    const e = await czytajEwidencje(db(), T, 2027);
    if (!e.ok) throw new Error(e.komunikat);
    expect(e.ewidencja.wiersze.map((w) => [w.dowod, w.dataPrzychodu, w.kwotaGr])).toEqual([['FV/1/02', '2027-01-30', 100_000]]);
  });
});

describe('odmowa okresu VAT: ten sam brak w kwocie i w pliku', () => {
  const przypadki: Array<[string, 'przed_dostawa' | 'metoda_kasowa' | 'data_niejasna', string, string, string, Row]> = [
    ['wystawiona przed sprzedażą', 'przed_dostawa', '2027-01', '2027-01-28', '2027-02-05', {}],
    ['wystawiona przed sprzedażą, miesiąc sprzedaży', 'przed_dostawa', '2027-02', '2027-01-28', '2027-02-05', {}],
    ['metoda kasowa (P_16)', 'metoda_kasowa', '2027-01', '2027-01-10', '2027-01-10', { fa3_data: { annotations: { cashMethod: 1 } } }],
    ['niejasna data sprzedaży', 'data_niejasna', '2027-01', '2027-01-10', '2027-01-31', { origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { unclear: true } } }],
  ];
  it.each(przypadki)('%s', async (_n, powod, miesiac, issue, sale, o) => {
    faktura('FV/9/01', issue, sale, o);
    const d = await vat(miesiac);
    const [inv] = d.dane.issuedInvoices;
    const tresc = new JpkV7mOkresVatError(inv!, powod).message;
    expect(tresc).toContain('FV/9/01');
    expect(d.wynik).toEqual({ ok: false, brak: tresc });
    expect(await plikModulu(miesiac)).toEqual({ success: false, error: tresc });
    expect(await telefon(miesiac)).toMatchObject({ kwoty: null, komunikat: tresc });
    expect(m.sentry).not.toHaveBeenCalled();
    const [od, doDnia] = miesiac === '2027-01' ? ['2027-01-01', '2027-01-31'] : ['2027-02-01', '2027-02-28'];
    await expect(plikKolejki(od!, doDnia!)).rejects.toThrow(tresc);
  });
});

it('Z-131: dostawy z kilku dni listopada dają kwotę na stronie, w „Ten miesiąc” i w telefonie, a plik odmawia numerem faktury', async () => {
  const lines = ['2026-11-03', '2026-11-10', '2026-11-17'].map((date, i) => ({ ordinal: i + 1, date }));
  faktura('FV/5/11', '2026-11-30', null, { origin: 'ksef_import', net_total: 30_000, vat_total: 6_900, gross_total: 36_900, fa3_data: { annotations: {}, saleDates: { unclear: true, onlySeveralDays: true, lines } } });
  Object.assign(m.tables.invoice_line_items!.at(-1)!, { unit_price_net: 30_000, net_amount: 30_000, vat_amount: 6_900 });
  expect([await p38('2026-10'), await p38('2026-11'), await p38('2026-12')]).toEqual([0, 6_900, 0]);
  expect(bezSpacji(await stronaVat('2026-11'))).toContain('6900,00zł');
  expect((await pozycjaVat('2026-11')).kwotaGr).toBe(690_000);
  expect((await telefon('2026-11')).kwoty?.naleznyGr).toBe(690_000);
  // Odmowa stoi zamiast formularza, zanim klient wpisze dane osoby.
  const odmowa = 'JPK przyjmuje jedną datę sprzedaży dla dokumentu';
  expect(await stronaVat('2026-11')).toContain(odmowa);
  expect(await stronaVat('2026-11')).not.toContain('plik do pobrania');
  expect(await telefon('2026-11')).toMatchObject({ komunikat: null, plik: { mozna: false, powod: expect.stringContaining(odmowa) } });

  const modul = await plikModulu('2026-11');
  expect(modul).toEqual({ success: false, error: expect.stringMatching(/^JPK wstrzymany: faktura FV\/5\/11 .*jedną datę sprzedaży/) });
  await expect(plikKolejki('2026-11-01', '2026-11-30')).rejects.toThrow('FV/5/11');
});

describe('niejasna data sprzedaży zatrzymuje każdy miesiąc, z którego może być sprzedaż', () => {
  const zImportu = (saleDates: Row, o: Row = {}) =>
    faktura('FV/6/02', '2027-02-10', null, { origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { ...saleDates, unclear: true } }, ...o });
  const wynik = async (miesiac: string) => {
    const w = (await vat(miesiac)).wynik;
    return w?.ok ? w.naleznyGr : w?.brak.includes('FV/6/02');
  };

  it('pozycje z 30.01 i 5.02 w fakturze z 10.02: odmowa w styczniu i w lutym, grudzień i marzec bez zmian', async () => {
    zImportu({ lines: [{ ordinal: 1, date: '2027-01-30' }, { ordinal: 2, date: '2027-02-05' }] });
    expect([await wynik('2026-12'), await wynik('2027-01'), await wynik('2027-02'), await wynik('2027-03')]).toEqual([0, true, true, 0]);
  });

  it('okres od grudnia do lutego: odmowa także w środkowym miesiącu', async () => {
    zImportu({ period: { from: '2026-12-15', to: '2027-02-05' } });
    expect([await wynik('2026-11'), await wynik('2026-12'), await wynik('2027-01'), await wynik('2027-02')]).toEqual([0, true, true, true]);
  });

  it('pozycja z marca w fakturze z lutego: odmowa też w marcu; nieczytelny zapis dat nie wywraca odczytu', async () => {
    zImportu({ lines: [{ ordinal: 1, date: '2027-03-02' }, { ordinal: 2, date: 'x' }, null], period: { from: null } });
    expect([await wynik('2027-01'), await wynik('2027-02'), await wynik('2027-03')]).toEqual([0, true, true]);
  });

  it('bez środowiska KSeF: komunikat o środowisku w tych samych miesiącach', async () => {
    zImportu({ lines: [{ ordinal: 1, date: '2027-01-30' }, { ordinal: 2, date: '2027-02-05' }] }, { ksef_environment: null });
    expect(await czytajVat(db(), T, '2027-01', 0)).toEqual({ ok: false, komunikat: KOMUNIKAT_SRODOWISKO_VAT });
    expect(await wynik('2026-12')).toBe(0);
  });
});

describe('kontrola środowiska KSeF obejmuje te same faktury co odczyt', () => {
  it('przyjęta faktura bez środowiska z 3.02.2027 za sprzedaż z 30.01.2027 zatrzymuje styczeń, a lutego nie dotyczy', async () => {
    spozniona({ ksef_environment: null });
    expect(await czytajVat(db(), T, '2027-01', 0)).toEqual({ ok: false, komunikat: KOMUNIKAT_SRODOWISKO_VAT });
    expect(await plikModulu('2027-01')).toEqual({ success: false, error: KOMUNIKAT_SRODOWISKO_VAT });
    await expect(plikKolejki('2027-01-01', '2027-01-31')).rejects.toThrow('reconciliation');
    expect(await p38('2027-02')).toBe(0);
  });

  it('faktura z innego środowiska i odmowa okresu (przed sprzedażą) też zatrzymują, w obu miesiącach', async () => {
    faktura('FV/8/01', '2027-01-28', '2027-02-05', { ksef_environment: 'production' });
    for (const miesiac of ['2027-01', '2027-02']) {
      expect(await czytajVat(db(), T, miesiac, 0)).toEqual({ ok: false, komunikat: KOMUNIKAT_SRODOWISKO_VAT });
    }
    expect(await p38('2027-03')).toBe(0);
  });

  it('faktura spoza miesiąca z obu stron (sprzedaż w grudniu, wystawiona w lutym) nie zatrzymuje stycznia', async () => {
    faktura('FV/7/02', '2027-02-10', '2026-12-20', { ksef_environment: null });
    expect(await p38('2027-01')).toBe(0);
    expect(await czytajVat(db(), T, '2026-12', 0)).toEqual({ ok: false, komunikat: KOMUNIKAT_SRODOWISKO_VAT });
  });

  it('bez okresu VAT (KPiR, CSV) kontrola zostaje po dacie wystawienia', async () => {
    spozniona({ ksef_environment: null });
    const odczyt = (od: string, doDnia: string) => fetchInvoicesForExport({ tenantId: T, periodStart: od, periodEnd: doDnia, direction: 'issued' });
    await expect(odczyt('2027-02-01', '2027-02-28')).rejects.toThrow('reconciliation');
    expect((await odczyt('2027-01-01', '2027-01-31')).issuedInvoices).toEqual([]);
  });
});

describe('„Ten miesiąc” zatwierdzony przed wystawieniem faktury', () => {
  /** Skrót policzony na kodzie sprzed Z-072 (commit b609e5d4) dla tej samej faktury ze stycznia. */
  const SKROT_SPRZED_ZMIANY = 'b4c278d56ed79bc3af8d84364a6e91edac7fe7c0427fa170ea87d8df649bf91f';

  async function zatwierdzVat() {
    const p = await pozycjaVat('2027-01');
    m.tables.tax_settlements = [{
      id: 'r1', tenant_id: T, okres: '2027-01-01', rodzaj: 'vat', wersja: 1, kwota_gr: p.kwotaGr, termin: '2027-02-25', status: 'zaplacone',
      wejscia_hash: p.wejsciaHash, zatwierdzone_o: '2027-02-02T10:00:00Z', zaplacone_o: '2027-02-02', migawka: { wejscia: p.wejscia, szczegoly: p.szczegoly },
    }];
    return p;
  }

  it('faktura z lutego za styczeń: zmiana po zatwierdzeniu, nowa kwota i różnica do zapłaty', async () => {
    faktura('FV/1/01', '2027-01-15', '2027-01-15');
    expect((await zatwierdzVat()).kwotaGr).toBe(23_000);
    expect(doZatwierdzenia(await miesiacDane('2027-01')).map((p) => p.rodzaj)).not.toContain('vat');

    spozniona();
    expect(doZatwierdzenia(await miesiacDane('2027-01')).find((p) => p.rodzaj === 'vat')?.kwotaGr).toBe(46_000);
    const html = await stronaMiesiaca('2027-01');
    expect(html).toContain('Dane zmieniły się po zatwierdzeniu: nowa kwota 460,00 zł czeka na zatwierdzenie');
    expect(html).toContain('po zatwierdzeniu do dopłaty zostanie 230,00 zł');
  });

  it('miesiąc bez takiej faktury ma ten sam skrót co przed zmianą', async () => {
    faktura('FV/1/01', '2027-01-15', '2027-01-15');
    faktura('FV/2/01', '2027-01-20', null);
    expect((await pozycjaVat('2027-01')).wejsciaHash).toBe(SKROT_SPRZED_ZMIANY);
  });
});

describe('miesiąc wysłany do MF: kwoty inne niż w przyjętej deklaracji', () => {
  const ROWNA = { P_38: 230, P_39: 0, P_48: 0, P_51: 230, P_62: 0 };
  const ZDANIE = 'Kwoty VAT za styczeń 2027 zmieniły się po wysłaniu: różnią się od ostatniej deklaracji przyjętej przez MF, więc następny plik JPK_V7M za ten miesiąc będzie korektą.';
  const wysylka = (deklaracja: Row, o: Row = {}): Row => ({
    id: 'w1', tenant_id: T, rodzaj: 'JPK_V7M', okres: '2027-01-01', cel: 1, srodowisko: 'produkcja', skrot_pliku: 'x', deklaracja, stan: 'przyjeta',
    numer_referencyjny: 'b7', status_kod: 200, status_opis: null, upo_sciezka: null, blad: null, utworzono_o: '2027-02-01T10:00:00Z', wyslano_o: null,
    zakonczono_o: '2027-02-01T11:00:00Z', ...o,
  });
  const zdania = async () => [(await stronaVat('2027-01')).includes(ZDANIE), (await telefon('2027-01')).podpis?.includes(ZDANIE)];

  beforeEach(() => faktura('FV/1/01', '2027-01-15', '2027-01-15'));

  it('równe kwoty i brak wysyłki: bez zdania', async () => {
    expect(await zdania()).toEqual([false, false]);
    m.tables.jpk_submissions = [wysylka(ROWNA)];
    expect(await zdania()).toEqual([false, false]);
  });

  it('VAT z groszami: deklaracja jest w pełnych złotych, więc przy tych samych danych zdania nie ma', async () => {
    // 230,00 + 230,45 = 460,45 zł, w deklaracji 460; koszt z VAT 57,55 zł, w deklaracji 58.
    faktura('FV/3/01', '2027-01-16', '2027-01-16', { net_total: 1001.96, vat_total: 230.45, gross_total: 1232.41 });
    Object.assign(m.tables.invoice_line_items!.at(-1)!, { unit_price_net: 1001.96, net_amount: 1001.96, vat_amount: 230.45 });
    koszt('2027-01-12');
    m.tables.jpk_submissions = [wysylka({ P_38: 460, P_39: 0, P_48: 58, P_51: 402, P_62: 0 })];
    expect((await vat('2027-01')).wynik).toMatchObject({ ok: true, naleznyGr: 46_000, naliczonyGr: 5_800, doZaplatyGr: 40_200 });
    expect(await zdania()).toEqual([false, false]);
    m.tables.jpk_submissions = [wysylka({ P_38: 461, P_39: 0, P_48: 58, P_51: 403, P_62: 0 })];
    expect(await zdania()).toEqual([true, true]);
  });

  it.each(['P_38', 'P_48', 'P_51', 'P_62'])('inne %s: zdanie na stronie i w podpisie telefonu', async (poleDeklaracji) => {
    m.tables.jpk_submissions = [wysylka({ ...ROWNA, [poleDeklaracji]: 7 })];
    expect(await zdania()).toEqual([true, true]);
  });

  it('faktura z lutego za styczeń po wysłaniu stycznia: zdanie i plik z celem korekty', async () => {
    m.tables.jpk_submissions = [wysylka(ROWNA)];
    spozniona();
    expect(await zdania()).toEqual([true, true]);
    const plik = await plikModulu('2027-01');
    if (!plik.success) throw new Error(plik.error);
    expect(plik.xml).toContain('<CelZlozenia poz="P_7">2</CelZlozenia>');
  });

  it('liczy się ostatnia przyjęta; odrzucona i z innego środowiska nie', async () => {
    const stara = wysylka({ ...ROWNA, P_38: 7 }, { id: 'w0', utworzono_o: '2027-02-01T09:00:00Z', zakonczono_o: '2027-02-01T09:30:00Z' });
    m.tables.jpk_submissions = [stara, wysylka(ROWNA, { cel: 2 })];
    expect(await zdania()).toEqual([false, false]);
    m.tables.jpk_submissions = [wysylka({ ...ROWNA, P_38: 7 }, { stan: 'odrzucona' }), wysylka({ ...ROWNA, P_38: 7 }, { id: 'w2', srodowisko: 'test' })];
    expect(await zdania()).toEqual([false, false]);
  });

  it('kwot nie ma (odmowa okresu): bez zdania, zostaje sam brak', async () => {
    m.tables.jpk_submissions = [wysylka({ ...ROWNA, P_38: 7 })];
    faktura('FV/9/01', '2027-01-28', '2027-02-05');
    expect((await stronaVat('2027-01')).includes('zmieniły się po wysłaniu')).toBe(false);
    expect((await telefon('2027-01')).podpis).toBeNull();
  });
});
