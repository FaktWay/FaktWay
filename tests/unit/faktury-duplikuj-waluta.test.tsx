// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-083: „Duplikuj” (`/invoices/new/regular?wzor=<id>`) i „Wypełnij z ostatniej
 * faktury” na ekranie. Prawdziwa strona i prawdziwy `InvoiceForm`; podkład podaje
 * atrapa akcji (jego liczenie sprawdza `waluta-faktury-formularz.test.ts`).
 */

const TPL = '7f1c2d3e-4b5a-4c6d-8e7f-901234567890';

const m = vi.hoisted(() => ({
  saveDraft: vi.fn(),
  wzor: vi.fn(),
  ostatnia: vi.fn(),
  autozapis: vi.fn(),
  waluty: false,
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/invoices/actions', () => ({
  saveDraftAction: m.saveDraft,
  saveAndSendInvoiceAction: vi.fn(),
  lookupBuyerAction: vi.fn(),
  previewInvoiceRateAction: vi.fn().mockResolvedValue({ ok: true, rate: 4.2345, tableNo: '215/A/NBP/2026', tableDate: '2026-11-06' }),
  prefillFromInvoiceAction: m.wzor,
  prefillFromLastInvoiceAction: m.ostatnia,
}));
vi.mock('@/app/actions/invoice-autosave', () => ({
  saveInvoiceAutosaveAction: vi.fn().mockResolvedValue({ ok: true, savedAt: '2026-11-09T09:00:05.000Z' }),
  discardInvoiceAutosaveAction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/app/actions/produkty', () => ({ suggestProductsAction: vi.fn().mockResolvedValue({ ok: true, items: [] }) }));
vi.mock('@/components/invoices/buyer-lookup', () => ({
  BuyerLookup: (p: { inputId?: string; nip: string }) => <input id={p.inputId} defaultValue={p.nip} />,
}));
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: vi.fn().mockResolvedValue({ supabase: {}, user: { id: 'user-a' }, tenantId: 'tenant-a' }),
}));
vi.mock('@/lib/invoices/vat-exemption', async (orig) => ({
  ...(await orig<typeof import('@/lib/invoices/vat-exemption')>()),
  readTenantVatExemption: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/invoices/next-number', () => ({ suggestNextInvoiceNumberForTenant: vi.fn().mockResolvedValue('FV/8/11/2026') }));
vi.mock('@/lib/invoices/load-tenant-seller', () => ({ loadTenantSellerForForms: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/invoices/form-autosave', async (orig) => ({
  ...(await orig<typeof import('@/lib/invoices/form-autosave')>()),
  loadInvoiceAutosave: m.autozapis,
}));
vi.mock('@/lib/invoices/ceny-brutto-wylacznik', async (orig) => ({
  ...(await orig<typeof import('@/lib/invoices/ceny-brutto-wylacznik')>()),
  cenyBruttoDostepne: async () => false,
}));
vi.mock('@/lib/invoices/waluty-wylacznik', () => ({ walutyDostepne: async () => m.waluty }));

import NewRegularInvoicePage from '@/app/(dashboard)/invoices/new/regular/page';
import { podkladBezWaluty, podkladZWaluta } from '@/lib/invoices/waluty-wylacznik-wspolne';

const VALUES = {
  buyerNip: '5252241585', buyerName: 'Klient sp. z o.o.', buyerAddressLine1: 'ul. Klienta 10', buyerAddressLine2: '02-001 Warszawa',
  buyerEmail: '', paymentMethod: 'transfer', bankAccount: 'PL61109010140000071219812874',
  lines: [{ name: 'Usługa', unit: 'szt.', quantity: 1, unitPriceNet: 1000, vatRate: '23' }],
};
const DATY = { internalNumber: 'FV/8/11/2026', issueDate: '2026-11-09', saleDate: '2026-11-09', paymentDueDate: '2026-11-23' };
const W_EUR = { contractorName: 'Klient sp. z o.o.', currencyNotice: podkladZWaluta('EUR'), values: { ...VALUES, currency: 'EUR' } };
const W_PLN = { contractorName: 'Klient sp. z o.o.', values: VALUES };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-11-09T09:00:00Z'));
  m.saveDraft.mockReset().mockResolvedValue({ success: false, error: 'stop' });
  m.wzor.mockReset().mockResolvedValue(null);
  m.ostatnia.mockReset().mockResolvedValue(null);
  m.autozapis.mockReset().mockResolvedValue(null);
  m.waluty = true;
  window.confirm = vi.fn(() => true);
  window.matchMedia = ((query: string) => ({
    matches: false, media: query,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {},
  })) as unknown as typeof window.matchMedia;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function strona(params: Record<string, string> = {}) {
  const ekran = await NewRegularInvoicePage({ searchParams: Promise.resolve(params) });
  await act(async () => { root.render(ekran); });
}

const waluta = () => container.querySelector<HTMLSelectElement>('#invoice-currency');
const kurs = () => container.querySelector<HTMLInputElement>('#invoice-exchange-rate');
const cena = () => container.querySelector<HTMLInputElement>('#line-0-unit-price');

async function wpisz(pole: HTMLInputElement | HTMLSelectElement | null, wartosc: string) {
  if (!pole) throw new Error('brak pola');
  const proto = pole instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(pole, wartosc);
    pole.dispatchEvent(new Event(pole instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

async function klik(tekst: string) {
  const przycisk = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(tekst));
  if (!przycisk) throw new Error(`brak przycisku ${tekst}`);
  await act(async () => { przycisk.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
}

describe('„Duplikuj” fakturę w walucie obcej', () => {
  const podklad = (p: object) => m.wzor.mockResolvedValue({ invoiceId: TPL, sourceNumber: 'FV/3/10/2026', ...p });

  it('flaga włączona: 1 000 EUR w formularzu, puste pole kursu i komunikat o nowym kursie', async () => {
    podklad({ ...W_EUR, values: { ...W_EUR.values, ...DATY } });
    await strona({ wzor: TPL });
    expect([waluta()?.value, cena()?.value, kurs()?.value]).toEqual(['EUR', '1000', '']);
    expect(container.textContent).toContain('Kopia faktury FV/3/10/2026');
    expect(container.textContent).toContain('Waluta jest ta sama (EUR), a kurs będzie nowy');
    await klik('Zapisz szkic');
    expect(m.saveDraft.mock.calls[0]?.[0]).toMatchObject({ currency: 'EUR', lines: [{ unitPriceNet: 1000 }] });
    expect(m.saveDraft.mock.calls[0]?.[0].exchangeRateManual).toBeUndefined();
  });

  it('strona odczytała flagę z błędem, a podkład bez błędu: pole waluty i tak jest, więc 1 000 EUR nie wygląda jak złote', async () => {
    m.waluty = false;
    podklad({ ...W_EUR, values: { ...W_EUR.values, ...DATY } });
    await strona({ wzor: TPL });
    expect(waluta()?.value).toBe('EUR');
  });

  it('flaga wyłączona: puste ceny, komunikat z walutą wzoru, zapis zatrzymany', async () => {
    m.waluty = false;
    podklad({
      contractorName: 'Klient sp. z o.o.',
      priceNotice: podkladBezWaluty('EUR'),
      values: { ...VALUES, ...DATY, lines: [{ name: 'Usługa', unit: 'szt.', quantity: 1, vatRate: '23' }] },
    });
    await strona({ wzor: TPL });
    expect(waluta()).toBeNull();
    expect(cena()?.value).toBe('');
    expect(container.textContent).toContain('jest w walucie EUR');
    await klik('Zapisz szkic');
    expect(m.saveDraft).not.toHaveBeenCalled();
  });
});

describe('„Wypełnij z ostatniej faktury”', () => {
  it('faktura w EUR: waluta przechodzi, a kurs wpisany wcześniej w formularzu znika', async () => {
    m.ostatnia.mockResolvedValue(W_EUR);
    await strona();
    expect(waluta()?.value).toBe('PLN');
    await wpisz(waluta(), 'USD');
    await wpisz(kurs(), '3.9');
    await klik('Wypełnij →');
    expect([waluta()?.value, cena()?.value, kurs()?.value]).toEqual(['EUR', '1000', '']);
  });

  it('faktura w EUR: po kliknięciu na ekranie stoi komunikat o walucie i nowym kursie, znika po zmianie waluty', async () => {
    m.ostatnia.mockResolvedValue(W_EUR);
    await strona();
    expect(container.textContent).not.toContain(podkladZWaluta('EUR'));
    await klik('Wypełnij →');
    expect(container.querySelector('[role="status"][data-slot="currency-notice"]')?.textContent).toBe(podkladZWaluta('EUR'));
    await wpisz(waluta(), 'PLN');
    expect(container.textContent).not.toContain(podkladZWaluta('EUR'));
  });

  it('strona odczytała flagę z błędem, a podpowiedź bez błędu: po „Wypełnij” pole waluty pokazuje EUR', async () => {
    m.waluty = false;
    m.ostatnia.mockResolvedValue(W_EUR);
    await strona();
    await klik('Wypełnij →');
    expect(waluta()?.value).toBe('EUR');
  });

  it('faktura w złotych po wybraniu EUR w formularzu: wraca do złotych, 1 000 zł nie staje się 1 000 EUR', async () => {
    m.ostatnia.mockResolvedValue(W_PLN);
    await strona();
    await wpisz(waluta(), 'EUR');
    await klik('Wypełnij →');
    expect(waluta()?.value).toBe('PLN');
  });

  it('„Przywróć” kopię roboczą bez waluty po „Wypełnij” z faktury w EUR: ceny kopii zostają w złotych', async () => {
    m.ostatnia.mockResolvedValue(W_EUR);
    m.autozapis.mockResolvedValue({ requestKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', savedAt: '2026-11-09T08:00:00.000Z', values: VALUES });
    await strona();
    await klik('Wypełnij →');
    await klik('Przywróć');
    expect(waluta()?.value).toBe('PLN');
    expect(container.textContent).not.toContain(podkladZWaluta('EUR'));
  });
});
