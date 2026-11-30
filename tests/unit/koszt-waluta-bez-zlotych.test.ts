import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * FZ-042 (R1, obszary `koszty`, `raporty.kpir`, `jpk.vat-fa`): koszt ze zdjęcia
 * w walucie obcej bez kursu NBP i bez potwierdzenia złotych ma w wierszu kwoty
 * w walucie dokumentu. Od E17b (9.11.2026) formularz nie włącza go do KPiR bez
 * potwierdzenia, ale starsze wiersze mają `is_deductible = true`, a odczyty
 * sprawdzały walutę tylko kosztów z KSeF: 100 EUR wchodziło do KPiR, eksportów,
 * JPK_V7M i kart kosztów jako 100 zł.
 *
 * Niezmiennik (RP-WAL-01): kwota w walucie obcej nie wchodzi do żadnej sumy
 * w złotych. Odczyt okresu z takim kosztem odmawia z numerem dokumentu, datą,
 * walutą i wyjściem; po potwierdzeniu złotych albo wyłączeniu z KPiR liczy.
 *
 * Prawdziwe odczyty (KPiR, eksport, karty kosztów) na bazie w pamięci. KPiR
 * modułu: `tests/unit/ksiegowosc-kpir-dane.test.ts`.
 */

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NUMER = 'INV-2026-77';

const state = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  job: null as Record<string, unknown> | null,
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => db() }));

const { getKpirData } = await import('@/lib/reports/kpir-data');
const { fetchInvoicesForExport } = await import('@/lib/exports/data-fetcher');
const { getCosts } = await import('@/lib/dashboard/costs');
const { customerErrorDetail } = await import('@/lib/dashboard/customer-error');
const { onExportsGenerateExhausted } = await import('@/lib/jobs/runners/exports-generate');
const { exportFixFor } = await import('@/components/exports/export-fixes');

function db() {
  return memoryClient(state.tables as MemoryTables);
}

/** Wiersz sprzed E17b: kwoty w EUR, ślad bez kursu i bez potwierdzenia, a koszt w KPiR. */
function kosztEur(o: Row = {}, slad: Row = {}): Row {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    tenant_id: TENANT,
    source: 'ocr_photo',
    ksef_invoice_id: null,
    issue_date: '2026-10-12',
    document_number: NUMER,
    document_type: 'invoice',
    seller_name: 'Hotel Przykład GmbH',
    seller_nip: null,
    seller_address: null,
    net_amount: 100,
    vat_amount: 0,
    gross_amount: 100,
    vat_deductible_amount: 0,
    kpir_column: 'col_13',
    category_label: 'Usługi',
    is_reviewed: true,
    is_deductible: true,
    ocr_extracted_data: { currency: 'EUR', gross_amount: 100, ...slad },
    ...o,
  };
}

function baza(koszty: Row[]) {
  state.tables = {
    tenants: [{ id: TENANT, nip: '1234567890', name: 'Moja Firma', address_json: null, vat_exemption_basis: null }],
    expenses: koszty,
    invoices: [],
    invoice_line_items: [],
  };
}

const kpir = () => getKpirData(db() as never, TENANT, { month: '10', year: '2026' }, new Date('2026-10-20T12:00:00Z'));
const eksport = () =>
  fetchInvoicesForExport(
    { tenantId: TENANT, periodStart: '2026-10-01', periodEnd: '2026-10-31', direction: 'issued', includeCorrections: true, includeExpenses: true },
    db() as never,
  );
const karty = () => getCosts(db() as never, TENANT, { from: '2026-10-01', toExclusive: '2026-11-01' });
const blad = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as Error);

beforeEach(() => vi.stubEnv('KSEF_ENV', 'test'));
afterEach(() => vi.unstubAllEnvs());

describe('FZ-042: koszt ze zdjęcia w walucie bez potwierdzonych złotych', () => {
  it('raport KPiR wstrzymany z numerem, datą, walutą i wyjściem', async () => {
    baza([kosztEur()]);
    const { currencyBlocked } = await kpir();
    expect(currencyBlocked).toContain(`${NUMER} z 12.10.2026 (kwoty w EUR)`);
    expect(currencyBlocked).toContain('„Kwoty netto, VAT i brutto są w złotych”');
    expect(currencyBlocked).toContain('„Uwzględnij w KPiR”');
    expect(currencyBlocked).not.toContain('Hotel');
  });

  it('eksport KPiR i JPK_V7M odmawia, a klient widzi tę treść w historii eksportu z przyciskiem do kosztów', async () => {
    baza([kosztEur()]);
    const odmowa = await blad(eksport());
    expect(odmowa?.message).toContain(`${NUMER} z 12.10.2026 (kwoty w EUR)`);

    state.tables.export_jobs = [{ id: 'job-1', status: 'generating', error_message: null }];
    await onExportsGenerateExhausted(odmowa!, { exportJobId: 'job-1' });
    const zadanie = state.tables.export_jobs![0]!;
    expect(zadanie).toMatchObject({ status: 'failed', error_message: odmowa!.message });
    expect(
      exportFixFor({ status: 'failed', format: 'kpir_excel', period_start: '2026-10-01', period_end: '2026-10-31', error_message: odmowa!.message }),
    ).toEqual({ kind: 'link', label: 'Koszty', href: '/expenses?miesiac=2026-10' });
  });

  it('karty kosztów odmawiają treścią, którą klient może przeczytać', async () => {
    baza([kosztEur()]);
    const odmowa = await blad(karty());
    expect(customerErrorDetail(odmowa)).toContain(`${NUMER} z 12.10.2026`);
  });

  it('koszt bez numeru: odmowa mówi o braku numeru i podaje datę z walutą; kilka kosztów: liczba', async () => {
    baza([
      kosztEur({ document_number: null }),
      kosztEur({ id: '11111111-1111-4111-8111-111111111112', document_number: 'INV-2', issue_date: '2026-10-14' }),
    ]);
    const odmowa = (await kpir()).currencyBlocked;
    expect(odmowa).toContain('bez numeru z 12.10.2026 (kwoty w EUR)');
    expect(odmowa).toContain('Takich kosztów w tym okresie jest 2.');
  });

  it.each([
    ['potwierdzone złote', kosztEur({}, { pln_confirmation: { confirmed_by: 'u-1', confirmed_at: '2026-11-30T10:00:00Z' } })],
    ['kurs NBP przy odczycie', kosztEur({}, { fx: { mid: 4.25 } })],
    ['paragon w złotych', kosztEur({}, { currency: 'PLN' })],
    ['wpis ręczny bez śladu', kosztEur({ source: 'manual', ocr_extracted_data: null })],
    ['koszt poza KPiR', kosztEur({ is_deductible: false })],
    ['koszt z innego okresu', kosztEur({ issue_date: '2026-09-30' })],
  ])('%s: wszystkie odczyty liczą jak dotąd', async (_nazwa, wiersz) => {
    baza([wiersz]);
    expect((await kpir()).currencyBlocked).toBeNull();
    await expect(eksport()).resolves.toBeDefined();
    await expect(karty()).resolves.toBeDefined();
  });
});
