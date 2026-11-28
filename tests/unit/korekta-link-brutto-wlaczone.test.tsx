import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MemoryTables, Row } from './helpers/baza-w-pamieci';

const db = vi.hoisted(() => ({ tables: {} as MemoryTables }));
const wylacznik = vi.hoisted(() => ({ on: false }));
const TENANT = '11111111-1111-4111-8111-111111111111';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/invoices/ceny-brutto-wylacznik', () => ({
  czyCenyBruttoWlaczone: async () => wylacznik.on,
  cenyBruttoDostepne: async () => wylacznik.on,
}));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/invoices/ksef-submit-enqueue', () => ({ enqueueKsefSubmitAfterDraft: vi.fn(async () => ({ ok: true })) }));
vi.mock('@/components/invoices/actions-detail', () => ({ downloadInvoiceXmlAction: vi.fn() }));
vi.mock('@/components/invoices/draft-actions', () => ({ deleteDraftInvoiceAction: vi.fn(), sendDraftInvoiceAction: vi.fn() }));
vi.mock('@/components/invoices/email-invoice-button', () => ({ EmailInvoiceButton: () => null }));
vi.mock('@/components/invoices/failed-invoice-actions', () => ({ FailedInvoiceActions: () => null }));
vi.mock('@/components/invoices/draft-invoice-actions', () => ({ DraftInvoiceActions: () => null }));
vi.mock('@/lib/download', () => ({ saveBlob: vi.fn() }));
// Fikcyjny NIP 1234567890 (AGENTS.md) nie ma sumy kontrolnej; reszta kalkulatora prawdziwa.
vi.mock('@/lib/xml/invoice-calculator', async (orig) => ({
  ...(await orig<typeof import('@/lib/xml/invoice-calculator')>()),
  validateNipChecksum: () => true,
}));
vi.mock('@/lib/supabase/admin', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return { createAdminClient: () => memoryClient(db.tables) };
});
vi.mock('@/lib/supabase/auth-context', async () => {
  const { memoryClient } = await import('./helpers/baza-w-pamieci');
  return {
    requireUserAndActiveOrg: async () => ({ supabase: memoryClient(db.tables), user: { id: 'uzytkownik' }, tenantId: TENANT, role: 'owner' }),
    ActionAuthError: class ActionAuthError extends Error {},
  };
});

import { getCorrectionParentContextAction } from '@/components/invoices/correction-actions';
import { documentGrossPrices } from '@/lib/invoices/document-lines';
import {
  correctionRefusalFromLines,
  loadInvoiceListRowFacts,
  type CorrectionLineFacts,
  type ListRowFactsRow,
} from '@/lib/invoices/list-row-facts';
import type { PageContext } from '@/lib/supabase/page-context';
import { memoryClient } from './helpers/baza-w-pamieci';

/**
 * Plan kompletnej aplikacji, ceny brutto (e) cz. 2, luka po D6: formularz korekty
 * przyjmuje fakturę w cenach brutto przy włączonym wyłączniku `grossPricesEnabled`,
 * ale lista faktur i szczegóły dalej chowały „Korekta” (tekst „jeszcze nie
 * przygotowuje”). Trzy drogi (formularz, lista, szczegóły) mają mówić to samo.
 */

