// @vitest-environment jsdom
import { act, Component, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * KOR-07 (nocny zespół, 15.12.2026): formularz korekty nie łapał wyjątku z akcji
 * serwera. Akcje same zamieniają błędy serwera na `{ success: false, error }`,
 * więc wyjątek po stronie przeglądarki to brak połączenia, awaria serwera albo nowa
 * wersja aplikacji po wdrożeniu (serwer nie zna akcji ze starej karty). Wtedy:
 * - wczytanie faktury pierwotnej (adres `?parentId=` albo „Wybierz” na liście)
 *   kończyło się cichą listą: znikało „Ładowanie…”, a komunikatu nie było;
 * - „Zapisz szkic” i „Wystaw korektę i wyślij” rzucały w przejściu Reacta, więc
 *   cały formularz z wpisanymi danymi znikał za granicą błędu.
 * Formularz zwykłej faktury (`invoice-form.tsx`) ma tu `try/catch`.
 *
 * Niezmiennik: wyjątek z każdej akcji formularza korekty kończy się komunikatem
 * dla klienta (przy nowej wersji aplikacji: że nic się nie zapisało i trzeba
 * odświeżyć stronę), zgłoszeniem w Sentry, a wpisane dane zostają na ekranie;
 * ponowny zapis idzie z tym samym kluczem żądania numeru.
 */

const mocks = vi.hoisted(() => ({
  getContext: vi.fn(),
  saveDraft: vi.fn(),
  saveAndSend: vi.fn(),
  push: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  capture: vi.fn(),
}));

// `unstable_isUnrecognizedActionError` prawdziwy: rozpoznaje akcję nieznaną serwerowi po nowym wdrożeniu.
vi.mock('next/navigation', async () => ({
  useRouter: () => ({ push: mocks.push, refresh: vi.fn() }),
  unstable_isUnrecognizedActionError: (await import('next/dist/client/components/unrecognized-action-error'))
    .unstable_isUnrecognizedActionError,
}));
vi.mock('sonner', () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock('@sentry/nextjs', () => ({ captureException: mocks.capture }));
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

import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error';
import { CorrectionInvoiceForm, type CorrectionParentInvoiceRow } from '@/components/invoices/correction-form';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PARENT_ID = '11111111-1111-4111-8111-111111111111';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KSEF = '1234567890-20261102-0100001AF601-B1';
const seller = { nip: '1234567890', name: 'Moja Firma', address: { addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa', countryCode: 'PL' } };
const buyer = { type: 'b2b' as const, idType: 'nip' as const, nip: '1234567890', name: 'Klient PL', address: { addressLine1: 'ul. Klienta 2', addressLine2: '00-002 Warszawa', countryCode: 'PL' } };
const LINES = [{ name: 'Usługa', unit: 'szt.', quantity: 1, unitPriceNet: 10, vatRate: '23' }];

const parentRow: CorrectionParentInvoiceRow = {
  id: PARENT_ID, internal_number: 'FV 7/11/2026', ksef_number: KSEF,
  issue_date: '2026-11-02', gross_total: 12.3, buyer_data: { name: 'Klient PL', nip: '1234567890' },
};

const context = {
  success: true, issueDate: '2026-11-02', internalNumber: 'FV 7/11/2026', ksefNumber: KSEF, grossTotal: 12.3,
  seller, buyer, allowedCorrectionTypes: 'all', linesBefore: LINES, linesAfter: structuredClone(LINES),
};

/** Tak rzuca akcja serwera przy zerwanym połączeniu (fetch w przeglądarce). */
const brakPolaczenia = () => new TypeError('Failed to fetch');
/** Tak rzuca akcja serwera ze starej karty po wdrożeniu nowej wersji. */
const nowaWersja = () => new UnrecognizedActionError('Server Action "7f3a" was not found on the server.');

/** Granica błędu jak `error.tsx` strony: gdy się pokaże, formularz z danymi zniknął. */
class Granica extends Component<{ children: ReactNode }, { blad: Error | null }> {
  state: { blad: Error | null } = { blad: null };
  static getDerivedStateFromError(blad: Error) {
    return { blad };
  }
  render() {
    return this.state.blad ? <p>Granica błędu strony</p> : this.props.children;
  }
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  // `clearAllMocks` nie czyści kolejki `mock*Once`: przerwany test nie może jej zostawić następnemu.
  mocks.getContext.mockReset();
  mocks.saveDraft.mockReset();
  mocks.saveAndSend.mockReset();
  // React zapisuje błąd złapany przez granicę w konsoli; tu liczy się tylko, co widzi klient.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

async function render(preselectedParentId?: string) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <Granica>
        <CorrectionInvoiceForm parentInvoices={[parentRow]} preselectedParentId={preselectedParentId} tenantId={TENANT} />
      </Granica>,
    );
  });
  // Kontekst faktury pierwotnej przychodzi asynchronicznie z akcji.
  await act(async () => {});
  return host;
}

function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

const przycisk = (el: HTMLElement, tekst: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === tekst);

const przyczyna = (el: HTMLElement) => el.querySelector<HTMLTextAreaElement>('textarea[placeholder^="Np. błąd"]');

/** Formularz wypełniony tak, że przechodzi walidację (numer, przyczyna, czego dotyczy korekta). */
async function wypelnij(el: HTMLElement) {
  await act(async () => {
    setValue(el.querySelector<HTMLInputElement>('input[placeholder="KOR/2026/04/001"]')!, 'KOR/2026/12/001');
    setValue(przyczyna(el)!, 'Zmiana ceny po reklamacji');
  });
  // Base UI Select: lista otwiera się prawdziwym triggerem, potem klik w opcję (jak w korekta-ue-formularz).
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

/** Ostatni komunikat o błędzie dla klienta (toast). */
function ostatniToast(): string {
  const wywolania = mocks.toastError.mock.calls;
  expect(wywolania.length).toBeGreaterThan(0);
  return String(wywolania.at(-1)![0]);
}

/** Zgłoszenie do Sentry z obszarem formularza korekty i rodzajem akcji. */
function zgloszono(akcja: 'context' | 'save' | 'send') {
  expect(mocks.capture).toHaveBeenCalledWith(
    expect.any(Error),
    expect.objectContaining({ tags: expect.objectContaining({ obszar: 'korekta-formularz', akcja }) }),
  );
}

const WCZYTANIE = [
  { przypadek: 'brak połączenia', blad: brakPolaczenia, tekst: 'Nie udało się wczytać faktury FV 7/11/2026, bo FaktWay nie odpowiedział' },
  { przypadek: 'nowa wersja aplikacji po wdrożeniu', blad: nowaWersja, tekst: 'FaktWay ma nową wersję, a ta karta jest starsza, więc faktury FV 7/11/2026 nie wczytaliśmy' },
];
const ZAPIS = [
  { przypadek: 'brak połączenia', blad: brakPolaczenia, tekst: 'nie wiemy, czy szkic korekty się zapisał' },
  { przypadek: 'nowa wersja aplikacji po wdrożeniu', blad: nowaWersja, tekst: 'FaktWay ma nową wersję, a ta karta jest starsza, więc szkic korekty się nie zapisał' },
];
const WYSYLKA = [
  { przypadek: 'brak połączenia', blad: brakPolaczenia, tekst: 'nie wiemy, czy korekta się zapisała i trafiła do wysyłki' },
  { przypadek: 'nowa wersja aplikacji po wdrożeniu', blad: nowaWersja, tekst: 'FaktWay ma nową wersję, a ta karta jest starsza, więc korekta się nie zapisała i nie trafiła do wysyłki' },
];

describe('KOR-07: wyjątek z akcji serwera w formularzu korekty', () => {
  it.each(WCZYTANIE)('wczytanie faktury z adresu (?parentId), $przypadek: komunikat z numerem faktury, nie cicha lista', async ({ blad, tekst }) => {
    mocks.getContext.mockRejectedValue(blad());
    const el = await render(PARENT_ID);

    expect(el.textContent).not.toContain('Granica błędu strony');
    expect(el.textContent).toContain(tekst);
    expect(ostatniToast()).toContain(tekst);
    zgloszono('context');
    // Lista zostaje, więc fakturę da się wybrać jeszcze raz.
    expect(przycisk(el, 'Wybierz')).toBeDefined();
  });

  it('„Wybierz” na liście, brak połączenia: komunikat, a drugi wybór działa', async () => {
    const el = await render();
    mocks.getContext.mockRejectedValueOnce(brakPolaczenia()).mockResolvedValueOnce(context);

    await act(async () => przycisk(el, 'Wybierz')!.click());
    await act(async () => {});
    expect(el.textContent).toContain(WCZYTANIE[0]!.tekst);
    expect(ostatniToast()).toContain(WCZYTANIE[0]!.tekst);

    await act(async () => przycisk(el, 'Wybierz')!.click());
    await act(async () => {});
    expect(el.textContent).toContain('Korekta faktury FV 7/11/2026');
  });

  it('spóźniony wyjątek pierwszego wyboru po nowszym wyborze: bez komunikatu, formularz zostaje', async () => {
    const el = await render();
    let odrzuc: (e: unknown) => void = () => {};
    mocks.getContext
      .mockImplementationOnce(() => new Promise((_, reject) => { odrzuc = reject; }))
      .mockResolvedValueOnce(context);

    await act(async () => przycisk(el, 'Wybierz')!.click());
    await act(async () => przycisk(el, 'Wybierz')!.click());
    await act(async () => {});
    expect(el.textContent).toContain('Korekta faktury FV 7/11/2026');

    await act(async () => odrzuc(brakPolaczenia()));
    await act(async () => {});
    expect(el.textContent).toContain('Korekta faktury FV 7/11/2026');
    expect(el.textContent).not.toContain('Nie udało się wczytać');
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it.each(ZAPIS)('„Zapisz szkic”, $przypadek: komunikat, a wpisane dane zostają w formularzu', async ({ blad, tekst }) => {
    mocks.getContext.mockResolvedValue(context);
    mocks.saveDraft.mockRejectedValue(blad());
    const el = await render(PARENT_ID);
    await wypelnij(el);

    await act(async () => przycisk(el, 'Zapisz szkic')!.click());
    await act(async () => {});

    expect(mocks.saveDraft).toHaveBeenCalledTimes(1);
    expect(el.textContent).not.toContain('Granica błędu strony');
    expect(przyczyna(el)?.value).toBe('Zmiana ceny po reklamacji');
    expect(ostatniToast()).toContain(tekst);
    // Komunikat zostaje przy przyciskach (toast znika), bez technicznego tekstu.
    expect(el.textContent).toContain(tekst);
    expect(ostatniToast()).not.toMatch(/Failed to fetch|Server Action/);
    zgloszono('save');
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it.each(WYSYLKA)('„Wystaw korektę i wyślij”, $przypadek: komunikat, a wpisane dane zostają w formularzu', async ({ blad, tekst }) => {
    mocks.getContext.mockResolvedValue(context);
    mocks.saveAndSend.mockRejectedValue(blad());
    const el = await render(PARENT_ID);
    await wypelnij(el);

    await act(async () => przycisk(el, 'Wystaw korektę i wyślij do KSeF')!.click());
    await act(async () => {});

    expect(mocks.saveAndSend).toHaveBeenCalledTimes(1);
    expect(el.textContent).not.toContain('Granica błędu strony');
    expect(przyczyna(el)?.value).toBe('Zmiana ceny po reklamacji');
    expect(ostatniToast()).toContain(tekst);
    expect(el.textContent).toContain(tekst);
    expect(ostatniToast()).not.toMatch(/Failed to fetch|Server Action/);
    zgloszono('send');
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('po wyjątku przycisk znów działa, a ponowny zapis idzie z tym samym kluczem żądania numeru', async () => {
    mocks.getContext.mockResolvedValue(context);
    mocks.saveDraft.mockRejectedValueOnce(brakPolaczenia()).mockResolvedValueOnce({ success: true, invoiceId: 'kor-1' });
    const el = await render(PARENT_ID);
    await wypelnij(el);

    await act(async () => przycisk(el, 'Zapisz szkic')!.click());
    await act(async () => {});
    const ponownie = przycisk(el, 'Zapisz szkic');
    expect(ponownie).toBeDefined();
    expect(ponownie!.disabled).toBe(false);

    await act(async () => ponownie!.click());
    await act(async () => {});

    expect(mocks.saveDraft).toHaveBeenCalledTimes(2);
    const klucz = (n: number) => (mocks.saveDraft.mock.calls[n]![0] as { numberRequestKey?: string }).numberRequestKey;
    expect(klucz(0)).toMatch(/^[0-9a-f-]{36}$/);
    expect(klucz(1)).toBe(klucz(0));
    expect(mocks.push).toHaveBeenCalledWith('/invoices/kor-1');
  });

  it('odpowiedź akcji bez wyjątku działa jak dotąd: szkic zapisany, przejście do korekty, bez zgłoszenia', async () => {
    mocks.getContext.mockResolvedValue(context);
    mocks.saveDraft.mockResolvedValue({ success: true, invoiceId: 'kor-1' });
    const el = await render(PARENT_ID);
    await wypelnij(el);

    await act(async () => przycisk(el, 'Zapisz szkic')!.click());
    await act(async () => {});

    expect(mocks.toastSuccess).toHaveBeenCalledWith('Zapisano szkic');
    expect(mocks.push).toHaveBeenCalledWith('/invoices/kor-1');
    expect(mocks.capture).not.toHaveBeenCalled();
  });
});
