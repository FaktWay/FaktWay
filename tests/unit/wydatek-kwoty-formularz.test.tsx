// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ review: vi.fn(), push: vi.fn(), toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: m.push, refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: m.toast }));
vi.mock('@/app/actions/expenses', () => ({ deleteExpenseAction: vi.fn(), reviewExpenseAction: m.review }));

import { ExpenseEditForm } from '@/components/expenses/expense-edit-form';
import { costInPln } from '@/lib/ocr/currency';
import type { ExpenseRow } from '@/components/expenses/expenses-list';

/** Z-179: kwoty w formularzu zapisanego kosztu. Prawdziwy formularz, atrapa tylko akcji serwera. */

const koszt = (kwoty: Partial<ExpenseRow> = {}): ExpenseRow => ({
  id: 'k-1', tenant_id: 'firma-a', source: 'manual', ksef_invoice_id: null, ocr_job_id: null, ocr_extracted_data: null,
  seller_name: 'Sklep Testowy', seller_nip: null, seller_address: null, document_number: 'FV/1/2026', document_type: 'invoice',
  issue_date: '2026-11-12', net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 23, vat_rate: null,
  kpir_column: 'col_13', category_label: 'Pozostałe wydatki', categorization_method: 'manual', categorization_confidence: null,
  is_deductible: true, is_reviewed: true, notes: null, paid_at: null, payment_account: null, payment_due_date: null,
  payment_split: null, payment_terms: null, source_file_mime: null, source_file_path: null, created_by: null,
  created_at: '2026-11-12T10:00:00Z', updated_at: '2026-11-12T10:00:00Z', ...kwoty,
}) as ExpenseRow;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  for (const f of [m.review, m.push, m.toast.success, m.toast.error]) f.mockReset();
  m.review.mockResolvedValue({ success: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const pokaz = (kwoty: Partial<ExpenseRow> = {}) =>
  act(async () => root.render(<ExpenseEditForm expense={koszt(kwoty)} photoUrl={null} ksefCurrency={null} />));
const pole = (id: string) => host.querySelector<HTMLInputElement>(`#${id}`)!;
const wpisz = (id: string, tekst: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole(id), tekst);
    pole(id).dispatchEvent(new Event('input', { bubbles: true }));
  });
