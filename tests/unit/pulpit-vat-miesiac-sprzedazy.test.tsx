import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FinanceCardProps } from '@/components/dashboard/finora/chart-finance';
import type { StatisticsImpressionCardProps } from '@/components/dashboard/finora/statistics-impression-card';
import type { ParsedInvoice } from '@/lib/import/fa3-parser';
import type { PageContext } from '@/lib/supabase/page-context';

import { withJsonAliases } from '../helpers/json-alias';

import { memoryClient, type MemoryTables } from './helpers/baza-w-pamieci';

/**
 * Z-089: „VAT należny” na Pulpicie w miesiącu sprzedaży (R-0019-v3, R-0101-v1), jak na
 * stronie VAT. Prawdziwe: sloty, wspólny odczyt i `czytajVat`. Atrapa: baza w pamięci.
 */

// O biuro pyta prawdziwe `lib/biuro/widok-kwot.ts`; atrapą jest baza pod klientem serwisowym (Z-119).
const m = vi.hoisted(() => ({ biuro: {} as Record<string, Record<string, unknown>[]>, bladBiura: false, sentry: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry, captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient: klientBiura } = await import('./helpers/baza-w-pamieci');
  return {
    createAdminClient: () => {
      if (m.bladBiura) throw new Error('baza nie odpowiada');
      return klientBiura(m.biuro);
    },
  };
});
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ prefetch: () => {}, push: () => {}, refresh: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const sloty = await import('@/components/dashboard/finora/sloty');
const { PulpitCardError } = await import('@/components/dashboard/pulpit/card-states');
const { pulpitMonthlyFigures, pulpitVatLimit } = await import('@/lib/dashboard/sales-history');
const { getMonthlyFiguresWithVat } = await import('@/lib/dashboard/monthly-figures');
const { VAT_FA3_COLUMNS, vatMonths } = await import('@/lib/dashboard/vat-miesiecy');
const { fa3ImportContent } = await import('@/lib/import/fa3-content');
const { okresVatWiersza, wierszWOkresieVat } = await import('@/lib/exports/data-fetcher');
const { czytajVat } = await import('@/lib/ksiegowosc/vat-dane');

type Row = Record<string, unknown>;

const T = 'firma-a';
const LUTY = '2027-02-15T10:00:00.000Z';
const OKNO = [
  '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02',
];

let tables: MemoryTables;
let n = 0;

function faktura(numer: string, issue: string, sale: string | null, o: Row = {}): void {
  n += 1;
  const id = `inv-${n}`;
  const net = Number(o.net_total ?? 1000);
  const vat = Number(o.vat_total ?? 230);
  tables.invoices!.push({
    id, tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', invoice_kind: 'regular', invoice_type: 'VAT',
    origin: 'faktway', internal_number: numer, ksef_number: null, currency: 'PLN', issue_date: issue, sale_date: sale, advance_invoice_ids: null,
    buyer_nip: '5252241585', buyer_data: { name: 'Klient', nip: '5252241585' }, seller_data: {}, is_b2c: false,
    net_total: net, vat_total: vat, gross_total: net + vat, fa3_data: null, ...o,
  });
  tables.invoice_line_items!.push({
    id: `li-${n}`, invoice_id: id, tenant_id: T, ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1,
    unit_price_net: net, net_amount: net, vat_rate: '23', vat_amount: vat,
  });
}

const klient = () => memoryClient(tables) as unknown as PageContext['supabase'];
const props = () => ({ supabase: klient(), tenantId: T, nowIso: LUTY, tryb: 'prawdziwe' as const, kosztyKsefOd: null });

/** Karta ze slotu: dziecko granicy błędu. */
async function karta<P>(slot: Promise<unknown>): Promise<ReactElement<P>> {
  const granica = (await slot) as ReactElement<{ children: ReactElement<P> }>;
  return granica.props.children;
}
async function kartaVat() {
  const el = await karta<StatisticsImpressionCardProps>(sloty.VatSlot(props()));
  expect(el.type).not.toBe(PulpitCardError);
  return el;
}
async function finanse() {
  const el = await karta<FinanceCardProps>(sloty.FinanseSlot(props()));
  expect(el.type).not.toBe(PulpitCardError);
  return el;
}

/** „VAT należny” z karty: „RRRR-MM” → kwota albo `null` (miesiąc bez kwoty). */
async function vatKarty(): Promise<Record<string, number | null>> {
  const { points } = (await kartaVat()).props;
  return Object.fromEntries(OKNO.map((key, i) => [key, points[i]!.value]));
}
/** To samo ze strony VAT: P_38 albo `null`, gdy strona ma „brak”. */
async function vatStrony(): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  for (const key of OKNO) {
    const d = await czytajVat(klient() as never, T, key, 0);
    if (!d.ok || !d.wynik) throw new Error(`strona VAT ${key}`);
    out[key] = d.wynik.ok ? d.wynik.naleznyGr / 100 : null;
  }
  return out;
}
const bezKwoty = (vat: Record<string, number | null>) => OKNO.filter((key) => vat[key] === null);

