// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-101: pole „Sprzedawca spoza Polski” przy koszcie i zapis odpowiedzi. Prawdziwe: `ExpenseEditForm`
 * i `reviewExpense`. Atrapy: akcja serwera, router, lista wyboru (zwykły `select`), baza i dziennik.
 */
const m = vi.hoisted(() => ({ review: vi.fn(), audit: vi.fn(), wiersz: {} as Record<string, unknown>, zapis: [] as Record<string, unknown>[], rpc: vi.fn(), sesja: vi.fn() }));

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/app/actions/expenses', () => ({ deleteExpenseAction: vi.fn(), reviewExpenseAction: m.review }));
vi.mock('@/lib/supabase/auth-context', () => ({ requireUserAndActiveOrg: m.sesja }));
vi.mock('@/lib/audit/log', () => ({ logAudit: m.audit }));
vi.mock('@/components/ui/select', () => {
  const dzieci = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Select: ({ items, value, onValueChange }: { items: { value: string; label: string }[]; value: string | null; onValueChange: (v: string) => void }) => (
      <select data-wartosci={items.map((i) => i.value).join()} value={value ?? ''} onChange={(e) => onValueChange(e.target.value)}>
        <option value="" />
        {items.map((i) => <option key={i.value} value={i.value}>{i.label}</option>)}
      </select>
    ),
    SelectContent: () => null, SelectGroup: dzieci, SelectItem: dzieci, SelectTrigger: () => null, SelectValue: () => null,
  };
});

import { ExpenseEditForm } from '@/components/expenses/expense-edit-form';
import { czyPokazacPoleSprzedawcy, czyPytacOSprzedawce, rozpoznajZakupZZagranicy } from '@/lib/expenses/zakup-z-zagranicy';
import { extractedInvoiceSchema } from '@/lib/ocr/schema';
import { reviewExpense, type ExpenseReviewContext } from '@/lib/expenses/review';

type Koszt = Parameters<typeof ExpenseEditForm>[0]['expense'];
const ODCZYT = { currency: 'EUR', gross_amount: 200, fx: { currency: 'EUR', mid: 4.25 } };
/** NIP z poprawną sumą kontrolną (fikcyjny). */
const POLSKI_NIP = '5260001246';
const koszt = (pola: Partial<Koszt> = {}): Koszt => ({
  id: 'k-1', tenant_id: 'firma-a', source: 'ocr_photo', ksef_invoice_id: null, issue_date: '2027-01-12', document_number: 'IE-77', document_type: 'invoice',
  seller_name: 'Ads Ireland Ltd', seller_nip: null, seller_address: null, net_amount: 850, vat_amount: 0, gross_amount: 850, vat_deductible_amount: 0, vat_rate: 'np',
  kpir_column: 'col_13', category_label: 'Marketing', categorization_method: null, categorization_confidence: null, is_deductible: true, is_reviewed: true, notes: null,
  ocr_extracted_data: ODCZYT, ocr_job_id: null, paid_at: null, payment_account: null, payment_due_date: null, payment_split: null, payment_terms: null,
  source_file_mime: null, source_file_path: null, created_at: '2027-01-12T10:00:00Z', created_by: null, updated_at: '2027-01-12T10:00:00Z', ...pola,
});

/** Odpowiedź `pojazd_z_ue_stan` (00258): kto otworzył koszt. */
const STAN = (pola: Record<string, unknown> = {}) => ({ data: [{ stan: 'zwykly', ma_biuro: false, moze_zmienic: true, moze_zamknac: true, ...pola }], error: null });
let host: HTMLDivElement;
let root: Root;
const pokaz = (expense: Koszt, pytaj = true) =>
  act(async () => root.render(<ExpenseEditForm expense={expense} photoUrl={null} ksefCurrency={null} pytajOSprzedawce={pytaj} />));
const lista = () => host.querySelector<HTMLSelectElement>('[data-wartosci="tak,obcy_vat,nie"]');
const wybierz = (v: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(lista(), v);
    lista()!.dispatchEvent(new Event('change', { bubbles: true }));
  });
