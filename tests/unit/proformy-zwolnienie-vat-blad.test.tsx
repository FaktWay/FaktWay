import { describe, expect, it, vi } from 'vitest';

/**
 * Art. 113 ustawy o VAT: formularz proformy i oferty nie zakłada „czynny podatnik”,
 * gdy odczyt zwolnienia z VAT się nie udał. Strona rzuca, a granica błędu
 * panelu pokazuje „Spróbuj ponownie”.
 */

const pusty = vi.hoisted(() => {
  const q: Record<string, unknown> = {};
  Object.assign(q, { select: () => q, eq: () => q, maybeSingle: async () => ({ data: null, error: null }) });
  return { from: () => q };
});

vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ supabase: pusty, tenantId: 't1' }) }));
vi.mock('@/lib/proformy/baza', () => ({
  listContractorOptions: async () => [],
  lastQuoteBankAccount: async () => null,
  getQuote: async () => ({ id: 'q1', status: 'draft', number: 'PRO/1', kind: 'proforma' }),
}));
vi.mock('@/lib/produkty/podpowiedz-wylacznik', () => ({ podpowiedziDokumentowDostepne: async () => false }));
vi.mock('@/app/(dashboard)/proformy/_components/quote-form', () => ({ QuoteForm: () => null }));
vi.mock('next/navigation', () => ({ notFound: vi.fn() }));

import NewQuotePage from '@/app/(dashboard)/proformy/nowa/page';
import EditQuotePage from '@/app/(dashboard)/proformy/[id]/edycja/page';

describe('proforma i oferta: nieudany odczyt zwolnienia z VAT', () => {
  it('nowy dokument', async () => {
    await expect(NewQuotePage()).rejects.toThrow('Nie można odczytać ustawień VAT firmy');
  });

  it('edycja szkicu', async () => {
    await expect(
      EditQuotePage({ params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }) }),
    ).rejects.toThrow('Nie można odczytać ustawień VAT firmy');
  });
});
