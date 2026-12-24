import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { VatSummaryCardProps } from '@/components/przeplywy/finora/chart-net-worth';
import type { PageContext } from '@/lib/supabase/page-context';

import { memoryClient, type MemoryTables } from './helpers/baza-w-pamieci';

/**
 * Z-089: „Podsumowanie podatku VAT” z Przepływów pokazuje netto, VAT należny i brutto
 * tych samych faktur: z miesiącem VAT w bieżącym miesiącu (R-0019-v3), jak strona VAT.
 * Prawdziwe: karta, odczyt i `czytajVat`. Atrapa: baza w pamięci.
 */

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }), usePathname: () => '/przeplywy' }));

const { VatSummarySlotCard } = await import('@/components/przeplywy/przeplywy-grid');
const { czytajVat } = await import('@/lib/ksiegowosc/vat-dane');

const T = 'firma-a';
const LUTY = '2027-02-15T10:00:00.000Z';
let tables: MemoryTables;

function faktura(numer: string, issue: string, sale: string | null, net: number, o: Record<string, unknown> = {}): void {
  const vat = Math.round(net * 23) / 100;
  tables.invoices!.push({
    id: numer, tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', invoice_kind: 'regular', invoice_type: 'VAT',
    origin: 'faktway', internal_number: numer, currency: 'PLN', issue_date: issue, sale_date: sale, advance_invoice_ids: null, seller_data: {},
    buyer_data: { name: 'Klient', nip: '5252241585' }, net_total: net, vat_total: vat, gross_total: net + vat, fa3_data: null, ...o,
  });
  tables.invoice_line_items!.push({
    id: `p-${numer}`, invoice_id: numer, tenant_id: T, ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1,
    unit_price_net: net, net_amount: net, vat_rate: '23', vat_amount: vat,
  });
}

const klient = () => memoryClient(tables) as unknown as PageContext['supabase'];
const karta = async (nowIso: string) => (await VatSummarySlotCard({ supabase: klient(), tenantId: T, nowIso })) as ReactElement<VatSummaryCardProps>;
async function kwoty(nowIso: string) {
  const { totalNet, totalVat, totalGross } = (await karta(nowIso)).props;
  return [totalNet, totalVat, totalGross];
}
async function vatStrony(miesiac: string) {
  const d = await czytajVat(klient() as never, T, miesiac, 0);
  if (!d.ok || !d.wynik) throw new Error('strona VAT');
  return d.wynik.ok ? d.wynik.naleznyGr / 100 : null;
}

beforeEach(() => {
  tables = { tenants: [{ id: T, vat_exemption_basis: null }], invoices: [], invoice_line_items: [], expenses: [] };
});

