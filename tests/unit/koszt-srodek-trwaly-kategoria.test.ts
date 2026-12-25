import { beforeEach, expect, it, vi } from 'vitest';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-106, kryterium 5: o zakupie powyżej 10 000 zł decyduje biuro, a bez biura właściciel albo administrator. Zmiana
 * kategorii na taką, która nie czeka, dałaby ten sam skutek co „zwykły koszt”, więc przy czekającym koszcie wymaga tego
 * samego prawa. Prawdziwa droga strony i telefonu: `reviewExpense`; prawo liczy baza (`srodek_trwaly_prawo`, 00268).
 */
const m = vi.hoisted(() => ({ prawo: {} as { ma_biuro: boolean; moze: boolean } | null, zapis: vi.fn(), regula: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/expenses/srodek-trwaly', async (orig) => ({ ...(await orig<object>()), SRODKI_TRWALE_WLACZONE: true }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/categorization', async (orig) => ({ ...(await orig<object>()), learnFromCorrection: m.regula }));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (_n: string, a: { p_expense_id: string; p_patch: Row }) => { m.zapis(a.p_patch); return { data: a.p_expense_id, error: null }; },
    from: () => ({ update: () => { const q = { eq: () => q, in: async () => ({ error: null }) }; return q; } }),
  }),
}));

import { reviewExpense, type ExpenseReviewContext } from '@/lib/expenses/review';

const FIRMA = 'firma-a';
const [KLIENT, BIURO, WLASCICIEL, PRACOWNIK] = [{ ma_biuro: true, moze: false }, { ma_biuro: true, moze: true }, { ma_biuro: false, moze: true }, { ma_biuro: false, moze: false }];
let tabele: MemoryTables;
const sesja = () => ({ ...memoryClient(tabele), rpc: async () => ({ data: m.prawo ? [m.prawo] : null, error: m.prawo ? null : { message: 'awaria' } }) }) as unknown as ExpenseReviewContext['supabase'];
const opisz = (zmiany: Row) => reviewExpense({ supabase: sesja(), userId: 'u1', tenantId: FIRMA }, 'k1', zmiany);
const USLUGI = { category_label: 'Usługi obce', kpir_column: 'col_13' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  m.prawo = KLIENT!;
  tabele = {
    tax_profiles: [{ id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'skala' }],
    invoices: [{ id: 'f1', tenant_id: FIRMA, currency: 'PLN', ksef_status: 'accepted', ksef_environment: 'test', direction: 'incoming' }],
    // Serwer, którego automat opisał jako „Energia”: czeka na decyzję.
    expenses: [{
      id: 'k1', tenant_id: FIRMA, source: 'ksef_inbox', ksef_invoice_id: 'f1', issue_date: '2027-01-12', document_number: 'FV/12', document_type: 'invoice', seller_name: 'Dostawca', seller_nip: null,
      net_amount: 12_000, vat_amount: 2_760, gross_amount: 14_760, vat_deductible_amount: 2_760, kpir_column: 'col_13', category_label: 'Energia', categorization_method: 'ai_claude',
      categorization_confidence: 0.7, is_deductible: true, is_reviewed: false, ocr_extracted_data: null, updated_at: '2027-01-12T10:00:00Z',
    }],
  };
});

it('klient firmy z biurem i pracownik firmy bez biura nie zwolnią czekającego kosztu zmianą kategorii', async () => {
  for (const [prawo, kto] of [[KLIENT, 'biuro rachunkowe'], [PRACOWNIK, 'właściciel albo administrator firmy']] as const) {
    m.prawo = prawo!;
    for (const zmiany of [USLUGI, { kpir_column: 'col_10', category_label: 'Zakup towarów' }, { ...USLUGI, is_deductible: false }]) {
      expect(await opisz(zmiany)).toEqual({ success: false, reason: 'refused', error: `Ten koszt powyżej 10 000 zł czeka na decyzję, czy to środek trwały. Do tego czasu jego kategorię zmienia ${kto}.` });
    }
  }
  // Wyłączony z KPiR sam w sobie nie otwiera drogi: po włączeniu miałby już zwalniającą kategorię.
  tabele.expenses![0]!.is_deductible = false;
  expect(await opisz(USLUGI)).toMatchObject({ success: false, reason: 'refused' });
  expect([m.zapis.mock.calls, m.regula.mock.calls]).toEqual([[], []]);
});

it('kto decyduje, zmienia kategorię jak dotąd', async () => {
  for (const prawo of [BIURO, WLASCICIEL]) {
    m.prawo = prawo!;
    expect(await opisz(USLUGI)).toEqual({ success: true });
  }
  expect(m.zapis).toHaveBeenCalledTimes(2);
});

it.each<[string, Row, Row]>([
  ['„Zgadza się” bez zmiany kategorii', {}, { category_label: 'Energia', kpir_column: 'col_13' }],
  ['kategoria, która dalej czeka', {}, { category_label: 'Pozostałe wydatki' }],
  ['koszt do 10 000 zł', { net_amount: 10_000, vat_amount: 2_300, gross_amount: 12_300, vat_deductible_amount: 2_300 }, USLUGI],
  ['koszt z 2026 r.', { issue_date: '2026-12-31' }, USLUGI],
])('klient zapisuje jak dotąd: %s', async (_opis, pola, zmiany) => {
  Object.assign(tabele.expenses![0]!, pola);
  expect(await opisz(zmiany)).toEqual({ success: true });
});

it('po decyzji biura klient zmienia kategorię, a nieudany odczyt prawa odmawia', async () => {
  tabele.pojazdy_z_ue = [{ id: 's1', tenant_id: FIRMA, expense_id: 'k1', stan: 'zwykly', srodek_trwaly: 'zwykly_koszt', srodek_trwaly_brutto: 14_760 }];
  expect(await opisz(USLUGI)).toEqual({ success: true });
  tabele.pojazdy_z_ue = [];
  m.prawo = null;
  expect(await opisz(USLUGI)).toMatchObject({ success: false, reason: 'refused', error: expect.stringContaining('Spróbuj ponownie') });
});
