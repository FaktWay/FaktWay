import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FinanceCardProps } from '@/components/dashboard/finora/chart-finance';
import type { StatisticsImpressionCardProps } from '@/components/dashboard/finora/statistics-impression-card';
import type { VatSummaryCardProps } from '@/components/przeplywy/finora/chart-net-worth';
import type { PageContext } from '@/lib/supabase/page-context';

import { memoryClient, type MemoryTables } from './helpers/baza-w-pamieci';

/**
 * Z-089: „VAT należny” na Pulpicie i w Przepływach w miesiącu sprzedaży
 * (reguły R-0019-v3 i R-0101-v1), tak samo jak na stronie VAT. Reszta liczb
 * zostaje po dacie wystawienia.
 *
 * Prawdziwe: sloty Pulpitu, karta Przepływów, wspólny odczyt sprzedaży
 * i strona VAT (`czytajVat` z odczytem eksportu). Atrapa: baza w pamięci.
 */

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ prefetch: () => {}, push: () => {}, refresh: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

const sloty = await import('@/components/dashboard/finora/sloty');
const { PulpitCardError } = await import('@/components/dashboard/pulpit/card-states');
const { VatSummarySlotCard } = await import('@/components/przeplywy/przeplywy-grid');
const { pulpitMonthlyFigures } = await import('@/lib/dashboard/sales-history');
const { czytajVat } = await import('@/lib/ksiegowosc/vat-dane');

type Row = Record<string, unknown>;

const T = 'firma-a';
const LUTY = '2027-02-15T10:00:00.000Z';
/** Okno karty „VAT należny” przy `LUTY`: 12 miesięcy z bieżącym. */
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
const props = (nowIso = LUTY) => ({ supabase: klient(), tenantId: T, nowIso, tryb: 'prawdziwe' as const, kosztyKsefOd: null });

/** Karta ze slotu: dziecko granicy błędu. */
async function karta<P>(slot: Promise<unknown>): Promise<ReactElement<P>> {
  const granica = (await slot) as ReactElement<{ children: ReactElement<P> }>;
  return granica.props.children;
}
async function kartaVat(nowIso = LUTY) {
  const el = await karta<StatisticsImpressionCardProps>(sloty.VatSlot(props(nowIso)));
  expect(el.type).not.toBe(PulpitCardError);
  return el;
}
async function finanse(nowIso = LUTY) {
  const el = await karta<FinanceCardProps>(sloty.FinanseSlot(props(nowIso)));
  expect(el.type).not.toBe(PulpitCardError);
  return el;
}
const podsumowanie = async (nowIso = LUTY) =>
  (await VatSummarySlotCard({ supabase: klient(), tenantId: T, nowIso })) as ReactElement<VatSummaryCardProps>;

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
    const { sales, acceptedCount } = (await podsumowanie()).props;
    expect(sales.currentSeries.slice(-2)).toEqual([0, 12_300]);
    expect(acceptedCount).toBe(1);
  });

  it('„Podsumowanie podatku VAT”: w lutym 0 zł, w styczniu 2 300 zł, a netto i VAT dają brutto', async () => {
    expect((await podsumowanie()).props).toMatchObject({ totalNet: 0, totalVat: 0, totalGross: 0 });
    // Faktura z 3.02 za styczeń, widziana w lutym, nie wchodzi; faktura z lutego za luty wchodzi cała.
    faktura('FV/2/02', '2027-02-10', '2027-02-09', { net_total: 500, vat_total: 115 });
    const { totalNet, totalVat, totalGross, vatNote } = (await podsumowanie()).props;
    expect([totalNet, totalVat, totalGross, vatNote]).toEqual([500, 115, 615, undefined]);
  });
});

