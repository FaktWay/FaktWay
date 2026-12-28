// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MemoryTables, Row } from './helpers/baza-w-pamieci';

/**
 * Z-156 (R-0108-v1): pole „VAT do odliczenia” w formularzu kosztu i przy wpisie ręcznym.
 * Prawdziwe: formularz, `wczytajPoleOdliczenia`, `reviewExpense`, eksport i deklaracja. Atrapy: baza w pamięci, funkcje bazy, magazyn, sesja.
 */
const m = vi.hoisted(() => ({ tables: {} as MemoryTables, xml: '', bezDziennika: false, dziennikUkryty: false, fakturaUkryta: false, awaria: false, wyslane: [] as Record<string, unknown>[], recznie: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

async function klient() {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return {
    // Klient z sesji: baza może nie pokazać dziennika albo faktury, wtedy zwraca pustą listę bez błędu.
    ...memoryClient({ ...m.tables, ...(m.dziennikUkryty ? { audit_logs: [] } : {}), ...(m.fakturaUkryta ? { invoices: [] } : {}) }),
    rpc: async (nazwa: string, args: { p_patch?: Row }) => {
      if (nazwa === 'pojazd_z_ue_stan') return { data: [{ stan: 'zwykly', ma_biuro: false, moze_zmienic: true, moze_zamknac: true }], error: null };
      if (nazwa === 'review_ksef_expense') Object.assign(m.tables.expenses![0]!, args.p_patch, { updated_at: 'po-zapisie' });
      return { data: 'k-1', error: null };
    },
  };
}
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: m.toast }));
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => ({ ...memoryClient(m.tables), rpc: async (n: string, a: { p_patch?: Row }) => (await klient()).rpc(n, a) }) };
});
vi.mock('@/lib/supabase/server', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => memoryClient(m.tables, { failInsertInto: m.bezDziennika ? ['audit_logs'] : [] }), createClient: klient };
});
vi.mock('@/lib/storage/r2', () => ({ downloadFromR2: async () => (m.awaria ? Promise.reject(new Error('magazyn')) : Buffer.from(m.xml)) }));
vi.mock('@/lib/categorization', () => ({ learnFromCorrection: vi.fn(), categorizeExpense: vi.fn(), DEFAULT_CATEGORIZATION: {} }));
vi.mock('@/lib/biuro/opisany-koszt', () => ({ oznaczOpisanyKoszt: vi.fn() }));
vi.mock('@/lib/expenses/srodek-trwaly-dane', async (orig) => ({ ...(await orig<object>()), odmowaZmianyKosztu: async () => null }));
vi.mock('@/app/actions/expenses', () => ({
  deleteExpenseAction: vi.fn(),
  createManualExpenseAction: m.recznie,
  reviewExpenseAction: async (id: string, zmiany: Record<string, unknown>) => {
    m.wyslane.push(zmiany);
    const { reviewExpense } = await import('@/lib/expenses/review');
    return reviewExpense({ supabase: (await klient()) as never, userId: 'u-1', tenantId: 'firma-a' }, id, zmiany);
  },
}));

import { ExpenseEditForm } from '@/components/expenses/expense-edit-form';
import { ManualExpenseForm } from '@/components/expenses/manual-expense-form';
import { kpirCostAmount } from '@/lib/categorization/kpir-cost';
import { getCosts } from '@/lib/dashboard/costs';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { vatPurchases } from '@/lib/exports/jpk-v7m-generator';
import { manualExpenseSchema } from '@/lib/expenses/manual-expense';
import { bladOdliczenia, zdanieMinionyMiesiac, ZDANIE_BEZ_ODLICZENIA, ZDANIE_OBCA_WALUTA, ZDANIE_SPRAWDZ_ZERO } from '@/lib/expenses/odliczenie-vat';
import { dziennikPamietaDecyzje, wczytajPoleOdliczenia } from '@/lib/expenses/odliczenie-vat-dane';
import { reviewExpense } from '@/lib/expenses/review';

const T = 'firma-a';
const koszt = (o: Row = {}): Row => ({
  id: 'k-1', tenant_id: T, source: 'ksef_inbox', ksef_invoice_id: 'f-1', seller_name: 'Hotel Testowy', seller_nip: '5260001246', document_number: 'FV/12/2026',
  document_type: 'invoice', issue_date: '2026-11-12', net_amount: 300, vat_amount: 24, gross_amount: 324, vat_deductible_amount: 0, vat_rate: '8',
  kpir_column: 'col_13', category_label: 'Podróże służbowe', categorization_method: 'manual', categorization_confidence: null, is_deductible: true,
  is_reviewed: false, notes: null, ocr_extracted_data: null, updated_at: 'przed', created_at: '2026-11-12T10:00:00Z', ...o,
});
const zeZdjecia = (o: Row = {}): Row => koszt({ source: 'ocr_photo', ksef_invoice_id: null, ocr_extracted_data: { currency: 'PLN' }, ...o });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  Object.assign(m, { xml: '', wyslane: [], bezDziennika: false, dziennikUkryty: false, fakturaUkryta: false, awaria: false });
  m.recznie.mockReset().mockResolvedValue({ success: true, expenseId: 'k-9', duplicate: false });
  m.tables = {
    expenses: [koszt()], tenants: [{ id: T, vat_exemption_basis: null }], audit_logs: [], zakupy_z_zagranicy: [], flo_proposals: [],
    invoices: [{ id: 'f-1', tenant_id: T, direction: 'incoming', ksef_status: 'accepted', ksef_environment: 'test', currency: 'PLN', issue_date: '2026-11-12', ksef_number: 'n', xml_storage_path: null }],
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllEnvs();
});

