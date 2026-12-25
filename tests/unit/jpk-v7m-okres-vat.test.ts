import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import type { MemoryTables } from './helpers/baza-w-pamieci';

const db = vi.hoisted(() => ({ tables: {} as MemoryTables }));
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient: client } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => client(db.tables) };
});
vi.mock('@/lib/supabase/server', async () => {
  const { memoryClient: client } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => client(db.tables) };
});

import { fetchInvoicesForExport, importedContentFlags } from '@/lib/exports/data-fetcher';
import { JpkDocumentNotSupportedError } from '@/lib/exports/jpk-fa-generator';
import { generateJpkV7m } from '@/lib/exports/jpk-v7m-generator';
import { JpkV7mOkresVatError, okresVatSprzedazy } from '@/lib/exports/okres-vat';
import { AcceptedInvoiceEnvironmentIncompleteError } from '@/lib/ksef/accounting-provenance';

/**
 * C6 (plan zero zgubionych faktur; decyzja D71-agent, 28.11.2026): JPK_V7M
 * wybiera sprzedaż według okresu VAT (data sprzedaży), a nie daty wystawienia.
 * Czerwony przypadek z planu: sprzedaż 30.10, faktura 3.11 ma być w pliku za
 * październik. Faktura przed dostawą, metoda kasowa i niejasna data sprzedaży:
 * odmowa z numerem faktury i wyjściem. Prawdziwa ścieżka: baza w pamięci →
 * `fetchInvoicesForExport` → `generateJpkV7m`. NIP fikcyjny (AGENTS.md).
 */

const T = 'firma-a';
const NIP = '1234567890';

type Row = Record<string, unknown>;
let n = 0;
function faktura(numer: string, issue: string, sale: string | null, o: Row = {}): Row {
  n += 1;
  return {
    id: `inv-${String(n).padStart(3, '0')}`, tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test',
    invoice_kind: 'regular', origin: 'faktway', internal_number: numer, ksef_number: `${NIP}-20261103-0100A0B0C0D${n}-AF`.slice(0, 35),
    currency: 'PLN', issue_date: issue, sale_date: sale, buyer_data: { name: 'Klient', nip: '5252241585' }, seller_data: {},
    net_total: 1000, vat_total: 230, gross_total: 1230, fa3_data: null, ...o,
  };
}
function linia(invoiceId: unknown): Row {
  return { id: `li-${String(invoiceId)}`, invoice_id: invoiceId, tenant_id: T, ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1, unit_price_net: 1000, net_amount: 1000, vat_rate: '23', vat_amount: 230 };
}
function wstaw(...rows: Row[]) {
  db.tables.invoices = rows;
  db.tables.invoice_line_items = rows.map((r) => linia(r.id));
}

async function plik(od: string, doo: string): Promise<string> {
  const data = await fetchInvoicesForExport({ tenantId: T, periodStart: od, periodEnd: doo, direction: 'issued', okresVat: true });
  return generateJpkV7m({
    issuer: { nip: NIP, name: 'Firma testowa', email: 'biuro@example.test', taxOfficeCode: '1433' },
    periodStart: od, periodEnd: doo, issuedInvoices: data.issuedInvoices, generatedAt: new Date('2026-11-05T10:00:00Z'),
  });
}
const pazdziernik = () => plik('2026-10-01', '2026-10-31');
const listopad = () => plik('2026-11-01', '2026-11-30');
const odmowa = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as Error);

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  n = 0;
  db.tables = { tenants: [{ id: T, nip: NIP, name: 'Firma testowa', address_json: null }], invoices: [], invoice_line_items: [], contractors: [], products: [], expenses: [], xml_documents: [] };
});
afterEach(() => vi.unstubAllEnvs());