const PARENT = '00000000-0000-4000-8000-000000000001';
const NUMER = 'FV 7/11/2026';
const ADRES = { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' };
const SPRZEDAWCA = { nip: '1234567890', name: 'Firma testowa', address: ADRES };
const NABYWCA = { nip: '1234567890', name: 'Klient testowy', address: ADRES };

/** 3 x 1,00 zl brutto przy 23 %: VAT stawki 0,56 od 3,00, netto pozycji 0,81 / 0,81 / 0,82 (#835). */
const POZYCJE = [
  { net: 0.81, vat: 0.19, gross: 1 },
  { net: 0.81, vat: 0.19, gross: 1 },
  { net: 0.82, vat: 0.18, gross: 1 },
];
const LINIE_DOKUMENTU = POZYCJE.map((p, i) => ({
  ordinal: i + 1, name: `Kawa ${i + 1}`, unit: 'szt.', quantity: 1, unitPriceGross: 1, vatRate: '23',
  netAmount: p.net, vatAmount: p.vat, grossAmount: p.gross,
}));

function fakturaBrutto(
  fa3: Record<string, unknown>,
  zmiana: (pozycja: Record<string, unknown>, i: number) => Record<string, unknown> = (p) => p,
) {
  db.tables.invoices!.push({
    id: PARENT, tenant_id: TENANT, direction: 'outgoing', invoice_kind: 'regular', invoice_type: 'VAT', origin: 'app',
    ksef_status: 'accepted', ksef_environment: 'test', ksef_number: '1234567890-20261102-0100001AF601-B1', currency: 'PLN',
    internal_number: NUMER, issue_date: '2026-11-02', payment_status: 'unpaid', paid_amount: 0, payment_due_date: '2026-11-16',
    net_total: 2.44, vat_total: 0.56, gross_total: 3, advance_invoice_ids: [],
    seller_data: SPRZEDAWCA, buyer_data: NABYWCA,
    fa3_data: { internalNumber: NUMER, ...fa3 },
  });
  db.tables.invoice_line_items!.push(...POZYCJE.map((p, i) => zmiana({
    id: `${PARENT}-${i + 1}`, invoice_id: PARENT, ordinal: i + 1, name: `Kawa ${i + 1}`, unit: 'szt.',
    quantity: 1, unit_price_net: null, net_amount: p.net, vat_rate: '23', vat_amount: p.vat, gross_amount: p.gross,
  }, i)));
}

async function trzyDrogi() {
  const ctx = await getCorrectionParentContextAction(PARENT);
  const row = db.tables.invoices![0]! as Row;
  const lines = db.tables.invoice_line_items! as unknown as CorrectionLineFacts[];
  const grossPrices = documentGrossPrices(row.fa3_data as Parameters<typeof documentGrossPrices>[0]);
  const refusal = correctionRefusalFromLines(lines, grossPrices, NUMER, wylacznik.on);
  const facts = await loadInvoiceListRowFacts(
    memoryClient(db.tables) as unknown as PageContext['supabase'],
    TENANT,
    [row as unknown as ListRowFactsRow],
  );
  return { ctx, refusal, canCorrect: facts.get(PARENT)!.canCorrect };
}

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  wylacznik.on = true;
  db.tables = { tenants: [{ id: TENANT, nip: '1234567890', name: 'Firma testowa', address_json: ADRES }], invoices: [], invoice_line_items: [] };
});

describe('„Korekta” przy fakturze w cenach brutto zgodna z formularzem korekty (wyłącznik włączony)', () => {
  it('faktura FaktWay w cenach brutto, stawka 23: formularz przyjmuje, lista ma „Korekta”, szczegóły bez powodu', async () => {
    fakturaBrutto({ pricesGross: true, lines: LINIE_DOKUMENTU });
    const { ctx, refusal, canCorrect } = await trzyDrogi();
    expect(ctx.success).toBe(true);
    expect(refusal).toBeNull();
    expect(canCorrect).toBe(true);
  });

  it.each([
    ['pozycja ze stawką bez podatku (zw)', (p: Record<string, unknown>, i: number) => (i === 1 ? { ...p, vat_rate: 'zw' } : p), /nie ma podatku/],
    ['pozycja bez zapisanych kwot', (p: Record<string, unknown>, i: number) => (i === 0 ? { ...p, net_amount: null } : p), /nie przyjmie/],
  ] as const)('%s: formularz odmawia, lista bez „Korekta”, szczegóły mówią to samo', async (_label, zmiana, przyczyna) => {
    fakturaBrutto({ pricesGross: true, lines: LINIE_DOKUMENTU }, zmiana);
    const { ctx, refusal, canCorrect } = await trzyDrogi();
    expect(ctx.success).toBe(false);
    const error = ctx.success ? '' : ctx.error;
    expect(error).toMatch(przyczyna);
    expect(error).toMatch(/Napisz do nas/);
    expect(refusal).toBe(error);
    expect(canCorrect).toBe(false);
  });

  it('plik z KSeF z ceną brutto (P_9B): trzy drogi dają ten sam wynik', async () => {
    fakturaBrutto({ ksefLineFields: POZYCJE.map((_, i) => ({ ordinal: i + 1, P_9B: 1 })) });
    const { ctx, refusal, canCorrect } = await trzyDrogi();
    expect(refusal === null).toBe(ctx.success);
    expect(canCorrect).toBe(ctx.success);
  });

  it('pozycja bez ceny netto i bez ceny brutto w dokumencie: nadal odmowa, bez linku', async () => {
    fakturaBrutto({ lines: LINIE_DOKUMENTU.map(({ unitPriceGross: _cena, ...l }) => l) });
    const { ctx, refusal, canCorrect } = await trzyDrogi();
    expect(ctx.success).toBe(false);
    expect(refusal).toBe(ctx.success ? '' : ctx.error);
    expect(canCorrect).toBe(false);
  });

  it('wyłącznik wyłączony: faktura w cenach brutto bez „Korekta”, powód jak formularz', async () => {
    wylacznik.on = false;
    fakturaBrutto({ pricesGross: true, lines: LINIE_DOKUMENTU });
    const { ctx, refusal, canCorrect } = await trzyDrogi();
    expect(ctx.success).toBe(false);
    expect(refusal).toBe(ctx.success ? '' : ctx.error);
    expect(canCorrect).toBe(false);
  });
});