it('„Finanse” mają w każdym miesiącu ten sam VAT należny co karta „VAT należny”', async () => {
  faktura('FV/1', '2026-09-02', '2026-08-31', { vat_total: 11 });
  faktura('FV/2', '2026-11-03', '2026-10-30', { vat_total: 22 });
  faktura('FV/3', '2026-12-28', '2027-01-02', { vat_total: 33 });
  faktura('FV/4', '2027-02-03', '2027-02-01', { vat_total: 44 });
  const { points } = (await kartaVat()).props;
  const { months } = (await finanse()).props;
  expect(months).toHaveLength(7);
  expect(months.map((m) => m.vatDue)).toEqual(points.slice(-7).map((p) => p.value));
  expect(months.map((m) => m.vatDue)).toEqual([11, 0, 22, 0, null, null, 44]);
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

    // Reszta Pulpitu działa: faktura jest w przychodzie i w liczbie faktur miesiąca wystawienia.
    expect((await finanse()).props.months.at(-3)!.revenue).toBe(1000);
    for (const slot of [sloty.KafelFakturSlot, sloty.KafelSredniejSlot, sloty.PrzychodSlot, sloty.NaleznosciSlot, sloty.RankingiSlot]) {
      expect((await karta(slot(props()))).type).not.toBe(PulpitCardError);
    }
  });

  it('bieżący miesiąc bez kwoty: „Brak kwoty” zamiast 0 zł, bez zmiany procentowej, także w „Podsumowaniu podatku VAT”', async () => {
    faktura('FV/1/01', '2027-01-05', '2027-01-05');
    faktura('FV/9/02', '2027-02-10', '2027-02-10', { fa3_data: { annotations: { cashMethod: 1 } } });
    expect((await kartaVat()).props).toMatchObject({ value: 'Brak kwoty', side: null });
    const el = await podsumowanie();
    expect(el.props).toMatchObject({ totalNet: null, totalVat: null, totalGross: null, acceptedCount: 1 });
    expect(renderToStaticMarkup(el)).toContain('Nie pokazujemy VAT należnego za luty 2027, bo miesiąc VAT faktury FV/9/02');
  });

  it('faktura wystawiona przed oknem ze sprzedażą w oknie zabiera kwotę temu miesiącowi, a jej kwota nigdzie nie wchodzi', async () => {
    faktura('FV/8/02', '2026-02-20', '2026-03-05');
    expect(bezKwoty(await vatKarty())).toEqual(['2026-03']);
    // „Finanse” pokazują 7 miesięcy, bez marca 2026, więc nie mają o czym mówić.
    expect((await finanse()).props.vatNote).toBeUndefined();
    // Przepływy: odczyt od 1 stycznia, a faktura jest z grudnia.
    tables.invoices = [];
    faktura('FV/9/12', '2026-12-28', '2027-02-02');
    const { totalVat, vatNote } = (await podsumowanie()).props;
    expect(totalVat).toBeNull();
    expect(vatNote).toContain('FV/9/12');
  });

  it('faktura wystawiona ponad 24 miesiące temu (abonament z okresem do lutego 2027) też zabiera kwotę, jak na stronie VAT', async () => {
    faktura('FV/1/02', '2027-02-10', '2027-02-10');
    faktura('FV/9/02', '2025-02-10', '2027-02-09');
    faktura('FV/8/02', '2025-01-10', '2025-01-11', {
      origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { unclear: true, lines: [{ ordinal: 1, date: '2026-04-02' }] } },
    });
    expect(bezKwoty(await vatKarty())).toEqual(['2026-04', '2027-02']);
    expect(bezKwoty(await vatStrony())).toEqual(['2026-04', '2027-02']);
    // Liczby po dacie wystawienia tych starych faktur nie widzą.
    expect((await finanse()).props.months.map((m) => m.revenue)).toEqual([0, 0, 0, 0, 0, 0, 1000]);
    expect((await pulpitMonthlyFigures(klient(), T, LUTY)).acceptedCount).toBe(1);
  });

  it('gdy wspólny odczyt Pulpitu padnie, osobne odczyty dają te same miesiące bez kwoty', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    faktura('FV/8/02', '2026-02-20', '2026-03-05');
    // Data sprzedaży z nagłówka jest sprzed okna, więc tę fakturę znajduje tylko warunek „niejasna data”.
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
    for (const nr of ['FV/1', 'FV/2', 'FV/3']) faktura(nr, '2027-01-10', '2027-01-10', { fa3_data: { annotations: { cashMethod: 1 } } });
    expect((await kartaVat()).props.note).toBe('Nie pokazujemy VAT należnego za styczeń 2027, bo miesiąc VAT faktury FV/1 i 2 innych trzeba ustalić z księgową.');
  });

  it('firma zwolniona z VAT: dalej limit, a „Finanse” bez zdania i bez zmian', async () => {
    tables.tenants = [{ id: T, vat_exemption_basis: 'art. 113 ust. 1 ustawy o VAT', business_started_on: '2020-01-01' }];
    faktura('FV/9/12', '2026-12-28', '2027-01-02', { vat_total: 0 });
    expect((await kartaVat()).props.title).toBe('Limit VAT');
    const { months, vatNote } = (await finanse()).props;
    expect(vatNote).toBeUndefined();
    expect(months.map((m) => m.vatDue)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it('firma dziś zwolniona, wcześniej płatnik: cudza faktura bez miesiąca VAT nie przesuwa kwoty innej', async () => {
    tables.tenants = [{ id: T, vat_exemption_basis: 'art. 113 ust. 1 ustawy o VAT', business_started_on: '2020-01-01' }];
    const vat = async () => (await finanse()).props.months.map((m) => m.vatDue);
    faktura('FV/1/12', '2026-12-03', '2026-11-30');
    expect(await vat()).toEqual([0, 0, 0, 230, 0, 0, 0]);
    faktura('FV/2/01', '2027-01-28', '2027-02-02', { vat_total: 11 });
    expect(await vat()).toEqual([0, 0, 0, 230, 0, 11, 0]);
  });
});

describe('miesiąc jak w Z-072, kwota jak dotąd', () => {
  it('faktura z pierwszego miesiąca wykresu za sprzedaż sprzed niego nie wchodzi do wykresu', async () => {
    faktura('FV/1/03', '2026-03-02', '2026-02-27');
    expect(Object.values(await vatKarty())).toEqual(OKNO.map(() => 0));
  });

  it.each<[string, Row, number]>([
    ['zaliczka', { invoice_kind: 'advance' }, 230],
    ['rozliczenie bez zaliczek', { invoice_kind: 'final' }, 230],
    ['korekta', { invoice_kind: 'correction', net_total: -1000, vat_total: -230, gross_total: -1230 }, -230],
    ['faktura do paragonu', { fa3_data: { receipt: { number: '7' }, ksefMarkers: { fp: true } } }, 230],
  ])('%s z 3.02.2027 ze sprzedażą 30.01.2027 zostaje w lutym', async (_nazwa, pola, kwota) => {
    faktura('FV/1/02', '2027-02-03', '2027-01-30', pola);
    const vat = await vatKarty();
    expect([vat['2027-01'], vat['2027-02']]).toEqual([0, kwota]);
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
