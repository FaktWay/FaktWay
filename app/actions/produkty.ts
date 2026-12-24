'use server';

import { revalidatePath } from 'next/cache';

import { logAudit, type AuditAction } from '@/lib/audit/log';
import { czyCenyBruttoWlaczone } from '@/lib/invoices/ceny-brutto-wylacznik';
import { suggestProducts } from '@/lib/produkty/baza';
import { applyContractorPrices, cenyKontrahentaDostepne, czyCenyKontrahentaWlaczone, listContractorPrices } from '@/lib/produkty/ceny-kontrahenta';
import {
  CONTRACTOR_PRICE_NOT_FOUND,
  CONTRACTOR_PRICES_OFF,
  CONTRACTOR_PRICES_UNKNOWN,
  contractorPriceSchema,
  type ContractorPriceInput,
  type ContractorPriceItem,
} from '@/lib/produkty/ceny-kontrahenta-model';
import {
  duplicateProductMessage,
  PRODUCT_GROSS_PRICES_OFF,
  PRODUCT_GROSS_PRICES_UNKNOWN,
  productFormSchema,
  type ProductFormInput,
  type ProductSuggestion,
} from '@/lib/produkty/model';
import { ActionAuthError, requireOrgRole, type FormTenantCheck } from '@/lib/supabase/auth-context';

export type ProductActionResult = { success: true; id?: string } | { success: false; error: string };

/** Księgowa ma wgląd; katalog zmieniają pozostali członkowie (jak kontrahentów). */
const EDITOR_ROLES = ['owner', 'admin', 'member'] as const;
/** Podpowiedź tylko czyta katalog, więc dostaje ją każdy członek firmy. */
const READER_ROLES = ['owner', 'admin', 'member', 'accountant'] as const;

/**
 * Brak wiersza produktu w firmie (usunięty przez kogoś innego albo w innej karcie
 * wybrano inną firmę): powód i wyjście, bo sam brak nie mówił, co zrobić (ustalenie 22).
 */
const NOT_FOUND = 'Nie znaleziono produktu w tej firmie. Mógł go usunąć ktoś inny albo w innej karcie wybrano inną firmę. Odśwież katalog produktów, a jeśli produktu nie ma na liście, dodaj go jeszcze raz.';
/** Błąd bazy przy odczycie to nie brak produktu: klient spróbuje ponownie, a nie szuka produktu, który jest. */
const READ_FAILED_UPDATE = 'Nie udało się odczytać produktu, więc zmian nie zapisaliśmy. Spróbuj ponownie za chwilę.';
const READ_FAILED_DELETE = 'Nie udało się odczytać produktu, więc go nie usunęliśmy. Spróbuj ponownie za chwilę.';
/** Kod Postgresa dla naruszenia unikalnego klucza (nazwa + jednostka, 00186). */
const UNIQUE_VIOLATION = '23505';

async function context(firma: FormTenantCheck) {
  try {
    return { ctx: await requireOrgRole([...EDITOR_ROLES], firma) };
  } catch (e) {
    if (e instanceof ActionAuthError) return { error: e.message };
    throw e;
  }
}

const COLUMNS =
  'id, name, unit, default_price_net, default_price_gross, default_vat_rate, pkwiu_code, gtu_code, description, use_count';

function columnsOf(d: ReturnType<typeof productFormSchema.parse>) {
  return {
    name: d.name,
    unit: d.unit,
    default_price_net: d.defaultPriceNet,
    // Pole ceny brutto, które nie przyszło (ekran przy wyłączonym wyłączniku cen
    // brutto), zostawia zapisaną cenę brutto: kolumny nie ma w zapisie.
    ...(d.defaultPriceGross === undefined ? {} : { default_price_gross: d.defaultPriceGross }),
    default_vat_rate: d.defaultVatRate,
    pkwiu_code: d.pkwiuCode,
    gtu_code: d.gtuCode,
    description: d.description,
  };
}

/**
 * Nowa cena brutto produktu tylko przy włączonym wyłączniku `grossPricesEnabled`
 * (plan cen brutto, #884; B4.0 zasada 2). Odczyt wprost z bazy, błąd odczytu to
 * odmowa. Produkt bez ceny brutto i edycja bez zmiany ceny brutto flagi nie czytają.
 */
async function grossPriceRefusal(): Promise<string | null> {
  try {
    return (await czyCenyBruttoWlaczone()) ? null : PRODUCT_GROSS_PRICES_OFF;
  } catch {
    return PRODUCT_GROSS_PRICES_UNKNOWN;
  }
}

