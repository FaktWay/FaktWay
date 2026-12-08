import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb, type Row } from '../helpers/fake-supabase-memory';

/**
 * REC-01 (nocny zespół, 08.12.2026): błąd odczytu faktury cyklicznej to „nie
 * udało się wczytać”, a nie „nie znaleziono, mogła zostać usunięta”.
 *
 * `getRecurringInvoice` zamieniał błąd odczytu na `null` (komentarz: „brak,
 * obca, błąd odczytu”), więc edycja, wstrzymanie i wznowienie odpowiadały „Nie
 * znaleziono tej faktury cyklicznej, mogła zostać usunięta”, a „Wystaw teraz”
 * (`/invoices/new/regular?cykliczna=<id>`) pokazywało „Nie znaleziono faktury
 * cyklicznej… Mogła zostać usunięta”. Klient przy chwilowej awarii bazy
 * dostawał fałszywą informację, że pozycja zniknęła (i mógł założyć drugą,
 * z drugim przypomnieniem co miesiąc), a operator nie dostawał śladu.
 *
 * Niezmiennik: przy błędzie odczytu pozycji każda z trzech akcji i strona
 * „Wystaw teraz” mówią o błędzie odczytu, nic nie zmieniają (bez zapisu i bez
 * audytu) i zgłaszają błąd w Sentry; pozycja obca albo brakująca dalej daje
 * „nie znaleziono”. Atrapy tylko dla bazy (w pamięci, z błędem odczytu tabeli),
 * sesji i Sentry; `getRecurringInvoice` jest prawdziwy.
 */

const TENANT = 'ten-1';
const OTHER = 'ten-2';
const TPL = '7f1c2d3e-4b5a-4c6d-8e7f-901234567890';
const POS = '3a2b1c0d-9e8f-4a7b-8c6d-5e4f3a2b1c0d';
const BLAD_BAZY = { code: '57014', message: 'canceling statement due to statement timeout' };

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
  captureException: vi.fn(),
  pageContext: vi.fn(),
  formProps: [] as Array<Record<string, unknown>>,
  prefillFromInvoice: vi.fn(),
}));

vi.mock('@/lib/supabase/auth-context', () => ({
  requireUserAndActiveOrg: mocks.auth,
  ActionAuthError: class ActionAuthError extends Error {},
}));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }));
vi.mock('@/lib/audit/log', () => ({ logAudit: mocks.audit }));
vi.mock('@sentry/nextjs', () => ({ captureException: mocks.captureException, captureMessage: vi.fn() }));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: mocks.pageContext }));
vi.mock('@/components/invoices/actions', () => ({
  prefillFromLastInvoiceAction: vi.fn().mockResolvedValue({ contractorName: 'Ostatni', values: {} }),
  prefillFromInvoiceAction: mocks.prefillFromInvoice,
}));
vi.mock('@/lib/invoices/vat-exemption', async (orig) => ({
  ...(await orig<typeof import('@/lib/invoices/vat-exemption')>()),
  readTenantVatExemption: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/invoices/next-number', () => ({
  suggestNextInvoiceNumberForTenant: vi.fn().mockResolvedValue('FV/1/10/2026'),
}));
vi.mock('@/lib/invoices/load-tenant-seller', () => ({ loadTenantSellerForForms: vi.fn().mockResolvedValue(null) }));
vi.mock('@/components/invoices/invoice-form', () => ({
  InvoiceForm: (props: Record<string, unknown>) => {
    mocks.formProps.push(props);
    return null;
  },
}));

import {
  pauseRecurringInvoiceAction,
  resumeRecurringInvoiceAction,
  updateRecurringInvoiceAction,
} from '@/app/actions/recurring-invoices';
import NewRegularInvoicePage from '@/app/(dashboard)/invoices/new/regular/page';

const NIE_ZNALEZIONO = /Nie znaleziono/;
const BLAD_ODCZYTU = /^Nie udało się wczytać faktury cyklicznej/;

let db: MemoryDb;

function wzor(extra: Row = {}): Row {
  return {
    id: TPL, tenant_id: TENANT, direction: 'outgoing', origin: 'app', invoice_kind: 'regular',
    invoice_type: 'VAT', ksef_status: 'accepted', currency: 'PLN', internal_number: 'FV/7/09/2026',
    issue_date: '2026-09-10', gross_total: 1230, buyer_data: { name: 'Klient' },
    ...extra,
  };
}

function pozycja(extra: Row = {}): Row {
  return {
    id: POS, tenant_id: TENANT, template_invoice_id: TPL, name: 'Abonament', frequency: 'monthly',
    day_of_month: 10, next_run_date: '2026-11-10', active: true, created_by: 'user-1',
    created_at: '2026-10-01T08:00:00Z', updated_at: '2026-10-01T08:00:00Z', ...extra,
  };
}