describe('„Podsumowanie podatku VAT” w miesiącu sprzedaży', () => {
  it('usługa z 30.01.2027 z fakturą z 3.02.2027 nie wchodzi do lutego; netto i VAT dają brutto', async () => {
    faktura('FV/1/02', '2027-02-03', '2027-01-30', 10_000);
    expect(await kwoty(LUTY)).toEqual([0, 0, 0]);
    faktura('FV/2/02', '2027-02-10', '2027-02-09', 500);
    faktura('FV/3/02', '2027-02-11', null, 0.1);
    faktura('FV/4/02', '2027-02-12', null, 0.2);
    expect(await kwoty(LUTY)).toEqual([500.3, 115.07, 615.37]);
    // P_38 w deklaracji jest w pełnych złotych.
    expect(await vatStrony('2027-02')).toBe(115);
  });

  it('liczba faktur, wykres brutto i zmiana miesiąc do miesiąca zostają po dacie wystawienia', async () => {
    faktura('FV/1/01', '2027-01-10', '2027-01-10', 1_000);
    faktura('FV/1/02', '2027-02-03', '2027-01-30', 2_000);
    expect(renderToStaticMarkup(await karta(LUTY))).toContain('wykres i liczba faktur według daty wystawienia');
    const { acceptedCount, prevAcceptedCount, momGrossPct, sales } = (await karta(LUTY)).props;
    expect({ acceptedCount, prevAcceptedCount, momGrossPct }).toEqual({ acceptedCount: 1, prevAcceptedCount: 1, momGrossPct: 100 });
    expect(sales.currentSeries.slice(-2)).toEqual([1_230, 2_460]);
  });

  it.each<[string, () => void]>([
    ['faktura przed dostawą', () => faktura('FV/9/01', '2027-01-28', '2027-02-02', 1_000)],
    ['faktura przed dostawą sprzed początku odczytu', () => faktura('FV/9/01', '2026-11-28', '2027-02-02', 1_000)],
    ['metoda kasowa', () => faktura('FV/9/01', '2027-02-02', null, 1_000, { fa3_data: { annotations: { cashMethod: 1 } } })],
    ['import z niejasną datą', () => faktura('FV/9/01', '2027-01-28', null, 1_000, {
      origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { unclear: true, lines: [{ ordinal: 1, date: '2027-02-01' }] } },
    })],
  ])('%s: miesiąc z „brakiem” na stronie VAT nie ma kwot, karta mówi to zdaniem', async (_nazwa, dodaj) => {
    faktura('FV/2/02', '2027-02-10', '2027-02-10', 500);
    dodaj();
    expect(await kwoty(LUTY)).toEqual([null, null, null]);
    expect(await vatStrony('2027-02')).toBeNull();
    const markup = renderToStaticMarkup(await karta(LUTY));
    expect(markup).toContain('Nie pokazujemy VAT należnego za luty 2027, bo miesiąc VAT faktury FV/9/01 trzeba ustalić z księgową.');
    expect(markup).toContain('Brak kwoty');
    expect(markup).not.toContain('Kwoty według miesiąca VAT');
  });

  it('faktura ze stawką bez podatku (VAT 0): netto i brutto wchodzą, VAT zostaje bez zmian', async () => {
    faktura('FV/1/02', '2027-02-05', '2027-02-05', 100);
    faktura('FV/2/02', '2027-02-06', '2027-02-06', 500, { vat_total: 0, gross_total: 500 });
    expect(await kwoty(LUTY)).toEqual([600, 23, 623]);
  });

  it('faktura w EUR z kursem i korekta: trzy kwoty w złotych, netto i VAT dają brutto', async () => {
    faktura('FV/1/02', '2027-02-05', '2027-02-05', 1_000);
    faktura('KOR/1/02', '2027-02-06', '2027-02-06', -200, { invoice_kind: 'correction' });
    expect(await kwoty(LUTY)).toEqual([800, 184, 984]);
    // 100 EUR netto i 23 EUR VAT po kursie 4,2537: 425,37 i 97,84 zł.
    faktura('FV/2/02', '2027-02-07', '2027-02-07', 100, {
      currency: 'EUR', fa3_data: { exchangeRate: { rate: 4.2537 }, lines: [{ vatRate: '23', netAmount: 100, vatAmount: 23 }] },
    });
    expect(await kwoty(LUTY)).toEqual([1_225.37, 281.84, 1_507.21]);
  });

  it('firma zwolniona (art. 113): zawsze kwoty wystawionych faktur, bez zdania i bez podpisu o miesiącu VAT', async () => {
    tables.tenants = [{ id: T, vat_exemption_basis: 'art. 113 ust. 1 ustawy o VAT' }];
    const zw = { vat_total: 0, gross_total: 500 };
    faktura('FV/1/02', '2027-02-05', '2027-01-30', 500, zw);
    expect(await kwoty(LUTY)).toEqual([500, 0, 500]);
    faktura('FV/2/02', '2027-02-10', '2027-03-02', 500, zw);
    expect(await kwoty(LUTY)).toEqual([1_000, 0, 1_000]);
    const markup = renderToStaticMarkup(await karta(LUTY));
    expect(markup).not.toContain('Nie pokazujemy');
    expect(markup).not.toContain('Kwoty według miesiąca VAT');
  });

  it('zaliczka i rozliczenie: z rozliczenia wchodzi tylko reszta', async () => {
    faktura('ZAL', '2027-01-10', '2027-01-10', 100, { invoice_kind: 'advance' });
    faktura('ROZ', '2027-02-10', '2027-02-10', 300, { invoice_kind: 'final', advance_invoice_ids: ['ZAL'] });
    expect(await kwoty(LUTY)).toEqual([200, 46, 246]);
  });
});