beforeEach(() => {
  n = 0;
  m.biuro = {};
  m.bladBiura = false;
  m.sentry.mockClear();
  tables = { tenants: [{ id: T, vat_exemption_basis: null, business_started_on: null }], invoices: [], invoice_line_items: [], expenses: [] };
});
afterEach(() => vi.restoreAllMocks());

describe('„VAT należny” w miesiącu sprzedaży (R-0019-v3)', () => {
  beforeEach(() => faktura('FV/1/02', '2027-02-03', '2027-01-30', { net_total: 10_000, vat_total: 2_300 }));

  it('usługa z 30.01.2027 z fakturą z 3.02.2027: 2 300 zł w styczniu, 0 zł w lutym, jak na stronie VAT', async () => {
    const vat = await vatKarty();
    expect(vat['2027-01']).toBe(2_300);
    expect(vat['2027-02']).toBe(0);
    expect(vat).toEqual(await vatStrony());
  });

  it('przychód netto, liczba faktur i sprzedaż brutto zostają w lutym', async () => {
    const { months } = (await finanse()).props;
    expect(months.slice(-2).map((m) => m.revenue)).toEqual([0, 10_000]);
    const figures = await pulpitMonthlyFigures(klient(), T, LUTY);
    expect(figures).toMatchObject({ acceptedCount: 1, prevAcceptedCount: 0, hasPrevMonth: false, momGrossPct: 0, totalNet: 10_000, totalGross: 12_300 });
  });
});

it('„Finanse” mają w każdym miesiącu ten sam VAT należny co karta „VAT należny”', async () => {
  faktura('FV/1', '2026-09-02', '2026-08-31', { vat_total: 11 });
  faktura('FV/2', '2026-11-03', '2026-10-30', { vat_total: 22 });
  faktura('FV/3', '2026-12-28', '2027-01-02', { vat_total: 33 });
  faktura('FV/4', '2027-02-03', '2027-02-01', { vat_total: 44 });
  // Sprzed okna „Finansów”.
  faktura('FV/5', '2026-07-20', '2026-10-02', { vat_total: 55 });
  faktura('FV/6', '2026-10-05', '2026-10-05', { vat_total: 66 });
  const { points } = (await kartaVat()).props;
  const { months } = (await finanse()).props;
  expect(months).toHaveLength(7);
  expect(months.map((m) => m.vatDue)).toEqual(points.slice(-7).map((p) => p.value));
  expect(months.map((m) => m.vatDue)).toEqual([11, 0, null, 0, null, null, 44]);
});

