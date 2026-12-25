import { readFileSync } from 'node:fs';

import { beforeEach, expect, it, vi } from 'vitest';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-106, kryterium 5: o zakupie powyżej 10 000 zł decyduje biuro, a bez biura właściciel albo administrator. Zmiana
 * kategorii na taką, która nie czeka, dałaby ten sam skutek co „zwykły koszt”, więc przy czekającym koszcie wymaga tego
 * samego prawa. Prawdziwa droga strony i telefonu: `reviewExpense`; prawo liczy baza (`srodek_trwaly_prawo`, 00268).
 */
const m = vi.hoisted(() => ({ prawo: {} as { ma_biuro: boolean; moze: boolean } | null, zapis: vi.fn(), serwer: vi.fn(), regula: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/expenses/srodek-trwaly', async (orig) => ({ ...(await orig<object>()), SRODKI_TRWALE_WLACZONE: true }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/categorization', async (orig) => ({ ...(await orig<object>()), learnFromCorrection: m.regula }));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (_n: string, a: { p_expense_id: string; p_patch: Row }) => { m.zapis(a.p_patch); return { data: a.p_expense_id, error: null }; },
    from: (t: string) => ({
      update: (patch: Row) => {
        if (t === 'expenses') m.serwer(patch);
        const q = { eq: () => q, in: async () => ({ error: null }), select: () => q, maybeSingle: async () => ({ data: { id: 'k1' }, error: null }) };
        return q;
      },
    }),
  }),
}));

import { reviewExpense, type ExpenseReviewContext } from '@/lib/expenses/review';

const FIRMA = 'firma-a';
const [KLIENT, BIURO, WLASCICIEL, PRACOWNIK] = [{ ma_biuro: true, moze: false }, { ma_biuro: true, moze: true }, { ma_biuro: false, moze: true }, { ma_biuro: false, moze: false }];
let tabele: MemoryTables;
/** Baza w pamięci oddaje cały wiersz, a prawdziwa tylko kolumny z `select`, więc wiersz kosztu przycinamy do nich. */
const klient = () => {
  const baza = memoryClient(tabele) as unknown as { from(t: string): { select(k?: string): { maybeSingle(): PromiseLike<{ data: Row | null }> } } };
  return {
    from: (t: string) => {
      const q = baza.from(t);
      const select = q.select.bind(q);
      q.select = (k = '*') => {
        const w = select(k);
        if (t !== 'expenses' || !k.includes('categorization_confidence')) return w;
        const jeden = w.maybeSingle.bind(w);
        w.maybeSingle = async () => {
          const { data, ...reszta } = await jeden();
          return { ...reszta, data: data && Object.fromEntries(k.split(',').map((n) => [n.trim(), data[n.trim()]])) };
        };
        return w;
      };
      return q;
    },
  };
};
const sesja = () => ({ ...klient(), rpc: async () => ({ data: m.prawo ? [m.prawo] : null, error: m.prawo ? null : { message: 'awaria' } }) }) as unknown as ExpenseReviewContext['supabase'];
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

/** Paragon: VAT z niego nie odlicza się, więc do KPiR idzie 12 300 zł, a nie 10 000 zł. */
const PARAGON = { source: 'ocr_photo', ksef_invoice_id: null, document_type: 'receipt', net_amount: 10_000, vat_amount: 2_300, gross_amount: 12_300, vat_deductible_amount: 2_300 };
const kwota = (netto: number) => ({ net_amount: netto, vat_amount: 0, gross_amount: netto });
const W_WALUCIE = { ...PARAGON, document_type: 'invoice', is_deductible: false, ocr_extracted_data: { currency: 'AED' } };

it.each<[string, Row, Row, boolean]>([
  ['paragon, od którego VAT się nie odlicza', PARAGON, USLUGI, false],
  ['kwota poprawiona w tym samym zapisie na niższą', {}, { ...USLUGI, ...kwota(1_476) }, true],
  ['kwota poprawiona w tym samym zapisie na wyższą', { ...PARAGON, ...kwota(1_476) }, { ...USLUGI, ...kwota(14_760) }, false],
  ['30 000 w walucie bez kursu, a w złotych 1 100', { ...W_WALUCIE, ...kwota(30_000) }, { ...USLUGI, ...kwota(1_100), confirmPlnAmounts: true, is_deductible: true }, true],
  ['3 000 w walucie bez kursu, a w złotych 13 000', { ...W_WALUCIE, ...kwota(3_000) }, { ...USLUGI, ...kwota(13_000), confirmPlnAmounts: true, is_deductible: true }, false],
  ['30 000 w walucie, dalej bez złotych i poza KPiR', { ...W_WALUCIE, ...kwota(30_000) }, { ...USLUGI, is_deductible: false }, true],
])('liczy się kwota po zapisie: %s', async (_opis, pola, zmiany, zapisane) => {
  Object.assign(tabele.expenses![0]!, pola);
  expect((await opisz(zmiany)).success).toBe(zapisane);
});

