// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * KOR-06 (nocny zespół, 15.12.2026): ramka „Anulowanie skutku faktury” w formularzu
 * korekty podawała jako „wartość referencyjną brutto” kwotę faktury pierwotnej z listy
 * (`gross_total` wiersza), dopóki cały formularz nie przeszedł walidacji, a po
 * nieznanej kwocie na liście `0.00 PLN`. Serwer anuluje stan po przyjętych korektach
 * (`correctionBaseline`: pozycje „Było” z bazy, `grossTotal` kontekstu = brutto
 * faktury i jej przyjętych korekt). Po korekcie „przed / po” z 1230,00 do 615,00
 * ramka mówiła więc „1230.00 PLN” i „na podstawie pozycji pierwotnych”, a korekta
 * odwraca 615,00, czyli pozycje po tamtej korekcie.
 *
 * Niezmiennik: wartość referencyjna w ramce anulowania to brutto stanu bieżącego
 * z kontekstu serwera (bez kwoty: „nieznana”), a zdanie nazywa ten stan, niezależnie
 * od kwoty faktury pierwotnej na liście i od tego, czy reszta formularza jest już
 * wypełniona.
 */

const mocks = vi.hoisted(() => ({
  getContext: vi.fn(),
  saveDraft: vi.fn(),
  saveAndSend: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/invoices/correction-actions', () => ({
  getCorrectionParentContextAction: mocks.getContext,
  saveCorrectionDraftAction: mocks.saveDraft,
  saveAndSendCorrectionAction: mocks.saveAndSend,
}));
// Fikcyjny NIP 1234567890 (AGENTS.md) nie ma sumy kontrolnej; reszta kalkulatora prawdziwa.
vi.mock('@/lib/xml/invoice-calculator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/xml/invoice-calculator')>()),
  validateNipChecksum: () => true,
}));

import { CorrectionInvoiceForm, type CorrectionParentInvoiceRow } from '@/components/invoices/correction-form';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PARENT_ID = '11111111-1111-4111-8111-111111111111';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KSEF = '1234567890-20261102-0100001AF601-B1';
const seller = { nip: '1234567890', name: 'Moja Firma', address: { addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa', countryCode: 'PL' } };
const buyer = { type: 'b2b' as const, idType: 'nip' as const, nip: '1234567890', name: 'Klient PL', address: { addressLine1: 'ul. Klienta 2', addressLine2: '00-002 Warszawa', countryCode: 'PL' } };

type Kwoty = { netAmount: number; vatAmount: number; grossAmount: number };
const pozycja = (name: string, unitPriceNet: number, vatRate: string, recordedAmounts: Kwoty) =>
  ({ name, unit: 'szt.', quantity: 1, unitPriceNet, vatRate, recordedAmounts });

/** Faktura pierwotna: 1000,00 netto przy 23 %. */
const PIERWOTNA = [pozycja('Usługa', 1000, '23', { netAmount: 1000, vatAmount: 230, grossAmount: 1230 })];
/** Stan po przyjętej korekcie „przed / po”, która obniżyła cenę do 500,00 netto. */
const PO_OBNIZCE = [pozycja('Usługa', 500, '23', { netAmount: 500, vatAmount: 115, grossAmount: 615 })];
/** Stan po przyjętej korekcie „przed / po”, która dodała pozycję 200,00 netto przy 8 %. */
const PO_PODWYZCE = [
  ...PIERWOTNA,
  pozycja('Dojazd', 200, '8', { netAmount: 200, vatAmount: 16, grossAmount: 216 }),
];

function parentRow(grossTotal: number | null): CorrectionParentInvoiceRow {
  return {
    id: PARENT_ID, internal_number: 'FV 7/11/2026', ksef_number: KSEF,
    issue_date: '2026-11-02', gross_total: grossTotal, buyer_data: { name: 'Klient PL', nip: '1234567890' },
  };
}

function context(grossTotal: number | null, lines: typeof PIERWOTNA, previousCorrection?: { internalNumber: string | null; correctionType: string }) {
  return {
    success: true, issueDate: '2026-11-02', internalNumber: 'FV 7/11/2026', ksefNumber: KSEF, grossTotal,
    seller, buyer, allowedCorrectionTypes: 'all', linesBefore: lines, linesAfter: structuredClone(lines),
    ...(previousCorrection ? { previousCorrection } : {}),
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function render(row: CorrectionParentInvoiceRow, ctx: unknown) {
  mocks.getContext.mockResolvedValue(ctx);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<CorrectionInvoiceForm parentInvoices={[row]} preselectedParentId={PARENT_ID} tenantId={TENANT} />);
  });
  // Kontekst faktury pierwotnej przychodzi asynchronicznie z akcji.
  await act(async () => {});
  expect(host.textContent).toContain('Korekta faktury FV 7/11/2026');
  return host;
}

async function chooseCancellation(el: HTMLElement) {
  // Base UI Select: lista otwiera się prawdziwym triggerem, potem klik w opcję (jak w korekta-ue-formularz).
  const trigger = [...el.querySelectorAll<HTMLElement>('[role="combobox"]')].find((t) =>
    /Korekta danych/.test(t.textContent ?? ''),
  );
  expect(trigger).toBeDefined();
  await act(async () => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      trigger!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
    }
  });
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (o) => o.textContent?.trim().startsWith('Anulowanie faktury'),
  );
  expect(option).toBeDefined();
  await act(async () => {
    option!.click();
  });
}

