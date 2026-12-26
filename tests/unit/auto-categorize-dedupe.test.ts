import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  existing: null as Row | null,
  existingError: null as { message: string } | null,
  inserts: [] as Row[],
  insertConflict: false,
  concurrentExpense: null as Row | null,
  expenseReads: 0,
  currentInvoice: null as Row | null,
  zamknij: vi.fn(),
  zapisanePrzedZamknieciem: 0,
}));

vi.mock('@/lib/flo/functions/expense-missing-close', () => ({ closeFoundDocsAfterSave: db.zamknij }));

vi.mock('@/lib/ksef/inbox-xml', () => ({ archiveInboxInvoiceXml: async () => ({ archived: false, reason: 'not-applicable' }) }));
vi.mock('@/lib/categorization', () => ({
  categorizeExpense: async () => ({
    kpir_column: 'k13_other_expenses',
    category_label: 'Usługi',
    method: 'rule',
    confidence: 0.95,
  }),
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      let insertRow: Row | null = null;
      const filters = new Map<string, unknown>();
      Object.assign(q, {
        select: () => q,
        eq: (column: string, value: unknown) => { filters.set(column, value); return q; },
        // Autor kosztu: lista aktywnych członków (`.limit(1)` bez `maybeSingle`, #802).
        // Krok 1.3 (00175): paragony z NIP do faktury to lista kosztów, tu pusta.
        limit: () =>
          table === 'memberships'
            ? Promise.resolve({ data: [{ user_id: 'u-1' }], error: null })
            : table === 'expenses'
              ? Promise.resolve({ data: [], error: null })
              : q,
        is: () => q,
        neq: () => q,
        gte: () => q,
        lte: () => q,
        order: () => q,
        insert: (r: Row) => {
          insertRow = r;
          db.inserts.push(r);
          return q;
        },
        single: async () => {
          // Sprawdzenie faktury przed zapisem kosztu (`.single()`): brak wiersza to PGRST116.
          if (table === 'invoices' && filters.has('origin')) {
            const row = db.currentInvoice;
            return row && [...filters].every(([key, value]) => row[key] === value)
              ? { data: row, error: null }
              : { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } };
          }
          if (table === 'invoices') {
            return {
              data: {
                id: '11111111-1111-4111-8111-111111111111',
                tenant_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                direction: 'incoming',
                ksef_number: '5260001246-20260925-000000000001-00',
                internal_number: 'FV 1/2026',
                issue_date: '2026-09-25',
                seller_data: { name: 'Dostawca', nip: '5260001246' },
                seller_nip: '5260001246',
                gross_total: 123,
                net_total: 100,
                vat_total: 23,
                currency: 'PLN',
                fa3_data: {},
                invoice_line_items: [],
              },
              error: null,
            };
          }
          if (table === 'expenses' && db.insertConflict) {
            return { data: null, error: { code: '23505', message: 'unique violation' } };
          }
          return { data: insertRow ? { id: 'exp-1' } : null, error: null };
        },
        maybeSingle: async () => {
          if (table === 'tenants') return { data: { vat_exemption_basis: null }, error: null };
          if (table === 'invoices') {
            const row = db.currentInvoice;
            return { data: row && [...filters].every(([key, value]) => row[key] === value) ? row : null, error: null };
          }
          if (table === 'expenses') {
            db.expenseReads++;
            return {
              data: db.expenseReads > 1 && db.insertConflict ? db.concurrentExpense : db.existing,
              error: db.existingError,
            };
          }
          return { data: null, error: null };
        },
      });
      return q;
    },
  }),
}));

import { runAutoCategorizeInbox } from '@/lib/jobs/runners/auto-categorize-inbox';

/** Odczyt jest optymalizacją; 00121 rozstrzyga równoległe INSERT-y w bazie. */