const wBazie = () => m.tables.expenses![0]!;
const pole = (id: string) => host.querySelector<HTMLInputElement>(`#${id}`);
const ODLICZENIE = 'expense-vat-deductible';
/** Otwiera formularz tak jak strona kosztu: pole wczytuje `wczytajPoleOdliczenia`. */
async function otworz(waluta = 'PLN', teraz?: Date) {
  const { czytajZapisZakupu } = await import('@/lib/expenses/zakup-z-zagranicy');
  const db = (await klient()) as never;
  const odliczenie = await wczytajPoleOdliczenia(db, wBazie() as never, null, await czytajZapisZakupu(db, 'k-1'), teraz);
  await act(async () => {
    root.render(<ExpenseEditForm key={Math.random()} expense={wBazie() as never} photoUrl={null} ksefCurrency={waluta} odliczenie={odliczenie} />);
  });
}
async function wpisz(id: string, tekst: string) {
  const el = pole(id)!;
  await act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, tekst);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
async function zapisz() {
  await act(async () => {
    [...host.querySelectorAll('button')].find((b) => /^(Zaakceptuj|Zapisz zmiany)$/.test(b.textContent?.trim() ?? ''))!.click();
    await new Promise((r) => setTimeout(r, 30));
  });
}
const zakupyJpk = async () => {
  const dane = await fetchInvoicesForExport({ tenantId: T, periodStart: '2026-11-01', periodEnd: '2026-11-30', direction: 'issued', okresVat: true, includeExpenses: true });
  return vatPurchases(dane.expenses ?? []).map((e) => e.vatDeductibleAmount);
};
const zmien = async (zmiany: Parameters<typeof reviewExpense>[2]) => reviewExpense({ supabase: (await klient()) as never, userId: 'u-1', tenantId: T }, 'k-1', zmiany);

