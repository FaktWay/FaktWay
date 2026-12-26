import { readdirSync, readFileSync } from 'node:fs';

import { beforeEach, expect, it, vi } from 'vitest';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-106, kryterium 5: o zakupie powyżej 10 000 zł decyduje biuro, a bez biura właściciel albo administrator. Kategoria
 * wybrana ręcznie dałaby ten sam skutek co „zwykły koszt”, więc wymaga tego samego prawa. Prawdziwa droga strony i telefonu:
 * `reviewExpense`. Zapis wprost do tabeli zatrzymuje baza: tests/rls-srodek-trwaly.test.ts.
 */
const m = vi.hoisted(() => ({ prawo: {} as { ma_biuro: boolean; moze: boolean } | null, zapis: vi.fn(), regula: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/categorization', async (orig) => ({ ...(await orig<object>()), learnFromCorrection: m.regula }));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (_n: string, a: { p_expense_id: string; p_patch: Row }) => { m.zapis(a.p_patch); return { data: a.p_expense_id, error: null }; },
    from: () => ({ update: () => { const q = { eq: () => q, in: async () => ({ error: null }) }; return q; } }),
  }),
}));

import { isAutoCategorized } from '@/lib/categorization/methods';
import { reviewExpense, type ExpenseReviewContext } from '@/lib/expenses/review';
import { Constants } from '@/types/database';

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

const odmowa = (kto: string) => ({ success: false, reason: 'refused', error: `Kategorię, datę i kwoty kosztu powyżej 10 000 zł zmienia ${kto}, bo od tego może zależeć, czy to środek trwały.` });

it('klient firmy z biurem i pracownik firmy bez biura nie zmienią kategorii kosztu powyżej progu', async () => {
  for (const [prawo, kto] of [[KLIENT, 'biuro rachunkowe'], [PRACOWNIK, 'właściciel albo administrator firmy']] as const) {
    m.prawo = prawo!;
    for (const zmiany of [USLUGI, { kpir_column: 'col_10', category_label: 'Zakup towarów' }]) expect(await opisz(zmiany)).toEqual(odmowa(kto));
  }
  expect([m.zapis.mock.calls, m.regula.mock.calls]).toEqual([[], []]);
});

it('kto decyduje, zmienia kategorię jak dotąd', async () => {
  for (const prawo of [BIURO, WLASCICIEL]) {
    m.prawo = prawo!;
    expect(await opisz(USLUGI)).toEqual({ success: true });
  }
  expect(m.zapis).toHaveBeenCalledTimes(2);
});

const RECZNA = { ...USLUGI, categorization_method: 'manual' };
/** Paragon: VAT z niego nie odlicza się, więc do KPiR idzie 12 300 zł, a nie 10 000 zł. */
const PARAGON = { source: 'ocr_photo', ksef_invoice_id: null, document_type: 'receipt', net_amount: 10_000, vat_amount: 2_300, gross_amount: 12_300, vat_deductible_amount: 2_300 };
const kwota = (netto: number) => ({ net_amount: netto, vat_amount: 0, gross_amount: netto });
const W_WALUCIE = { ...PARAGON, document_type: 'invoice', is_deductible: false, ocr_extracted_data: { currency: 'AED' } };
const zlote = (netto: number) => ({ ...kwota(netto), confirmPlnAmounts: true, is_deductible: true });