/** Dodanie produktu do katalogu firmy. Dubel nazwy i jednostki to komunikat z nazwą produktu. */
export async function createProductAction(input: ProductFormInput, expectedTenantId: string): Promise<ProductActionResult> {
  const c = await context({ expectedTenantId });
  if (!c.ctx) return { success: false, error: c.error };
  const parsed = productFormSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Nieprawidłowe dane produktu.' };

  if (parsed.data.defaultPriceGross !== null && parsed.data.defaultPriceGross !== undefined) {
    const refusal = await grossPriceRefusal();
    if (refusal) return { success: false, error: refusal };
  }

  const { supabase, tenantId, user } = c.ctx;
  const { data, error } = await supabase
    .from('products')
    .insert({ tenant_id: tenantId, ...columnsOf(parsed.data) })
    .select('id');
  if (error) {
    if (error.code === UNIQUE_VIOLATION) {
      return { success: false, error: duplicateProductMessage(parsed.data.name, parsed.data.unit) };
    }
    return { success: false, error: 'Nie udało się zapisać produktu. Spróbuj ponownie.' };
  }
  const id = (data as Array<{ id: string }> | null)?.[0]?.id;
  await logAudit({
    action: 'product.created',
    tenantId,
    userId: user.id,
    entityType: 'product',
    entityId: id,
    metadata: { name: parsed.data.name, unit: parsed.data.unit },
  });
  revalidatePath('/produkty');
  return { success: true, id };
}

/** Edycja produktu; do audytu trafiają nazwy zmienionych pól. */
export async function updateProductAction(
  productId: string,
  input: ProductFormInput,
  expectedTenantId: string,
): Promise<ProductActionResult> {
  const c = await context({ expectedTenantId });
  if (!c.ctx) return { success: false, error: c.error };
  const parsed = productFormSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Nieprawidłowe dane produktu.' };

  const { supabase, tenantId, user } = c.ctx;
  const { data: current, error: readError } = await supabase
    .from('products')
    .select(COLUMNS)
    .eq('id', productId)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (readError) return { success: false, error: READ_FAILED_UPDATE };
  if (!current) return { success: false, error: NOT_FOUND };

  const next = columnsOf(parsed.data);
  const before = current as unknown as Record<string, unknown>;
  const changed = (Object.keys(next) as Array<keyof typeof next>).filter(
    (k) => (before[k] ?? null) !== next[k],
  );
  if (changed.length === 0) return { success: true, id: productId };
  if (changed.includes('default_price_gross') && next.default_price_gross !== null && next.default_price_gross !== undefined) {
    const refusal = await grossPriceRefusal();
    if (refusal) return { success: false, error: refusal };
  }

  const { data: updated, error } = await supabase
    .from('products')
    .update(next)
    .eq('id', productId)
    .eq('tenant_id', tenantId)
    .select('id');
  if (error) {
    if (error.code === UNIQUE_VIOLATION) {
      return { success: false, error: duplicateProductMessage(parsed.data.name, parsed.data.unit) };
    }
    return { success: false, error: 'Nie udało się zapisać produktu. Spróbuj ponownie.' };
  }
  if (!updated || updated.length === 0) return { success: false, error: NOT_FOUND };

  await logAudit({
    action: 'product.updated',
    tenantId,
    userId: user.id,
    entityType: 'product',
    entityId: productId,
    metadata: { fields: changed },
  });
  revalidatePath('/produkty');
  return { success: true, id: productId };
}

async function setArchived(productId: string, archived: boolean, expectedTenantId: string): Promise<ProductActionResult> {
  const c = await context({ expectedTenantId });
  if (!c.ctx) return { success: false, error: c.error };
  const { supabase, tenantId, user } = c.ctx;
  const { data, error } = await supabase
    .from('products')
    .update({ is_archived: archived })
    .eq('id', productId)
    .eq('tenant_id', tenantId)
    .select('id');
  if (error) {
    return { success: false, error: archived ? 'Nie udało się zarchiwizować produktu.' : 'Nie udało się przywrócić produktu.' };
  }
  if (!data || data.length === 0) return { success: false, error: NOT_FOUND };

  const action: AuditAction = archived ? 'product.archived' : 'product.restored';
  await logAudit({ action, tenantId, userId: user.id, entityType: 'product', entityId: productId });
  revalidatePath('/produkty');
  return { success: true, id: productId };
}

