// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useForm, type UseFormReturn } from 'react-hook-form';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Podpowiedź kursu NBP w formularzu faktury (Z-176): kurs i dzień tabeli po polsku.
 * Prawdziwe pole z formularzem, atrapą jest tylko odpowiedź serwera. Który kurs trafia
 * na fakturę, liczy serwer: `waluta-faktury-formularz.test.ts` (też dla kursu 4.3).
 */

const m = vi.hoisted(() => ({ kurs: vi.fn() }));
vi.mock('@/components/invoices/actions', () => ({ previewInvoiceRateAction: m.kurs }));

import { CurrencyField } from '@/components/invoices/invoice-form-parts/currency-field';
import { formatPlRate } from '@/lib/format/pl';
import type { InvoiceFormValues } from '@/lib/schemas/invoice-form';

let container: HTMLDivElement;
let root: Root;
let form: UseFormReturn<InvoiceFormValues>;
const zapamietaj = (f: UseFormReturn<InvoiceFormValues>) => { form = f; };

function Pole({ currency }: { currency: string }) {
  const f = useForm<InvoiceFormValues>({ defaultValues: { currency, issueDate: '2026-12-24' } as Partial<InvoiceFormValues> });
  useEffect(() => zapamietaj(f), [f]);
  return <CurrencyField form={f} />;
}

async function pokaz(currency: string, rate: number) {
  m.kurs.mockResolvedValue({ ok: true, rate, tableNo: '248/A/NBP/2026', tableDate: '2026-12-23' });
  await act(async () => root.render(<Pole currency={currency} />));
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
}
const pole = () => container.querySelector<HTMLInputElement>('#invoice-exchange-rate')!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('podpowiedź kursu NBP', () => {
  it.each([
    ['EUR', 4.3, '4,3000'],
    ['HUF', 0.011023, '0,011023'],
  ])('%s: kurs %d stoi pod polem i w pustym polu jako „%s”', async (waluta, rate, napis) => {
    await pokaz(waluta, rate);
    expect(container.textContent).toContain(`Kurs NBP ${napis} z tabeli 248/A/NBP/2026 z dnia 23.12.2026 (`);
    expect(container.textContent).not.toContain('2026-12-23');
    expect(pole().placeholder).toBe(napis);
  });

  it('podpowiedź niczego nie wpisuje do formularza, a kurs wpisany ręcznie zostaje liczbą', async () => {
    await pokaz('EUR', 4.3);
    expect(pole().value).toBe('');
    // Przy pustym polu kurs na fakturę bierze serwer, wprost z NBP.
    expect(form.getValues('exchangeRateManual')).toBeUndefined();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole(), '4.5005');
      pole().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(form.getValues('exchangeRateManual')).toBe(4.5005);
  });
});

it.each([
  [4, '4,0000'],
  [4.2345, '4,2345'],
  [0.00021806, '0,00021806'],
  [12345.6, '12345,6000'],
])('formatPlRate(%d) = „%s”: co najmniej cztery miejsca, dalsze bez ucinania', (rate, napis) => {
  expect(formatPlRate(rate)).toBe(napis);
});