describe('C6: okres VAT sprzedaży w JPK_V7M', () => {
  it('sprzedaż 30.10, faktura 3.11: w pliku za październik z DataSprzedazy, nie w listopadowym', async () => {
    wstaw(faktura('FV/1/11', '2026-11-03', '2026-10-30'));
    const paz = await pazdziernik();
    expect(paz).toContain('FV/1/11');
    expect(paz).toContain('<DataWystawienia>2026-11-03</DataWystawienia>');
    expect(paz).toContain('<DataSprzedazy>2026-10-30</DataSprzedazy>');
    expect(await listopad()).not.toContain('FV/1/11');
  });

  it('bez daty sprzedaży: okres wystawienia', async () => {
    wstaw(faktura('FV/2/10', '2026-10-15', null));
    expect(await pazdziernik()).toContain('FV/2/10');
    expect(await listopad()).not.toContain('FV/2/10');
  });

  it('faktura przed dostawą (sprzedaż 5.11, faktura 28.10): odmowa z numerem i wyjściem, w obu miesiącach', async () => {
    wstaw(faktura('FV/3/10', '2026-10-28', '2026-11-05'));
    for (const p of [pazdziernik(), listopad()]) {
      const e = await odmowa(p);
      expect(e).toBeInstanceOf(JpkV7mOkresVatError);
      expect(e).toBeInstanceOf(JpkDocumentNotSupportedError);
      expect(e!.message).toContain('FV/3/10');
      expect(e!.message).toContain('przed dostawą');
      expect(e!.message).toContain('z księgową');
    }
  });

  it('metoda kasowa (P_16): odmowa z numerem faktury', async () => {
    wstaw(faktura('FV/4/10', '2026-10-10', '2026-10-10', { fa3_data: { annotations: { cashMethod: 1 } } }));
    const e = await odmowa(pazdziernik());
    expect(e).toBeInstanceOf(JpkV7mOkresVatError);
    expect(e!.message).toContain('FV/4/10');
    expect(e!.message).toContain('metodą kasową');
  });

  it('niejasna data sprzedaży z importu (OkresFa): odmowa z numerem faktury', async () => {
    wstaw(faktura('FV/5/10', '2026-10-10', '2026-10-31', { origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { unclear: true } } }));
    // Odmawia już liczenie kwot (`amountsOf`), zanim dojdzie do okresu; ważne, że z numerem faktury.
    const e = await odmowa(pazdziernik());
    expect(e).toBeInstanceOf(JpkDocumentNotSupportedError);
    expect(e!.message).toContain('FV/5/10');
  });

  // Z-131: strona VAT zna miesiąc takiej faktury, ale plik ma jedno pole na datę sprzedaży, więc dalej odmawia.
  it('dostawy 3, 10 i 17.11 na fakturze z 30.11: odmowa z numerem w listopadzie, a w październiku faktury nie ma', async () => {
    const lines = ['2026-11-03', '2026-11-10', '2026-11-17'].map((date, i) => ({ ordinal: i + 1, date }));
    wstaw(faktura('FV/7/11', '2026-11-30', null, { origin: 'ksef_import', fa3_data: { annotations: {}, saleDates: { unclear: true, allRead: true, lines } } }));
    const e = await odmowa(listopad());
    expect(e).toBeInstanceOf(JpkDocumentNotSupportedError);
    expect(e!.message).toContain('FV/7/11');
    expect(e!.message).toContain('jedną datę sprzedaży');
    expect(await pazdziernik()).not.toContain('FV/7/11');
  });

  it('inne formaty bez okresVat zostają po dacie wystawienia (KPiR, CSV, JPK_FA)', async () => {
    wstaw(faktura('FV/6/11', '2026-11-03', '2026-10-30'));
    const dane = await fetchInvoicesForExport({ tenantId: T, periodStart: '2026-11-01', periodEnd: '2026-11-30', direction: 'issued' });
    expect(dane.issuedInvoices.map((i) => i.invoiceNumber)).toEqual(['FV/6/11']);
  });
});

describe('kontrola środowiska KSeF przed odczytem (klucz serwisowy, bez RLS)', () => {
  const odczyt = (direction: 'issued' | 'received' | 'both', okresVat: boolean) =>
    fetchInvoicesForExport({ tenantId: T, periodStart: '2026-10-01', periodEnd: '2026-10-31', direction, okresVat, includeExpenses: false });
  const zakup = (o: Row) => faktura('ZAKUP/1', '2026-10-12', '2026-10-12', { direction: 'incoming', ...o });

  it.each([
    ['sprzedaż po okresie VAT', 'issued', true],
    ['sprzedaż po dacie wystawienia', 'issued', false],
    ['obie strony po okresie VAT', 'both', true],
    ['obie strony po dacie wystawienia', 'both', false],
  ] as const)('%s: faktury innej firmy bez środowiska nie zatrzymują odczytu, a własna zatrzymuje', async (_opis, direction, okresVat) => {
    const wlasna = faktura('FV/7/10', '2026-10-10', '2026-10-10');
    const obca = { tenant_id: 'firma-b', ksef_environment: null };
    wstaw(wlasna, faktura('OBCA/1', '2026-10-10', '2026-10-10', obca), zakup(obca));
    expect((await odczyt(direction, okresVat)).issuedInvoices.map((i) => i.invoiceNumber)).toEqual(['FV/7/10']);

    wlasna.ksef_environment = null;
    await expect(odczyt(direction, okresVat)).rejects.toBeInstanceOf(AcceptedInvoiceEnvironmentIncompleteError);
  });

  it.each([
    ['bez środowiska', null],
    ['z innego środowiska', 'production'],
  ])('obie strony: zakup %s zatrzymuje odczyt, a sama sprzedaż idzie dalej', async (_opis, ksef_environment) => {
    wstaw(faktura('FV/8/10', '2026-10-10', '2026-10-10'), zakup({ ksef_environment }));
    await expect(odczyt('both', true)).rejects.toBeInstanceOf(AcceptedInvoiceEnvironmentIncompleteError);
    await expect(odczyt('both', false)).rejects.toBeInstanceOf(AcceptedInvoiceEnvironmentIncompleteError);
    expect((await odczyt('issued', true)).issuedInvoices.map((i) => i.invoiceNumber)).toEqual(['FV/8/10']);
  });
});

