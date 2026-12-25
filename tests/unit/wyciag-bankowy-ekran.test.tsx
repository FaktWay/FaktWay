// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Ekran „Bank” (plan kompletnej aplikacji, krok 3.2, część 1): propozycja,
 * „Potwierdź”, „Wybierz fakturę ręcznie”, „Pomiń” z potwierdzeniem, widok
 * księgowej i błąd odczytu. Prawdziwe: komponent i teksty. Atrapy: akcje
 * serwerowe, router, toast, okna bez portalu.
 */

const actions = vi.hoisted(() => ({ importFile: vi.fn(), confirm: vi.fn(), skip: vi.fn(), undo: vi.fn(), proposeExpenses: vi.fn(), questions: vi.fn(), pass: vi.fn() }));
vi.mock('@/app/actions/bank-statement', () => ({
  importBankStatementAction: actions.importFile,
  confirmBankOperationAction: actions.confirm,
  skipBankOperationAction: actions.skip,
  undoBankOperationAction: actions.undo,
  proposeBankExpensePaymentsAction: actions.proposeExpenses,
  proposeBankQuestionsAction: actions.questions,
  passBankTransfersToOfficeAction: actions.pass,
}));
const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

function windowMock(names: { root: string; content: string; role: string }) {
  return async () => {
    const React = await import('react');
    const Ctx = React.createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => {} });
    const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
    return {
      [names.root]: ({ open, onOpenChange, children }: { open?: boolean; onOpenChange?: (v: boolean) => void; children?: ReactNode }) => (
        <Ctx.Provider value={{ open: Boolean(open), setOpen: (v) => onOpenChange?.(v) }}>{children}</Ctx.Provider>
      ),
      [names.content]: ({ children }: { children?: ReactNode }) => (React.useContext(Ctx).open ? <div role={names.role}>{children}</div> : null),
      [`${names.root}Header`]: Pass,
      [`${names.root}Footer`]: Pass,
      [`${names.root}Title`]: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
      [`${names.root}Description`]: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
      AlertDialogCancel: ({ children }: { children?: ReactNode }) => {
        const ctx = React.useContext(Ctx);
        return <button type="button" onClick={() => ctx.setOpen(false)}>{children}</button>;
      },
    };
  };
}
vi.mock('@/components/ui/dialog', windowMock({ root: 'Dialog', content: 'DialogContent', role: 'dialog' }));
vi.mock('@/components/ui/alert-dialog', windowMock({ root: 'AlertDialog', content: 'AlertDialogContent', role: 'alertdialog' }));

const { FirmaKarty } = await import('@/components/dashboard/firma-karty');
const { BankView } = await import('@/components/bank/bank-view');
import type { BankOperationsData } from '@/lib/import/bank/ekran';
import type { BankInvoiceOption } from '@/lib/import/bank/kandydaci';
import type { MatchResult } from '@/lib/import/bank/dopasowanie';
import type { CzescPrzelewow, Pominiete } from '@/lib/import/bank/bez-dokumentu';

const OP = '66666666-6666-4666-8666-666666666666';
const OP_OVER = '77777777-7777-4777-8777-777777777777';
const INV = '11111111-1111-4111-8111-111111111111';
const INV_2 = '22222222-2222-4222-8222-222222222222';

