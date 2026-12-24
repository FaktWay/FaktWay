import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { SupabaseClient } from '@supabase/supabase-js';
import { expect, it, vi } from 'vitest';

/**
 * Kategoria kosztu i KPiR razem (poprawka po Z-050).
 * „Reprezentacja” nie wchodzi do KPiR, więc zła kategoria noclegu zabiera koszt z księgi.
 * Prawdziwe: klasyfikator, lista z 00034 i odczyt KPiR; atrapy: baza, model AI, faktury i wpisy.
 */
const st = vi.hoisted(() => ({ globalne: [] as unknown[], koszty: [] as unknown[] }));
function baza() {
  return {
    from: (tabela: string) => {
      const dane = () => (tabela === 'kpir_global_rules' ? st.globalne : tabela === 'expenses' ? st.koszty : tabela === 'invoices' ? [{ id: 'f1', currency: 'PLN' }] : []);
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'gt', 'gte', 'lte', 'in', 'not', 'order', 'limit', 'range', 'or', 'update']) q[m] = () => q;
      q.maybeSingle = async () => ({ data: null, error: null });
      q.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: dane(), count: dane().length, error: null }).then(ok);
      return q;
    },
  };
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => baza() }));
vi.mock('@/lib/ai/tenant-ai-budget', () => ({ checkTenantAiBudget: async () => ({ allowed: false }), recordTenantAiUsage: vi.fn() }));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ewidencja-dane')>()),
  czytajFakturyRoku: async () => ({ ok: true, faktury: [], kursy: new Map() }),
}));
vi.mock('@/lib/ksiegowosc/wpisy-reczne', async (orig) => ({ ...(await orig<typeof import('@/lib/ksiegowosc/wpisy-reczne')>()), czytajWpisyKpir: async () => [] }));
vi.mock('@/lib/ksef/claim-environment', () => ({ requireConfiguredKsefEnvironment: () => 'test' }));
vi.mock('@/lib/expenses/ksef-environment', () => ({ filterExpensesForKsefEnvironment: async (_c: unknown, _t: string, _e: string, w: unknown[]) => w }));
vi.mock('@/lib/exports/data-fetcher', async (orig) => ({ ...(await orig<typeof import('@/lib/exports/data-fetcher')>()), attachKsefNumbers: async () => undefined }));

const { categorizeExpense } = await import('@/lib/categorization');
const { czytajKpir } = await import('@/lib/ksiegowosc/kpir-dane');

const SQL = readFileSync(join(process.cwd(), 'supabase/migrations/00034_expenses_kpir_ocr.sql'), 'utf8');
st.globalne = [...SQL.slice(SQL.indexOf('(keyword, kpir_column, category_label) VALUES')).matchAll(/\('([^']+)', '(col_\d+)', '([^']+)'\)/g)]
  .map(([, keyword, kpir_column, category_label]) => ({ keyword, kpir_column, category_label }));

const kategoria = (seller_name: string, ...pozycje: string[]) =>
  categorizeExpense('firma', { seller_name, seller_nip: null, gross_amount: 369, line_items: pozycje.map((name) => ({ name })) } as never);

it.each([
  // VAT 69 zł bez odliczenia wchodzi do kosztu, więc 300 + 69 = 369 zł w kolumnie 13.
  [['Usługa noclegowa', 'Śniadanie'], [['Pensjonat Testowy', 36_900]]],
  // Kolacja i obiad bywają reprezentacją: rachunek czeka na decyzję klienta poza księgą, jak dotąd.
  [['Usługa noclegowa', 'Kolacja'], []],
  [['Nocleg', 'Obiad'], []],
  [['Usługa noclegowa', 'Śniadanie', 'Kolacja'], []],
])('rachunek z pozycjami %j w KPiR: %j', async (pozycje, oczekiwane) => {
  const k = await kategoria('Pensjonat Testowy', ...pozycje);
  st.koszty = [{
    id: 'k1', source: 'ksef_inbox', ksef_invoice_id: 'f1', issue_date: '2026-03-12', document_number: 'FZ/1', document_type: 'invoice', seller_name: 'Pensjonat Testowy',
    seller_nip: '5260001246', seller_address: 'Kraków', net_amount: 300, vat_amount: 69, gross_amount: 369, vat_deductible_amount: 0,
    kpir_column: k.kpir_column, category_label: k.category_label, is_deductible: true, is_reviewed: false, ocr_extracted_data: null,
  }];
  const profil = { id: 'p1', validFrom: '2026-01-01', forma: 'skala', stawkaDomyslna: null, zusEtap: 'pelny', zusOd: null, chorobowe: false, nrsZus: null, najem: false };
  const wynik = await czytajKpir(baza() as unknown as SupabaseClient, 'firma', 2026, { wersje: [profil] } as never);
  if (!wynik.ok) throw new Error(wynik.komunikat);
  expect(wynik.kpir.wiersze.map((w) => [w.nazwaKontrahenta, w.kwoty.k13])).toEqual(oczekiwane);
});

it.each([
  ['Pensjonat Testowy', 'Usługa hotelowa 2 doby'],
  ['Willa Testowa', 'Pokój 1-osobowy'],
])('%s, %s ze śniadaniem to nie „Reprezentacja”', async (sprzedawca, pozycja) => {
  expect((await kategoria(sprzedawca, pozycja, 'Śniadanie')).category_label).not.toBe('Reprezentacja');
});

it('„Hotele i Restauracje Testowe” zostaje przy „Podróże służbowe”, jak przed zmianą', async () => {
  expect((await kategoria('Hotele i Restauracje Testowe Sp. z o.o.', 'Nocleg')).category_label).toBe('Podróże służbowe');
});

it('„Stacje Narciarskie Testowe” to nie „Paliwo”', async () => {
  expect((await kategoria('Stacje Narciarskie Testowe', 'Karnet')).category_label).not.toBe('Paliwo');
});
