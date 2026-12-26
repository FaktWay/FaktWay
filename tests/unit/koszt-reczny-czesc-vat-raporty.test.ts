import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { MemoryTables, Row } from './helpers/baza-w-pamieci';

/**
 * Część VAT do odliczenia przy koszcie wpisanym ręcznie (00295, po #1490): z 23,00 zł VAT człowiek odlicza 10,50 zł.
 * Reszta, 12,50 zł, to koszt w KPiR, a w JPK_V7M podatek naliczony to samo 10,50 zł.
 * Prawdziwe: `createManualExpense`, `getCosts`, eksport i generator JPK_V7M. Atrapy: baza w pamięci i funkcja zapisu.
 */
const db = vi.hoisted(() => ({ tables: {} as MemoryTables }));
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => memoryClient(db.tables) };
});
vi.mock('@/lib/supabase/server', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => memoryClient(db.tables) };
});

import { kpirCostAmount, type KpirCostInput } from '@/lib/categorization/kpir-cost';
import { getCosts } from '@/lib/dashboard/costs';
import { createManualExpense } from '@/lib/expenses/manual-expense';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { generateJpkV7m, vatPurchases } from '@/lib/exports/jpk-v7m-generator';
import { memoryClient } from './helpers/baza-w-pamieci';

const T = 'firma-a';
beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-16T10:00:00Z'));
  db.tables = { expenses: [], invoices: [], tenants: [{ id: T, vat_exemption_basis: null }] };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Zapis jak w `expense_create_manual`: wiersz z argumentów funkcji. */
const sesja = () => ({
  // `ilike` obsługuje tylko sprawdzenie powtórzonej faktury; w pustej firmie nie ma z czym porównywać.
  from: (tabela: string) => Object.assign(memoryClient(db.tables).from(tabela), { ilike() { return this; } }),
  rpc: async (_nazwa: string, a: Row) => {
    db.tables.expenses!.push({
      id: 'k-1', tenant_id: T, source: 'manual', ksef_invoice_id: null, ocr_extracted_data: null, is_reviewed: true, categorization_method: 'manual',
      ...Object.fromEntries(Object.entries(a).map(([k, v]) => [k.replace(/^p_/, ''), v])),
    });
    return { data: 'k-1', error: null };
  },
});

it.each([
  [10.5, 112.5, ['10.50']],
  [23, 100, ['23.00']],
  [0, 123, []],
])('z 23,00 zł VAT odliczone %d zł: koszt w KPiR %d zł, K_43 w JPK_V7M %j', async (odliczenie, wKpir, k43) => {
  const wynik = await createManualExpense({ supabase: sesja() as never, userId: 'u-1', tenantId: T }, {
    sellerName: 'Drukarnia Testowa', sellerNip: '5260001246', documentType: 'invoice', documentNumber: 'FV/1/2026', issueDate: '2026-11-10',
    netAmount: 100, vatAmount: 23, grossAmount: 123, vatDeductibleAmount: odliczenie, kpirColumn: 'col_13', categoryLabel: 'Usługi obce', notes: '', isDeductible: true,
  });
  expect(wynik).toMatchObject({ success: true });
  expect(kpirCostAmount(db.tables.expenses![0] as unknown as KpirCostInput)).toBe(wKpir);
  const [wpis] = await getCosts(sesja() as never, T, { from: '2026-11-01', toExclusive: '2026-12-01' });
  expect(wpis).toMatchObject({ cost: wKpir, outflow: 123, vatDeductible: odliczenie });

  const okres = { periodStart: '2026-11-01', periodEnd: '2026-11-30' };
  const dane = await fetchInvoicesForExport({ tenantId: T, ...okres, direction: 'issued', okresVat: true, includeExpenses: true });
  expect(vatPurchases(dane.expenses ?? []).map((e) => e.vatDeductibleAmount)).toEqual(odliczenie === 0 ? [] : [odliczenie]);
  const xml = generateJpkV7m({
    issuer: { nip: '1234567890', name: 'Firma testowa', email: 'biuro@example.test', taxOfficeCode: '1433' },
    ...okres, issuedInvoices: [], expenses: dane.expenses, generatedAt: new Date('2026-12-05T10:00:00Z'),
  });
  expect([...xml.matchAll(/<(?:\w+:)?K_43>([^<]+)</g)].map((m) => m[1])).toEqual(k43);
});

// Z-162: czytelnego zdjęcia nikt nie musi opisać, więc `is_reviewed` zostaje `false`. Księgi liczą je tak samo jak opisane.
it.each([false, true])('zdjęcie bez uwag, opisane: %s: ten sam koszt w KPiR i ten sam VAT w JPK_V7M', async (is_reviewed) => {
  db.tables.expenses = [{
    id: 'k-1', tenant_id: T, source: 'ocr_photo', ksef_invoice_id: null, is_reviewed, is_deductible: true, seller_name: 'Stacja Testowa', seller_nip: '5260001246', document_type: 'invoice',
    document_number: 'FV/2/2026', issue_date: '2026-11-10', net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 23, kpir_column: 'col_13', category_label: 'Paliwo',
    ocr_extracted_data: { currency: 'PLN', uwagi_odczytu: [] },
  }];
  expect(await getCosts(sesja() as never, T, { from: '2026-11-01', toExclusive: '2026-12-01' })).toMatchObject([{ cost: 100, outflow: 123, vatDeductible: 23 }]);
  const okres = { periodStart: '2026-11-01', periodEnd: '2026-11-30' };
  const dane = await fetchInvoicesForExport({ tenantId: T, ...okres, direction: 'issued', okresVat: true, includeExpenses: true });
  const xml = generateJpkV7m({
    issuer: { nip: '1234567890', name: 'Firma testowa', email: 'biuro@example.test', taxOfficeCode: '1433' },
    ...okres, issuedInvoices: [], expenses: dane.expenses, generatedAt: new Date('2026-12-05T10:00:00Z'),
  });
  expect(['K_42', 'K_43'].map((pole) => new RegExp(`<(?:\\w+:)?${pole}>([^<]+)<`).exec(xml)?.[1])).toEqual(['100.00', '23.00']);
});