const data: BankOperationsData = {
  pending: [
    { id: OP, account: 'PL61109010140000071219812874', bookingDate: '2026-11-05', amountGrosze: 30000, currency: 'PLN', counterpartyName: 'Nabywca Testowy', counterpartyAccount: null, title: 'FV/12/11/2026' },
    { id: OP_OVER, account: 'PL61109010140000071219812874', bookingDate: '2026-11-05', amountGrosze: 999900, currency: 'PLN', counterpartyName: null, counterpartyAccount: null, title: 'FV/13/11/2026' },
  ],
  pendingTotal: 2,
  confirmedTotal: 0,
  skippedTotal: 0,
  decided: [],
  accounts: [{ account: 'PL61109010140000071219812874', operations: 2, lastImportedAt: '2026-11-06T08:00:00Z' }],
};
const invoices: BankInvoiceOption[] = [
  { id: INV, number: 'FV/12/11/2026', ksefNumber: null, outstandingGrosze: 123000, buyerName: 'Nabywca Testowy', issueDate: '2026-11-01', dueDate: null },
  { id: INV_2, number: 'FV/13/11/2026', ksefNumber: null, outstandingGrosze: 50000, buyerName: 'Inny', issueDate: '2026-11-02', dueDate: null },
];
const proposals: Record<string, MatchResult> = {
  [OP]: { kind: 'invoice_number', invoiceId: INV, confidence: 'medium', amount: 'partial' },
  [OP_OVER]: { kind: 'invoice_number', invoiceId: INV_2, confidence: 'medium', amount: 'over' },
};

let container: HTMLDivElement;
let root: Root;
const tekst = () => (container.textContent ?? '').replace(/[\u00A0\u202F]/g, ' ');
const buttons = (label: string) => [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === label);