it.each<[string, Row, Row]>([
  ['paragon, od którego VAT się nie odlicza', PARAGON, USLUGI],
  ['kategoria od automatu, której KPiR nie bierze', { category_label: 'Reprezentacja' }, USLUGI],
  ['brutto wpisane niezgodnie z netto', { gross_amount: 9_999 }, USLUGI],
  ['kwota podniesiona ponad próg', { ...RECZNA, ...kwota(9_000) }, kwota(12_000)],
  ['kwota zmieniona po decyzji', RECZNA, { net_amount: 50_000, gross_amount: 61_500 }],
  ['data cofnięta na 2026 r.', {}, { ...USLUGI, issue_date: '2026-12-31' }],
  ['data cofnięta na 2026 r. przy kategorii od automatu', {}, { issue_date: '2026-12-31' }],
  ['data cofnięta przy koszcie wyłączonym z KPiR', { is_deductible: false }, { issue_date: '2026-12-31' }],
  ['kwota obniżona do progu', {}, kwota(9_000)],
  ['samo netto obniżone do progu', {}, { net_amount: 9_900 }],
  ['inny sprzedawca przy regule firmy', { ...RECZNA, kpir_column: 'col_10', categorization_method: 'learned' }, { seller_name: 'Hurtownia X' }],
  ['inny NIP przy własnej kategorii', RECZNA, { seller_nip: '5252241585' }],
  ['kategoria zmieniona przy koszcie poza KPiR', { is_deductible: false }, USLUGI],
  ['włączenie do KPiR po zmianie kategorii poza KPiR', { ...RECZNA, is_deductible: false }, { is_deductible: true }],
  ['złote powyżej progu potwierdzone razem z kategorią', { ...W_WALUCIE, ...kwota(3_000) }, { ...USLUGI, ...zlote(13_000) }],
  ['złote powyżej progu potwierdzone po zmianie kategorii', { ...W_WALUCIE, ...kwota(3_000), ...RECZNA }, zlote(13_000)],
])('klient firmy z biurem dostaje odmowę: %s', async (_opis, pola, zmiany) => {
  Object.assign(tabele.expenses![0]!, pola);
  expect(await opisz(zmiany)).toEqual(odmowa('biuro rachunkowe'));
});

it.each<[string, Row, Row]>([
  ['„Zgadza się” bez zmiany kategorii', {}, { category_label: 'Energia', kpir_column: 'col_13' }],
  ['„Zgadza się” i notatka przy własnej kategorii', RECZNA, { ...USLUGI, net_amount: 12_000, vat_amount: 2_760, gross_amount: 14_760, notes: 'x' }],
  ['koszt do 10 000 zł brutto', kwota(10_000), USLUGI],
  ['koszt z 2026 r.', { issue_date: '2026-12-31' }, USLUGI],
  ['literówka w nazwie sprzedawcy przy kategorii od automatu', {}, { seller_name: 'Dostawca sp. z o.o.' }],
  ['ten sam sprzedawca ze spacją', RECZNA, { seller_name: 'Dostawca ' }],
  ['wyłączenie z KPiR', {}, { is_deductible: false }],
  ['wyłączenie z KPiR przy własnej kategorii', RECZNA, { is_deductible: false }],
  ['30 000 w walucie bez kursu, a w złotych 1 100', { ...W_WALUCIE, ...kwota(30_000) }, { ...USLUGI, ...zlote(1_100) }],
  ['30 000 w walucie, dalej bez złotych i poza KPiR', { ...W_WALUCIE, ...kwota(30_000) }, { ...USLUGI, is_deductible: false }],
])('klient firmy z biurem zapisuje jak dotąd: %s', async (_opis, pola, zmiany) => {
  Object.assign(tabele.expenses![0]!, pola);
  expect(await opisz(zmiany)).toEqual({ success: true });
});

it('forma opodatkowania liczy się w dniu kosztu przed zapisem i po nim', async () => {
  tabele.tax_profiles = [{ id: 'p0', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'ryczalt' }, { id: 'p1', tenant_id: FIRMA, valid_from: '2027-01-01', forma: 'skala' }];
  expect(await opisz({ issue_date: '2026-12-31' })).toEqual(odmowa('biuro rachunkowe'));
  Object.assign(tabele.expenses![0]!, { issue_date: '2026-12-31' });
  expect(await opisz({ ...USLUGI, issue_date: '2027-01-02' })).toEqual(odmowa('biuro rachunkowe'));
});

it('ryczałt i firma bez formy opodatkowania bez zmian, a nieudany odczyt prawa odmawia', async () => {
  tabele.tax_profiles![0]!.forma = 'ryczalt';
  expect(await opisz(USLUGI)).toEqual({ success: true });
  tabele.tax_profiles = [];
  expect(await opisz(USLUGI)).toEqual({ success: true });
  tabele.tax_profiles = [{ id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'liniowy' }];
  m.prawo = null;
  expect(await opisz(USLUGI)).toMatchObject({ success: false, reason: 'refused', error: expect.stringContaining('Spróbuj ponownie') });
});

