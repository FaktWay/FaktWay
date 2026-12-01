import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Noc 2026-12-01, KOR-05. Faktura w walucie obcej (krok 2.1, D56, za
 * wyłącznikiem `foreignCurrencyEnabled`) ma pozycje i sumy w walucie, a kurs
 * w `fa3_data`. Ścieżka korekty nie czytała waluty faktury pierwotnej:
 * `readAcceptedCorrectionParent` nie brał kolumny `currency`, a zapis korekty
 * i jej plik FA(3) mają złote na sztywno. Korekta faktury w EUR przechodziła
 * więc jako dokument w PLN z kwotami w euro, bez kursu i bez P_14_xW
 * (art. 106e ust. 11, art. 31a ustawy o VAT; RP-WAL-02, RP-FA-KOR-01).
 * Projekt mówi „korekta w walucie czeka na złoty przypadek G29, odmowa podaje
 * przyczynę i wyjście” (`lib/xml/invoice-calculator.ts`, `currencyErrors`),
 * ale żadna ścieżka korekty tej odmowy nie miała.
 *
 * Harness jak w tests/unit/korekta-lancuch.test.ts. Atrapa zwraca kolumnę
 * `currency` faktury pierwotnej tylko wtedy, gdy zapytanie o nią prosi, tak jak
 * PostgREST: naprawa musi ją naprawdę czytać.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const PARENT = '00000000-0000-4000-8000-000000000001';