const ctx: JobContext = {
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_n, fn) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
};
const DANE = {
  invoiceId: '11111111-1111-4111-8111-111111111111',
  tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  environment: 'test' as const,
};

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  db.existing = null;
  db.existingError = null;
  db.inserts = [];
  db.insertConflict = false;
  db.concurrentExpense = null;
  db.expenseReads = 0;
  db.zamknij.mockReset().mockImplementation(async () => { db.zapisanePrzedZamknieciem = db.inserts.length; });
  db.currentInvoice = {
    id: DANE.invoiceId, tenant_id: DANE.tenantId, direction: 'incoming',
    origin: 'ksef_inbox', ksef_status: 'accepted', ksef_environment: 'test',
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('auto-kategoryzacja: drugi wydatek z tej samej faktury', () => {
  it('błąd sprawdzenia NIE znaczy „nie ma” — job pada, nic się nie zapisuje', async () => {
    db.existingError = { message: 'statement timeout' };
    await expect(runAutoCategorizeInbox(DANE, ctx)).rejects.toThrow(/Nie można sprawdzić/);
    expect(db.inserts).toEqual([]);
  });

  it('wydatek już jest — pomijamy', async () => {
    db.existing = { id: 'exp-0' };
    await runAutoCategorizeInbox(DANE, ctx);
    expect(db.inserts).toEqual([]);
  });

  it('nie ma wydatku — powstaje jeden', async () => {
    await runAutoCategorizeInbox(DANE, ctx);
    expect(db.inserts).toHaveLength(1);
  });

  it('po przegranym wyścigu 23505 potwierdza koszt tego samego tenanta i faktury', async () => {
    db.insertConflict = true;
    db.concurrentExpense = { id: 'exp-concurrent' };

    await expect(runAutoCategorizeInbox(DANE, ctx)).resolves.toMatchObject({ success: true });
    expect(db.inserts).toHaveLength(1);
    expect(db.expenseReads).toBe(2);
  });

  // Z-151. Samo zamykanie, także jego błąd, sprawdzają `flo-brakujacy-dokument-biuro` i `koszt-opisany-zamyka-pytanie`.
  it('po zapisie kosztu sprawdza pytania o brakujący dokument tej firmy', async () => {
    await runAutoCategorizeInbox(DANE, ctx);
    expect(db.zamknij).toHaveBeenCalledExactlyOnceWith(DANE.tenantId, 'exp-1');
    expect(db.zapisanePrzedZamknieciem).toBe(1);
  });

  it('ponowienie po awarii zaraz za zapisem kosztu też sprawdza te pytania', async () => {
    db.currentInvoice = { ...db.currentInvoice, fa3_data: { _pendingFullFetch: true }, expenses: [{ id: 'exp-0' }] };
    await expect(runAutoCategorizeInbox(DANE, ctx)).resolves.toMatchObject({ skipped: 'expense-exists' });
    expect(db.inserts).toEqual([]);
    expect(db.zamknij).toHaveBeenCalledExactlyOnceWith(DANE.tenantId, 'exp-0');
  });

  it('nieudany zapis kosztu niczego nie zamyka', async () => {
    db.existingError = { message: 'statement timeout' };
    await expect(runAutoCategorizeInbox(DANE, ctx)).rejects.toThrow();
    expect(db.zamknij).not.toHaveBeenCalled();
  });

  it('nie ukrywa 23505 z innego ograniczenia jako duplikatu faktury', async () => {
    db.insertConflict = true;

    await expect(runAutoCategorizeInbox(DANE, ctx)).rejects.toThrow(/Konflikt UNIQUE/);
  });

  it('odrzuca opóźniony event TEST po przełączeniu workera na PROD', async () => {
    vi.stubEnv('KSEF_ENV', 'production');
    await expect(runAutoCategorizeInbox(DANE, ctx)).rejects.toThrow('environment');
    expect(db.inserts).toEqual([]);
  });

  it('sprawdza bieżącą fakturę także po wcześniejszym fetch-invoice', async () => {
    db.currentInvoice = { ...db.currentInvoice, ksef_environment: 'production' };
    await expect(runAutoCategorizeInbox(DANE, ctx)).rejects.toThrow('identity');
    expect(db.inserts).toEqual([]);
  });

  // Z-084: numer kosztu to `DowodZakupu` w JPK_V7M, więc dawny zapis numeru z importu tam nie trafi.
  it('faktura z importu historii nie staje się kosztem', async () => {
    db.currentInvoice = { ...db.currentInvoice, origin: 'ksef_import' };
    await expect(runAutoCategorizeInbox(DANE, ctx)).rejects.toThrow('identity');
    expect(db.inserts).toEqual([]);
  });
});