describe('formularz kosztu', () => {
  it('hotel: 0,00 zł ze zdaniem, a wpisane 24,00 zł wraca do odliczenia i do JPK_V7M, także po ponownym otwarciu', async () => {
    await otworz();
    expect(pole(ODLICZENIE)!.value).toBe('0');
    expect(host.textContent).toContain(ZDANIE_BEZ_ODLICZENIA);
    expect(await zakupyJpk()).toEqual([]);

    await wpisz(ODLICZENIE, '24');
    expect(host.textContent).not.toContain(ZDANIE_BEZ_ODLICZENIA);
    await zapisz();
    expect(wBazie().vat_deductible_amount).toBe(24);
    expect(await zakupyJpk()).toEqual([24]);
    expect(m.tables.audit_logs).toMatchObject([{ action: 'expense.vat_deduction_set', entity_id: 'k-1', metadata: { vatDeductibleAmount: 24, before: 0 } }]);

    // Decyzja człowieka zostaje: formularz nie proponuje 0,00 zł drugi raz i niczego nie wysyła.
    await otworz();
    expect(pole(ODLICZENIE)!.value).toBe('24');
    await zapisz();
    expect(m.wyslane.at(-1)).not.toHaveProperty('vat_deductible_amount');
    expect(wBazie().vat_deductible_amount).toBe(24);
    await otworz();
    await wpisz(ODLICZENIE, '10.5');
    await zapisz();
    expect(await zakupyJpk()).toEqual([10.5]);
  });

  it('koszt sprzed zmiany: kwoty zostają do zapisu, formularz proponuje 0,00 zł ze zdaniem, a zapis je ustawia', async () => {
    m.tables.expenses = [koszt({ vat_deductible_amount: 24 })];
    await otworz();
    expect(await zakupyJpk()).toEqual([24]);
    expect(pole(ODLICZENIE)!.value).toBe('0');
    expect(host.textContent).toContain(ZDANIE_BEZ_ODLICZENIA);
    expect(host.textContent).toContain('zmieni VAT za listopad 2026');
    await zapisz();
    expect(wBazie().vat_deductible_amount).toBe(0);
    expect(await zakupyJpk()).toEqual([]);
  });

  it('zapisane 0,00 zł, które już nie pasuje do pozycji (albo z okresu zwolnienia z VAT): program nie podnosi kwoty, wpisuje ją człowiek', async () => {
    m.tables.expenses = [koszt({ is_reviewed: true })];
    m.tables.invoices![0]!.xml_storage_path = 'x.xml';
    m.xml = '<Faktura><Fa><FaWiersz><P_7>Wynajem sali</P_7></FaWiersz></Fa></Faktura>';
    await otworz();
    expect(pole(ODLICZENIE)!.value).toBe('0');
    expect(host.textContent).toContain(ZDANIE_SPRAWDZ_ZERO);
    await wpisz('expense-category', 'Delegacje');
    await zapisz();
    expect(wBazie()).toMatchObject({ category_label: 'Delegacje', vat_deductible_amount: 0 });
    await otworz();
    await wpisz(ODLICZENIE, '24');
    await zapisz();
    expect(wBazie().vat_deductible_amount).toBe(24);
  });

  it('koszt niewidoczny w sesji: dziennika nikt nie czyta, wynik to „nie wiadomo”', async () => {
    m.tables.expenses = [zeZdjecia({ vat_deductible_amount: 24 })];
    const obcy = { ...wBazie(), tenant_id: 'firma-b' };
    m.tables.tenants!.push({ id: 'firma-b', vat_exemption_basis: null });
    expect(await wczytajPoleOdliczenia((await klient()) as never, obcy as never, null, null)).toEqual({ pozycje: [], ustalone: true });
    expect(await wczytajPoleOdliczenia((await klient()) as never, wBazie() as never, null, null)).toEqual({ pozycje: [], ustalone: false });
  });

  it('hotel sprzed zmiany: VAT zmieniony na 30,00 zł i wpisane 30,00 zł to decyzja, więc zostaje po zapisie innego pola', async () => {
    m.tables.expenses = [koszt({ vat_deductible_amount: 24 })];
    await otworz();
    await wpisz('expense-vat', '30');
    await wpisz(ODLICZENIE, '30');
    await zapisz();
    expect(m.tables.audit_logs).toMatchObject([{ action: 'expense.vat_deduction_set', metadata: { vatDeductibleAmount: 30, before: 24 } }]);
    await otworz();
    await wpisz('expense-category', 'Delegacje');
    await zapisz();
    expect(wBazie()).toMatchObject({ category_label: 'Delegacje', vat_deductible_amount: 30 });
  });

  it('zdjęcie w walucie bez kursu: po potwierdzeniu złotych formularz nie wysyła odliczenia, serwer wpisuje 0,00 zł', async () => {
    m.tables.expenses = [zeZdjecia({ seller_name: 'Drukarnia Testowa', vat_deductible_amount: 5, is_deductible: false, ocr_extracted_data: { currency: 'AED' } })];
    await otworz();
    expect(pole(ODLICZENIE)).toBeNull();
    const zgoda = [...host.querySelectorAll('label')].find((l) => l.textContent?.includes('są w złotych'))!.querySelector<HTMLElement>('[role="checkbox"]')!;
    await act(async () => zgoda.click());
    expect(pole(ODLICZENIE)!.value).toBe('0');
    await zapisz();
    expect(m.wyslane.at(-1)).not.toHaveProperty('vat_deductible_amount');
    expect(wBazie().vat_deductible_amount).toBe(0);
  });

  it('osoba, która nie widzi dziennika (np. biuro przy koszcie klienta): decyzja człowieka zostaje, a zapis innego pola jej nie rusza', async () => {
    m.tables.expenses = [koszt({ vat_deductible_amount: 24 })];
    m.tables.audit_logs = [{ id: 'w-1', tenant_id: T, entity_type: 'expense', entity_id: 'k-1', action: 'expense.vat_deduction_set', metadata: { vatDeductibleAmount: 24 } }];
    m.dziennikUkryty = true;
    expect((await (await klient()).from('audit_logs').select('id')).data).toEqual([]);
    await otworz();
    expect(pole(ODLICZENIE)!.value).toBe('24');
    await wpisz('expense-category', 'Delegacje');
    await zapisz();
    expect(wBazie()).toMatchObject({ category_label: 'Delegacje', vat_deductible_amount: 24 });
  });

  it.each([
    ['dziennik zawiódł, więc nie wiadomo', [], '24'],
    ['decyzja w samym wpisie o koszcie', [{ vatDeductibleSet: true }], '24'],
    ['koszt sprzed zmiany, bez decyzji', [{ documentType: 'invoice' }], '0'],
  ])('ręczny koszt z hotelu z 24,00 zł, %s: zapis innego pola zostawia %j, pole %s zł', async (_opis, wpisy, oczekiwane) => {
    m.tables.expenses = [koszt({ source: 'manual', ksef_invoice_id: null, vat_deductible_amount: 24 })];
    m.tables.audit_logs = wpisy.map((metadata, i) => ({ id: `w-${i}`, tenant_id: T, entity_type: 'expense', entity_id: 'k-1', action: 'expense.created_manually', metadata }));
    await otworz();
    expect(pole(ODLICZENIE)!.value).toBe(oczekiwane);
    await wpisz('expense-category', 'Delegacje');
    await zapisz();
    expect(wBazie()).toMatchObject({ category_label: 'Delegacje', vat_deductible_amount: Number(oczekiwane) });
  });

  it('kwotę odliczenia zapisują tylko znane miejsca (na tym opiera się `czyUstalone`)', () => {
    const pliki = (katalogi: string[], wzor: RegExp) => katalogi
      .flatMap((k) => readdirSync(k, { recursive: true, encoding: 'utf8' }).filter((p) => /\.(tsx?|sql)$/.test(p)).map((p) => `${k}/${p}`))
      .filter((p) => wzor.test(readFileSync(p, 'utf8'))).sort();
    const zapis = pliki(['app', 'lib'], /from\(\s*['"]expenses['"][^;]{0,60}?\)\s*\.(insert|update|upsert)\(/).filter((p) => readFileSync(p, 'utf8').includes('vat_deductible_amount'));
    expect(zapis).toEqual(['lib/expenses/odliczenie-vat-ksef.ts', 'lib/expenses/review.ts', 'lib/jobs/runners/auto-categorize-inbox.ts', 'lib/jobs/runners/process-ocr.ts']);
    const baza = pliki(['supabase/migrations'], /(?:UPDATE\s+public\.expenses(?:(?!;)[\s\S])*?vat_deductible_amount\s*=|INSERT INTO public\.expenses(?:(?!;)[\s\S])*?vat_deductible_amount)/i);
    expect(baza.map((p) => p.split('/').pop()!.slice(0, 5))).toEqual(['00127', '00212', '00295']); // 00212 i 00295 to `expense_create_manual` (wpis ręczny)
  });

  it('zdanie o korekcie JPK_V7M: tylko przy koszcie z miesiąca, który się skończył', () => {
    expect(zdanieMinionyMiesiac('2026-11-30', '2026-12-01')).toContain('listopad 2026');
    expect(zdanieMinionyMiesiac('2026-12-01', '2026-12-31')).toBeNull();
  });

  it('po roku dziennik nie pamięta decyzji, więc formularz nie proponuje 0,00 zł i zapis zostawia kwotę', async () => {
    m.tables.expenses = [koszt({ vat_deductible_amount: 24 })];
    await otworz('PLN', new Date('2027-12-28T10:00:00Z'));
    expect(pole(ODLICZENIE)!.value).toBe('24');
    await zapisz();
    expect(wBazie().vat_deductible_amount).toBe(24);
    expect(dziennikPamietaDecyzje('2026-11-12T10:00:00Z', new Date('2027-12-25T10:00:00Z'))).toBe(true);
    expect(dziennikPamietaDecyzje('2027-05-10T10:00:00Z', new Date('2028-05-09T10:00:00Z'))).toBe(true);
    expect(dziennikPamietaDecyzje('2027-05-10T10:00:00Z', new Date('2028-05-11T10:00:00Z'))).toBe(false);
  });

  it('poprawiona nazwa sprzedawcy: hotel dostaje 0,00 zł, a w drugą stronę kwotę wpisuje człowiek', async () => {
    m.tables.expenses = [zeZdjecia({ seller_name: 'H0tel Testowy', vat_deductible_amount: 24 })];
    await otworz();
    expect(pole(ODLICZENIE)!.value).toBe('24');
    await wpisz('expense-vat', '30');
    await wpisz('expense-seller-name', 'Hotel Testowy');
    expect(pole(ODLICZENIE)!.value).toBe('0');
    expect(host.textContent).toContain(ZDANIE_BEZ_ODLICZENIA);
    await zapisz();
    expect(wBazie()).toMatchObject({ seller_name: 'Hotel Testowy', vat_amount: 30, vat_deductible_amount: 0 });
    expect(m.tables.audit_logs).toEqual([]); // zatwierdzona propozycja to nie osobna decyzja

    await otworz();
    await wpisz('expense-seller-name', 'Drukarnia Testowa');
    expect(pole(ODLICZENIE)!.value).toBe('0');
    await wpisz(ODLICZENIE, '30');
    await zapisz();
    expect(wBazie().vat_deductible_amount).toBe(30);
  });

  it('osoba nie widzi faktury z KSeF albo pliku nie da się odczytać: pole pokazuje zapisaną kwotę i niczego nie proponuje', async () => {
    for (const ukryta of [true, false]) {
      m.tables.expenses = [koszt({ vat_deductible_amount: 24 })];
      m.fakturaUkryta = ukryta;
      m.tables.invoices![0]!.xml_storage_path = 'x.xml';
      m.awaria = !ukryta;
      const db = (await klient()) as never;
      expect(await wczytajPoleOdliczenia(db, wBazie() as never, null, null)).toEqual({ pozycje: null, ustalone: true });
      await otworz();
      expect(pole(ODLICZENIE)!.value).toBe('24');
      await zapisz();
      expect(wBazie().vat_deductible_amount).toBe(24);
    }
  });

  it('z samego żądania, VAT z 0,00 zł na 24,00 zł przy koszcie z KSeF: rozstrzyga pozycja z pliku', async () => {
    m.tables.invoices![0]!.xml_storage_path = 'x.xml';
    for (const [pozycja, oczekiwane] of [['Wynajem sali', 24], ['Usługa noclegowa', 0]] as const) {
      m.xml = `<Faktura><Fa><FaWiersz><P_7>${pozycja}</P_7></FaWiersz></Fa></Faktura>`;
      m.tables.expenses = [koszt({ vat_amount: 0 })];
      await zmien({ vat_amount: 24 });
      expect(wBazie()).toMatchObject({ vat_amount: 24, vat_deductible_amount: oczekiwane });
    }
  });

  it('wynajem sali w hotelu z pliku KSeF: bez propozycji, zapis nie rusza odliczenia', async () => {
    m.tables.expenses = [koszt({ vat_deductible_amount: 24 })];
    m.tables.invoices![0]!.xml_storage_path = 'x.xml';
    m.xml = '<Faktura><Fa><FaWiersz><P_7>Wynajem sali</P_7></FaWiersz></Fa></Faktura>';
    await otworz();
    expect(pole(ODLICZENIE)!.value).toBe('24');
    await zapisz();
    expect(wBazie().vat_deductible_amount).toBe(24);
  });

  it('zmiana samego VAT zachowuje proporcję i nie jest osobną decyzją', async () => {
    m.tables.expenses = [koszt({ seller_name: 'Drukarnia Testowa', vat_deductible_amount: 12 })];
    await otworz();
    await wpisz('expense-vat', '30');
    expect(pole(ODLICZENIE)!.value).toBe('15');
    await zapisz();
    expect(wBazie()).toMatchObject({ vat_amount: 30, vat_deductible_amount: 15 });
    expect(m.tables.audit_logs).toEqual([]);
  });

  it('faktura z KSeF w euro: zmiana samego VAT liczy się tak samo w polu i na serwerze', async () => {
    const slad = { source: 'ksef_inbox', currency: 'EUR', fx: { currency: 'EUR', mid: 4.25, tableNo: '219/A/NBP/2026', effectiveDate: '2026-11-10', appliedFor: '2026-11-12' } };
    m.tables.invoices![0]!.currency = 'EUR';
    for (const [zapisane, pokazane] of [[12, 15], [0, 0]] as const) {
      m.tables.expenses = [koszt({ vat_deductible_amount: zapisane, is_deductible: false, ocr_extracted_data: slad })];
      await otworz('EUR');
      await wpisz('expense-vat', '30');
      expect(pole(ODLICZENIE)!.value).toBe(String(pokazane));
      // Z-179: po potwierdzeniu złotych kwoty muszą się zgadzać, więc sam VAT bez brutto nie przechodzi.
      expect(await zmien({ vat_amount: 30, is_deductible: false, confirmForeignCurrencyReview: true })).toMatchObject({ success: false, error: 'Netto i VAT muszą dawać kwotę brutto.' });
      expect(wBazie().vat_amount).toBe(24);
      expect(await zmien({ vat_amount: 30, gross_amount: 330, is_deductible: false, confirmForeignCurrencyReview: true })).toMatchObject({ success: true });
      expect(wBazie().vat_deductible_amount).toBe(pokazane);
    }
    expect(m.tables.audit_logs).toEqual([]);
  });

  it.each([
    ['z KSeF', koszt(), 10, 314],
    ['ze zdjęcia', zeZdjecia(), 10, 314],
    ['ze zdjęcia, cały VAT', zeZdjecia(), 24, 300],
    ['ze zdjęcia, bez odliczenia', zeZdjecia({ vat_deductible_amount: 24 }), 0, 324],
  ])('koszt %s: VAT, którego się nie odlicza, wchodzi do kosztu w KPiR', async (_opis, wiersz, kwota, wKpir) => {
    m.tables.expenses = [{ ...wiersz }];
    expect(await zmien({ vat_deductible_amount: kwota })).toEqual({ success: true });
    expect(kpirCostAmount(wBazie() as never)).toBe(wKpir);
    const [wpis] = await getCosts((await klient()) as never, T, { from: '2026-11-01', toExclusive: '2026-12-01' });
    expect(wpis).toMatchObject({ cost: wKpir, outflow: 324, vatDeductible: kwota });
  });

  it.each([
    ['z KSeF', koszt()],
    ['ze zdjęcia', zeZdjecia()],
  ])('korekta na minus %s: część VAT ze znakiem minus idzie z formularza do JPK_V7M i do KPiR', async (_opis, wiersz) => {
    m.tables.expenses = [{ ...wiersz, net_amount: -300, vat_amount: -24, gross_amount: -324 }];
    await otworz();
    await wpisz(ODLICZENIE, '-10');
    await zapisz();
    expect(wBazie()).toMatchObject({ is_reviewed: true, vat_deductible_amount: -10 });
    expect(await zakupyJpk()).toEqual([-10]);
    expect(kpirCostAmount(wBazie() as never)).toBe(-314);
  });

  it('dokument w obcej walucie ma 0,00 zł ze zdaniem, dopóki ktoś nie wpisze kwoty', async () => {
    m.tables.expenses = [zeZdjecia({ ocr_extracted_data: { currency: 'EUR', fx: { mid: 4.25 } } })];
    await otworz();
    expect(pole(ODLICZENIE)!.value).toBe('0');
    expect(host.textContent).toContain(ZDANIE_OBCA_WALUTA);
    await wpisz(ODLICZENIE, '24');
    await zapisz();
    expect(wBazie().vat_deductible_amount).toBe(24);
  });

  it.each([
    ['ujemna przy zwykłej fakturze', 24, '-5'],
    ['większa niż VAT', 24, '24.01'],
    ['z innym znakiem niż korekta', -24, '5'],
    ['większa niż VAT korekty', -24, '-30'],
    ['pusta', 24, ''],
  ])('kwota %s: komunikat przy polu i nic nie idzie do zapisu', async (_opis, vat, tekst) => {
    m.tables.expenses = [koszt({ vat_amount: vat, net_amount: vat > 0 ? 300 : -300, gross_amount: vat > 0 ? 324 : -324 })];
    await otworz();
    await wpisz(ODLICZENIE, tekst);
    expect(host.querySelector(`#${ODLICZENIE}-opis [role="alert"]`)?.textContent).toMatch(/VAT do odliczenia/);
    await zapisz();
    expect(m.wyslane).toEqual([]);
  });

  it.each([
    ['firma zwolniona z VAT', () => { m.tables.tenants = [{ id: T, vat_exemption_basis: 'art. 113 ust. 1 ustawy o VAT' }]; }],
    ['paragon bez NIP', () => { m.tables.expenses = [zeZdjecia({ document_type: 'receipt' })]; }],
    ['odpowiedź „obcy VAT”', () => { m.tables.expenses = [zeZdjecia()]; m.tables.zakupy_z_zagranicy = [{ expense_id: 'k-1', odpowiedz: 'obcy_vat', dzien_uslugi: null }]; }],
  ])('%s: pola nie ma, a kwota z samego żądania jest odrzucona', async (_opis, ustaw) => {
    ustaw();
    await otworz();
    expect(pole(ODLICZENIE)).toBeNull();
    expect(await zmien({ vat_deductible_amount: 24 })).toMatchObject({ success: false });
    expect(wBazie().vat_deductible_amount).toBe(0);
  });
});

describe('firma zwolniona podmiotowo poprawia VAT z 0,00 zł (Z-175)', () => {
  const zwolnienie = (vat_exemption_basis: string | null) => { m.tables.tenants = [{ id: T, vat_exemption_basis }]; };
  const ART_113 = 'art. 113 ust. 1 ustawy o VAT';
  /** Faktura na 123,00 zł, w której odczyt nie widział VAT. */
  const BEZ_VAT = { seller_name: 'Drukarnia Testowa', net_amount: 123, vat_amount: 0, gross_amount: 123, vat_deductible_amount: 0 };
  const popraw = async () => {
    await otworz();
    await wpisz('expense-net', '100');
    await wpisz('expense-vat', '23');
    await zapisz();
  };

  it.each([['z KSeF', koszt(BEZ_VAT)], ['ze zdjęcia', zeZdjecia(BEZ_VAT)]])('koszt %s: 0,00 zł odliczenia, w KPiR 123,00 zł, w JPK_V7M nic', async (_opis, wiersz) => {
    zwolnienie(ART_113);
    m.tables.expenses = [{ ...wiersz }];
    await popraw();
    expect(wBazie()).toMatchObject({ is_reviewed: true, net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 0 });
    expect(kpirCostAmount(wBazie() as never)).toBe(123);
    expect(await zakupyJpk()).toEqual([]);
    expect(m.tables.audit_logs).toEqual([]);
    // Pola w firmie zwolnionej nie ma, a kwotę z samego żądania serwer odrzuca.
    expect(await zmien({ vat_deductible_amount: 23 })).toMatchObject({ success: false, reason: 'refused' });
    expect(wBazie().vat_deductible_amount).toBe(0);
    // Następna poprawka liczy się z proporcji, więc zero zostaje.
    await zmien({ vat_amount: 24, gross_amount: 124 });
    expect(wBazie()).toMatchObject({ vat_amount: 24, vat_deductible_amount: 0 });
  });

  it('korekta na minus: 0,00 zł odliczenia, a koszt w KPiR maleje o całe brutto', async () => {
    zwolnienie(ART_113);
    m.tables.expenses = [koszt({ ...BEZ_VAT, net_amount: -123, gross_amount: -123 })];
    expect(await zmien({ net_amount: -100, vat_amount: -23 })).toEqual({ success: true });
    expect(wBazie()).toMatchObject({ vat_amount: -23, vat_deductible_amount: 0 });
    expect(kpirCostAmount(wBazie() as never)).toBe(-123);
  });

  it('faktura z KSeF w euro przeliczona kursem: też 0,00 zł odliczenia', async () => {
    zwolnienie(ART_113);
    m.tables.invoices![0]!.currency = 'EUR';
    const fx = { currency: 'EUR', mid: 4.25, tableNo: '219/A/NBP/2026', effectiveDate: '2026-11-10', appliedFor: '2026-11-12' };
    m.tables.expenses = [koszt({ ...BEZ_VAT, ocr_extracted_data: { source: 'ksef_inbox', currency: 'EUR', fx } })];
    expect(await zmien({ net_amount: 100, vat_amount: 23, confirmForeignCurrencyReview: true })).toEqual({ success: true });
    expect(wBazie()).toMatchObject({ vat_amount: 23, vat_deductible_amount: 0 });
  });

  it.each([['czynny podatnik', null], ['zwolnienie przedmiotowe, które odliczenia innych zakupów nie odbiera', 'art. 43 ust. 1 pkt 29 ustawy o VAT']])('%s: odliczenie jak dotąd', async (_opis, podstawa) => {
    zwolnienie(podstawa);
    m.tables.expenses = [zeZdjecia(BEZ_VAT)];
    await popraw();
    expect(wBazie()).toMatchObject({ vat_amount: 23, vat_deductible_amount: 23 });
    expect(kpirCostAmount(wBazie() as never)).toBe(100);
  });

  // Granica: koszt, który przed poprawką miał VAT, może być z czasu, gdy firma płaciła VAT. Dzisiejsze zwolnienie go nie zmienia.
  it.each([
    ['odliczony w całości', 24, 30],
    ['odliczony w połowie', 12, 15],
    ['bez odliczenia', 0, 0],
  ])('koszt z VAT 24,00 zł, %s, poprawiony na 30,00 zł: ta sama część w firmie dziś zwolnionej i u czynnego podatnika', async (_opis, przed, po) => {
    for (const podstawa of [ART_113, null]) {
      zwolnienie(podstawa);
      m.tables.expenses = [zeZdjecia({ seller_name: 'Drukarnia Testowa', vat_deductible_amount: przed })];
      expect(await zmien({ vat_amount: 30, gross_amount: 330 })).toEqual({ success: true });
      expect(wBazie()).toMatchObject({ vat_amount: 30, vat_deductible_amount: po });
    }
  });

  it.each([['z KSeF', koszt(BEZ_VAT)], ['ze zdjęcia', zeZdjecia(BEZ_VAT)]])('koszt %s, a zwolnienia nie da się odczytać: nic się nie zapisuje, a formularz prosi o ponowną próbę', async (_opis, wiersz) => {
    m.tables.tenants = [];
    m.tables.expenses = [{ ...wiersz }];
    await popraw();
    expect(wBazie()).toEqual(wiersz);
    expect(m.tables.audit_logs).toEqual([]);
    expect(m.toast.error).toHaveBeenLastCalledWith(expect.stringContaining('Spróbuj ponownie za chwilę'));
    // Poprawka, przy której zwolnienie o niczym nie decyduje, zapisuje się dalej: inne pole i VAT kosztu, który VAT już miał.
    expect(await zmien({ category_label: 'Druk', vat_amount: 0 })).toEqual({ success: true }); // formularz wysyła VAT zawsze
    expect(wBazie()).toMatchObject({ category_label: 'Druk', vat_deductible_amount: 0 });
    m.tables.expenses = [{ ...wiersz, vat_amount: 24, vat_deductible_amount: 24 }];
    expect(await zmien({ vat_amount: 30, gross_amount: 153 })).toEqual({ success: true });
    expect(wBazie()).toMatchObject({ vat_amount: 30, vat_deductible_amount: 30 });
  });
});

describe('serwer', () => {
  it.each([-5, 24.01, 10.005, Number.NaN, 'x'])('kwota %s z samego żądania: odmowa', async (kwota) => {
    m.tables.expenses = [zeZdjecia()];
    expect(await zmien({ vat_deductible_amount: kwota as number })).toMatchObject({ success: false, error: expect.stringMatching(/VAT do odliczenia/) });
    expect(wBazie().is_reviewed).toBe(false);
  });

  it.each([['w euro bez kursu', 'EUR'], ['bez znanej waluty', null]])('faktura z KSeF %s: pola nie ma, a kwota z samego żądania jest odrzucona', async (_opis, waluta) => {
    m.tables.invoices![0]!.currency = waluta;
    await otworz(waluta ?? '');
    expect(pole(ODLICZENIE)).toBeNull();
    expect(await zmien({ vat_deductible_amount: 24, is_deductible: false })).toMatchObject({ success: false, error: expect.stringContaining('w złotych') });
    expect(wBazie()).toMatchObject({ vat_deductible_amount: 0, is_reviewed: false });
  });

  it('nieudany wpis w dzienniku: odmowa ze zdaniem, a koszt bez zmian', async () => {
    m.bezDziennika = true;
    for (const wiersz of [koszt(), zeZdjecia()]) {
      m.tables.expenses = [wiersz];
      expect(await zmien({ vat_deductible_amount: 10 })).toMatchObject({ success: false, reason: 'write_failed', error: expect.stringContaining('VAT do odliczenia') });
      expect(wBazie()).toMatchObject({ vat_deductible_amount: 0, is_reviewed: false });
    }
  });

  it('korekta na minus przyjmuje kwotę ze swoim znakiem', () => {
    expect([bladOdliczenia(-10, -24), bladOdliczenia(0, -24), bladOdliczenia(0, 24), bladOdliczenia(24, 24)]).toEqual([null, null, null, null]);
    expect(bladOdliczenia(10, -24)).toContain('Przy korekcie na minus');
  });

  it('VAT poprawiony z 0,00 zł na 24,00 zł: hotel dalej 0,00 zł, zwykła faktura 24,00 zł', async () => {
    m.tables.expenses = [zeZdjecia({ vat_amount: 0 })];
    await zmien({ vat_amount: 24 });
    expect(wBazie()).toMatchObject({ vat_amount: 24, vat_deductible_amount: 0 });
    m.tables.expenses = [zeZdjecia({ vat_amount: 0, seller_name: 'Drukarnia Testowa' })];
    await zmien({ vat_amount: 24 });
    expect(wBazie()).toMatchObject({ vat_amount: 24, vat_deductible_amount: 24 });
  });

  it('zapis z telefonu nie ma tego pola: kwota od człowieka i kwota sprzed zmiany zostają', async () => {
    for (const kwota of [12, 24]) {
      m.tables.expenses = [zeZdjecia({ vat_deductible_amount: kwota })];
      await zmien({ vat_amount: 24, net_amount: 300, gross_amount: 324, category_label: 'Podróże służbowe', is_deductible: true });
      expect(wBazie()).toMatchObject({ is_reviewed: true, vat_deductible_amount: kwota });
    }
  });
});

describe('wpis ręczny', () => {
  const R = 'manual-expense-vat-deductible';
  const wypelnij = async (sprzedawca: string) => {
    await act(async () => { root.render(<ManualExpenseForm tenantId={T} today="2026-11-16" vatExempt={false} />); });
    expect(pole(R)).toBeNull(); // „Inny dokument” odliczenia nie daje
    await wpisz('manual-expense-type', 'invoice');
    await wpisz('manual-expense-seller', sprzedawca);
    await wpisz('manual-expense-net', '300');
    await wpisz('manual-expense-vat', '24');
    await wpisz('manual-expense-category', 'Podróże służbowe');
  };
  const wyslij = () => act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 30));
  });

  it('hotel ma 0,00 zł ze zdaniem, zwykła faktura cały VAT, a bez zmiany pola liczy serwer', async () => {
    await wypelnij('Drukarnia Testowa');
    expect(pole(R)!.value).toBe('24');
    await wpisz('manual-expense-seller', 'Hotel Testowy');
    expect(pole(R)!.value).toBe('0');
    expect(host.textContent).toContain(ZDANIE_BEZ_ODLICZENIA);
    await wyslij();
    expect(m.recznie.mock.calls[0]![0].vatDeductibleAmount).toBeUndefined();
  });

  it('zła kwota ma komunikat przy polu, a dobra idzie do zapisu', async () => {
    await wypelnij('Hotel Testowy');
    await wpisz(R, '30');
    await wyslij();
    expect(host.querySelector(`#${R}-error`)?.textContent).toContain('od 0,00 zł do 24,00 zł');
    expect(m.recznie).not.toHaveBeenCalled();
    await wpisz(R, '10');
    await wyslij();
    expect(m.recznie.mock.calls[0]![0]).toMatchObject({ vatDeductibleAmount: 10 });
  });

  it('zmiana rodzaju dokumentu kasuje wpisaną kwotę razem z polem', async () => {
    await wypelnij('Hotel Testowy');
    await wpisz(R, '30');
    await wpisz('manual-expense-type', 'receipt');
    expect(pole(R)).toBeNull();
    await wyslij();
    expect(m.recznie.mock.calls[0]![0].vatDeductibleAmount).toBeUndefined();
  });

  it('uwaga z serwera (koszt zapisany, wpisu w dzienniku nie ma) trafia do człowieka', async () => {
    m.recznie.mockResolvedValue({ success: true, expenseId: 'k-9', duplicate: false, uwaga: 'Koszt jest zapisany, ale wpis nie trafił do dziennika zmian.' });
    await wypelnij('Drukarnia Testowa');
    await wpisz(R, '10');
    await wyslij();
    expect(m.toast.warning).toHaveBeenCalledWith(expect.stringContaining('dziennika zmian'), expect.anything());
  });

  it('firma zwolniona nie ma pola', async () => {
    await act(async () => { root.render(<ManualExpenseForm tenantId={T} today="2026-11-16" vatExempt />); });
    await wpisz('manual-expense-type', 'invoice');
    expect(pole(R)).toBeNull();
  });

  it('serwer sprawdza kwotę z samego żądania', () => {
    const dane = {
      sellerName: 'Hotel Testowy', sellerNip: '', documentType: 'invoice', documentNumber: '', issueDate: '2026-11-12', netAmount: 300, vatAmount: 24, grossAmount: 324,
      categoryLabel: 'Podróże służbowe', kpirColumn: 'col_13', notes: '', isDeductible: true,
    };
    for (const zla of [-1, 24.5, 'x']) {
      expect(manualExpenseSchema.safeParse({ ...dane, vatDeductibleAmount: zla }).error?.issues[0]?.path).toEqual(['vatDeductibleAmount']);
    }
    expect(manualExpenseSchema.safeParse({ ...dane, vatDeductibleAmount: 24 }).success).toBe(true);
  });
});
