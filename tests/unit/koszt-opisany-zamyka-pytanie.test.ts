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
 * co po odczycie zdjęcia. Atrapy: baza w pamięci, sesja, Sentry i wynik klasyfikatora
 * kategorii (jego reguły sprawdza `wydatek-ocr-waluta-kategoria-po-zlotych.test.ts`).
 */
const m = vi.hoisted(() => ({ klient: null as unknown, sentry: vi.fn(), kategoria: vi.fn(), panelBiura: false }));
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => ({ ...(await oryginal<object>()), getGlobalFlag: async () => m.panelBiura }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry, captureMessage: vi.fn() }));
vi.mock('@/lib/categorization', async (oryginal) => ({ ...(await oryginal<object>()), categorizeExpense: m.kategoria }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.klient }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => m.klient, createClient: async () => m.klient }));
vi.mock('@/lib/supabase/auth-context', async (oryginal) => ({
  ...(await oryginal<object>()),
  requireUserAndActiveOrg: async () => ({ supabase: m.klient, user: { id: 'u-1' }, tenantId: FIRMA, role: 'owner' }),
}));

import { oznaczOpisanyKoszt } from '@/lib/biuro/opisany-koszt';
import { deleteExpenseAction, reviewExpenseAction } from '@/app/actions/expenses';
import { reviewExpenseFromMobile } from '@/lib/api/mobile/wydatki';
import { buildMissingDocsProposal } from '@/lib/flo/functions/expense-missing';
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

/** Pełny odczyt dokumentu w euro: bez niego klasyfikator nie jest pytany drugi raz. */
const ODCZYT_EUR = {
  seller_name: 'Hurtownia Testowa', seller_nip: null, seller_address: null, document_number: 'FV/1', document_type: 'invoice',
  issue_date: '2026-11-10', currency: 'EUR', net_amount: 20, vat_amount: 4.6, gross_amount: 24.6, vat_rate: '23',
  line_items: null, ocr_confidence: 0.97, notes: null,
};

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

/** Karta „Czy masz dokument za ten miesiąc od tego sprzedawcy?” z prawdziwego budowniczego. */
function kartaBraku(month: string, ...sprzedawcy: string[]): Row {
  const { kind, topicKey, title, payload, fingerprint } = buildMissingDocsProposal({
    tenantId: FIRMA, month, missing: sprzedawcy.map((sellerName) => ({ sellerName, month, typical: null })),
  })!;
  return { id: `brak-${month}`, tenant_id: FIRMA, kind, topic_key: topicKey, title, payload, fingerprint, status: 'open', dismissed_reason: null };
}

let tabele: MemoryTables;
const stanKart = () => tabele.flo_proposals!.map((k) => [k.id, k.status, k.dismissed_reason]);

function zacznij(expense: Row, karty: Row[], opcje: Parameters<typeof memoryClient>[1] = {}) {
  tabele = { expenses: [expense], flo_proposals: karty };
  m.klient = memoryClient(tabele, opcje);
}

/** Pytanie o listopad u firmy, która ma od tego sprzedawcy koszt z października, i włączony rodzaj kart: bez tego pytanie nie powstaje ani nie wraca. */
function zacznijZStalymSprzedawca() {
  zacznij(koszt(), [{ ...kartaBraku('2026-11', 'Hurtownia Testowa'), expires_at: '2099-01-01T00:00:00Z', created_at: '2026-11-10T05:30:00Z' }]);
  tabele.expenses!.push(koszt({ id: INNY_KOSZT, issue_date: '2026-10-10', is_reviewed: true }));
  tabele.flo_kind_flags = [{ tenant_id: FIRMA, kind: 'expense.missing', enabled: true, reason: 'test' }];
}

