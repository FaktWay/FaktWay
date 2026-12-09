import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb, type Row } from '../helpers/fake-supabase-memory';

/**
 * REC-03 (dziennik nocnego zespołu, noc 2026-12-08; ten sam wzorzec co REC-01
 * w #1088): błąd odczytu faktury-wzoru to „nie udało się wczytać”, a nie „nie
 * znaleziono”.
 *
 * `prefillFromInvoiceAction` (przycisk „Duplikuj”, `/invoices/new/regular?wzor=<id>`,
 * i „Wystaw teraz” faktury cyklicznej) nie sprawdzał `error` odczytów. Błąd
 * odczytu faktury dawał `null`, a błąd odczytu pozycji (`prefillCore`) pustą
 * listę pozycji, czyli też `null`. „Duplikuj” mówił wtedy „Nie znaleziono
 * faktury do skopiowania. Mogła zostać usunięta albo należy do innej firmy”,
 * a „Wystaw teraz” i podpowiedź „jak ostatnio” (`prefillFromLastInvoiceAction`)
 * kończyły się po cichu. Nic nie trafiało do Sentry.
 *
 * Niezmiennik: przy błędzie odczytu faktury albo jej pozycji żadna ścieżka nie
 * mówi „nie znaleziono” ani „mogła zostać usunięta”, „Duplikuj” mówi o błędzie
 * odczytu, podpowiedź „jak ostatnio” znika, a operator dostaje zgłoszenie.
 * Faktura obca, kosztowa albo brakująca (odczyt udany) dalej daje „nie
 * znaleziono”, bez zgłoszenia.
 *
 * Prawdziwe akcje i prawdziwa strona; atrapy tylko dla bazy (w pamięci,
 * z błędem odczytu tabeli), sesji, Sentry i części strony spoza podkładu
 * (jak `faktury-cykliczne-podklad.test.ts`).
 */

