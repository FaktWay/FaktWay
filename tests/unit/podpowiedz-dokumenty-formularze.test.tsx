// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  suggest: vi.fn(),
  getContext: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/app/actions/produkty', () => ({ suggestProductsAction: m.suggest }));
vi.mock('@/components/invoices/advance-actions', () => ({ saveAdvanceAction: vi.fn(), saveAndSendAdvanceAction: vi.fn() }));
vi.mock('@/components/invoices/actions', () => ({ lookupBuyerAction: vi.fn() }));
vi.mock('@/components/invoices/correction-actions', () => ({
  getCorrectionParentContextAction: m.getContext,
  saveCorrectionDraftAction: vi.fn(),
  saveAndSendCorrectionAction: vi.fn(),
}));
vi.mock('@/app/actions/proformy', () => ({
  saveQuoteDraftAction: vi.fn(),
  addQuoteContractorAction: vi.fn(),
}));
vi.mock('@/lib/xml/invoice-calculator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/xml/invoice-calculator')>()),
  validateNipChecksum: () => true,
}));

import { AdvanceInvoiceForm } from '@/components/invoices/advance-form';
import { CorrectionInvoiceForm, type CorrectionParentInvoiceRow } from '@/components/invoices/correction-form';
import { QuoteForm } from '@/app/(dashboard)/proformy/_components/quote-form';
import type { ProductSuggestion } from '@/lib/produkty/model';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Plan kompletnej aplikacji, krok 2.6: podpowiedź katalogu w proformie, w
 * zaliczce i w korekcie (tabela „Jest”), za wyłącznikiem (prop `catalogHints`).
 */

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARENT_ID = '11111111-1111-4111-8111-111111111111';
const SZKOLENIE: ProductSuggestion = { id: 'p1', name: 'Szkolenie BHP', unit: 'godz.', priceNet: 150, priceGross: 184.5, vatRate: '8', pkwiuCode: null, gtuCode: null };
const Z_KODAMI: ProductSuggestion = { id: 'p2', name: 'Szkolenie z kodami', unit: 'godz.', priceNet: 200, priceGross: null, vatRate: '23', pkwiuCode: '85.59.13.0', gtuCode: 'GTU_12' };
const seller = { nip: '1234567890', name: 'Moja Firma', address: { addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa', countryCode: 'PL' } };
const buyer = { type: 'b2b' as const, idType: 'nip' as const, nip: '1234567890', name: 'Klient PL', address: { addressLine1: 'ul. Klienta 2', addressLine2: '00-002 Warszawa', countryCode: 'PL' } };
const parentRow: CorrectionParentInvoiceRow = {
  id: PARENT_ID, internal_number: 'FV 7/11/2026', ksef_number: '1234567890-20261102-0100001AF601-B1',
  issue_date: '2026-11-02', gross_total: 123, buyer_data: { name: 'Klient PL', nip: '1234567890' },
};
const LINIA = { name: 'Usługa', unit: 'szt.', quantity: 1, unitPriceNet: 100, vatRate: '23' };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  m.suggest.mockReset();
  m.getContext.mockReset();
  m.suggest.mockResolvedValue({ ok: true, items: [SZKOLENIE, Z_KODAMI] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const czekaj = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function wpisz(el: HTMLInputElement | HTMLTextAreaElement, tekst: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, tekst);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await czekaj(300);
}
const opcje = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
const pole = (selektor: string) => container.querySelector<HTMLInputElement>(selektor)!;

async function proforma(catalogHints: boolean, vatExempt = false) {
  await act(async () => {
    root.render(<QuoteForm tenantId={TENANT} contractors={[]} today="2026-11-28" catalogHints={catalogHints} vatExempt={vatExempt} />);
  });
}

describe('proforma: podpowiedź katalogu w pozycji', () => {
  it('wyłącznik wyłączony: zwykłe pole, bez zapytania do katalogu', async () => {
    await proforma(false);
    const nazwa = container.querySelector<HTMLInputElement>('input[id$="-item-0-name"]')!;
    expect(nazwa.getAttribute('role')).not.toBe('combobox');
    await wpisz(nazwa, 'Szkol');
    expect(m.suggest).not.toHaveBeenCalled();
    expect(opcje()).toHaveLength(0);
  });

  it('wyłącznik włączony: wybór wstawia nazwę, jednostkę, cenę netto i stawkę', async () => {
    await proforma(true);
    const nazwa = container.querySelector<HTMLInputElement>('input[id$="-item-0-name"]')!;
    expect(nazwa.getAttribute('role')).toBe('combobox');
    await wpisz(nazwa, 'Szkol');
    expect(opcje()).toHaveLength(2);
    await act(async () => opcje()[0]!.click());
    expect(container.querySelector<HTMLInputElement>('input[id$="-item-0-name"]')!.value).toBe('Szkolenie BHP');
    expect(container.querySelector<HTMLInputElement>('input[id$="-item-0-unit"]')!.value).toBe('godz.');
    expect(container.querySelector<HTMLInputElement>('input[id$="-item-0-price"]')!.value).toBe('150');
    expect(container.querySelector<HTMLSelectElement>('select[id$="-item-0-vat"]')!.value).toBe('8');
  });

  it('firma zwolniona z VAT: stawka z podatkiem z katalogu zostaje „zw”, z uwagą', async () => {
    await proforma(true, true);
    await wpisz(container.querySelector<HTMLInputElement>('input[id$="-item-0-name"]')!, 'Szkol');
    await act(async () => opcje()[0]!.click());
    expect(container.querySelector<HTMLSelectElement>('select[id$="-item-0-vat"]')!.value).toBe('zw');
    expect(container.textContent).toContain('zwolnienie z VAT');
  });
});

describe('zaliczka: podpowiedź katalogu w opisie', () => {
  async function zaliczka(catalogHints: boolean) {
    await act(async () => {
      root.render(<AdvanceInvoiceForm initialSeller={seller} tenantId={TENANT} catalogHints={catalogHints} />);
    });
  }
  it('wyłącznik wyłączony: opis bez podpowiedzi', async () => {
    await zaliczka(false);
    const opis = container.querySelector<HTMLTextAreaElement>('#advance-description')!;
    await wpisz(opis, 'Szkol');
    expect(m.suggest).not.toHaveBeenCalled();
  });
  it('wyłącznik włączony: wybór wstawia nazwę produktu do opisu, kwot i stawki zaliczki nie rusza', async () => {
    await zaliczka(true);
    const kwota = pole('#advance-amount');
    await wpisz(kwota, '500');
    await wpisz(container.querySelector<HTMLTextAreaElement>('#advance-description')!, 'Szkol');
    expect(opcje()).toHaveLength(2);
    await act(async () => opcje()[0]!.click());
    expect(container.querySelector<HTMLTextAreaElement>('#advance-description')!.value).toBe('Szkolenie BHP');
    expect(pole('#advance-amount').value).toBe('500');
  });
});

describe('korekta: podpowiedź katalogu w tabeli „Jest”', () => {
  async function korekta(catalogHints: boolean, extra: Record<string, unknown> = {}) {
    m.getContext.mockResolvedValue({
      success: true, issueDate: '2026-11-02', internalNumber: 'FV 7/11/2026', ksefNumber: parentRow.ksef_number, grossTotal: 123,
      seller, buyer, allowedCorrectionTypes: 'all', linesBefore: [LINIA], linesAfter: structuredClone([LINIA]), ...extra,
    });
    await act(async () => {
      root.render(<CorrectionInvoiceForm parentInvoices={[parentRow]} preselectedParentId={PARENT_ID} tenantId={TENANT} catalogHints={catalogHints} />);
    });
    await act(async () => {});
  }
  const jest = () => pole('input[aria-label="Nazwa pozycji 1 (Jest)"]');
  const bylo = () => pole('input[aria-label="Nazwa pozycji 1 (Było)"]');

  it('wyłącznik wyłączony: bez podpowiedzi w żadnej tabeli', async () => {
    await korekta(false);
    await wpisz(jest(), 'Szkol');
    expect(m.suggest).not.toHaveBeenCalled();
  });

  it('wyłącznik włączony: tabela „Było” (stan faktury korygowanej) nie podpowiada', async () => {
    await korekta(true);
    expect(bylo().getAttribute('role')).not.toBe('combobox');
    await wpisz(bylo(), 'Szkol');
    expect(m.suggest).not.toHaveBeenCalled();
  });

  it('wyłącznik włączony: wybór w „Jest” wstawia nazwę, jednostkę, cenę netto i stawkę; ilość zostaje', async () => {
    await korekta(true);
    await wpisz(jest(), 'Szkol');
    await act(async () => opcje()[0]!.click());
    expect(jest().value).toBe('Szkolenie BHP');
    expect(pole('input[aria-label="Jednostka pozycji 1 (Jest)"]').value).toBe('godz.');
    expect(pole('input[aria-label="Cena netto pozycji 1 (Jest)"]').value).toBe('150');
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Stawka VAT pozycji 1 (Jest)"]')!.value).toBe('8');
    expect(pole('input[aria-label="Ilość pozycji 1 (Jest)"]').value).toBe('1');
    expect(pole('input[aria-label="Nazwa pozycji 1 (Było)"]').value).toBe('Usługa');
  });

  it('produkt z kodami: uwaga, że korekta bierze kody z faktury korygowanej', async () => {
    await korekta(true);
    await wpisz(jest(), 'Szkol');
    await act(async () => opcje()[1]!.click());
    expect(container.textContent).toContain('GTU_12');
    expect(container.textContent).toContain('faktury korygowanej');
  });

  it('faktura w cenach brutto: wstawia cenę brutto; produkt bez ceny brutto jej nie wstawia i mówi o tym', async () => {
    await korekta(true, { pricesGross: true, linesBefore: [{ ...LINIA, unitPriceNet: 0, unitPriceGross: 123 }], linesAfter: [{ ...LINIA, unitPriceNet: 0, unitPriceGross: 123 }] });
    await wpisz(jest(), 'Szkol');
    await act(async () => opcje()[0]!.click());
    expect(pole('input[aria-label="Cena brutto pozycji 1 (Jest)"]').value).toBe('184.5');
    await wpisz(jest(), 'Szkol');
    await act(async () => opcje()[1]!.click());
    expect(pole('input[aria-label="Cena brutto pozycji 1 (Jest)"]').value).toBe('184.5');
    expect(container.textContent).toContain('nie ma w katalogu ceny brutto');
  });
});
