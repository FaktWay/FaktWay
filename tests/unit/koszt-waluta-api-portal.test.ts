import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Koszt ze zdjęcia w walucie obcej bez kursu NBP ma kwoty w walucie
 * dokumentu, dopóki klient nie potwierdzi złotych (`pln_confirmation`) albo
 * nie ma kursu (`fx`). Publiczne API (`GET /api/v1/expenses`) i portal
 * księgowej muszą mówić o walucie to samo co lista kosztów w aplikacji
 * (`ocrAmountsAwaitingPln`), niezależnie od tego, czy koszt jest w KPiR.
 *
 * Atrapa bazy oddaje tylko te pola, o które zapytanie prosi (także ścieżki
 * JSON `alias:kolumna->klucz`), więc brak pola w `select` psuje wynik.
 */

const st = vi.hoisted(() => ({ expenses: [] as Record<string, unknown>[] }));

function project(select: string, row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const part of select.split(',').map((p) => p.trim())) {
    const json = /^(\w+):(\w+)(->>?)(\w+)$/.exec(part);
    if (json) {
      const [, alias, column, , key] = json;
      out[alias!] = (row[column!] as Record<string, unknown> | null)?.[key!] ?? null;
    } else {
      const column = part.replace(/::text$/, '');
      out[column] = row[column] ?? null;
    }
  }
  return out;
}

function fakeDb() {
  return {
    from: (table: string) => {
      let select = '';
      const chain: Record<string, unknown> = {};
      for (const method of ['eq', 'in', 'gte', 'lte', 'or', 'order', 'range', 'limit', 'update', 'is']) {
        chain[method] = () => chain;
      }
      let head = false;
      chain.select = (columns: string, options?: { head?: boolean }) => {
        select = columns;
        head = options?.head === true;
        return chain;
      };
      const result = () => {
        if (table === 'accountant_access') {
          return {
            data: {
              id: 'acc-1', tenant_id: 'ten-1', accountant_name: 'Anna', accountant_email: 'anna@example.test',
              access_level: 'read_only', expires_at: '2099-01-01T00:00:00Z', revoked_at: null, use_count: 1,
            },
            error: null,
          };
        }
        if (table === 'tenants') return { data: { name: 'Moja Firma', nip: '1234567890' }, error: null };
        if (table === 'expenses') {
          return head
            ? { data: null, error: null, count: st.expenses.length }
            : { data: st.expenses.map((row) => project(select, row)), error: null, count: st.expenses.length };
        }
        return { data: [], error: null };
      };
      chain.maybeSingle = async () => result();
      chain.then = (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, fail);
      return chain;
    },
    // Fakty podatkowe (00291) mają wiersz dla każdego kosztu.
    rpc: async (funkcja: string, pola: { p_expense_ids: string[] }) => ({
      data: funkcja === 'api_expense_tax_facts' ? pola.p_expense_ids.map((id) => ({ expense_id: id, eu_vehicle: false, foreign_vat: false })) : [],
      error: null,
    }),
  };
}

vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => fakeDb() }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: vi.fn() }));
vi.mock('@/lib/auth/get-client-ip', () => ({ getClientIp: async () => '203.0.113.5' }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: async () => ({ allowed: true, remaining: 10, retryAfter: 0 }) }));

import { loadAccountantExpenses } from '@/lib/accountant/load-accountant-expenses';
import { listExpenses } from '@/lib/api/v1/expenses';

const FX = { currency: 'AED', mid: 1.09, tableNo: '194/A/NBP/2026', effectiveDate: '2026-10-02', appliedFor: '2026-10-05' };
const CONFIRMED = { confirmed_by: 'user-1', confirmed_at: '2026-10-06T10:00:00.000Z' };

const CASES: { name: string; source: string; deductible: boolean; trace: Record<string, unknown> | null; currency: string }[] = [
  { name: 'zdjęcie AED bez kursu, poza KPiR', source: 'ocr_photo', deductible: false, trace: { currency: 'AED' }, currency: 'AED' },
  { name: 'kod waluty małymi literami', source: 'ocr_photo', deductible: false, trace: { currency: ' aed ' }, currency: 'AED' },
  { name: 'zdjęcie AED w KPiR bez potwierdzenia złotych', source: 'ocr_photo', deductible: true, trace: { currency: 'AED' }, currency: 'AED' },
  { name: 'potwierdzone złote, w KPiR', source: 'ocr_photo', deductible: true, trace: { currency: 'AED', pln_confirmation: CONFIRMED }, currency: 'PLN' },
  { name: 'potwierdzone złote, poza KPiR', source: 'ocr_photo', deductible: false, trace: { currency: 'AED', pln_confirmation: CONFIRMED }, currency: 'PLN' },
  { name: 'przeliczone kursem NBP', source: 'ocr_photo', deductible: false, trace: { currency: 'AED', fx: FX }, currency: 'PLN' },
  { name: 'zdjęcie w złotych', source: 'ocr_photo', deductible: false, trace: { currency: 'PLN' }, currency: 'PLN' },
  { name: 'wpis ręczny bez śladu', source: 'manual', deductible: false, trace: null, currency: 'PLN' },
];

function row(testCase: (typeof CASES)[number]) {
  return {
    id: 'e1', document_number: 'R/1', document_type: 'receipt', issue_date: '2026-10-05', seller_name: 'Sprzedawca', seller_nip: null,
    net_amount: '100.00', vat_amount: '0.00', gross_amount: '100.00', vat_deductible_amount: '0.00', vat_rate: null,
    is_deductible: testCase.deductible, is_reviewed: false, category_label: null, kpir_column: null,
    source: testCase.source, source_file_path: null, source_file_mime: null, ksef_invoice_id: null,
    ocr_extracted_data: testCase.trace, created_at: '2026-10-05T10:00:00Z', updated_at: '2026-10-05T10:00:00Z',
  };
}

beforeEach(() => {
  st.expenses = [];
});

describe('GET /api/v1/expenses: waluta kwot kosztu spoza skrzynki KSeF', () => {
  it.each(CASES)('$name: $currency', async (testCase) => {
    st.expenses = [row(testCase)];
    const page = await listExpenses(fakeDb() as never, 'ten-1', {
      reviewStatus: null, issueDateFrom: null, issueDateTo: null, limit: 20, cursor: null,
    });
    expect(page.data[0]).toMatchObject({ currency: testCase.currency, gross_amount: '100.00' });
  });
});

describe('portal księgowej: waluta kwot kosztu ze zdjęcia', () => {
  it.each(CASES)('$name: $currency', async (testCase) => {
    st.expenses = [row(testCase)];
    const data = await loadAccountantExpenses('token-1', { month: '2026-10', page: 1 });
    if (data!.expenses.status !== 'ok') throw new Error('oczekiwana lista');
    expect(data!.expenses.rows[0]).toMatchObject({ amount_currency: testCase.currency, gross_amount: 100 });
  });
});