async function renderuj(node: ReactNode) {
  await act(async () => root.render(<FirmaKarty id="firma-karty">{node}</FirmaKarty>));
}
async function klik(button: HTMLButtonElement | undefined) {
  if (!button) throw new Error('brak przycisku');
  await act(async () => button.click());
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('ekran Bank', () => {
  it('propozycja z pewnością i resztą; „Potwierdź” zapisuje wpłatę do proponowanej faktury', async () => {
    actions.confirm.mockResolvedValue({ success: true, status: 'confirmed', message: 'Zapisano wpłatę 300,00 PLN do faktury FV/12/11/2026.' });
    await renderuj(<BankView data={data} invoices={invoices} proposals={proposals} canWrite />);

    expect(tekst()).toContain('Faktura FV/12/11/2026: Numer faktury w tytule (prawdopodobne). Wpłata częściowa: po niej zostanie do zapłaty 930,00 PLN.');
    // Nadpłata: bez „Potwierdź”, z wyjściem w tekście.
    expect(tekst()).toContain('FaktWay nie zapisuje nadpłat');
    expect(buttons('Potwierdź')).toHaveLength(1);

    await klik(buttons('Potwierdź')[0]);
    expect(actions.confirm).toHaveBeenCalledWith({ operationId: OP, invoiceId: INV, matchKind: 'invoice_number' }, 'firma-karty');
    expect(toast.success).toHaveBeenCalledWith('Zapisano wpłatę 300,00 PLN do faktury FV/12/11/2026.');
    expect(router.refresh).toHaveBeenCalled();
  });

  it('wybór ręczny innej faktury zapisuje z rodzajem „manual”; za mała reszta blokuje wybór', async () => {
    actions.confirm.mockResolvedValue({ success: true, status: 'confirmed', message: 'ok' });
    await renderuj(<BankView data={data} invoices={invoices} proposals={proposals} canWrite />);

    await klik(buttons('Wybierz fakturę ręcznie')[0]);
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Wybierz fakturę dla wpływu 300,00 PLN');
    const wybierz = [...dialog.querySelectorAll('button')].filter((b) => b.textContent === 'Wybierz');
    expect(wybierz).toHaveLength(2);
    // Druga faktura z listy (FV/13, reszta 500 zł) dla wpływu 300 zł: wybór ręczny.
    await klik(wybierz.find((b) => b.closest('li')?.textContent?.includes('FV/13/11/2026')));
    expect(actions.confirm).toHaveBeenCalledWith({ operationId: OP, invoiceId: INV_2, matchKind: 'manual' }, 'firma-karty');
  });

  it('„Pomiń” pyta o zgodę, mówi o usunięciu danych i dopiero wtedy woła akcję', async () => {
    actions.skip.mockResolvedValue({ success: true, status: 'skipped', message: 'Pominięto operację.' });
    await renderuj(<BankView data={data} invoices={invoices} proposals={proposals} canWrite />);

    await klik(buttons('Pomiń')[0]);
    expect(actions.skip).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('Usuniemy tytuł przelewu, nazwę i rachunek nadawcy');
    await klik(buttons('Pomiń operację')[0]);
    expect(actions.skip).toHaveBeenCalledWith(OP, 'firma-karty');
  });

  it('księgowa widzi operacje bez przycisków; błąd odczytu to komunikat zamiast pustej listy', async () => {
    await renderuj(<BankView data={data} invoices={invoices} proposals={proposals} canWrite={false} />);
    expect(tekst()).toContain('Księgowa ma tu wgląd');
    expect(buttons('Potwierdź')).toHaveLength(0);
    expect(buttons('Pomiń')).toHaveLength(0);
    expect(buttons('Wgraj wyciąg')).toHaveLength(0);

    await renderuj(<BankView data={null} invoices={[]} proposals={{}} canWrite />);
    expect(tekst()).toContain('Nie udało się wczytać operacji z wyciągów');
  });

  it('nieudany odczyt faktur: bez propozycji i wyboru, „Pomiń” zostaje', async () => {
    await renderuj(<BankView data={data} invoices={null} proposals={{}} canWrite />);
    expect(tekst()).toContain('Nie udało się wczytać niezapłaconych faktur');
    expect(buttons('Potwierdź')).toHaveLength(0);
    expect(buttons('Wybierz fakturę ręcznie')).toHaveLength(0);
    expect(buttons('Pomiń')).toHaveLength(2);
  });
});

describe('„Przelewy bez dokumentu” po wczytaniu pliku (Z-135)', () => {
  const puste: BankOperationsData = { ...data, pending: [], pendingTotal: 0 };
  const bezPominietych: Pominiete = { waluta: 0, bez_rachunku: 0, podatki: 0, wlasny: 0, miesiac: 0, wczesniej: 0, dokument: 0, prywatny: 0 };
  const klucz = (n: number) => `v1:${String(n).padStart(64, '0')}`;
  const czesc = (ile: number, o: Partial<CzescPrzelewow> = {}): CzescPrzelewow => ({
    przelewy: Array.from({ length: ile }, (_, i) => ({ key: klucz(i), data: '2026-11-12', kwotaGr: 230_000 - i * 1000, odbiorca: `Odbiorca ${i + 1}` })),
    pominiete: bezPominietych, wolne: 5, limit: 5, wyciszone: false, ...o,
  });
  const plik = new File(['<Document/>'], 'wyciag.xml');

  async function wczytaj(wynik: unknown, bankQuestions = true) {
    actions.importFile.mockResolvedValue({ success: true, format: 'camt053', inserted: 0, duplicates: 0, debitsSkipped: 3, otherCurrencySkipped: 0 });
    actions.proposeExpenses.mockResolvedValue({ success: true, fileFormat: 'camt053', przelewy: [], koszty: [], znane: 0 });
    actions.questions.mockResolvedValue(wynik);
    await renderuj(<BankView data={puste} invoices={[]} proposals={{}} canWrite canWriteExpenses bankQuestions={bankQuestions} />);
    Object.defineProperty(container.querySelector('input[type="file"]')!, 'files', { value: [plik], configurable: true });
    await klik(buttons('Wgraj wyciąg')[0]);
  }

  it('„Przekaż biuru” wysyła ten sam plik i klucze wierszy bez „Nie przekazuj”, bez kwot i nazw', async () => {
    actions.pass.mockResolvedValue({ success: true, message: 'Przelewy przekazane biuru: 2.' });
    await wczytaj({ success: true, czesc: czesc(3, { pominiete: { ...bezPominietych, podatki: 2 } }) });
    expect(tekst()).toContain('których nie ma na liście: 2 (do ZUS albo na mikrorachunek podatkowy: 2)');
    expect(tekst()).toContain('Biuro zobaczy kwotę, dzień i nazwę odbiorcy');
    expect(tekst()).toContain('przyjdzie w aplikacji FaktWay na telefonie');
    expect(tekst()).toContain('Przelew bez dokumentu zapisujemy tylko po kliknięciu „Przekaż biuru”');
    expect(tekst()).toContain('Przelewy bez dokumentu (3) są niżej');
    expect(buttons('Przekaż biuru (3)')).toHaveLength(1);

    await klik(buttons('Nie przekazuj')[1]);
    expect(actions.pass).not.toHaveBeenCalled();
    await klik(buttons('Przekaż biuru (2)')[0]);
    const form = actions.pass.mock.calls[0]![0] as FormData;
    expect(form.get('file')).toBe(plik);
    expect(form.get('tenantId')).toBe('firma-karty');
    expect(JSON.parse(String(form.get('klucze')))).toEqual([klucz(0), klucz(2)]);
    expect([...form.keys()].sort()).toEqual(['file', 'klucze', 'tenantId']);
    expect(tekst()).toContain('Przelewy przekazane biuru: 2.');
    expect(tekst()).not.toContain('Odbiorca 1');
  });

  it('„Przywróć” cofa „Nie przekazuj”, a gdy nic nie zostało, przycisk jest nieczynny', async () => {
    await wczytaj({ success: true, czesc: czesc(1) });
    await klik(buttons('Nie przekazuj')[0]);
    expect(buttons('Przekaż biuru (0)')[0]!.disabled).toBe(true);
    await klik(buttons('Przywróć')[0]);
    expect(buttons('Przekaż biuru (1)')[0]!.disabled).toBe(false);
  });

  it('więcej przelewów niż wolnych miejsc: ile idzie teraz i ile zostaje', async () => {
    await wczytaj({ success: true, czesc: czesc(12, { wolne: 4 }) });
    expect(tekst()).toContain('teraz przekażesz przelewy o największych kwotach (4). Zostanie: 8.');
    expect(buttons('Przekaż biuru (4)')).toHaveLength(1);
  });

  it.each([
    ['brak wolnych miejsc', { wolne: 0 }, 'ile może naraz (5)'],
    ['pytania odłożone przez „Nie teraz”', { wyciszone: true }, 'nowych na razie nie zadajemy'],
  ])('%s: lista z wyjaśnieniem, bez przycisku', async (_opis, stan, zdanie) => {
    await wczytaj({ success: true, czesc: czesc(2, stan) });
    expect(tekst()).toContain(zdanie);
    expect(tekst()).not.toContain('Przekaż biuru (');
  });

  it('błąd listy to komunikat, a błąd przekazania zostawia listę do ponowienia', async () => {
    await wczytaj({ success: false, error: 'Nie udało się przygotować listy.' });
    expect(tekst()).toContain('Nie udało się przygotować listy.');
    expect(tekst()).not.toContain('Przekaż biuru (');

    actions.pass.mockRejectedValue(new Error('sieć'));
    await wczytaj({ success: true, czesc: czesc(1) });
    await klik(buttons('Przekaż biuru (1)')[0]);
    expect(tekst()).toContain('Nie udało się przekazać wszystkich przelewów');
    expect(buttons('Przekaż biuru (1)')).toHaveLength(1);
  });

  it('bez biura ekran jest jak dziś: nie pyta serwera i nie ma dopisku; `czesc: null` też nic nie rysuje', async () => {
    await wczytaj({ success: true, czesc: czesc(1) }, false);
    expect(actions.questions).not.toHaveBeenCalled();
    expect(tekst()).not.toContain('bez dokumentu');
    await wczytaj({ success: true, czesc: null });
    expect(actions.questions).toHaveBeenCalledTimes(1);
    expect(container.querySelector('ul[aria-label="Przelewy bez dokumentu"]')).toBeNull();
    expect(tekst()).not.toContain('Przelewy bez dokumentu');
  });
});