/** Archiwizacja: produkt znika z podpowiedzi, historia faktur zostaje. */
export async function archiveProductAction(productId: string, expectedTenantId: string): Promise<ProductActionResult> {
  return setArchived(productId, true, expectedTenantId);
}

/** Przywrócenie produktu z archiwum. */
export async function restoreProductAction(productId: string, expectedTenantId: string): Promise<ProductActionResult> {
  return setArchived(productId, false, expectedTenantId);
}

/**
 * Usunięcie tylko produktu nieużytego (`use_count = 0`, pomyłka przy dodaniu).
 * Warunek jest też w samym DELETE, więc użycie między odczytem a usunięciem
 * (np. import) nie kasuje produktu z historią.
 */
export async function deleteProductAction(productId: string, expectedTenantId: string): Promise<ProductActionResult> {
  const c = await context({ expectedTenantId });
  if (!c.ctx) return { success: false, error: c.error };
  const { supabase, tenantId, user } = c.ctx;

  const { data: current, error: readError } = await supabase
    .from('products')
    .select('id, name, unit, use_count')
    .eq('id', productId)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (readError) return { success: false, error: READ_FAILED_DELETE };
  if (!current) return { success: false, error: NOT_FOUND };

  const row = current as { name: string; unit: string; use_count: number | null };
  if ((row.use_count ?? 0) > 0) {
    return {
      success: false,
      error: `Produkt „${row.name}” był użyty na fakturach (${row.use_count} razy), więc nie można go usunąć. Zarchiwizuj go: zniknie z podpowiedzi, a historia zostanie.`,
    };
  }

  const { data: deleted, error } = await supabase
    .from('products')
    .delete()
    .eq('id', productId)
    .eq('tenant_id', tenantId)
    .eq('use_count', 0)
    .select('id');
  if (error) return { success: false, error: 'Nie udało się usunąć produktu.' };
  if (!deleted || deleted.length === 0) {
    return { success: false, error: `Produkt „${row.name}” został użyty przed chwilą i nie został usunięty. Zarchiwizuj go.` };
  }

  await logAudit({
    action: 'product.deleted',
    tenantId,
    userId: user.id,
    entityType: 'product',
    entityId: productId,
    metadata: { name: row.name, unit: row.unit },
  });
  revalidatePath('/produkty');
  return { success: true, id: productId };
}

export type ProductSuggestResult = { ok: true; items: ProductSuggestion[] } | { ok: false };

/**
 * Podpowiedź produktów przy nazwie pozycji faktury (plan kompletnej
 * aplikacji, krok 2.6, część 2a). Firma z sesji, odczyt przez RLS (00013).
 * Błąd sesji albo bazy to `ok: false` bez wyjątku: formularz pokazuje krótką
 * informację, a nazwę pozycji dalej można wpisać ręcznie.
 *
 * Z NIP-em nabywcy i włączonym wyłącznikiem `contractorPricesEnabled` produkty z ceną
 * dla tego kontrahenta (00227) dostają jego cenę zamiast ceny z katalogu. Wyłączony
 * albo nieczytelny wyłącznik to cena z katalogu (jak przed funkcją); błąd odczytu cen
 * kontrahenta przy włączonym wyłączniku to `ok: false`, nie po cichu cena z katalogu.
 */
export async function suggestProductsAction(query: string, buyerNip?: string): Promise<ProductSuggestResult> {
  if (typeof query !== 'string') return { ok: true, items: [] };
  try {
    const { supabase, tenantId } = await requireOrgRole([...READER_ROLES]);
    // Fraza ma najwyżej 100 znaków (`suggestProducts`); dłuższe wejście nie idzie dalej.
    const items = await suggestProducts(supabase, tenantId, query.slice(0, 200));
    if (typeof buyerNip !== 'string' || buyerNip.trim() === '' || items.length === 0) return { ok: true, items };
    if (!(await cenyKontrahentaDostepne())) return { ok: true, items };
    return { ok: true, items: await applyContractorPrices(supabase, tenantId, buyerNip.slice(0, 40), items) };
  } catch (e) {
    if (!(e instanceof ActionAuthError)) {
      console.error('[produkty] podpowiedź katalogu:', e instanceof Error ? e.message : e);
    }
    return { ok: false };
  }
}

/** Ceny produktu u kontrahentów (okno edycji produktu). Błąd to `ok: false`, nie pusta lista. */
export async function listContractorPricesAction(
  productId: string,
): Promise<{ ok: true; items: ContractorPriceItem[] } | { ok: false }> {
  try {
    const { supabase, tenantId } = await requireOrgRole([...READER_ROLES]);
    return { ok: true, items: await listContractorPrices(supabase, tenantId, productId) };
  } catch (e) {
    if (!(e instanceof ActionAuthError)) console.error('[produkty] ceny kontrahentów:', e instanceof Error ? e.message : e);
    return { ok: false };
  }
}