const TENANT = 'ten-1';
const OTHER = 'ten-2';
const TPL = '7f1c2d3e-4b5a-4c6d-8e7f-901234567890';
const POS = '3a2b1c0d-9e8f-4a7b-8c6d-5e4f3a2b1c0d';
const BLAD_BAZY = { code: '57014', message: 'canceling statement due to statement timeout' };

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  captureException: vi.fn(),
  pageContext: vi.fn(),
  formProps: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/supabase/auth-context', () => ({
  requireUserAndActiveOrg: mocks.auth,
  ActionAuthError: class ActionAuthError extends Error {},
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/invoices/ksef-submit-enqueue', () => ({ enqueueKsefSubmitAfterDraft: vi.fn() }));
vi.mock('@/lib/gus/client', () => ({ lookupCompanyByNip: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: mocks.captureException, captureMessage: vi.fn() }));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: mocks.pageContext }));
vi.mock('@/lib/invoices/vat-exemption', async (orig) => ({
  ...(await orig<typeof import('@/lib/invoices/vat-exemption')>()),
  readTenantVatExemption: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/invoices/load-tenant-seller', () => ({ loadTenantSellerForForms: vi.fn().mockResolvedValue(null) }));
vi.mock('@/components/invoices/invoice-form', () => ({
  InvoiceForm: (props: Record<string, unknown>) => {
    mocks.formProps.push(props);
    return null;
  },
}));

import { prefillFromInvoiceAction, prefillFromLastInvoiceAction } from '@/components/invoices/actions';
import NewRegularInvoicePage from '@/app/(dashboard)/invoices/new/regular/page';

let db: MemoryDb;

function wzor(extra: Row = {}): Row {
  return {
    id: TPL, tenant_id: TENANT, direction: 'outgoing', invoice_kind: 'regular', internal_number: 'FV/7/09/2026',
    issue_date: '2026-09-10', payment_due_date: '2026-09-24', days_to_payment: null, created_at: '2026-09-10T08:00:00Z',
    is_b2c: false, buyer_id_type: 'nip', buyer_pesel: null, buyer_id_number: null,
    fa3_data: {
      buyer: { nip: '1234567890', name: 'Klient sp. z o.o.', address: { countryCode: 'PL', addressLine1: 'ul. B 2', addressLine2: '00-002 Warszawa' } },
      payment: { method: 'transfer', bankAccount: 'PL61109010140000071219812874' },
    },
    ...extra,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-20T08:00:00Z'));
  db = memoryDb({
    tenants: [{ id: TENANT, nip: '1234567890', name: 'Moja Firma', address_json: null }],
    invoices: [wzor()],
    invoice_line_items: [
      { id: 'l1', invoice_id: TPL, ordinal: 1, name: 'Abonament', unit: 'mies.', quantity: 1, unit_price_net: 500, vat_rate: '23' },
    ],
  });
  mocks.auth.mockResolvedValue({ supabase: fakeSupabase(db), user: { id: 'user-1' }, tenantId: TENANT, role: 'owner' });
  mocks.pageContext.mockResolvedValue({ supabase: fakeSupabase(db), user: { id: 'user-1' }, tenantId: TENANT });
  mocks.formProps.length = 0;
});

const BLEDY = [
  ['faktury-wzoru', 'invoices:select'],
  ['pozycji faktury-wzoru', 'invoice_line_items:select'],
] as const;

describe('REC-03: podkład z faktury przy błędzie odczytu', () => {
  describe.each(BLEDY)('błąd odczytu %s', (_nazwa, klucz) => {
    it('„Duplikuj” (prefillFromInvoiceAction): odrzucenie zamiast „nie ma”, ze zgłoszeniem', async () => {
      db.failures[klucz] = BLAD_BAZY;

      const wynik = await prefillFromInvoiceAction(TPL).then(
        (p) => ({ odrzucone: false as const, p }),
        () => ({ odrzucone: true as const, p: null }),
      );

      expect(wynik).toEqual({ odrzucone: true, p: null });
      expect(mocks.captureException).toHaveBeenCalled();
    });

    it('podpowiedź „jak ostatnio” (prefillFromLastInvoiceAction): znika bez wyjątku, ze zgłoszeniem', async () => {
      db.failures[klucz] = BLAD_BAZY;

      expect(await prefillFromLastInvoiceAction()).toBeNull();
      expect(mocks.captureException).toHaveBeenCalled();
    });
  });

  it('kontrola: odczyty udane, podkład z pozycjami jak dotąd, bez zgłoszenia', async () => {
    const p = await prefillFromInvoiceAction(TPL);
    expect(p?.values.lines).toEqual([{ name: 'Abonament', unit: 'mies.', quantity: 1, unitPriceNet: 500, vatRate: '23' }]);
    expect((await prefillFromLastInvoiceAction())?.values.lines).toHaveLength(1);
    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  it.each([
    ['faktura innej firmy', () => { db.tables.invoices = [wzor({ tenant_id: OTHER })]; }],
    ['faktura kosztowa', () => { db.tables.invoices = [wzor({ direction: 'incoming' })]; }],
    ['nieistniejąca', () => { db.tables.invoices = []; }],
  ])('kontrola: %s (odczyt udany) dalej daje null, bez zgłoszenia', async (_opis, ustaw) => {
    ustaw();
    await expect(prefillFromInvoiceAction(TPL)).resolves.toBeNull();
    expect(mocks.captureException).not.toHaveBeenCalled();
  });
});

describe('REC-03: strona „Duplikuj” (/invoices/new/regular?wzor=<id>)', () => {
  async function strona(): Promise<string> {
    return renderToStaticMarkup(await NewRegularInvoicePage({ searchParams: Promise.resolve({ wzor: TPL }) }));
  }

  it.each(BLEDY)('błąd odczytu %s: komunikat o błędzie odczytu, nie „nie znaleziono”, pusty formularz', async (_nazwa, klucz) => {
    db.failures[klucz] = BLAD_BAZY;

    const html = await strona();

    expect(html).toContain('Nie udało się wczytać faktury do skopiowania');
    expect(html).not.toContain('Nie znaleziono faktury do skopiowania');
    expect(html).not.toContain('Mogła zostać usunięta');
    expect(html).not.toContain('pozycje i sposób zapłaty jak w kopiowanej fakturze');
    expect(html).toContain('napisz do nas przez Pomoc');
    expect(mocks.formProps.at(-1)?.initialValues ?? null).toBeNull();
    expect(mocks.captureException).toHaveBeenCalled();
  });

  it('faktury nie ma (odczyt udany): „nie znaleziono” jak dotąd, bez zgłoszenia', async () => {
    db.tables.invoices = [];

    const html = await strona();

    expect(html).toContain('Nie znaleziono faktury do skopiowania');
    expect(html).not.toContain('Nie udało się wczytać faktury do skopiowania');
    expect(mocks.captureException).not.toHaveBeenCalled();
  });
});

describe('REC-03: „Wystaw teraz” faktury cyklicznej (/invoices/new/regular?cykliczna=<id>) przy błędzie odczytu pozycji wzoru', () => {
  it('komunikat „nie udało się wczytać faktury-wzoru”, pusty formularz, ze zgłoszeniem', async () => {
    db.tables.recurring_invoices = [{
      id: POS, tenant_id: TENANT, template_invoice_id: TPL, name: 'Abonament', frequency: 'monthly',
      day_of_month: 10, next_run_date: '2026-11-10', active: true, created_by: 'user-1',
      created_at: '2026-10-01T08:00:00Z', updated_at: '2026-10-01T08:00:00Z',
    }];
    db.failures['invoice_line_items:select'] = BLAD_BAZY;

    const html = renderToStaticMarkup(await NewRegularInvoicePage({ searchParams: Promise.resolve({ cykliczna: POS }) }));

    expect(html).toContain('Nie udało się wczytać faktury-wzoru');
    expect(html).not.toContain('Wypełniliśmy formularz na podstawie faktury');
    expect(mocks.formProps.at(-1)?.initialValues ?? null).toBeNull();
    expect(mocks.captureException).toHaveBeenCalled();
  });
});
