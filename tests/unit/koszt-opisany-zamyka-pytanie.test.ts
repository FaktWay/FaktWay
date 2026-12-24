import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MobileCaller } from '@/lib/api/mobile/auth';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-118: karta `expense.review` o koszcie ze zdjęcia jest pytaniem biura do klienta.
 * Klient, który zamiast odpowiedzieć opisze koszt w formularzu, odpowiedział na nie,
 * więc karta gaśnie (`expired`, powód `stale`).
 *
 * Prawdziwe drogi: akcja strony `reviewExpenseAction` i trasa telefonu
 * `reviewExpenseFromMobile`, obie do `reviewExpense`. Kartę buduje ten sam budowniczy
 * co po odczycie zdjęcia. Atrapy: baza w pamięci, sesja, Sentry.
 */
const m = vi.hoisted(() => ({ klient: null as unknown, sentry: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry, captureMessage: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.klient }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => m.klient, createClient: async () => m.klient }));
vi.mock('@/lib/supabase/auth-context', async (oryginal) => ({
  ...(await oryginal<object>()),
  requireUserAndActiveOrg: async () => ({ supabase: m.klient, user: { id: 'u-1' }, tenantId: FIRMA, role: 'owner' }),
}));

import { reviewExpenseAction } from '@/app/actions/expenses';
import { reviewExpenseFromMobile } from '@/lib/api/mobile/wydatki';
import { buildExpenseReviewProposal } from '@/lib/flo/functions/expense-review';

const FIRMA = '11111111-1111-4111-8111-111111111111';
const INNA_FIRMA = '11111111-1111-4111-8111-222222222222';
const KOSZT = '22222222-2222-4222-8222-222222222222';
const INNY_KOSZT = '22222222-2222-4222-8222-333333333333';

const koszt = (pola: Row = {}): Row => ({
  id: KOSZT, tenant_id: FIRMA, source: 'ocr_photo', ksef_invoice_id: null, is_reviewed: false, seller_nip: null,
  seller_name: 'Hurtownia Testowa', document_number: 'FV/1', kpir_column: 'col_13', category_label: 'Paliwo',
  categorization_method: 'learned', categorization_confidence: 0.9, net_amount: 100, vat_amount: 23, gross_amount: 123,
  vat_deductible_amount: 23, is_deductible: true, issue_date: '2026-11-10', ocr_extracted_data: null,
  updated_at: '2026-11-11T10:00:00Z', ...pola,
});

/** Klucz tematu i ładunek z prawdziwego budowniczego: inny klucz w `reviewExpense` psuje te testy. */
function karta(id: string, expenseId = KOSZT, pola: Row = {}): Row {
  const { kind, topicKey, payload } = buildExpenseReviewProposal({
    tenantId: FIRMA, expenseId,
    facts: {
      sellerName: 'Hurtownia Testowa', sellerNip: null, netAmount: 100, vatAmount: 23, grossAmount: 123,
      issueDate: '2026-11-10', confidence: 0.5, categoryLabel: 'Paliwo',
    },
    history: { count: 0, medianGross: 0 },
    applied: { kpirColumn: 'col_13', categoryLabel: 'Paliwo' },
  });
  return { id, tenant_id: FIRMA, kind, topic_key: topicKey, payload, status: 'open', dismissed_reason: null, ...pola };
}

let tabele: MemoryTables;
const stanKart = () => tabele.flo_proposals!.map((k) => [k.id, k.status, k.dismissed_reason]);

function zacznij(expense: Row, karty: Row[], opcje: Parameters<typeof memoryClient>[1] = {}) {
  tabele = { expenses: [expense], flo_proposals: karty };
  m.klient = memoryClient(tabele, opcje);
}

/** Cały formularz, bo telefon wysyła zawsze wszystkie pola. Kategoria bez zmian: uczenie reguł to osobna sprawa. */
const FORMULARZ = {
  seller_name: 'Hurtownia Testowa', seller_nip: null, document_number: 'FV/1', issue_date: '2026-11-10',
  net_amount: 100, vat_amount: 23, gross_amount: 123, kpir_column: 'col_13', category_label: 'Paliwo', is_deductible: true,
};
type Zmiany = { notes: string; is_deductible?: boolean };
/** `true`, gdy klient zobaczył sukces. */
const DROGI: Array<[string, (zmiany: Zmiany) => Promise<boolean>]> = [
  ['formularz na stronie', async (zmiany) => (await reviewExpenseAction(KOSZT, { ...FORMULARZ, ...zmiany })).success],
  [
    'trasa telefonu',
    async (zmiany) => {
      const caller = { db: m.klient, user: { id: 'u-1' }, org: { tenantId: FIRMA }, headers: {} } as unknown as MobileCaller;
      const zadanie = new Request('https://app.example.test/api/mobile/v1/wydatki/x/zatwierdzenie', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ zmiany: { ...FORMULARZ, ...zmiany } }),
      });
      return (await reviewExpenseFromMobile(caller, KOSZT, zadanie)).status === 200;
    },
  ],
];