describe('faktura, której miesiąca VAT program nie ustala', () => {
  const przypadki: Array<[string, () => void, string[], string]> = [
    ['przed dostawą: faktura z 28.12.2026, sprzedaż 2.01.2027', () => faktura('FV/9/12', '2026-12-28', '2027-01-02'),
      ['2026-12', '2027-01'], 'grudzień 2026 i styczeń 2027'],
    ['metoda kasowa', () => faktura('FV/9/12', '2026-12-10', '2026-12-10', { fa3_data: { annotations: { cashMethod: 1 } } }),
      ['2026-12'], 'grudzień 2026'],
    ['import z niejasną datą (pozycje z listopada i stycznia)', () => faktura('FV/9/12', '2026-12-10', null, {
      origin: 'ksef_import',
      fa3_data: { annotations: {}, saleDates: { unclear: true, lines: [{ ordinal: 1, date: '2026-11-20' }, { ordinal: 2, date: '2027-01-05' }] } },
    }), ['2026-11', '2026-12', '2027-01'], '3 miesiące (od: listopad 2026, do: styczeń 2027)'],
  ];

  it.each(przypadki)('%s: miesiące z „brakiem” na stronie VAT nie mają kwoty, karty mówią to zdaniem', async (_nazwa, dodaj, miesiace, okres) => {
    dodaj();
    faktura('FV/1/10', '2026-10-05', '2026-10-05');
    const vat = await vatKarty();
    expect(bezKwoty(vat)).toEqual(miesiace);
    expect(bezKwoty(await vatStrony())).toEqual(miesiace);
    expect(vat['2026-10']).toBe(230);

    const zdanie = `Nie pokazujemy VAT należnego za ${okres}, bo miesiąc VAT faktury FV/9/12 trzeba ustalić z księgową.`;
    expect(renderToStaticMarkup(await kartaVat())).toContain(zdanie);
    expect(renderToStaticMarkup(await finanse())).toContain(zdanie);

    // Reszta Pulpitu działa.
    expect((await finanse()).props.months.at(-3)!.revenue).toBe(1000);
    for (const slot of [sloty.KafelFakturSlot, sloty.KafelSredniejSlot, sloty.PrzychodSlot, sloty.NaleznosciSlot, sloty.RankingiSlot]) {
      expect((await karta(slot(props()))).type).not.toBe(PulpitCardError);
    }
  });

  it('bieżący miesiąc bez kwoty: „Brak kwoty” zamiast 0 zł, bez zmiany procentowej', async () => {
    faktura('FV/1/01', '2027-01-05', '2027-01-05');
    faktura('FV/9/02', '2027-02-10', '2027-02-10', { fa3_data: { annotations: { cashMethod: 1 } } });
    expect((await kartaVat()).props).toMatchObject({ value: 'Brak kwoty', side: null });
  });

  it('faktura wystawiona przed oknem ze sprzedażą w oknie zabiera kwotę temu miesiącowi, a jej kwota nigdzie nie wchodzi', async () => {
    faktura('FV/8/02', '2026-02-20', '2026-03-05');
    expect(bezKwoty(await vatKarty())).toEqual(['2026-03']);
    // „Finanse” pokazują 7 miesięcy, bez marca 2026, więc nie mają o czym mówić.
    expect((await finanse()).props.vatNote).toBeUndefined();
  });

  it('faktura wystawiona ponad 24 miesiące temu (abonament z okresem do lutego 2027) też zabiera kwotę, jak na stronie VAT', async () => {
    faktura('FV/1/02', '2027-02-10', '2027-02-10');
    faktura('FV/9/02', '2025-02-10', '2027-02-09');
    faktura('FV/8/02', '2025-01-10', '2025-01-11', {
      origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { unclear: true, lines: [{ ordinal: 1, date: '2026-04-02' }] } },
    });
    expect(bezKwoty(await vatKarty())).toEqual(['2026-04', '2027-02']);
    expect(bezKwoty(await vatStrony())).toEqual(['2026-04', '2027-02']);
  });

  it('stara faktura w EUR bez kursu nie zmienia żadnej innej karty ani limitu VAT', async () => {
    faktura('FV/1/01', '2027-01-10', '2027-01-10');
    faktura('FV/1/02', '2027-02-10', '2027-02-10');
    const reszta = [sloty.KafelFakturSlot, sloty.KafelSredniejSlot, sloty.PrzychodSlot, sloty.RankingiSlot];
    const karty = async () => {
      const wynik = [];
      for (const slot of reszta) wynik.push(renderToStaticMarkup(await karta(slot(props()))));
      return [...wynik, await pulpitVatLimit(klient(), T, LUTY), (await finanse()).props.report];
    };
    const przed = await karty();
    expect(przed.join()).toContain('Klient');
    faktura('FV/9/02', '2024-02-10', '2027-01-09', { currency: 'EUR' });
    expect(await karty()).toEqual(przed);
    // Poprzedni miesiąc bez kwoty: bez zmiany procentowej.
    expect((await kartaVat()).props).toMatchObject({ side: null, valueTitle: expect.stringContaining('230,00') });
  });

  it('faktura bez środowiska KSeF sprzed okna też zabiera kwotę miesiącowi sprzedaży; strona VAT go zatrzymuje', async () => {
    faktura('FV/1/01', '2027-01-10', '2027-01-10');
    faktura('FV/9/02', '2025-02-10', '2027-01-09', { ksef_environment: null });
    faktura('FV/8/02', '2026-02-10', '2026-04-09', { ksef_environment: null });
    expect(bezKwoty(await vatKarty())).toEqual(['2026-04', '2027-01']);
    for (const key of ['2026-04', '2027-01']) expect(await czytajVat(klient() as never, T, key, 0)).toMatchObject({ ok: false });
    expect((await czytajVat(klient() as never, T, '2027-02', 0)).ok).toBe(true);
  });

  it('gdy wspólny odczyt Pulpitu padnie, osobne odczyty dają te same miesiące bez kwoty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    faktura('FV/8/02', '2026-02-20', '2026-03-05');
    // Data sprzedaży jest sprzed okna: znajduje ją tylko warunek „niejasna data”.
    faktura('FV/7/02', '2026-02-10', '2026-02-11', {
      origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { unclear: true, lines: [{ ordinal: 1, date: '2026-04-02' }] } },
    });
    const baza = klient() as unknown as { from: (t: string) => Record<string, unknown> };
    // Wspólny odczyt idzie po kluczu (`limit`), osobne odczyty stronami (`range`).
    const psuje = { from: (t: string) => {
      const q = baza.from(t);
      if (t === 'invoices') {
        const order = q.order as (...a: unknown[]) => Record<string, unknown>;
        q.order = (...a: unknown[]) => Object.assign(order(...a), {
          limit: () => Promise.resolve({ data: null, count: null, error: { message: 'timeout' } }),
        });
      }
      return q;
    } };
    const el = await karta<StatisticsImpressionCardProps>(
      sloty.VatSlot({ ...props(), supabase: psuje as unknown as PageContext['supabase'] }));
    expect(el.props.points.map((p) => p.value).slice(0, 3)).toEqual([null, null, 0]);
    expect(console.warn).toHaveBeenCalled();
  });

  it('kilka faktur: zdanie podaje pierwszą i liczbę pozostałych', async () => {
    for (const nr of ['FV/1', 'FV/2', 'FV/3']) faktura(nr, '2027-01-10', null, { fa3_data: { annotations: { cashMethod: 1 } } });
    expect((await kartaVat()).props.note).toContain('styczeń 2027, bo miesiąc VAT faktury FV/1 i 2 innych trzeba');
  });

  it('firma zwolniona: dalej limit, „Finanse” bez zdania, a faktura bez miesiąca VAT nie przesuwa kwoty innej', async () => {
    tables.tenants = [{ id: T, vat_exemption_basis: 'art. 113 ust. 1 ustawy o VAT', business_started_on: '2020-01-01' }];
    const vat = async () => (await finanse()).props.months.map((m) => m.vatDue);
    faktura('FV/1/12', '2026-12-03', '2026-11-30');
    expect(await vat()).toEqual([0, 0, 0, 230, 0, 0, 0]);
    faktura('FV/2/01', '2027-01-28', '2027-02-02', { vat_total: 11 });
    expect(await vat()).toEqual([0, 0, 0, 230, 0, 11, 0]);
    expect((await finanse()).props.vatNote).toBeUndefined();
    expect((await kartaVat()).props.title).toBe('Limit VAT');
  });
});