const dane = { templateInvoiceId: TPL, name: 'Abonament', frequency: 'monthly' as const, dayOfMonth: 25 };

const AKCJE: ReadonlyArray<readonly [string, () => Promise<{ success: boolean; error?: string }>, boolean]> = [
  ['wstrzymanie', () => pauseRecurringInvoiceAction(POS), true],
  ['wznowienie', () => resumeRecurringInvoiceAction(POS), false],
  ['edycja', () => updateRecurringInvoiceAction(POS, dane), true],
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-20T08:00:00Z'));
  db = memoryDb({ invoices: [wzor()], recurring_invoices: [] });
  mocks.auth.mockResolvedValue({ supabase: fakeSupabase(db), user: { id: 'user-1' }, tenantId: TENANT, role: 'member' });
  mocks.pageContext.mockResolvedValue({ supabase: fakeSupabase(db), user: { id: 'user-1' }, tenantId: TENANT });
  mocks.formProps.length = 0;
  mocks.prefillFromInvoice.mockReset().mockResolvedValue({
    invoiceId: TPL,
    contractorName: 'Klient',
    sourceNumber: 'FV/7/09/2026',
    values: { buyerName: 'Klient', internalNumber: 'FV/1/10/2026', issueDate: '2026-10-20' },
  });
});

describe('REC-01: akcje pozycji cyklicznej przy błędzie odczytu', () => {
  for (const [nazwa, akcja, aktywna] of AKCJE) {
    it(`${nazwa}: błąd odczytu to „nie udało się wczytać”, bez zmiany, bez audytu, ze zgłoszeniem`, async () => {
      db.tables.recurring_invoices = [pozycja({ active: aktywna })];
      const przed = structuredClone(db.tables.recurring_invoices);
      db.failures['recurring_invoices:select'] = BLAD_BAZY;

      const wynik = await akcja();

      expect(wynik.success).toBe(false);
      expect(wynik.error).toMatch(BLAD_ODCZYTU);
      expect(wynik.error).not.toMatch(NIE_ZNALEZIONO);
      expect(wynik.error).not.toMatch(/usunięta/);
      expect(db.tables.recurring_invoices).toEqual(przed);
      expect(mocks.audit).not.toHaveBeenCalled();
      expect(mocks.captureException).toHaveBeenCalledTimes(1);
    });

    it(`${nazwa}: pozycja innej firmy dalej daje „nie znaleziono”, bez zgłoszenia`, async () => {
      db.tables.recurring_invoices = [pozycja({ tenant_id: OTHER, active: aktywna })];

      const wynik = await akcja();

      expect(wynik.success).toBe(false);
      expect(wynik.error).toMatch(NIE_ZNALEZIONO);
      expect(mocks.captureException).not.toHaveBeenCalled();
    });
  }
});

describe('REC-01: „Wystaw teraz” (/invoices/new/regular?cykliczna=<id>) przy błędzie odczytu', () => {
  async function strona(): Promise<string> {
    return renderToStaticMarkup(await NewRegularInvoicePage({ searchParams: Promise.resolve({ cykliczna: POS }) }));
  }

  it('błąd odczytu: komunikat o błędzie odczytu, nie „nie znaleziono”, pusty formularz, zgłoszenie', async () => {
    db.tables.recurring_invoices = [pozycja()];
    db.failures['recurring_invoices:select'] = BLAD_BAZY;

    const html = await strona();

    expect(html).toContain('Nie udało się wczytać faktury cyklicznej');
    expect(html).not.toContain('Nie znaleziono faktury cyklicznej');
    expect(html).not.toContain('Mogła zostać usunięta');
    // Wyjście: lista faktur cyklicznych, bez rady „wystaw zwykłą fakturę” (druga faktura za okres po powrocie bazy).
    expect(html).toContain('href="/invoices/recurring"');
    expect(html).not.toContain('wystaw zwykłą fakturę');
    expect(mocks.formProps.at(-1)).not.toHaveProperty('recurringInvoiceId');
    expect(mocks.prefillFromInvoice).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalledTimes(1);
  });

  it('pozycji nie ma (odczyt udany): „nie znaleziono” jak dotąd, bez zgłoszenia', async () => {
    db.tables.recurring_invoices = [];

    const html = await strona();

    expect(html).toContain('Nie znaleziono faktury cyklicznej');
    expect(html).not.toContain('Nie udało się wczytać faktury cyklicznej');
    expect(mocks.captureException).not.toHaveBeenCalled();
  });
});