function cancellationBox(el: HTMLElement): string {
  const heading = [...el.querySelectorAll('h3')].find((h) => h.textContent?.includes('Anulowanie skutku faktury'));
  expect(heading).toBeDefined();
  return heading!.closest('section')!.textContent ?? '';
}

const KOREKTA_PRZED_PO = { internalNumber: 'KOR/2026/11/001', correctionType: 'before_after' };
const PO_KOREKCIE = 'na podstawie pozycji po korekcie KOR/2026/11/001';
const PIERWOTNE = 'na podstawie pozycji pierwotnych';

function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Numer, przyczyna i „czego dotyczy korekta”: formularz przechodzi walidację. */
async function wypelnij(el: HTMLElement) {
  await act(async () => {
    setValue(el.querySelector<HTMLInputElement>('input[placeholder="KOR/2026/04/001"]')!, 'KOR/2026/12/001');
    setValue(el.querySelector<HTMLTextAreaElement>('textarea[placeholder^="Np. błąd"]')!, 'Zwrot całej usługi');
  });
  const trigger = [...el.querySelectorAll<HTMLElement>('[role="combobox"]')].find((t) =>
    /Wybierz, czego dotyczy/.test(t.textContent ?? ''),
  );
  expect(trigger).toBeDefined();
  await act(async () => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      trigger!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
    }
  });
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (o) => o.textContent?.trim().startsWith('Nowa okoliczność po sprzedaży'),
  );
  expect(option).toBeDefined();
  await act(async () => {
    option!.click();
  });
}

describe('KOR-06: wartość referencyjna brutto przy anulowaniu to stan po przyjętych korektach', () => {
  it.each([
    {
      przypadek: 'faktura bez korekt: kwota z listy i stan bieżący są równe',
      row: parentRow(1230), ctx: context(1230, PIERWOTNA), oczekiwane: '1230.00 PLN', podstawa: PIERWOTNE, nie: null,
    },
    {
      przypadek: 'po przyjętej korekcie „przed / po”, która obniżyła kwotę do 615,00',
      row: parentRow(1230), ctx: context(615, PO_OBNIZCE, KOREKTA_PRZED_PO), oczekiwane: '615.00 PLN', podstawa: PO_KOREKCIE, nie: '1230.00',
    },
    {
      przypadek: 'po przyjętej korekcie „przed / po”, która podniosła kwotę do 1446,00',
      row: parentRow(1230), ctx: context(1446, PO_PODWYZCE, KOREKTA_PRZED_PO), oczekiwane: '1446.00 PLN', podstawa: PO_KOREKCIE, nie: '1230.00',
    },
    {
      przypadek: 'kwota faktury na liście nieznana: nie 0,00 zamiast braku',
      row: parentRow(null), ctx: context(615, PO_OBNIZCE, KOREKTA_PRZED_PO), oczekiwane: '615.00 PLN', podstawa: PO_KOREKCIE, nie: '0.00 PLN',
    },
    {
      przypadek: 'kontekst bez kwoty: „nieznana”, nie kwota faktury z listy',
      row: parentRow(1230), ctx: context(null, PO_OBNIZCE, KOREKTA_PRZED_PO), oczekiwane: 'nieznana', podstawa: PO_KOREKCIE, nie: '1230.00',
    },
    {
      przypadek: 'przyjęta korekta bez numeru: stan po ostatniej przyjętej korekcie',
      row: parentRow(1230), ctx: context(615, PO_OBNIZCE, { internalNumber: null, correctionType: 'before_after' }),
      oczekiwane: '615.00 PLN', podstawa: 'na podstawie pozycji po ostatniej przyjętej korekcie', nie: '1230.00',
    },
  ])('$przypadek', async ({ row, ctx, oczekiwane, podstawa, nie }) => {
    const el = await render(row, ctx);
    await chooseCancellation(el);

    const ramka = cancellationBox(el);
    expect(ramka).toContain(`wartość referencyjna brutto ${oczekiwane}`);
    expect(ramka).toContain(podstawa);
    if (nie) expect(ramka).not.toContain(nie);
  });

  it('po wypełnieniu formularza (walidacja przechodzi) ramka dalej pokazuje stan po przyjętej korekcie', async () => {
    const el = await render(parentRow(1230), context(615, PO_OBNIZCE, KOREKTA_PRZED_PO));
    await chooseCancellation(el);
    await wypelnij(el);

    const ramka = cancellationBox(el);
    expect(ramka).toContain('wartość referencyjna brutto 615.00 PLN');
    expect(ramka).toContain(PO_KOREKCIE);
    expect(ramka).not.toContain('1230.00');
  });
});