async function zapisz() {
  const przycisk = [...host.querySelectorAll('button')].find((b) => /^(Zapisz|Zaakceptuj)/.test(b.textContent?.trim() ?? ''))!;
  await act(async () => przycisk.click());
  return m.review.mock.lastCall![1] as Record<string, unknown>;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  m.review.mockReset().mockResolvedValue({ success: true });
  m.audit.mockReset();
  m.zapis = [];
  m.rpc.mockReset().mockResolvedValue(STAN());
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const doRozpoznania = (pola: Partial<Koszt> = {}, odczyt: Record<string, unknown> = {}) =>
  koszt({ ocr_extracted_data: { ...ODCZYT, ...odczyt } as Koszt['ocr_extracted_data'], ...pola });

describe('rozpoznanie', () => {
  it.each([
    ['faktura w euro od polskiej firmy z NIP', { seller_nip: POLSKI_NIP }, {}, null],
    ['kraj na dokumencie: Polska', {}, { seller_country: 'PL' }, null],
    ['dokument z obcym VAT (hotel, paliwo)', { vat_amount: 80 }, { seller_country: 'DE', vat_amount: 19 }, null],
    ['hotel z obcym VAT, który klient wyzerował w formularzu', {}, { seller_country: 'DE', vat_amount: 7 }, null],
    ['odpowiedź: na dokumencie jest obcy VAT, którego odczyt nie widział', {}, { seller_country: 'DE', vat_amount: 0, zakup_z_zagranicy: 'obcy_vat' }, null],
    ['reklamy bez VAT, a klient wpisał VAT do odliczenia', { vat_amount: 195.5, vat_deductible_amount: 195.5 }, { currency: 'PLN', seller_country: 'IE', vat_amount: 0 }, 'zakup'],
    ['koszt ręczny z odpowiedzią „tak”, a potem z VAT', { vat_amount: 195.5, vat_deductible_amount: 195.5 }, { currency: 'PLN', zakup_z_zagranicy: 'tak' }, 'zakup'],
    ['zwykła faktura z KSeF', { source: 'ksef_inbox', ksef_invoice_id: 'k1' }, {}, null],
    ['odpowiedź: sprzedawca z Polski', {}, { zakup_z_zagranicy: 'nie' }, null],
    ['odpowiedź poprawia źle odczytany kraj', {}, { seller_country: 'DE', zakup_z_zagranicy: 'nie' }, null],
    ['koszt w złotych bez kraju ze stawką „zw”', { vat_rate: 'zw' }, { currency: 'PLN' }, null],
    ['koszt wpisany ręcznie, bez odczytu', { ocr_extracted_data: null, vat_rate: null }, {}, null],
    ['obca waluta bez kraju i bez odpowiedzi', { vat_rate: '0' }, {}, 'pytanie'],
    ['stawka „oo” w złotych bez kraju', { vat_rate: 'oo' }, { currency: 'PLN' }, 'pytanie'],
    ['stawka „np” w złotych bez kraju', {}, { currency: 'PLN' }, 'pytanie'],
    ['dziesięć cyfr, które nie są polskim NIP', { seller_nip: '0123456780' }, {}, 'pytanie'],
    ['kraj spoza UE', {}, { seller_country: 'US' }, 'zakup'],
    ['firma z Irlandii z polskim NIP', { seller_nip: POLSKI_NIP }, { seller_country: 'IE' }, 'zakup'],
    ['odpowiedź: spoza Polski, koszt w złotych', { vat_rate: null }, { currency: 'PLN', zakup_z_zagranicy: 'tak' }, 'zakup'],
  ] as [string, Partial<Koszt>, Record<string, unknown>, string | null][])('%s: %o %o', (_nazwa, pola, odczyt, oczekiwane) => {
    expect(rozpoznajZakupZZagranicy(doRozpoznania(pola, odczyt))).toBe(oczekiwane);
  });

  it.each([
    ['koszt ręczny bez VAT i bez NIP', { ocr_extracted_data: null, vat_rate: null }, {}, true],
    ['po odpowiedzi', { seller_nip: POLSKI_NIP }, { currency: 'PLN', zakup_z_zagranicy: 'nie' }, true],
    ['kraj kupującego wzięty za kraj sprzedawcy', {}, { seller_country: 'PL', vat_amount: 0 }, true],
    ['VAT, którego nie ma, widziany przez odczyt i wyzerowany', {}, { seller_country: 'IE', vat_amount: 46 }, true],
    ['NIP kupującego wzięty za NIP sprzedawcy', { seller_nip: POLSKI_NIP }, {}, true],
    ['polska firma z NIP, w złotych', { seller_nip: POLSKI_NIP }, { currency: 'PLN' }, false],
    ['zwykła faktura z VAT, w złotych', { vat_amount: 23 }, { currency: 'PLN' }, false],
    ['koszt z KSeF', { source: 'ksef_inbox', ksef_invoice_id: 'k1' }, {}, false],
  ] as [string, Partial<Koszt>, Record<string, unknown>, boolean][])('pole przy koszcie, %s: %o %o', (_nazwa, pola, odczyt, widac) => {
    expect(czyPytacOSprzedawce(doRozpoznania(pola, odczyt))).toBe(widac);
  });
});

describe('dzień usługi albo dostawy', () => {
  it('odczyt zdjęcia: dzień usługi jest opcjonalny, a zły zapis go pomija zamiast odrzucić dokument', () => {
    const dokument = {
      seller_name: 'Ads Ireland Ltd', seller_nip: null, seller_address: null, document_number: 'IE-77', document_type: 'invoice', issue_date: '2027-01-03',
      currency: 'EUR', net_amount: 200, vat_amount: 0, gross_amount: 200, vat_rate: 'np', line_items: null, ocr_confidence: 0.9, notes: null,
    };
    expect(extractedInvoiceSchema.parse(dokument).service_date).toBeUndefined();
    expect(extractedInvoiceSchema.parse({ ...dokument, service_date: '2026-12-31' }).service_date).toBe('2026-12-31');
    for (const zly of [null, '12/2026', '2026-12-32']) expect(extractedInvoiceSchema.parse({ ...dokument, service_date: zly }).service_date).toBeUndefined();
  });
});

describe('formularz kosztu', () => {
  it('obca waluta bez kraju: pytanie ze skutkiem, a wybrana odpowiedź idzie do zapisu', async () => {
    await pokaz(koszt());
    expect(lista()!.value).toBe('');
    expect(host.textContent).toContain('Bez odpowiedzi czynny podatnik VAT nie ma kwot VAT');
    await wybierz('nie');
    expect(host.textContent).not.toContain('Bez odpowiedzi');
    expect(await zapisz()).toMatchObject({ sellerAbroad: 'nie' });
  });

  it('bez wyboru zapis nie udaje odpowiedzi, a kraj z dokumentu ustawia „Tak”, które można poprawić', async () => {
    await pokaz(koszt());
    expect(await zapisz()).not.toHaveProperty('sellerAbroad');
    act(() => root.unmount());
    root = createRoot(host);
    await pokaz(koszt({ ocr_extracted_data: { ...ODCZYT, seller_country: 'IE' } }));
    expect(lista()!.value).toBe('tak');
    expect(await zapisz()).not.toHaveProperty('sellerAbroad');
    await wybierz('nie');
    expect(await zapisz()).toMatchObject({ sellerAbroad: 'nie' });
  });

  it('źle odczytany dzień usługi da się poprawić i usunąć, a bez zmiany nie idzie do zapisu', async () => {
    await pokaz(koszt({ ocr_extracted_data: { ...ODCZYT, service_date: '2026-10-12' } }));
    const pole = host.querySelector<HTMLInputElement>('#expense-service-date')!;
    const wpisz = (v: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole, v);
        pole.dispatchEvent(new Event('input', { bubbles: true }));
      });
    expect(pole.value).toBe('2026-10-12');
    expect(await zapisz()).not.toHaveProperty('serviceDate');
    await wpisz('2027-01-12');
    expect(await zapisz()).toMatchObject({ serviceDate: '2027-01-12' });
    await wpisz('');
    expect(await zapisz()).toMatchObject({ serviceDate: null });
  });

  it.each([
    ['klient firmy z biurem', koszt(), false],
    ['polski NIP w złotych', koszt({ seller_nip: POLSKI_NIP, ocr_extracted_data: { currency: 'PLN' } }), true],
    ['VAT na dokumencie w złotych', koszt({ vat_amount: 80, ocr_extracted_data: { currency: 'PLN' } }), true],
    ['koszt z KSeF', koszt({ source: 'ksef_inbox', ksef_invoice_id: 'f-1' }), true],
  ])('%s: bez pytania', async (_nazwa, expense, pytaj) => {
    await pokaz(expense, pytaj);
    expect(lista()).toBeNull();
  });
});

