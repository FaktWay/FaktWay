import { describe, expect, it, vi } from 'vitest';

/**
 * Krok 2.1, zaliczka, korekta i faktura cykliczna w walucie (decyzja agenta G29,
 * do potwierdzenia przez księgową). Korekta faktury w walucie obcej wpisywałaby
 * dziś `currency: 'PLN'` i kwoty w walucie jako złote, a kursów korekty
 * (`KursWalutyZK`, `KursWalutyZW`) nie liczy nic. Do decyzji księgowej
 * (G29: kurs przy korekcie i różnice kursowe) korekta takiej faktury odmawia
 * z wyjściem, a zaliczka i faktura cykliczna zostają w złotych.
 */

vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/ksef/claim-environment', () => ({ requireConfiguredKsefEnvironment: () => 'test' }));

const { getCorrectionParentContext } = await import('@/lib/invoices/issue-correction');
const { templateRejection, TEMPLATE_FILTERS } = await import('@/lib/invoices/recurring/template');
const { korektaWWalucieOdmowa } = await import('@/lib/invoices/waluty-wylacznik-wspolne');

function kontekst(currency: string | null) {
  const wiersz = {
    id: 'p-1', tenant_id: 't-1', issue_date: '2026-11-10', internal_number: 'FV/9/2026',
    ksef_number: '1234567890-20261110-ABCDEF-01', net_total: 100, vat_total: 23, gross_total: 123,
    seller_data: null, buyer_data: null, origin: 'faktway', fp_paragon: null, fp_ksef: null, currency,
  };
  const q: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'neq', 'in', 'order', 'is']) q[m] = () => q;
  q.maybeSingle = async () => ({ data: wiersz, error: null });
  q.then = (res: (v: unknown) => unknown) => res({ data: [], error: null });
  return async () => ({
    supabase: { from: () => q } as never,
    tenant: { id: 't-1', nip: '5260001246' } as never,
  });
}

describe('korekta faktury w walucie obcej', () => {
  it('faktura pierwotna w EUR: odmowa z nazwą dokumentu i wyjściem, bez kontekstu', async () => {
    const w = await getCorrectionParentContext(kontekst('EUR') as never, 'p-1');
    expect(w.success).toBe(false);
    if (w.success) return;
    expect(w.error).toContain('FV/9/2026');
    expect(w.error).toContain('EUR');
    expect(w.error).toContain('Aplikacji Podatnika KSeF');
  });

  it('tekst odmowy ma nazwę dokumentu i wyjście', () => {
    const t = korektaWWalucieOdmowa('FV/9/2026', 'USD');
    expect(t).toContain('FV/9/2026');
    expect(t).toContain('USD');
    expect(t).toMatch(/korekt/i);
  });

  it('faktura w złotych nie dostaje odmowy waluty', async () => {
    const w = await getCorrectionParentContext(kontekst('PLN') as never, 'p-1');
    if (!w.success) expect(w.error).not.toContain('walucie obcej');
  });
});

describe('faktura cykliczna w walucie', () => {
  it('wzorem może być tylko faktura w złotych, a filtr szablonów ma PLN', () => {
    expect(TEMPLATE_FILTERS.currency).toBe('PLN');
    const wynik = templateRejection({ ...TEMPLATE_FILTERS, currency: 'EUR' } as never);
    expect(wynik).toContain('w złotych');
  });
});