describe('Z-131: faktura z KSeF z dostawami w kilku dniach', () => {
  /** `fa3_data` tak, jak zapisuje je import: treść z pliku liczy prawdziwe `fa3ImportContent`. */
  const zKsef = (issueDate: string, dni: (string | undefined)[], o: Partial<ParsedInvoice> = {}): Row => {
    const parsed = { invoiceType: 'regular', issueDate, lines: dni.map((saleDate, i) => ({ position: i + 1, ...(saleDate ? { saleDate } : {}) })), ...o } as unknown as ParsedInvoice;
    const { saleDate, saleDates } = fa3ImportContent(parsed);
    return { origin: 'ksef_import', sale_date: saleDate, net_total: 30_000, vat_total: 6_900, fa3_data: { annotations: {}, saleDates, parsed } };
  };
  const WYSTAWIONA = '2026-11-30';
  const DNI = ['2026-11-03', '2026-11-10', '2026-11-17'];
  const dodaj = (numer: string, issue: string, dni: (string | undefined)[], o?: Partial<ParsedInvoice>) => faktura(numer, issue, null, zKsef(issue, dni, o));

  it.each<[string, (string | undefined)[], Partial<ParsedInvoice>]>([
    ['dostawy 3, 10 i 17.11.2026', DNI, {}],
    ['z P_6 z tego samego miesiąca', DNI, { saleDate: '2026-11-20' }],
    ['pozycja bez daty: liczy się dzień wystawienia', [...DNI, undefined], {}],
  ])('%s, faktura z 30.11: 6 900 zł w listopadzie na Pulpicie i na stronie VAT', async (_nazwa, dni, o) => {
    dodaj('FV/1/11', WYSTAWIONA, dni, o);
    expect((tables.invoices![0]!.fa3_data as { saleDates: Row }).saleDates.unclear).toBe(true);
    const vat = await vatKarty();
    expect(vat['2026-11']).toBe(6_900);
    expect(bezKwoty(vat)).toEqual([]);
    expect(await vatStrony()).toEqual(vat);
    expect((await finanse()).props.vatNote).toBeUndefined();
  });

  it.each<[string, string, (string | undefined)[], Partial<ParsedInvoice>, string[]]>([
    ['dostawy z 28.10 i 3.11', WYSTAWIONA, ['2026-10-28', '2026-11-03'], {}, ['2026-10', '2026-11']],
    ['P_6 z października', WYSTAWIONA, DNI, { saleDate: '2026-10-31' }, ['2026-10', '2026-11']],
    ['okres zamiast daty', WYSTAWIONA, DNI, { salePeriod: { from: '2026-11-01', to: '2026-11-30' } }, ['2026-11']],
    ['nieczytelna data', WYSTAWIONA, [...DNI, undefined], { saleDateProblems: ['P_6A „31.11.2026”'] }, ['2026-11']],
    ['dostawy z listopada na fakturze z 2.12', '2026-12-02', DNI, {}, ['2026-11', '2026-12']],
  ])('%s: kwoty nie ma w tych samych miesiącach co dotąd', async (_nazwa, issue, dni, o, miesiace) => {
    dodaj('FV/2/11', issue, dni, o);
    expect(bezKwoty(await vatKarty())).toEqual(miesiace);
    expect(bezKwoty(await vatStrony())).toEqual(miesiace);
  });

  it('faktura w euro i zapis sprzed `onlySeveralDays`: kwoty dalej nie ma, na Pulpicie i na stronie VAT', async () => {
    const euro = zKsef(WYSTAWIONA, DNI, { currency: 'EUR', foreignCurrency: { code: 'EUR', lineRates: [], vatPln: {} } } as unknown as Partial<ParsedInvoice>);
    faktura('FV/4/11', WYSTAWIONA, null, {
      ...euro, currency: 'EUR', net_total: 100, vat_total: 23, gross_total: 123,
      fa3_data: { ...(euro.fa3_data as Row), exchangeRate: { rate: 4.25 }, lines: [{ vatRate: '23', netAmount: 100, vatAmount: 23 }] },
    });
    expect([bezKwoty(await vatKarty()), bezKwoty(await vatStrony())]).toEqual([['2026-11'], ['2026-11']]);
    tables.invoices = [];
    const dawny = zKsef(WYSTAWIONA, DNI);
    const { onlySeveralDays, ...saleDates } = (dawny.fa3_data as { saleDates: Row }).saleDates;
    expect(onlySeveralDays).toBe(true);
    faktura('FV/5/11', WYSTAWIONA, null, { ...dawny, fa3_data: { ...(dawny.fa3_data as Row), saleDates } });
    expect([bezKwoty(await vatKarty()), bezKwoty(await vatStrony())]).toEqual([['2026-11'], ['2026-11']]);
  });

  it('metoda kasowa i korekta z kilkoma dniami dostaw: jak dotąd', async () => {
    const zMetoda = zKsef(WYSTAWIONA, DNI);
    faktura('FV/3/11', WYSTAWIONA, null, { ...zMetoda, fa3_data: { ...(zMetoda.fa3_data as Row), annotations: { cashMethod: 1 } } });
    expect(bezKwoty(await vatStrony())).toEqual(['2026-11']);
    tables.invoices = [];
    faktura('KOR/1/11', WYSTAWIONA, null, { ...zKsef(WYSTAWIONA, DNI), invoice_kind: 'correction' });
    expect(bezKwoty(await vatStrony())).toEqual(['2026-11']);
  });
});

