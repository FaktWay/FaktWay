import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Plan kompletnej aplikacji, krok 6.2, część 5b: stan akceptacji kosztu
 * w portalu księgowej. Portal pokazuje tylko nazwę stanu (bez powodu „Do
 * poprawy”, który jest dla firmy), liczony przez `portal_expense_acceptance_states`
 * dla firmy z wiersza dostępu i kosztów z tej strony. Błąd odczytu stanu nie
 * wywraca listy i nie udaje decyzji: wiersz dostaje „Stan akceptacji niedostępny”.
 */

const st = vi.hoisted(() => ({
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  rpcResult: { data: [] as unknown, error: null as { message: string } | null },
  rpcThrows: false,
  expenses: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: vi.fn() }));
vi.mock('@/lib/auth/get-client-ip', () => ({ getClientIp: async () => '203.0.113.5' }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: vi.fn() }));
vi.mock('next/navigation', () => ({ notFound: vi.fn(), useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      st.rpcCalls.push({ fn, args });
      if (st.rpcThrows) throw new Error('sieć');
      return st.rpcResult;
    },
    from: (table: string) => {
      const own: unknown[][] = [];
      const chain: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'in', 'gte', 'lte', 'order', 'range', 'limit', 'update', 'is']) {
        chain[method] = (...args: unknown[]) => {
          own.push([method, ...args]);
          return chain;
        };
      }
      const result = () => {
        if (table === 'accountant_access') {
          return {
            data: {
              id: 'acc-1', tenant_id: 'ten-1', accountant_name: 'Anna', accountant_email: 'anna@example.test',
              access_level: 'read_only', expires_at: '2099-01-01T00:00:00Z', revoked_at: null, use_count: 4,
            },
            error: null,
          };
        }
        if (table === 'tenants') return { data: { name: 'Moja Firma', nip: '1234567890' }, error: null };
        if (table === 'expenses') {
          const head = own.some((c) => c[0] === 'select' && (c[2] as { head?: boolean } | undefined)?.head);
          return head ? { data: null, error: null, count: st.expenses.length } : { data: st.expenses, error: null, count: st.expenses.length };
        }
        return { data: [], error: null };
      };
      chain.maybeSingle = async () => result();
      chain.then = (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, fail);
      return chain;
    },
  }),
}));

import { AccountantExpenseList } from '@/components/accountant/expense-list';
import { loadAccountantExpenses } from '@/lib/accountant/load-accountant-expenses';

const E1 = '11111111-1111-4111-8111-111111111111';
const E2 = '22222222-2222-4222-8222-222222222222';
const cost = (id: string) => ({
  id, issue_date: '2026-10-05', seller_name: `Dostawca ${id.slice(0, 1)}`, seller_nip: null, document_type: 'invoice',
  document_number: 'FV/1', net_amount: 100, vat_amount: 23, gross_amount: 123, kpir_column: 'col_13', is_reviewed: true,
  source: 'manual', source_file_path: null, source_file_mime: null, ksef_invoice_id: null, is_deductible: true,
  ocr_extracted_data: null,
});

beforeEach(() => {
  st.rpcCalls = [];
  st.rpcResult = { data: [], error: null };
  st.rpcThrows = false;
  st.expenses = [cost(E1), cost(E2)];
});

async function rows() {
  const data = await loadAccountantExpenses('token-1', { month: '2026-10', page: 1 });
  if (!data || data.expenses.status !== 'ok') throw new Error('oczekiwana lista');
  return { data, rows: data.expenses.rows };
}

describe('portal księgowej: stan akceptacji kosztu (dane)', () => {
  it('pyta o stany tylko dla firmy z tokenu i kosztów z tej strony, a stan wiersza bierze z odpowiedzi', async () => {
    st.rpcResult = { data: [{ expense_id: E1, status: 'accepted' }, { expense_id: E2, status: 'changed_after_needs_changes' }], error: null };
    const { rows: list } = await rows();
    expect(st.rpcCalls).toEqual([{ fn: 'portal_expense_acceptance_states', args: { p_tenant_id: 'ten-1', p_expense_ids: [E1, E2] } }]);
    expect(list.map((r) => r.acceptance)).toEqual(['accepted', 'changed_after_needs_changes']);
  });

  it('koszt bez wiersza w odpowiedzi czeka na akceptację; nigdy nie jest zaakceptowany z domysłu', async () => {
    st.rpcResult = { data: [{ expense_id: E1, status: 'accepted' }], error: null };
    const { rows: list } = await rows();
    expect(list[1]!.acceptance).toBe('awaiting');
  });

  it('błąd bazy, wyjątek i zły kształt: lista dalej się ładuje, a stan to null (niedostępny)', async () => {
    for (const set of [
      () => { st.rpcResult = { data: null, error: { message: 'boom' } }; },
      () => { st.rpcThrows = true; },
      () => { st.rpcResult = { data: [{ expense_id: E1, status: 'approved' }], error: null }; },
    ]) {
      st.rpcThrows = false;
      set();
      const { rows: list } = await rows();
      expect(list.map((r) => r.acceptance)).toEqual([null, null]);
    }
  });
});

describe('portal księgowej: stan akceptacji kosztu (widok)', () => {
  const page = { page: 1, pages: 1, total: 1, pageSize: 50 };
  const base = {
    id: E1, issue_date: '2026-10-05', seller_name: 'Hurtownia', seller_nip: null, document_type: 'invoice', document_number: 'FV/1',
    ksef_number: null, net_amount: 100, vat_amount: 23, gross_amount: 123, amount_currency: 'PLN', kpir_column: 'col_13',
    is_reviewed: true, file_kind: null,
  } as const;
  const html = (acceptance: Parameters<typeof AccountantExpenseList>[0]['rows'][number]['acceptance']) =>
    renderToStaticMarkup(
      <AccountantExpenseList rows={[{ ...base, acceptance }]} page={page} canDownload={false} token="t" month="2026-10" />,
    );

  it('nagłówek kolumny i krótka nazwa stanu przy każdym z pięciu stanów', () => {
    expect(html('awaiting')).toContain('Akceptacja');
    expect(html('awaiting')).toContain('Czeka na akceptację');
    expect(html('accepted')).toContain('Zaakceptowany');
    expect(html('needs_changes')).toContain('Do poprawy');
    expect(html('changed_after_acceptance')).toContain('Zmieniony po akceptacji');
    expect(html('changed_after_needs_changes')).toContain('Zmieniony po uwagach');
  });

  it('stan nieznany to „Stan akceptacji niedostępny”, bez nazwy żadnej decyzji', () => {
    const out = html(null);
    expect(out).toContain('Stan akceptacji niedostępny');
    expect(out).not.toContain('Zaakceptowany');
  });
});