/** Zapis ceny produktu dla kontrahenta (druga cena dla tej pary zmienia pierwszą). */
export async function saveContractorPriceAction(
  productId: string,
  contractorId: string,
  input: ContractorPriceInput,
  expectedTenantId: string,
): Promise<ProductActionResult> {
  const c = await context({ expectedTenantId });
  if (!c.ctx) return { success: false, error: c.error };
  const parsed = contractorPriceSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? 'Nieprawidłowa cena.' };
  try {
    if (!(await czyCenyKontrahentaWlaczone())) return { success: false, error: CONTRACTOR_PRICES_OFF };
  } catch {
    return { success: false, error: CONTRACTOR_PRICES_UNKNOWN };
  }

  const { supabase, tenantId, user } = c.ctx;
  const [product, contractor] = await Promise.all([
    supabase.from('products').select('id').eq('id', productId).eq('tenant_id', tenantId).maybeSingle(),
    supabase.from('contractors').select('id').eq('id', contractorId).eq('tenant_id', tenantId).maybeSingle(),
  ]);
  if (product.error || contractor.error) return { success: false, error: READ_FAILED_UPDATE };
  if (!product.data || !contractor.data) return { success: false, error: CONTRACTOR_PRICE_NOT_FOUND };

  const { error } = await supabase
    .from('product_contractor_prices')
    .upsert(
      { tenant_id: tenantId, product_id: productId, contractor_id: contractorId, price_net: parsed.data.priceNet, price_gross: parsed.data.priceGross },
      { onConflict: 'product_id,contractor_id' },
    );
  if (error) return { success: false, error: 'Nie udało się zapisać ceny. Spróbuj ponownie.' };
  await logAudit({
    action: 'product.contractor_price_set',
    tenantId,
    userId: user.id,
    entityType: 'product',
    entityId: productId,
    metadata: { contractorId, priceNet: parsed.data.priceNet, priceGross: parsed.data.priceGross },
  });
  revalidatePath('/produkty');
  return { success: true, id: productId };
}

/** Usunięcie ceny produktu dla kontrahenta: produkt wraca do ceny z katalogu. Nie wymaga wyłącznika (sprzątanie). */
export async function deleteContractorPriceAction(
  productId: string,
  contractorId: string,
  expectedTenantId: string,
): Promise<ProductActionResult> {
  const c = await context({ expectedTenantId });
  if (!c.ctx) return { success: false, error: c.error };
  const { supabase, tenantId, user } = c.ctx;
  const { data: usuniete, error } = await supabase
    .from('product_contractor_prices')
    .delete()
    .eq('tenant_id', tenantId)
    .eq('product_id', productId)
    .eq('contractor_id', contractorId)
    .select('product_id');
  if (error) return { success: false, error: 'Nie udało się usunąć ceny. Spróbuj ponownie.' };
  // Zero wierszy (np. produkt innej firmy) to nie sukces i nie zdarzenie do audytu.
  if (!usuniete?.length) {
    return { success: false, error: 'Nie ma tej ceny w aktywnej firmie. Odśwież stronę albo przełącz firmę.' };
  }
  await logAudit({
    action: 'product.contractor_price_deleted',
    tenantId,
    userId: user.id,
    entityType: 'product',
    entityId: productId,
    metadata: { contractorId },
  });
  revalidatePath('/produkty');
  return { success: true, id: productId };
}

/** Kontrahenci firmy do wyboru w oknie cen (do 500, według nazwy). Błąd to `ok: false`. */
export async function listContractorOptionsAction(): Promise<
  { ok: true; items: Array<{ id: string; name: string; nip: string }> } | { ok: false }
> {
  try {
    const { supabase, tenantId } = await requireOrgRole([...READER_ROLES]);
    const { data, error } = await supabase
      .from('contractors')
      .select('id, name, nip')
      .eq('tenant_id', tenantId)
      .order('name', { ascending: true })
      .limit(500);
    if (error) throw new Error(error.message);
    return { ok: true, items: (data ?? []) as Array<{ id: string; name: string; nip: string }> };
  } catch (e) {
    if (!(e instanceof ActionAuthError)) console.error('[produkty] kontrahenci do cen:', e instanceof Error ? e.message : e);
    return { ok: false };
  }
}