describe('miesiąc jak w Z-072, kwota jak dotąd', () => {
  const niejasna = { unclear: true, period: { from: '2026-12-01', to: '2027-02-10' }, lines: [{ ordinal: 1, date: '2026-11-20' }] };
  it.each<[string, Row, string[], string[]]>([
    ['zwykła', {}, ['2027-01'], []],
    ['zaliczka', { invoice_kind: 'advance' }, ['2027-02'], []],
    ['rozliczenie', { invoice_kind: 'final' }, ['2027-02'], []],
    ['korekta', { invoice_kind: 'correction' }, ['2027-02'], []],
    ['korekta z importu', { origin: 'ksef_import', invoice_type: 'KOR' }, ['2027-02'], []],
    ['przed dostawą', { sale_date: '2027-02-20', issue_date: '2027-01-30' }, [], ['2027-01', '2027-02']],
    ['metoda kasowa', { fa3_data: { annotations: { cashMethod: 1 } } }, [], ['2027-01', '2027-02']],
    ['niejasna data', { origin: 'ksef_import', fa3_data: { saleDates: niejasna } }, [], ['2026-11', '2026-12', '2027-01', '2027-02']],
  ])('%s: cały wiersz i same kolumny Pulpitu dają ten sam miesiąc', (_nazwa, pola, kwota, brak) => {
    const caly = {
      id: 'a', invoice_kind: 'regular', invoice_type: 'VAT', origin: 'faktway', issue_date: '2027-02-03', sale_date: '2027-01-30', ...pola,
      fa3_data: { type: 'VAT', annotationProblems: ['P_18'], lineAmountTotalsUnknown: true, lines: [{ vatRate: '23' }], ...(pola.fa3_data as Row | undefined) },
    };
    const nalezy = OKNO.filter((key) => wierszWOkresieVat(caly as never, `${key}-01`, `${key}-28`));
    expect('okres' in okresVatWiersza(caly as never) ? [nalezy, []] : [[], nalezy]).toEqual([kwota, brak]);
    const { fa3_data: _fa3, ...zKolumn } = withJsonAliases(VAT_FA3_COLUMNS, caly);
    const miesiace = vatMonths(OKNO, [zKolumn as never], [], () => ({ net: 1, vat: 1, gross: 1 }));
    expect(OKNO.filter((key) => miesiace.get(key)!.vat === 1)).toEqual(kwota);
    expect(OKNO.filter((key) => miesiace.get(key)!.bezMiesiaca.length > 0)).toEqual(brak);
  });

  it.each<[string, Row]>([
    ['z FaktWay', { fa3_data: { receipt: { number: '7' } } }],
    ['z importu', { fa3_data: { ksefMarkers: { fp: true } } }],
  ])('do paragonu %s: miesiąc wystawienia, a same kolumny Pulpitu wystarczą, żeby jej nie liczyć (Z-142)', (_nazwa, pola) => {
    const caly = { id: 'a', invoice_kind: 'regular', invoice_type: 'VAT', origin: 'faktway', issue_date: '2027-02-03', sale_date: '2027-01-30', ...pola };
    expect(okresVatWiersza(caly as never)).toEqual({ okres: '2027-02' });
    const luty = (sale_date: string | null) => {
      const { fa3_data: _fa3, ...zKolumn } = withJsonAliases(VAT_FA3_COLUMNS, { ...caly, sale_date });
      return vatMonths(OKNO, [zKolumn as never], [], () => ({ net: 1, vat: 1, gross: 1 })).get('2027-02');
    };
    expect(luty('2027-01-30')).toEqual({ net: 0, vat: 0, gross: 0, bezMiesiaca: [], vatPozaKwota: 1 });
    expect(luty(null)).toMatchObject({ vat: 0, bezMiesiaca: [{ paragon: 'bez numeru' }], vatPozaKwota: 1 });
  });

  it('faktura z pierwszego miesiąca wykresu za sprzedaż sprzed niego nie wchodzi do wykresu', async () => {
    faktura('FV/1/03', '2026-03-02', '2026-02-27');
    expect(Object.values(await vatKarty())).toEqual(OKNO.map(() => 0));
  });

  it.each<[string, Row, number]>([
    ['zaliczka', { invoice_kind: 'advance' }, 230],
    ['rozliczenie bez zaliczek', { invoice_kind: 'final' }, 230],
    ['korekta', { invoice_kind: 'correction', net_total: -1000, vat_total: -230, gross_total: -1230 }, -230],
    // Z-142: podatek jest już w raportach z kasy za styczeń (RP-FP-02); do Z-142 Pulpit liczył tu 230 zł.
    ['faktura do paragonu', { fa3_data: { receipt: { number: '7' }, ksefMarkers: { fp: true } } }, 0],
  ])('%s z 3.02.2027 ze sprzedażą 30.01.2027 zostaje w lutym', async (_nazwa, pola, kwota) => {
    faktura('FV/1/02', '2027-02-03', '2027-01-30', pola);
    const vat = await vatKarty();
    expect([vat['2027-01'], vat['2027-02']]).toEqual([0, kwota]);
  });

  it('dwie faktury po kursie z ułamkiem grosza: suma do grosza jak dotąd', async () => {
    for (const nr of ['FV/1', 'FV/2']) {
      faktura(nr, '2027-02-03', '2027-01-30', {
        currency: 'EUR', net_total: 10.1, vat_total: 2.32, gross_total: 12.42,
        fa3_data: { exchangeRate: { rate: 4.2537 }, lines: [{ vatRate: '23', netAmount: 10.1, vatAmount: 2.32 }] },
      });
    }
    // 2,32 × 4,2537 = 9,8686, na fakturze 9,87 zł.
    expect((await vatKarty())['2027-01']).toBe(19.74);
  });

  it('faktura sprzed okna z miesiącem VAT w oknie zabiera mu kwotę, zamiast zniknąć', () => {
    const luty = { id: 'a', invoice_kind: 'regular', issue_date: '2027-02-03', internal_number: 'FV/1' };
    expect(vatMonths(OKNO, [], [luty], () => ({ net: 1, vat: 1, gross: 1 })).get('2027-02')!.bezMiesiaca).toEqual(['FV/1']);
  });

  it('faktura w walucie z kursem: miesiąc sprzedaży, VAT w złotych po kursie z faktury', async () => {
    faktura('FV/1/02', '2027-02-03', '2027-01-30', {
      currency: 'EUR', net_total: 100, vat_total: 23, gross_total: 123,
      fa3_data: { exchangeRate: { rate: 4.25 }, lines: [{ vatRate: '23', netAmount: 100, vatAmount: 23 }] },
    });
    const vat = await vatKarty();
    expect([vat['2027-01'], vat['2027-02']]).toEqual([97.75, 0]);
    expect((await finanse()).props.months.at(-1)!.revenue).toBe(425);
  });
});

