import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb } from '../helpers/fake-supabase-memory';

/**
 * Ceny produktów dla kontrahenta (plan kompletnej aplikacji, krok 2.6; migracja 00227).
 * Wyłącznik `contractorPricesEnabled` (brak wiersza, `false` albo błąd odczytu = wyłączone),
 * schemat ceny, podpowiedź z ceną kontrahenta (nabywca rozpoznany po NIP-ie w firmie z sesji),
 * akcje zapisu i usunięcia z audytem. Atrapy tylko dla flagi, sesji i bazy (w pamięci);
 * RLS i wyzwalacz jednej firmy: tests/rls-ceny-kontrahenta.test.ts na prawdziwej bazie.
 */

const TENANT = 'ten-1';
const OTHER_TENANT = 'ten-2';
const P1 = '11111111-1111-4111-8111-111111111111';
const C1 = '22222222-2222-4222-8222-222222222222';
const C2 = '33333333-3333-4333-8333-333333333333';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), audit: vi.fn(), revalidate: vi.fn(), flag: vi.fn() }));
vi.mock('@/lib/supabase/auth-context', () => ({
  requireOrgRole: mocks.auth,
  ActionAuthError: class ActionAuthError extends Error {},
}));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }));
vi.mock('@/lib/audit/log', () => ({ logAudit: mocks.audit }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: mocks.flag }));

import {
  deleteContractorPriceAction,
  listContractorPricesAction,
  saveContractorPriceAction,
  suggestProductsAction,
} from '@/app/actions/produkty';
import { czyCenyKontrahentaWlaczone, cenyKontrahentaDostepne } from '@/lib/produkty/ceny-kontrahenta';
import { contractorPriceSchema } from '@/lib/produkty/ceny-kontrahenta-model';

let db: MemoryDb;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.flag.mockResolvedValue(true);
  db = memoryDb({
    products: [
      { id: P1, tenant_id: TENANT, name: 'Szkolenie BHP', unit: 'godz.', default_price_net: 150, default_price_gross: 184.5, default_vat_rate: '23', pkwiu_code: null, gtu_code: null, is_archived: false, use_count: 0 },
    ],
    contractors: [
      { id: C1, tenant_id: TENANT, nip: '1234567890', name: 'Alfa sp. z o.o.' },
      { id: C2, tenant_id: TENANT, nip: '9876543210', name: 'Beta sp. z o.o.' },
    ],
    product_contractor_prices: [],
  });
  mocks.auth.mockResolvedValue({ supabase: fakeSupabase(db), tenantId: TENANT, user: { id: 'u1' }, role: 'member' });
});

describe('wyłącznik contractorPricesEnabled', () => {
  it('włączony tylko przy true; błąd odczytu rzuca, a ekran widzi wyłączony', async () => {
    mocks.flag.mockResolvedValueOnce(true);
    await expect(czyCenyKontrahentaWlaczone()).resolves.toBe(true);
    mocks.flag.mockResolvedValueOnce(false);
    await expect(czyCenyKontrahentaWlaczone()).resolves.toBe(false);
    mocks.flag.mockRejectedValueOnce(new Error('baza'));
    await expect(czyCenyKontrahentaWlaczone()).rejects.toThrow();
    mocks.flag.mockRejectedValueOnce(new Error('baza'));
    await expect(cenyKontrahentaDostepne()).resolves.toBe(false);
    expect(mocks.flag).toHaveBeenCalledWith('contractorPricesEnabled');
  });
});

describe('contractorPriceSchema', () => {
  it('przyjmuje cenę netto, brutto albo obie, z przecinkiem', () => {
    expect(contractorPriceSchema.parse({ priceNet: '120,50', priceGross: '' })).toEqual({ priceNet: 120.5, priceGross: null });
    expect(contractorPriceSchema.parse({ priceNet: '', priceGross: 150 })).toEqual({ priceNet: null, priceGross: 150 });
  });
  it('odrzuca brak obu cen, minus i trzy miejsca po przecinku', () => {
    expect(contractorPriceSchema.safeParse({ priceNet: '', priceGross: '' }).success).toBe(false);
    expect(contractorPriceSchema.safeParse({ priceNet: '-1', priceGross: '' }).success).toBe(false);
    expect(contractorPriceSchema.safeParse({ priceNet: '1,234', priceGross: '' }).success).toBe(false);
  });
});