it.each([
  ['firma bez biura', { stan: 'zwykly', maBiuro: false, mozeZmienic: true, mozeZamknac: true }, true],
  ['pracownik bez roli', { stan: 'zwykly', maBiuro: false, mozeZmienic: false, mozeZamknac: false }, false],
  ['klient firmy z biurem', { stan: 'zwykly', maBiuro: true, mozeZmienic: true, mozeZamknac: false }, false],
  ['pracownik biura poprawia źle odczytany kraj', { stan: 'zwykly', maBiuro: true, mozeZmienic: true, mozeZamknac: true }, true],
  ['samochód z UE', { stan: 'czeka', maBiuro: false, mozeZmienic: true, mozeZamknac: true }, false],
  ['koszt z KSeF', null, false],
] as const)('kto widzi pole: %s', (_nazwa, pojazd, widzi) => expect(czyPokazacPoleSprzedawcy(pojazd)).toBe(widzi));

describe('zapis odpowiedzi', () => {
  const supabase = {
    rpc: m.rpc,
    from: () => {
      let zmiana: Record<string, unknown> | null = null;
      const q = {
        select: () => q, eq: () => q,
        update: (p: Record<string, unknown>) => { zmiana = p; m.zapis.push(p); return q; },
        maybeSingle: async () => ({ data: zmiana ? { id: 'k-1' } : m.wiersz, error: null }),
      };
      return q;
    },
  };
  const odpowiedz = (updates: Record<string, unknown>) =>
    reviewExpense({ supabase, userId: 'u-1', tenantId: 'firma-a' } as unknown as ExpenseReviewContext, 'k-1', updates);

  it('dochodzi obok odczytu dokumentu i zostawia ślad w dzienniku', async () => {
    m.wiersz = koszt() as unknown as Record<string, unknown>;
    expect(await odpowiedz({ sellerAbroad: 'tak' })).toEqual({ success: true });
    expect(m.zapis[0]!.ocr_extracted_data).toEqual({ ...ODCZYT, zakup_z_zagranicy: 'tak', service_date: null });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'expense.foreign_purchase_changed', entityId: 'k-1',
      metadata: { rozpoznanie: 'pytanie', z: { odpowiedz: null, dzienUslugi: null }, na: { odpowiedz: 'tak', dzienUslugi: null } },
    }));
  });

  it.each(['2027-01-12', null])('dzień usługi %s zastępuje odczytany, odpowiedź zostaje', async (serviceDate) => {
    m.wiersz = koszt({ ocr_extracted_data: { ...ODCZYT, zakup_z_zagranicy: 'tak', service_date: '2026-10-12' } }) as unknown as Record<string, unknown>;
    expect(await odpowiedz({ serviceDate })).toEqual({ success: true });
    expect(m.zapis[0]!.ocr_extracted_data).toEqual({ ...ODCZYT, zakup_z_zagranicy: 'tak', service_date: serviceDate });
    expect(m.audit).toHaveBeenCalledTimes(1);
  });

  it('koszt ręczny bez odczytu dostaje samo pole', async () => {
    m.wiersz = koszt({ source: 'manual', ocr_extracted_data: null }) as unknown as Record<string, unknown>;
    await odpowiedz({ sellerAbroad: 'tak' });
    expect(m.zapis[0]!.ocr_extracted_data).toEqual({ zakup_z_zagranicy: 'tak', service_date: null });
  });

  it('razem z potwierdzeniem złotych: zostają oba ślady', async () => {
    m.wiersz = koszt({ is_deductible: false, ocr_extracted_data: { currency: 'AED', gross_amount: 200 } }) as unknown as Record<string, unknown>;
    expect(await odpowiedz({ sellerAbroad: 'nie', confirmPlnAmounts: true, category_label: 'Podróże służbowe' })).toEqual({ success: true });
    expect(m.zapis[0]!.ocr_extracted_data).toMatchObject({ currency: 'AED', zakup_z_zagranicy: 'nie', pln_confirmation: { confirmed_by: 'u-1' } });
  });

  it.each([
    ['bez odpowiedzi', { notes: 'x' }],
    ['ponowienie tej samej', { sellerAbroad: 'tak' }],
    ['wartość spoza listy', { sellerAbroad: true }],
    ['dzień, którego nie ma w kalendarzu', { serviceDate: '2027-02-30' }],
  ])('%s: odczytu nie rusza i nie pisze do dziennika', async (_nazwa, updates) => {
    m.wiersz = koszt({ ocr_extracted_data: { ...ODCZYT, zakup_z_zagranicy: 'tak' } }) as unknown as Record<string, unknown>;
    expect(await odpowiedz(updates)).toEqual({ success: true });
    expect(m.zapis[0]).not.toHaveProperty('ocr_extracted_data');
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('od wyboru w formularzu przez prawdziwą akcję serwera do bazy', async () => {
    const { reviewExpenseAction } = await vi.importActual<typeof import('@/app/actions/expenses')>('@/app/actions/expenses');
    m.sesja.mockResolvedValue({ supabase, user: { id: 'u-1' }, tenantId: 'firma-a', role: 'owner' });
    m.review.mockImplementation(reviewExpenseAction);
    m.wiersz = koszt() as unknown as Record<string, unknown>;
    await pokaz(koszt());
    await wybierz('tak');
    await zapisz();
    expect(m.zapis[0]!.ocr_extracted_data).toMatchObject({ ...ODCZYT, zakup_z_zagranicy: 'tak' });
  });

  it.each([
    ['klient firmy z biurem', STAN({ ma_biuro: true, moze_zamknac: false }), 'refused'],
    ['pracownik bez roli', STAN({ moze_zmienic: false, moze_zamknac: false }), 'refused'],
    ['samochód z UE', STAN({ stan: 'czeka' }), 'refused'],
    ['błąd odczytu uprawnień', { data: null, error: { message: 'x' } }, 'read_failed'],
  ])('%s: serwer odmawia i niczego nie zapisuje', async (_nazwa, stan, reason) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.rpc.mockResolvedValue(stan);
    m.wiersz = koszt() as unknown as Record<string, unknown>;
    for (const zmiana of [{ sellerAbroad: 'nie' }, { serviceDate: '2027-01-12' }]) {
      expect(await odpowiedz(zmiana)).toMatchObject({ success: false, reason });
    }
    expect(m.zapis).toEqual([]);
    // Zwykła poprawka kosztu nie pyta o te uprawnienia.
    m.rpc.mockClear();
    expect(await odpowiedz({ notes: 'x' })).toEqual({ success: true });
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('koszt z KSeF odrzuca to pole', async () => {
    m.wiersz = koszt({ source: 'ksef_inbox', ksef_invoice_id: 'f-1' }) as unknown as Record<string, unknown>;
    expect(await odpowiedz({ sellerAbroad: 'tak' })).toMatchObject({ success: false, reason: 'invalid' });
    expect(m.zapis).toEqual([]);
  });
});