describe('Z-142: faktura do paragonu (RP-FP-02, art. 109 ust. 3d ustawy o VAT)', () => {
  const FP = { fa3_data: { receipt: { number: '7' }, ksefMarkers: { fp: true } } };
  const WYSTAWIONA = '2027-02-03';
  const lutyWszedzie = async () => ({
    karta: (await vatKarty())['2027-02'], finanse: (await finanse()).props.months.at(-1)!.vatDue, strona: (await vatStrony())['2027-02'],
  });

  it.each<[string, Row]>([
    ['z FaktWay', FP],
    ['z importu', { origin: 'ksef_import', fa3_data: { annotations: {}, ksefMarkers: { fp: true } } }],
  ])('%s, sprzedaż z 30.01.2027: 0 zł VAT w lutym na obu kartach i na stronie VAT, a przychód zostaje', async (_nazwa, pola) => {
    faktura('FV/1/02', WYSTAWIONA, '2027-01-30', pola);
    expect(await lutyWszedzie()).toEqual({ karta: 0, finanse: 0, strona: 0 });
    expect((await vatKarty())['2027-01']).toBe(0);
    expect((await finanse()).props.months.at(-1)!.revenue).toBe(1000);
    expect((await getMonthlyFiguresWithVat(klient(), T, new Date(LUTY)))).toMatchObject({ totalNet: 1000, vatMonth: { net: 0, vat: 0, gross: 0 } });
    // Zwykła faktura obok liczy się cała.
    faktura('FV/2/02', '2027-02-04', '2027-02-04', { net_total: 100, vat_total: 23 });
    expect(await lutyWszedzie()).toEqual({ karta: 23, finanse: 23, strona: 23 });
  });

  it.each<[string, string | null, Row]>([
    ['sprzedaż z 2.02.2027', '2027-02-02', FP],
    ['bez daty sprzedaży', null, FP],
    ['z importu, dzień sprzedaży niejasny', '2027-01-30', {
      origin: 'ksef_import', fa3_data: { annotations: {}, ksefMarkers: { fp: true }, saleDates: { unclear: true, lines: [{ ordinal: 1, date: '2027-01-30' }, { ordinal: 2, date: '2027-02-01' }] } },
    }],
  ])('%s: luty nie ma kwoty, a karty podają numer faktury i powód', async (_nazwa, sprzedaz, pola) => {
    faktura('FV/1/02', WYSTAWIONA, sprzedaz, pola);
    expect(await lutyWszedzie()).toEqual({ karta: null, finanse: null, strona: null });
    expect(bezKwoty(await vatKarty())).toEqual(['2027-02']);
    expect((await kartaVat()).props.value).toBe('Brak kwoty');
    const zdanie = 'Nie pokazujemy VAT należnego za luty 2027, bo sprzedaż z faktury do paragonu FV/1/02 wykazują raporty z kasy, a FaktWay nie liczy z nich VAT. Kwotę ustala księgowa.';
    expect(renderToStaticMarkup(await kartaVat())).toContain(zdanie);
    expect(renderToStaticMarkup(await finanse())).toContain(zdanie);
    expect((await getMonthlyFiguresWithVat(klient(), T, new Date(LUTY))).vatMonth).toBeNull();
  });

  it.each<[string, Row]>([
    ['korekta z importu', { origin: 'ksef_import', invoice_type: 'KOR', net_total: -1000, vat_total: -230, fa3_data: { annotations: {}, ksefMarkers: { fp: true } } }],
    ['korekta z oznaczeniem `receipt` z FaktWay', { invoice_kind: 'correction', net_total: -1000, vat_total: -230, fa3_data: { receipt: { number: '7' } } }],
    ['zaliczka', { invoice_kind: 'advance', ...FP }],
  ])('%s do paragonu obok faktury do paragonu: luty bez kwoty jak na stronie VAT, a nie sama różnica', async (_nazwa, pola) => {
    faktura('FV/1/02', WYSTAWIONA, '2027-01-30', FP);
    faktura('FV/2/02', '2027-02-10', '2027-01-30', pola);
    expect(await lutyWszedzie()).toEqual({ karta: null, finanse: null, strona: null });
    expect((await kartaVat()).props.note).toContain('faktury do paragonu FV/2/02 wykazują');
  });

  it.each(['2027-01-30', '2027-02-02'])('firma zwolniona z VAT, sprzedaż z %s: „Finanse” i „Podsumowanie podatku VAT” mają kwotę z faktury, jak dotąd', async (sprzedaz) => {
    tables.tenants = [{ id: T, vat_exemption_basis: 'art. 113 ust. 1 ustawy o VAT', business_started_on: '2020-01-01' }];
    faktura('FV/1/02', WYSTAWIONA, sprzedaz, FP);
    expect((await finanse()).props.months.map((m) => m.vatDue)).toEqual([0, 0, 0, 0, 0, 0, 230]);
    expect((await finanse()).props.vatNote).toBeUndefined();
    expect((await getMonthlyFiguresWithVat(klient(), T, new Date(LUTY))).totalVat).toBe(230);
  });

  it('obok faktury bez miesiąca VAT stoją dwa zdania, każde ze swoim numerem', async () => {
    for (const nr of ['FV/1/02', 'FV/2/02']) faktura(nr, WYSTAWIONA, null, FP);
    faktura('FV/3/02', '2027-02-10', '2027-02-10', { fa3_data: { annotations: { cashMethod: 1 } } });
    const { note } = (await kartaVat()).props;
    expect(note).toContain('bo miesiąc VAT faktury FV/3/02 trzeba ustalić z księgową.');
    expect(note).toContain('bo sprzedaż z faktury do paragonu FV/1/02 i 1 innej wykazują raporty z kasy');
  });

  it.each<[string, string | null, Row]>([
    ['zwykła faktura', '2027-01-30', {}],
    ['zaliczka', '2027-01-30', { invoice_kind: 'advance' }],
    ['rozliczenie', '2027-01-30', { invoice_kind: 'final' }],
    ['korekta zmniejszająca', '2027-01-30', { invoice_kind: 'correction', net_total: -1000, vat_total: -230 }],
    ['faktura do paragonu z wcześniejszego miesiąca', '2027-01-30', FP],
    ['faktura do paragonu z tego samego miesiąca', '2027-02-02', FP],
    ['faktura do paragonu bez dnia sprzedaży', null, FP],
  ])('%s: każdy miesiąc ma na Pulpicie ten sam VAT należny co na stronie VAT', async (_nazwa, sprzedaz, pola) => {
    faktura('FV/1/02', WYSTAWIONA, sprzedaz, pola);
    expect(await vatKarty()).toEqual(await vatStrony());
  });
});