beforeEach(() => {
  m.sentry.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe.each(DROGI)('koszt opisany: %s', (_nazwa, opisz) => {
  it.each(['open', 'approved'])('karta w stanie %s gaśnie z powodem stale', async (status) => {
    zacznij(koszt(), [karta('k-1', KOSZT, { status })]);
    expect(await opisz({ notes: 'Paliwo do auta' })).toBe(true);
    expect(tabele.expenses![0]!.is_reviewed).toBe(true);
    expect(stanKart()).toEqual([['k-1', 'expired', 'stale']]);
    expect(m.sentry).not.toHaveBeenCalled();
  });

  it('błąd zgaszenia karty: koszt zostaje opisany, klient widzi sukces, błąd jest w Sentry', async () => {
    zacznij(koszt(), [karta('k-1')], { failUpdateOf: ['flo_proposals'] });
    expect(await opisz({ notes: 'Paliwo do auta' })).toBe(true);
    expect(tabele.expenses![0]!.is_reviewed).toBe(true);
    expect(stanKart()).toEqual([['k-1', 'open', null]]);
    expect(m.sentry).toHaveBeenCalledTimes(1);
    expect(m.sentry).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('db down') }),
      expect.objectContaining({ tags: expect.objectContaining({ tenant_id: FIRMA }), extra: { expenseId: KOSZT } }),
    );
  });

  it('następny zapis tego kosztu gasi kartę, której wcześniej nie udało się zgasić', async () => {
    zacznij(koszt({ is_reviewed: true }), [karta('k-1')]);
    expect(await opisz({ notes: 'Poprawka' })).toBe(true);
    expect(stanKart()).toEqual([['k-1', 'expired', 'stale']]);
  });

  it('waluta bez kursu: koszt dalej jest do opisania, więc karta zostaje otwarta', async () => {
    zacznij(koszt({ is_deductible: false, ocr_extracted_data: { currency: 'EUR' } }), [karta('k-1')]);
    expect(await opisz({ is_deductible: false, notes: 'Hotel' })).toBe(true);
    expect(tabele.expenses![0]!.is_reviewed).toBe(false);
    expect(stanKart()).toEqual([['k-1', 'open', null]]);
  });
});

describe('opisanie kosztu nie rusza innych kart', () => {
  it.each<[string, () => Row]>([
    ['karta innego kosztu', () => karta('k-2', INNY_KOSZT)],
    ['karta innej firmy', () => karta('k-2', KOSZT, { tenant_id: INNA_FIRMA })],
    ['karta o auto przy tym samym koszcie', () => karta('k-2', KOSZT, { kind: 'expense.vehicle', topic_key: `expense.vehicle:${KOSZT}` })],
    ['karta wykonana', () => karta('k-2', KOSZT, { status: 'done' })],
    ['karta w trakcie wykonania', () => karta('k-2', KOSZT, { status: 'executing' })],
    ['karta odrzucona przez klienta', () => karta('k-2', KOSZT, { status: 'dismissed', dismissed_reason: 'not_now' })],
    ['karta wygasła sama', () => karta('k-2', KOSZT, { status: 'expired', dismissed_reason: 'auto_expired' })],
  ])('%s', async (_opis, inna) => {
    const przed = inna();
    zacznij(koszt(), [karta('k-1'), inna()]);
    expect(await reviewExpenseAction(KOSZT, { notes: 'Paliwo do auta' })).toEqual({ success: true });
    expect(tabele.flo_proposals![0]).toMatchObject({ status: 'expired', dismissed_reason: 'stale' });
    // Terminy i zapis cofnięcia budowniczy bierze z zegara, więc porównujemy pola decyzji.
    const { status, dismissed_reason, topic_key, tenant_id } = tabele.flo_proposals![1]!;
    expect({ status, dismissed_reason, topic_key, tenant_id }).toEqual({
      status: przed.status, dismissed_reason: przed.dismissed_reason, topic_key: przed.topic_key, tenant_id: przed.tenant_id,
    });
  });

  it('nieudany zapis kosztu zostawia pytanie otwarte', async () => {
    zacznij(koszt(), [karta('k-1')], { failUpdateOf: ['expenses'] });
    expect((await reviewExpenseAction(KOSZT, { notes: 'Paliwo do auta' })).success).toBe(false);
    expect(stanKart()).toEqual([['k-1', 'open', null]]);
  });
});