it('dwa kroki dają to samo co jeden: potwierdzenie złotych i kwota ponad próg nie zwalniają kosztu z kategorią od klienta', async () => {
  const odKlienta = { ...USLUGI, categorization_method: 'manual' };
  Object.assign(tabele.expenses![0]!, W_WALUCIE, kwota(30_000));
  expect(await opisz({ ...USLUGI, is_deductible: false })).toEqual({ success: true });
  Object.assign(tabele.expenses![0]!, odKlienta);
  const zlote = { ...USLUGI, ...kwota(35_000), confirmPlnAmounts: true, is_deductible: true };
  expect(await opisz(zlote)).toMatchObject({ success: false, reason: 'refused' });
  m.prawo = BIURO!;
  expect(await opisz(zlote)).toEqual({ success: true });

  m.prawo = KLIENT!;
  Object.assign(tabele.expenses![0]!, PARAGON, odKlienta, kwota(9_000), { ocr_extracted_data: null, is_deductible: true });
  expect(await opisz(kwota(12_000))).toMatchObject({ success: false, reason: 'refused' });
  // Koszt od początku powyżej progu, wpisany przez klienta jako usługa: poprawka kwoty działa jak dotąd (kryterium 3).
  Object.assign(tabele.expenses![0]!, { ...kwota(12_000), source: 'manual' });
  expect(await opisz(kwota(13_000))).toEqual({ success: true });
});

it('koszt ze zdjęcia powyżej progu: sesja zapisuje resztę, a kategorię i kwoty serwer; poniżej progu wszystko sesja', async () => {
  m.prawo = BIURO!;
  Object.assign(tabele.expenses![0]!, PARAGON);
  expect(await opisz({ ...USLUGI, notes: 'x' })).toEqual({ success: true });
  expect(m.serwer.mock.calls).toEqual([[expect.objectContaining({ ...USLUGI, categorization_method: 'manual', is_reviewed: true })]]);
  // W tabeli z sesji (baza w pamięci) kategoria się nie zmieniła, a koszt do drugiego zapisu jest „do opisania”.
  expect(tabele.expenses![0]).toMatchObject({ notes: 'x', category_label: 'Energia', is_reviewed: false });
  Object.assign(tabele.expenses![0]!, kwota(500));
  expect(await opisz(USLUGI)).toEqual({ success: true });
  expect(m.serwer).toHaveBeenCalledTimes(1);
  expect(tabele.expenses![0]).toMatchObject({ ...USLUGI, is_reviewed: true });
});

it('00289 zmienia w wyzwalaczu usunięcia z 00282 tylko jeden warunek', () => {
  const cialo = (plik: string) => {
    const sql = readFileSync(`supabase/migrations/${plik}`, 'utf8');
    return sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.pojazd_z_ue_przed_usunieciem_kosztu'), sql.indexOf('$$;'));
  };
  const nowe = cialo('00289_srodek_trwaly_ochrona_decyzji.sql');
  const [od, doMiejsca] = [nowe.indexOf('  -- Zmiana od 00282'), nowe.indexOf('  -- Bez zalogowanej osoby (operator')];
  expect(od).toBeGreaterThan(0);
  expect(nowe.slice(0, od) + nowe.slice(doMiejsca)).toBe(cialo('00282_pojazdy_z_ue_usuniecie_kosztu.sql'));
});

it('samochód z innego kraju UE ma swoją sprawę, więc o środku trwałym nie mówimy', async () => {
  tabele.pojazdy_z_ue = [{ id: 's1', tenant_id: FIRMA, expense_id: 'k1', stan: 'czeka', srodek_trwaly: null }];
  expect(await opisz(USLUGI)).toEqual({ success: true });
});

it('po decyzji biura klient zmienia kategorię, a nieudany odczyt prawa odmawia', async () => {
  tabele.pojazdy_z_ue = [{ id: 's1', tenant_id: FIRMA, expense_id: 'k1', stan: 'zwykly', srodek_trwaly: 'zwykly_koszt', srodek_trwaly_brutto: 14_760 }];
  expect(await opisz(USLUGI)).toEqual({ success: true });
  tabele.pojazdy_z_ue = [];
  m.prawo = null;
  expect(await opisz(USLUGI)).toMatchObject({ success: false, reason: 'refused', error: expect.stringContaining('Spróbuj ponownie') });
  // Awaria odczytu nie blokuje opisania kosztu do progu.
  tabele.invoices!.push({ id: 'f2', tenant_id: FIRMA, currency: 'PLN', ksef_status: 'accepted', ksef_environment: null, direction: 'incoming' });
  tabele.expenses!.push({ ...tabele.expenses![0]!, id: 'k2', ksef_invoice_id: 'f2', issue_date: '2027-01-05' });
  Object.assign(tabele.expenses![0]!, { net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 23 });
  expect(await opisz(USLUGI)).toEqual({ success: true });
});