describe('Z-119: karta „VAT należny” w firmie z biurem', () => {
  const ZDANIE = 'Kwotę VAT do zapłaty podaje biuro, bo liczy ją w swoim programie.';
  const zBiurem = (flaga = true, tenant = T) => {
    m.biuro = {
      global_feature_flags: [{ flag: 'biuroEnabled', enabled: flaga }],
      biuro_klienci: [{ tenant_id: tenant, biuro_id: 'biuro-A', created_at: '2026-09-10T08:00:00Z' }],
    };
  };
  beforeEach(() => faktura('FV/1/02', '2027-02-03', '2027-02-01'));

  it('zdanie o biurze stoi pod kartą, a kwoty, wykres i pozostałe napisy zostają', async () => {
    zBiurem(true, 'inna-firma');
    const bezBiura = (await kartaVat()).props;
    expect(renderToStaticMarkup(await kartaVat())).not.toContain('biuro');
    expect(bezBiura.valueTitle).toContain('230,00');
    zBiurem();
    const el = await kartaVat();
    expect(renderToStaticMarkup(el)).toContain(ZDANIE);
    const { dopisek, ...reszta } = el.props;
    expect(dopisek).toContain(ZDANIE);
    expect(reszta).toEqual(bezBiura);
  });

  it('obok zdania o miesiącu bez kwoty stoją oba', async () => {
    faktura('FV/9/12', '2026-12-10', '2026-12-10', { fa3_data: { annotations: { cashMethod: 1 } } });
    zBiurem();
    const html = renderToStaticMarkup(await kartaVat());
    expect(html).toContain('Nie pokazujemy VAT należnego za grudzień 2026');
    expect(html).toContain(ZDANIE);
  });

  it('wyłączona flaga i nieudany odczyt biura: karta jak bez biura, a błąd idzie do Sentry', async () => {
    zBiurem(false);
    const wzor = (await kartaVat()).props;
    expect(wzor).not.toHaveProperty('dopisek');
    expect(m.sentry).not.toHaveBeenCalled();
    zBiurem();
    m.bladBiura = true;
    expect((await kartaVat()).props).toEqual(wzor);
    expect(m.sentry).toHaveBeenCalled();
  });

  it('firma zwolniona z VAT i dane przykładowe: bez zdania i bez pytania o biuro', async () => {
    zBiurem();
    m.bladBiura = true;
    const przyklad = await karta<StatisticsImpressionCardProps>(sloty.VatSlot({ ...props(), tryb: 'przyklad' }));
    expect(przyklad.props).not.toHaveProperty('dopisek');
    tables.tenants = [{ id: T, vat_exemption_basis: 'art. 113 ust. 1 ustawy o VAT', business_started_on: '2020-01-01' }];
    const limit = (await kartaVat()).props;
    expect(limit.title).toBe('Limit VAT');
    expect(limit).not.toHaveProperty('dopisek');
    expect(m.sentry).not.toHaveBeenCalled();
  });
});