describe('C6: okresVatSprzedazy (czysta funkcja)', () => {
  const DWA_DNI = [{ ordinal: 1, date: '2026-11-03' }, { ordinal: 2, date: '2026-11-10' }];
  const baza = { invoiceType: 'regular' as const, issueDate: '2026-11-03' };
  it('reguły', () => {
    expect(okresVatSprzedazy({ ...baza, saleDate: '2026-10-30' })).toEqual({ okres: '2026-10' });
    expect(okresVatSprzedazy({ ...baza, saleDate: '2026-11-01' })).toEqual({ okres: '2026-11' });
    expect(okresVatSprzedazy({ ...baza })).toEqual({ okres: '2026-11' });
    expect(okresVatSprzedazy({ ...baza, saleDate: '2026-12-02' })).toEqual({ odmowa: 'przed_dostawa' });
    expect(okresVatSprzedazy({ ...baza, saleDate: '2026-10-30', annotations: { cashMethod: true } })).toEqual({ odmowa: 'metoda_kasowa' });
    expect(okresVatSprzedazy({ ...baza, importedSaleDateUnclear: true })).toEqual({ odmowa: 'data_niejasna' });
  });
  it('Z-131: kilka dni dostaw w miesiącu wystawienia to pewny miesiąc, a każdy inny układ zostaje niejasny', () => {
    const niejasna = { ...baza, issueDate: '2026-11-30', importedSaleDateUnclear: true };
    const dni = ['2026-11-03', '2026-11-10'];
    expect(okresVatSprzedazy({ ...niejasna, importedSaleDays: dni })).toEqual({ okres: '2026-11' });
    expect(okresVatSprzedazy({ ...niejasna, importedSaleDays: dni, saleDate: '2026-11-20' })).toEqual({ okres: '2026-11' });
    for (const inne of [
      { importedSaleDays: [] }, { importedSaleDays: ['2026-10-28', '2026-11-03'] }, { importedSaleDays: ['2025-11-03', '2026-11-03'] },
      { importedSaleDays: dni, saleDate: '2026-10-31' }, { importedSaleDays: dni, saleDate: '2026-12-01' }, { importedSaleDays: dni, issueDate: '2026-12-02' },
    ]) expect(okresVatSprzedazy({ ...niejasna, ...inne })).toEqual({ odmowa: 'data_niejasna' });
    expect(okresVatSprzedazy({ ...niejasna, importedSaleDays: dni, annotations: { cashMethod: true } })).toEqual({ odmowa: 'metoda_kasowa' });
  });
  it.each<[string, Row, string[] | undefined]>([
    ['kilka dni', { saleDates: { unclear: true, allRead: true, lines: DWA_DNI } }, ['2026-11-03', '2026-11-10']],
    ['kilka dni, import sprzed `allRead`', { parsed: { ksefAnnotations: { p16: 2 } }, saleDates: { unclear: true, lines: DWA_DNI } }, ['2026-11-03', '2026-11-10']],
    ['stary import z treścią uzupełnioną później: nie wiadomo, czy odczytano wszystkie daty', { parsed: { lines: [] }, saleDates: { unclear: true, lines: DWA_DNI } }, undefined],
    ['nieczytelna data', { parsed: { ksefAnnotations: { p16: 2 }, saleDateProblems: ['OkresFa: P_6_Od 2026-11-30 po P_6_Do 2026-10-01'] }, saleDates: { unclear: true, lines: DWA_DNI } }, undefined],
    ['okres', { saleDates: { unclear: true, allRead: true, period: { from: '2026-11-01', to: '2026-11-30' }, lines: [{ ordinal: 1, date: '2026-11-03' }] } }, undefined],
    ['zły zapis pozycji', { saleDates: { unclear: true, allRead: true, lines: [{ ordinal: 1, date: '2026-11-03' }, { ordinal: 2, date: '3.11.2026' }] } }, undefined],
    ['pusta pozycja', { saleDates: { unclear: true, allRead: true, lines: [{ ordinal: 1, date: '2026-11-03' }, null] } }, undefined],
    ['bez dat pozycji', { saleDates: { unclear: true, allRead: true } }, undefined],
  ])('Z-131: dni pozycji z zapisu faktury: %s', (_n, fa3, dni) => {
    expect(importedContentFlags('ksef_import', { annotations: {}, ...fa3 }).importedSaleDays).toEqual(dni);
  });
  it('zaliczka, ROZ, korekta i FP: okres wystawienia', () => {
    for (const invoiceType of ['advance', 'final', 'correction'] as const) {
      expect(okresVatSprzedazy({ invoiceType, issueDate: '2026-11-03', saleDate: '2026-10-30' })).toEqual({ okres: '2026-11' });
    }
    expect(okresVatSprzedazy({ ...baza, saleDate: '2026-10-30', ksefMarkers: { fp: true } })).toEqual({ okres: '2026-11' });
  });
});