describe('saveContractorPriceAction', () => {
  it('zapisuje cenę firmy z sesji, drugi zapis zmienia ją zamiast dublować, audytuje', async () => {
    const a = await saveContractorPriceAction(P1, C1, { priceNet: '120,00', priceGross: '' }, TENANT);
    expect(a.success).toBe(true);
    const b = await saveContractorPriceAction(P1, C1, { priceNet: '110,00', priceGross: '' }, TENANT);
    expect(b.success).toBe(true);
    expect(db.tables.product_contractor_prices).toHaveLength(1);
    expect(db.tables.product_contractor_prices[0]).toMatchObject({ tenant_id: TENANT, product_id: P1, contractor_id: C1, price_net: 110 });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'product.contractor_price_set', tenantId: TENANT, entityId: P1 }));
  });

  it('odmawia przy wyłączonym wyłączniku i przy błędzie odczytu, bez dotykania bazy', async () => {
    mocks.flag.mockResolvedValueOnce(false);
    const off = await saveContractorPriceAction(P1, C1, { priceNet: '120', priceGross: '' }, TENANT);
    expect(off.success).toBe(false);
    mocks.flag.mockRejectedValueOnce(new Error('baza'));
    const unknown = await saveContractorPriceAction(P1, C1, { priceNet: '120', priceGross: '' }, TENANT);
    expect(unknown.success).toBe(false);
    expect(db.touched).toHaveLength(0);
  });

  it('odmawia produktu albo kontrahenta spoza firmy, z wyjściem w komunikacie', async () => {
    db.tables.contractors.push({ id: 'cx', tenant_id: OTHER_TENANT, nip: '5555555555', name: 'Obca' });
    const r = await saveContractorPriceAction(P1, 'cx', { priceNet: '120', priceGross: '' }, TENANT);
    expect(r).toMatchObject({ success: false });
    expect((r as { error: string }).error).toMatch(/Odśwież/);
    expect(db.tables.product_contractor_prices).toHaveLength(0);
  });

  it('odmawia złej ceny bez dotykania bazy', async () => {
    const r = await saveContractorPriceAction(P1, C1, { priceNet: '', priceGross: '' }, TENANT);
    expect(r.success).toBe(false);
    expect(db.touched).toHaveLength(0);
  });
});

describe('deleteContractorPriceAction i lista', () => {
  it('usuwa cenę i audytuje; lista pokazuje nazwę kontrahenta', async () => {
    await saveContractorPriceAction(P1, C1, { priceNet: '120', priceGross: '' }, TENANT);
    const list = await listContractorPricesAction(P1);
    expect(list).toMatchObject({ ok: true, items: [{ contractorId: C1, contractorName: 'Alfa sp. z o.o.', priceNet: 120, priceGross: null }] });
    const r = await deleteContractorPriceAction(P1, C1, TENANT);
    expect(r.success).toBe(true);
    expect(db.tables.product_contractor_prices).toHaveLength(0);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'product.contractor_price_deleted' }));
  });

  it('ceny, której nie ma w tej firmie, nie usuwa na niby: błąd i brak audytu', async () => {
    mocks.audit.mockClear();
    expect(await deleteContractorPriceAction(P1, C1, TENANT)).toEqual({ success: false, error: expect.stringContaining('Nie ma tej ceny w aktywnej firmie') });
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe('suggestProductsAction z NIP-em nabywcy', () => {
  beforeEach(async () => {
    await saveContractorPriceAction(P1, C1, { priceNet: '120,00', priceGross: '147,60' }, TENANT);
    mocks.audit.mockClear();
  });

  it('podstawia cenę kontrahenta i oznacza podpowiedź', async () => {
    const r = await suggestProductsAction('Szkolenie', '123-456-78-90');
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) throw new Error('ok');
    expect(r.items[0]).toMatchObject({ id: P1, priceNet: 120, priceGross: 147.6, contractorPrice: true });
  });

  it('inny nabywca, nabywca spoza kontrahentów i brak NIP-u dają cenę z katalogu', async () => {
    for (const nip of ['9876543210', '0000000000', undefined, '']) {
      const r = await suggestProductsAction('Szkolenie', nip);
      if (!r.ok) throw new Error('ok');
      expect(r.items[0]).toMatchObject({ priceNet: 150, priceGross: 184.5 });
      expect(r.items[0].contractorPrice).toBeUndefined();
    }
  });

  it('przy wyłączonym wyłączniku albo błędzie odczytu flagi cena z katalogu, bez czytania cen kontrahenta', async () => {
    db.touched.length = 0;
    mocks.flag.mockResolvedValueOnce(false);
    const off = await suggestProductsAction('Szkolenie', '1234567890');
    if (!off.ok) throw new Error('ok');
    expect(off.items[0]).toMatchObject({ priceNet: 150 });
    mocks.flag.mockRejectedValueOnce(new Error('baza'));
    const unknown = await suggestProductsAction('Szkolenie', '1234567890');
    if (!unknown.ok) throw new Error('ok');
    expect(unknown.items[0]).toMatchObject({ priceNet: 150 });
    // Cen kontrahenta nie czytano ani razu przy wyłączonym i nieznanym wyłączniku.
    expect(db.touched).not.toContain('product_contractor_prices');
    expect(db.touched).not.toContain('contractors');
  });

  it('błąd odczytu cen kontrahenta przy włączonym wyłączniku to ok:false, nie cena z katalogu', async () => {
    db.failures['product_contractor_prices:select'] = { code: '08006', message: 'x' };
    const r = await suggestProductsAction('Szkolenie', '1234567890');
    expect(r).toEqual({ ok: false });
  });
});