type Row = Record<string, unknown>;
const st = vi.hoisted(() => ({
  inserted: [] as Row[],
  enqueued: 0,
  /** Waluta faktury pierwotnej w bazie; `undefined` = kolumna bez wartości (stary wiersz). */
  currency: 'EUR' as string | null | undefined,
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/xml/invoice-calculator', async (orig) => ({
  ...(await orig<typeof import('@/lib/xml/invoice-calculator')>()),
  validateNipChecksum: () => true,
}));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/invoices/ksef-submit-enqueue', () => ({
  enqueueKsefSubmitAfterDraft: vi.fn(async () => {
    st.enqueued += 1;
    return { ok: true };
  }),
}));
vi.mock('@/lib/supabase/auth-context', () => ({
  requireUserAndActiveOrg: async () => {
    const { createClient } = await import('@/lib/supabase/server');
    return { supabase: await createClient(), user: { id: 'fixture-user' }, tenantId: TENANT, role: 'owner' };
  },
  ActionAuthError: class ActionAuthError extends Error {},
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      let columns = '';
      const parent = (): Row => ({
        id: PARENT, tenant_id: TENANT, issue_date: '2026-09-30', internal_number: 'FV 1/09/2026', ksef_number: 'KSEF-TEST-1',
        net_total: 1000, vat_total: 230, gross_total: 1230, fa3_data: null, origin: null,
        seller_data: { nip: '1234567890', name: 'Firma testowa', address: { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' } },
        buyer_data: { nip: '1234567890', name: 'Nabywca testowy', address: { countryCode: 'PL', addressLine1: 'ul. Testowa 2', addressLine2: '00-002 Warszawa' } },
        // Jak PostgREST: kolumna tylko wtedy, gdy zapytanie ją wybiera.
        ...(/\bcurrency\b/.test(columns) && st.currency !== undefined ? { currency: st.currency } : {}),
      });
      const result = () => {
        if (table === 'tenants') return { data: { id: TENANT, nip: '1234567890', name: 'Firma testowa', address_json: { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' } }, error: null };
        if (table === 'invoice_line_items') {
          return { data: filters.invoice_id === PARENT ? [{ name: 'Usługa', unit: 'szt.', quantity: 10, unit_price_net: 100, vat_rate: '23' }] : [], error: null };
        }
        if (table === 'invoices' && 'parent_invoice_id' in filters) return { data: [], error: null };
        if (table === 'invoices') return { data: filters.id === PARENT ? parent() : null, error: null };
        return { data: [], error: null };
      };
      const q = {
        select: (cols?: string) => { columns = typeof cols === 'string' ? cols : ''; return q; },
        eq: (k: string, v: unknown) => { filters[k] = v; return q; },
        order: () => q,
        maybeSingle: async () => result(),
        single: async () => result(),
        then: (ok: (v: unknown) => unknown) => Promise.resolve(result()).then(ok),
        insert: (payload: Row) => {
          if (table === 'invoices') st.inserted.push(payload);
          return table === 'invoices'
            ? { select: () => ({ single: async () => ({ data: { id: 'inv-new' }, error: null }) }) }
            : Promise.resolve({ error: null });
        },
        delete: () => q,
      };
      return q;
    },
  }),
}));

import {
  getCorrectionParentContextAction,
  saveAndSendCorrectionAction,
  saveCorrectionDraftAction,
} from '@/components/invoices/correction-actions';

vi.stubEnv('KSEF_ENV', 'test');

const line = (quantity: number) => ({ name: 'Usługa', unit: 'szt.', quantity, unitPriceNet: 100, vatRate: '23' });

function payload(o: Record<string, unknown>) {
  return {
    invoiceType: 'correction',
    internalNumber: 'FK/1/10/2026',
    issueDate: '2026-10-03',
    paymentMethod: 'transfer',
    paymentDueDate: '2026-10-17',
    parentInvoiceId: PARENT,
    parentInvoiceNumber: 'FV 1/09/2026',
    parentInvoiceIssueDate: '2026-09-30',
    parentKsefNumber: 'KSEF-TEST-1',
    correctionReason: 'Reklamacja',
    typKorekty: '2',
    seller: { nip: '1234567890', name: 'Firma testowa', address: { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' } },
    buyer: { type: 'b2b', idType: 'nip', nip: '1234567890', name: 'Nabywca testowy', address: { countryCode: 'PL', addressLine1: 'ul. Testowa 2', addressLine2: '00-002 Warszawa' } },
    ...o,
  } as never;
}

const beforeAfter = () => payload({ correctionType: 'before_after', linesBefore: [line(10)], linesAfter: [line(8)] });
const amountChange = () => payload({ correctionType: 'amount_change', amountChange: { description: 'Rabat po reklamacji', netDelta: -100, vatDelta: -23, grossDelta: -123 } });

/** Odmowa nazywa fakturę i walutę, mówi, czego FaktWay nie robi, i daje wyjście. */
const refusal = (currency: string) => ({
  success: false,
  error: expect.stringMatching(new RegExp(`FV 1/09/2026.*${currency}[\\s\\S]*Napisz do nas`)),
});

beforeEach(() => {
  st.inserted = [];
  st.enqueued = 0;
  st.currency = 'EUR';
});

describe('KOR-05: korekta faktury w walucie obcej', () => {
  it('formularz korekty faktury w EUR dostaje odmowę z nazwą faktury i waluty, nie stan przed w złotych', async () => {
    const ctx = await getCorrectionParentContextAction(PARENT);
    expect(ctx).toMatchObject(refusal('EUR'));
  });

  it('zapis szkicu korekty „przed/po” faktury w EUR: odmowa i nic nie trafia do bazy', async () => {
    const r = await saveCorrectionDraftAction(beforeAfter(), TENANT);
    expect(r).toMatchObject(refusal('EUR'));
    expect(st.inserted).toEqual([]);
  });

  it('zapis korekty kwotowej faktury w EUR: odmowa i nic nie trafia do bazy', async () => {
    const r = await saveCorrectionDraftAction(amountChange(), TENANT);
    expect(r).toMatchObject(refusal('EUR'));
    expect(st.inserted).toEqual([]);
  });

  it('„Wystaw i wyślij” korekty faktury w USD: odmowa, bez zapisu i bez kolejki KSeF', async () => {
    st.currency = 'USD';
    // Do KSeF idzie tylko dokument z dzisiejszą datą wystawienia (Warszawa).
    const dzis = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Warsaw' }).format(new Date());
    const termin = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Warsaw' }).format(new Date(Date.now() + 14 * 86_400_000));
    const r = await saveAndSendCorrectionAction(
      payload({ correctionType: 'before_after', linesBefore: [line(10)], linesAfter: [line(8)], issueDate: dzis, paymentDueDate: termin }),
      TENANT,
    );
    expect(r).toMatchObject(refusal('USD'));
    expect(st.inserted).toEqual([]);
    expect(st.enqueued).toBe(0);
  });

  it('kod waluty zapisany małymi literami („eur”) to też waluta obca', async () => {
    st.currency = 'eur';
    const ctx = await getCorrectionParentContextAction(PARENT);
    expect(ctx).toMatchObject(refusal('EUR'));
  });

  it('faktura w złotych: formularz i zapis bez zmian (korekta w PLN)', async () => {
    st.currency = 'PLN';
    const ctx = await getCorrectionParentContextAction(PARENT);
    expect(ctx).toMatchObject({ success: true, grossTotal: 1230 });
    const r = await saveCorrectionDraftAction(beforeAfter(), TENANT);
    expect(r).toMatchObject({ success: true });
    expect(st.inserted[0]).toEqual(expect.objectContaining({ currency: 'PLN', net_total: -200, vat_total: -46, gross_total: -246 }));
  });

  it('stary wiersz bez waluty (null): korekta w złotych bez zmian (domyślna wartość kolumny to PLN)', async () => {
    st.currency = null;
    const r = await saveCorrectionDraftAction(beforeAfter(), TENANT);
    expect(r).toMatchObject({ success: true });
  });
});
