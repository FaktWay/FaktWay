import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-082: klient kasuje źle odczytany NIP sprzedawcy i zmienia kategorię.
 * `reviewExpense` brał `updates.seller_nip ?? existing.seller_nip`, więc pusty
 * NIP znaczył „bez zmian”: reguła powstawała pod skasowanym numerem, czyli dla
 * cudzej firmy. Skasowany NIP to brak NIP, reguła idzie po nazwie sprzedawcy.
 *
 * Droga prawdziwa od `reviewExpense` przez `learnFromCorrection` do zapisu
 * w `categorization_rules`; atrapą jest tylko baza.
 */

const db = vi.hoisted(() => ({
  koszt: {} as Record<string, unknown>,
  zapis: [] as Array<Record<string, unknown>>,
  reguly: [] as Array<Record<string, unknown>>,
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (_fn: string, args: { p_expense_id: string; p_patch: Record<string, unknown> }) => {
      db.zapis.push(args.p_patch);
      return { data: args.p_expense_id, error: null };
    },
    from: (tabela: string) => ({
      // Z-114: zapis po nazwie szuka najpierw reguł tego sprzedawcy; ta firma nie ma żadnej.
      select: () => {
        const q = { eq: () => q, gt: () => q, order: () => q, limit: async () => ({ data: [], error: null }) };
        return q;
      },
      upsert: async (wiersz: Record<string, unknown>) => {
        if (tabela !== 'categorization_rules') throw new Error(`nieoczekiwany zapis: ${tabela}`);
        db.reguly.push(wiersz);
        return { error: null };
      },
    }),
  }),
}));

import { reviewExpense, type ExpenseReviewContext, type ExpenseReviewUpdates } from '@/lib/expenses/review';

const SKASOWANY = '1234567890';
const NOWY = '9876543210';

function sesja(): ExpenseReviewContext['supabase'] {
  const from = (tabela: string) => {
    let zapis = false;
    const q = {
      select: () => q,
      eq: () => q,
      update: (patch: Record<string, unknown>) => {
        zapis = true;
        db.zapis.push(patch);
        return q;
      },
      maybeSingle: async () => {
        if (zapis) return { data: { id: 'koszt-1' }, error: null };
        return { data: tabela === 'invoices' ? { currency: 'PLN' } : db.koszt, error: null };
      },
    };
    return q;
  };
  return { from } as unknown as ExpenseReviewContext['supabase'];
}

const zapisz = (updates: ExpenseReviewUpdates) =>
  reviewExpense({ supabase: sesja(), userId: 'u-1', tenantId: 'ten-1' }, 'koszt-1', updates);

const regula = (match_type: 'nip' | 'name_exact', match_value: string) =>
  expect.objectContaining({
    tenant_id: 'ten-1', match_type, match_value, kpir_column: 'col_13', category_label: 'Telekomunikacja',
  });

beforeEach(() => {
  db.zapis = [];
  db.reguly = [];
});

describe.each([
  ['z KSeF', { source: 'ksef_inbox', ksef_invoice_id: 'faktura-1' }],
  ['spoza KSeF', { source: 'ocr_photo', ksef_invoice_id: null }],
])('reguła po poprawce kosztu %s', (_opis, zrodlo) => {
  beforeEach(() => {
    db.koszt = {
      ...zrodlo,
      seller_nip: SKASOWANY,
      seller_name: 'Sprzedawca Testowy',
      document_number: 'FV/1/2026',
      kpir_column: 'col_13',
      category_label: 'Paliwo',
      categorization_method: 'learned',
      categorization_confidence: 0.98,
      net_amount: 100,
      vat_amount: 23,
      gross_amount: 123,
      vat_deductible_amount: 23,
      is_deductible: true,
      issue_date: '2026-11-10',
      ocr_extracted_data: null,
      updated_at: '2026-11-10T10:00:00Z',
    };
  });

  it('skasowany NIP: reguła po nazwie, żadnej pod skasowanym numerem', async () => {
    expect(await zapisz({ seller_nip: null, category_label: 'Telekomunikacja' })).toEqual({ success: true });
    expect(db.zapis).toEqual([expect.objectContaining({ seller_nip: null })]);
    expect(db.reguly).toEqual([regula('name_exact', 'Sprzedawca Testowy')]);
  });

  it('skasowany NIP i poprawiona nazwa: reguła po nowej nazwie', async () => {
    expect(
      await zapisz({ seller_nip: null, seller_name: 'Nowa Nazwa', category_label: 'Telekomunikacja' }),
    ).toEqual({ success: true });
    expect(db.reguly).toEqual([regula('name_exact', 'Nowa Nazwa')]);
  });

  it('NIP zmieniony na inny: reguła pod nowym numerem', async () => {
    expect(await zapisz({ seller_nip: NOWY, category_label: 'Telekomunikacja' })).toEqual({ success: true });
    expect(db.reguly).toEqual([regula('nip', NOWY)]);
  });

  it('zapis bez pola NIP: reguła pod dotychczasowym numerem', async () => {
    expect(await zapisz({ category_label: 'Telekomunikacja' })).toEqual({ success: true });
    expect(db.zapis[0]).not.toHaveProperty('seller_nip');
    expect(db.reguly).toEqual([regula('nip', SKASOWANY)]);
  });
});