/** Cały formularz, bo telefon wysyła zawsze wszystkie pola. Kategoria bez zmian: uczenie reguł to osobna sprawa. */
const FORMULARZ = {
  seller_name: 'Hurtownia Testowa', seller_nip: null, document_number: 'FV/1', issue_date: '2026-11-10',
  net_amount: 100, vat_amount: 23, gross_amount: 123, kpir_column: 'col_13', category_label: 'Paliwo', is_deductible: true,
};
type Zmiany = { notes: string; is_deductible?: boolean; confirmPlnAmounts?: boolean; seller_name?: string; issue_date?: string };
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
  m.kategoria.mockReset();
  m.panelBiura = false;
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

  // Z-147. Koszt z KSeF zapisuje klucz serwisowy (`review_ksef_expense`), a oznacza go i tak sesja osoby.
  const ZRODLA: [string, Row][] = [['zdjęcie', {}], ...(_nazwa === 'trasa telefonu' ? [] : [['KSeF', { source: 'ksef_inbox', ksef_invoice_id: 'f-1' }] as [string, Row]])];
  it.each(ZRODLA)('pracownik biura od razu oznacza koszt jako sprawdzony: %s', async (_zrodlo, pola) => {
    zacznij(koszt(pola), []);
    tabele.invoices = [{ id: 'f-1', tenant_id: FIRMA, currency: 'PLN' }];
    const rpc = vi.fn(async (nazwa: string) => ({ data: nazwa === 'moje_biura' ? ['biuro-1'] : nazwa === 'review_ksef_expense' ? KOSZT : null, error: null }));
    m.klient = Object.assign(m.klient as object, { rpc });
    m.panelBiura = true;
    expect(await opisz({ notes: 'Paliwo do auta' })).toBe(true);
    expect(rpc).toHaveBeenLastCalledWith('biuro_sprawdz_wyjatek', { p_tenant: FIRMA, p_miesiac: '2026-11-01', p_klucz: `koszt:${KOSZT}:12300:opis` });
    expect(m.sentry).not.toHaveBeenCalled();
  });

  // Z-151: dokument, o który pyta karta, jest już w kosztach, tylko pod złą nazwą albo datą.
  it('poprawiona nazwa sprzedawcy zamyka pytanie o jego dokument za miesiąc z daty kosztu, a o inny miesiąc nie', async () => {
    zacznij(koszt({ seller_name: 'Hostlng' }), [kartaBraku('2026-11', 'Hosting'), kartaBraku('2026-12', 'Hosting')]);
    expect(await opisz({ notes: 'Serwer', seller_name: 'Hosting' })).toBe(true);
    expect(stanKart()).toEqual([['brak-2026-11', 'expired', 'stale'], ['brak-2026-12', 'open', null]]);
    expect(m.sentry).not.toHaveBeenCalled();
  });

  it('poprawiona data przenosi koszt do miesiąca pytania i zamyka pytanie', async () => {
    zacznij(koszt({ issue_date: '2026-12-01' }), [kartaBraku('2026-11', 'Hurtownia Testowa')]);
    expect(await opisz({ notes: 'Towar', issue_date: '2026-11-30' })).toBe(true);
    expect(stanKart()).toEqual([['brak-2026-11', 'expired', 'stale']]);
  });

  it('poprawiona data zabiera dokument z miesiąca pytania: pytanie zamknięte przez ten koszt wraca od razu', async () => {
    zacznijZStalymSprzedawca();
    expect(await opisz({ notes: 'Towar' })).toBe(true);
    expect(stanKart()).toEqual([['brak-2026-11', 'expired', 'stale']]);
    expect(await opisz({ notes: 'Towar', issue_date: '2026-12-11' })).toBe(true);
    expect(stanKart()).toEqual([['brak-2026-11', 'open', null]]);
  });

  it('koszt, który zostaje do opisania, też jest dokumentem: pytanie o brak znika, a o ten koszt zostaje', async () => {
    zacznij(koszt({ is_deductible: false, ocr_extracted_data: { currency: 'EUR' } }), [karta('k-1'), kartaBraku('2026-11', 'Hurtownia Testowa')]);
    expect(await opisz({ is_deductible: false, notes: 'Hotel' })).toBe(true);
    expect(stanKart()).toEqual([['k-1', 'open', null], ['brak-2026-11', 'expired', 'stale']]);
  });

  it('błąd zamykania pytania o brak: koszt i opis zostają, klient widzi sukces, błąd jest w Sentry', async () => {
    zacznij(koszt(), [kartaBraku('2026-11', 'Hurtownia Testowa')], { failUpdateOf: ['flo_proposals'] });
    expect(await opisz({ notes: 'Towar' })).toBe(true);
    expect(tabele.expenses![0]).toMatchObject({ is_reviewed: true, notes: 'Towar' });
    expect(stanKart()).toEqual([['brak-2026-11', 'open', null]]);
    expect(m.sentry).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'db down' }),
      { tags: { step: 'close-missing-docs', tenant_id: FIRMA }, extra: { expenseId: KOSZT } },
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

  // Klient potwierdza, że kwoty są w złotych, a kategoria od automatu liczy się wtedy od nowa.
  it.each([
    { opis: 'ta sama kategoria: koszt opisany, karta gaśnie', kolumna: 'col_13', etykieta: 'Paliwo', opisany: true, stan: ['k-1', 'expired', 'stale'] },
    { opis: 'inna kategoria: koszt dalej do opisania, karta zostaje', kolumna: 'col_10', etykieta: 'Towary', opisany: false, stan: ['k-1', 'open', null] },
  ])('potwierdzone złote, $opis', async ({ kolumna, etykieta, opisany, stan }) => {
    m.kategoria.mockResolvedValue({ kpir_column: kolumna, category_label: etykieta, method: 'learned', confidence: 0.9 });
    zacznij(koszt({ is_deductible: false, ocr_extracted_data: ODCZYT_EUR }), [karta('k-1')]);
    expect(await opisz({ notes: 'Hotel', confirmPlnAmounts: true })).toBe(true);
    expect(m.kategoria).toHaveBeenCalledTimes(1);
    expect(tabele.expenses![0]!.is_reviewed).toBe(opisany);
    expect(stanKart()).toEqual([stan]);
  });
});

it('bez osoby z sesji oznaczenie kończy się od razu, bez pytania bazy i bez wpisu w Sentry (Z-147)', async () => {
  m.panelBiura = true;
  const rpc = vi.fn();
  await oznaczOpisanyKoszt({ supabase: { rpc }, userId: null }, FIRMA, { id: KOSZT, dataWystawienia: '2026-11-10', brutto: 123 });
  expect(rpc).not.toHaveBeenCalled();
  expect(m.sentry).not.toHaveBeenCalled();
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

it('usunięcie kosztu, który zamknął pytanie o brakujący dokument, otwiera je z powrotem (Z-151)', async () => {
  zacznijZStalymSprzedawca();
  await reviewExpenseAction(KOSZT, { notes: 'Towar' });
  expect(stanKart()).toEqual([['brak-2026-11', 'expired', 'stale']]);
  expect(await deleteExpenseAction(KOSZT)).toEqual({ success: true });
  expect(tabele.expenses!.map((k) => k.id)).toEqual([INNY_KOSZT]);
  expect(stanKart()).toEqual([['brak-2026-11', 'open', null]]);
});
