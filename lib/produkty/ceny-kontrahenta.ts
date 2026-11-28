import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import { normalizeNip } from '@/lib/contractors/overview';
import {
  CONTRACTOR_PRICES_FLAG,
  type ContractorPriceItem,
} from '@/lib/produkty/ceny-kontrahenta-model';
import { isProductVatRate, type ProductSuggestion } from '@/lib/produkty/model';
import { GROSS_PRICES_UNTAXED_RATES } from '@/lib/xml/invoice-calculator';

/**
 * Ceny produktów dla kontrahenta (krok 2.6; migracja 00226), strona serwera.
 *
 * WŁĄCZNIK `contractorPricesEnabled` (bez migracji wiersza): brak wiersza, `false`,
 * zły typ albo błąd odczytu znaczą, że ceny dla kontrahentów nie działają. Zapis
 * pyta o flagę rozstrzygająco (`czyCenyKontrahentaWlaczone` rzuca przy błędzie),
 * ekran i podpowiedź niedostępność flagi traktują jak wyłączenie i zostają przy
 * cenie z katalogu (to zachowanie sprzed funkcji, nic się nie obiecuje).
 *
 * Cena kontrahenta jest PODPOWIEDZIĄ: zastępuje cenę z katalogu w formularzu, a klient
 * widzi ją i może zmienić. Faktura trzyma własny zapis cen; zmiana ceny kontrahenta
 * nie rusza wystawionych faktur. Nabywcę rozpoznaje NIP z formularza (kontrahenci
 * firmy mają unikalny NIP, 00004), w firmie z sesji.
 */

export async function czyCenyKontrahentaWlaczone(): Promise<boolean> {
  return getGlobalFlagForExecution(CONTRACTOR_PRICES_FLAG);
}

/** Dla ekranów i podpowiedzi: błąd odczytu = wyłączone. */
export async function cenyKontrahentaDostepne(): Promise<boolean> {
  try {
    return await czyCenyKontrahentaWlaczone();
  } catch {
    return false;
  }
}

interface Query<T> extends PromiseLike<{ data: T[] | null; error: { message: string } | null }> {
  eq: (col: string, value: unknown) => Query<T>;
  in: (col: string, values: unknown[]) => Query<T>;
  limit: (n: number) => Query<T>;
}
interface Table {
  select: <T>(cols: string) => Query<T>;
}
interface ClientLike {
  from: (table: string) => unknown;
}

function table(client: unknown, name: string): Table {
  return (client as ClientLike).from(name) as Table;
}

function money(value: number | string | null): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Cena kontrahenta dla produktów podpowiedzi; błąd bazy rzuca (cena z katalogu to nie „brak ceny kontrahenta”). */
export async function applyContractorPrices(
  client: unknown,
  tenantId: string,
  buyerNip: string | undefined,
  items: ProductSuggestion[],
): Promise<ProductSuggestion[]> {
  const nip = normalizeNip(buyerNip);
  if (!nip || items.length === 0) return items;

  const found = await table(client, 'contractors')
    .select<{ id: string }>('id')
    .eq('tenant_id', tenantId)
    .eq('nip', nip)
    .limit(1);
  if (found.error) throw new Error(`ceny kontrahenta: ${found.error.message}`);
  const contractorId = found.data?.[0]?.id;
  if (!contractorId) return items;

  const res = await table(client, 'product_contractor_prices')
    .select<{ product_id: string; price_net: number | string | null; price_gross: number | string | null }>(
      'product_id, price_net, price_gross',
    )
    .eq('tenant_id', tenantId)
    .eq('contractor_id', contractorId)
    .in('product_id', items.map((i) => i.id));
  if (res.error) throw new Error(`ceny kontrahenta: ${res.error.message}`);
  const byProduct = new Map((res.data ?? []).map((r) => [r.product_id, r]));

  return items.map((item) => {
    const row = byProduct.get(item.id);
    if (!row) return item;
    // Cena kontrahenta zastępuje CAŁĄ cenę z katalogu: netto i brutto nie mieszają się
    // (brak brutto u kontrahenta to brak, nie cena brutto produktu). Stawka bez podatku
    // nie przyjmuje ceny brutto (jak w katalogu, #880).
    const untaxed = item.vatRate !== null && isProductVatRate(item.vatRate) && GROSS_PRICES_UNTAXED_RATES.has(item.vatRate);
    return { ...item, priceNet: money(row.price_net), priceGross: untaxed ? null : money(row.price_gross), contractorPrice: true };
  });
}

/** Ceny produktu u kontrahentów z nazwą i NIP-em, według nazwy. Błąd bazy rzuca. */
export async function listContractorPrices(client: unknown, tenantId: string, productId: string): Promise<ContractorPriceItem[]> {
  const res = await table(client, 'product_contractor_prices')
    .select<{ contractor_id: string; price_net: number | string | null; price_gross: number | string | null }>(
      'contractor_id, price_net, price_gross',
    )
    .eq('tenant_id', tenantId)
    .eq('product_id', productId);
  if (res.error) throw new Error(`ceny kontrahenta: ${res.error.message}`);
  const rows = res.data ?? [];
  if (rows.length === 0) return [];
  const people = await table(client, 'contractors')
    .select<{ id: string; name: string; nip: string }>('id, name, nip')
    .eq('tenant_id', tenantId)
    .in('id', rows.map((r) => r.contractor_id));
  if (people.error) throw new Error(`ceny kontrahenta: ${people.error.message}`);
  const names = new Map((people.data ?? []).map((c) => [c.id, c]));
  return rows
    .flatMap((r) => {
      const c = names.get(r.contractor_id);
      return c
        ? [{ contractorId: r.contractor_id, contractorName: c.name, contractorNip: c.nip, priceNet: money(r.price_net), priceGross: money(r.price_gross) }]
        : [];
    })
    .sort((a, b) => a.contractorName.localeCompare(b.contractorName, 'pl'));
}
