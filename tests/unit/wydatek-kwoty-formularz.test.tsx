// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ review: vi.fn(), push: vi.fn(), toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: m.push, refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: m.toast }));
vi.mock('@/app/actions/expenses', () => ({ deleteExpenseAction: vi.fn(), reviewExpenseAction: m.review }));

import { ExpenseEditForm } from '@/components/expenses/expense-edit-form';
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