it('odmowa z bazy (inna droga niż sprawdzenie w programie) to też „refused”, więc telefon pokazuje jej zdanie', async () => {
  Object.assign(tabele.expenses![0]!, PARAGON);
  const [dobra, zdanie] = [sesja() as unknown as { from(t: string): Row }, 'Zdanie z wyzwalacza.'];
  const zapis = { eq: () => zapis, select: () => zapis, maybeSingle: async () => ({ data: null, error: { code: '42501', message: zdanie, hint: 'koszt_powyzej_progu' } }) };
  const supabase = { ...dobra, from: (t: string) => ({ ...dobra.from(t), update: () => zapis }) } as unknown as ExpenseReviewContext['supabase'];
  expect(await reviewExpense({ supabase, userId: 'u1', tenantId: FIRMA }, 'k1', { notes: 'x' })).toEqual({ success: false, reason: 'refused', error: zdanie });
});

it('koszt zapisują tylko te miejsca, a kategorię kluczem serwera zmienia samo `reviewExpense` (po sprawdzeniu prawa) i łączenie kopii', () => {
  const pliki = (katalogi: string[], wzor: RegExp) =>
    katalogi.flatMap((k) => readdirSync(k, { recursive: true, encoding: 'utf8' }).filter((p) => /\.(tsx?|sql)$/.test(p)).map((p) => `${k}/${p}`)).filter((p) => wzor.test(readFileSync(p, 'utf8'))).sort();
  // FLO ustawia samo `is_reviewed`, a termin zapłaty same pola płatności. Wpis ręczny dopisuje klientem z sesji samą część VAT do odliczenia (Z-156), więc wyzwalacz 00289 sprawdza go jak każdą zmianę kwot (`v_kwoty` obejmuje `vat_deductible_amount`). `learnFromCorrection` zapisuje regułę, nie koszty.
  expect(pliki(['app', 'lib'], /from\(\s*['"]expenses['"][^;]{0,60}?\)\s*\.(update|upsert)\(/)).toEqual(['lib/expenses/manual-expense.ts', 'lib/expenses/odliczenie-vat-ksef.ts', 'lib/expenses/platnosc-kosztu-ksef.ts', 'lib/expenses/review.ts', 'lib/flo/functions/expense-review.ts']);
  // Funkcje bazy, które zmieniają kategorię kosztu: opis kosztu z KSeF (woła go `reviewExpense`) i łączenie kopii. Kategorię kopii
  // zmieniła osoba z prawem albo wpisano ją od razu ręcznie, bo 00289 pilnuje jej także poza KPiR.
  const zmienia = /UPDATE\s+public\.expenses(?:(?!;)[\s\S])*?\b(category_label|kpir_column|categorization_method)\s*=/i;
  expect(pliki(['supabase/migrations'], zmienia).map((p) => p.split('/').pop()!.slice(0, 5))).toEqual(['00127', '00215', '00217']);
});

it('baza ma ten sam próg, dzień i metody automatu co program', () => {
  const sql = readFileSync('supabase/migrations/00289_srodek_trwaly_ochrona_decyzji.sql', 'utf8');
  const kod = readFileSync('lib/expenses/srodek-trwaly-dane.ts', 'utf8');
  const [prog, dzien] = [Number(/PROG_GR = ([\d_]+)/.exec(kod)![1]!.replaceAll('_', '')) / 100, /OD_DNIA = '([\d-]+)'/.exec(kod)![1]];
  expect([...sql.matchAll(/\) > (\d+)/g)].map((m) => Number(m[1]))).toEqual([prog, prog]);
  expect([...sql.matchAll(/DATE '([\d-]+)'/g)].map((m) => m[1])).toEqual([dzien, dzien]);
  const lista = /categorization_method::text, ''\) NOT IN \(([^)]+)\)/.exec(sql)![1]!.match(/\w+/g)!;
  expect(lista.sort()).toEqual(Constants.public.Enums.categorization_method.filter((x) => isAutoCategorized(x)).sort());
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