const zapisz = () =>
  act(async () => {
    [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Zapisz zmiany'))!.click();
    await new Promise((r) => setTimeout(r, 10));
  });

describe('brutto w zapisanym koszcie', () => {
  const brutto = () => pole('expense-gross').value;
  const wyslane = () => m.review.mock.calls[0]![1] as Record<string, number>;

  it('100,00 + 230,00 = 330,00 po poprawce VAT na 23,00 daje i zapisuje 123,00', async () => {
    await pokaz({ vat_amount: 230, gross_amount: 330, vat_deductible_amount: 230 });
    await wpisz('expense-vat', '23');
    expect(brutto()).toBe('123');
    await zapisz();
    expect(wyslane()).toMatchObject({ net_amount: 100, vat_amount: 23, gross_amount: 123 });
  });

  it('brutto wpisane ręcznie nie zmienia się przy następnej poprawce VAT', async () => {
    await pokaz();
    await wpisz('expense-gross', '146');
    await wpisz('expense-vat', '46');
    expect(brutto()).toBe('146');
    await zapisz();
    expect(wyslane()).toMatchObject({ vat_amount: 46, gross_amount: 146 });
  });

  it('kwoty niezgodne już przed poprawką: dobre brutto 123,00 zostaje', async () => {
    await pokaz({ vat_amount: 230, gross_amount: 123, vat_deductible_amount: 23 });
    await wpisz('expense-vat', '23');
    expect(brutto()).toBe('123');
  });

  it('różnica 1 grosza z dokumentu zostaje po poprawce VAT i po wyczyszczeniu pola w trakcie', async () => {
    await pokaz({ gross_amount: 123.01 });
    await wpisz('expense-vat', '');
    expect(brutto()).toBe('123.01');
    await wpisz('expense-vat', '24');
    expect(brutto()).toBe('124.01');
    await zapisz();
    expect(wyslane()).toMatchObject({ vat_amount: 24, gross_amount: 124.01 });
  });

  it('niezgodne kwoty zatrzymuje formularz, zdaniem przy brutto, bez wysyłania', async () => {
    await pokaz();
    await wpisz('expense-gross', '330');
    expect(host.textContent).not.toContain('Netto i VAT muszą');
    await zapisz();
    expect(m.review).not.toHaveBeenCalled();
    expect(document.getElementById(pole('expense-gross').getAttribute('aria-describedby')!)!.textContent).toBe('Netto i VAT muszą dawać kwotę brutto.');
    await wpisz('expense-gross', '123');
    expect(host.textContent).not.toContain('Netto i VAT muszą');
  });

  it('sama zmiana kategorii zapisuje się przy samym brutto i przy niezgodnych kwotach', async () => {
    for (const k of [{ net_amount: 0, vat_amount: 0, gross_amount: 50, vat_deductible_amount: 0 }, { vat_amount: 230, gross_amount: 123 }]) {
      m.review.mockClear();
      await act(async () => root.render(<ExpenseEditForm key={k.gross_amount} expense={koszt(k)} photoUrl={null} ksefCurrency={null} />));
      await wpisz('expense-category', 'Paliwo');
      await zapisz();
      expect(wyslane()).toMatchObject({ gross_amount: k.gross_amount, category_label: 'Paliwo' });
    }
  });

  it('faktura z KSeF w euro bez kursu: VAT w złotych nie zmienia brutto w euro ani nie zatrzymuje zapisu', async () => {
    const ksef = koszt({ source: 'ksef_inbox', ksef_invoice_id: 'f-1', net_amount: 100, vat_amount: 0, gross_amount: 100, vat_deductible_amount: 0, is_deductible: false });
    await act(async () => root.render(<ExpenseEditForm expense={ksef} photoUrl={null} ksefCurrency="EUR" />));
    await wpisz('expense-vat', '98.75');
    expect(brutto()).toBe('100');
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Zapisz poza KPiR'))!.click());
    expect(wyslane()).toMatchObject({ vat_amount: 98.75, gross_amount: 100 });
  });
});

describe('faktura z KSeF w euro z kursem: kwoty z prawdziwego przeliczenia (`costInPln`) są w złotych', () => {
  // Tak wygląda faktura w euro z KSeF: netto i brutto w walucie, a VAT (P_14_xW) w złotych.
  const zKsef = { currency: 'EUR', net_amount: 100, vat_amount: 97.75, gross_amount: 123 };
  const kurs = { currency: 'EUR', mid: 4.25, tableNo: '219/A/NBP/2026', effectiveDate: '2026-11-10' };
  const przeliczone = costInPln(zKsef, '2026-11-12', { found: true, rate: kurs, gapDays: 2 });
  if (przeliczone.kind !== 'pln') throw new Error('brak przeliczenia');
  const ksef = koszt({
    source: 'ksef_inbox', ksef_invoice_id: 'f-1', net_amount: przeliczone.net, vat_amount: przeliczone.vat, gross_amount: przeliczone.gross,
    ocr_extracted_data: { source: 'ksef_inbox', currency: 'EUR', fx: przeliczone.fx } as never,
  });

  it('przeliczenie daje 425,00 + 97,75 = 522,75 zł', () => {
    expect([ksef.net_amount, ksef.vat_amount, ksef.gross_amount]).toEqual([425, 97.75, 522.75]);
  });

  it('po poprawce VAT brutto liczy się w złotych, a potwierdzenie i jego cofnięcie kwot nie zmienia', async () => {
    await act(async () => root.render(<ExpenseEditForm expense={ksef} photoUrl={null} ksefCurrency="EUR" />));
    await wpisz('expense-vat', '97.70');
    expect(pole('expense-gross').value).toBe('522.7');
    const zgoda = [...host.querySelectorAll('label')].find((l) => l.textContent?.includes('Sprawdziłem XML'))!.querySelector<HTMLElement>('[role="checkbox"]')!;
    for (let i = 0; i < 3; i++) {
      await act(async () => zgoda.click());
      expect(pole('expense-gross').value).toBe('522.7');
    }
    await zapisz();
    expect(m.review.mock.calls[0]![1]).toMatchObject({ net_amount: 425, vat_amount: 97.7, gross_amount: 522.7, confirmForeignCurrencyReview: true });
  });
});

describe('wyczyszczone pole kwoty w zapisanym koszcie', () => {
  it.each([
    ['expense-net', 'Wpisz kwotę netto.'],
    ['expense-vat', 'Wpisz kwotę VAT, a gdy jej nie ma, 0.'],
    ['expense-gross', 'Wpisz kwotę brutto.'],
  ])('%s: zostaje puste, a zapis prosi o kwotę i niczego nie wysyła', async (id, zdanie) => {
    await pokaz();
    await wpisz(id, '');
    expect(pole(id).value).toBe('');
    expect(host.textContent).not.toContain(zdanie);

    await zapisz();
    expect(m.review).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(pole(id));
    const opis = document.getElementById(pole(id).getAttribute('aria-describedby')!)!;
    expect([opis.textContent, opis.getAttribute('role'), pole(id).getAttribute('aria-invalid')]).toEqual([zdanie, 'alert', 'true']);
  });

  it('po wpisaniu kwoty prośba znika, a zapis wysyła liczby', async () => {
    await pokaz();
    await wpisz('expense-net', '');
    await zapisz();
    await wpisz('expense-net', '100.00');
    expect(host.textContent).not.toContain('Wpisz kwotę netto.');
    await zapisz();
    expect(m.review).toHaveBeenCalledTimes(1);
    expect(m.review.mock.calls[0]![1]).toMatchObject({ net_amount: 100, vat_amount: 23, gross_amount: 123 });
  });

  it('wpisane 0 to kwota, a nie puste pole', async () => {
    await pokaz({ net_amount: 123, vat_amount: 0, vat_deductible_amount: 0 });
    expect(pole('expense-vat').value).toBe('0');
    await zapisz();
    expect(m.review.mock.calls[0]![1]).toMatchObject({ net_amount: 123, vat_amount: 0, gross_amount: 123 });
  });
});
