import type { SupabaseClient } from '@supabase/supabase-js';

interface UpoInvoice {
  id: string;
  tenant_id: string;
  direction: string | null;
  origin: string | null;
  ksef_number: string | null;
}

/**
 * Czy UPO tej faktury w ogóle przyjdzie do FaktWay (Z-163). `null`: nie udało się sprawdzić.
 *
 * Dla sprzedaży warunek jest ten sam co `ksef_upo_expected` w bazie (00186): nie przyjdzie tylko do
 * faktury z historii KSeF (`ksef_import`) bez wpisu naszej wysyłki. Funkcję bazy może wołać tylko
 * `service_role`, a strona czyta sesją użytkownika. Każda rola, która widzi fakturę, widzi też wysyłki:
 * obie tabele mają ten sam warunek `tenant_id = get_current_tenant_id()` (00002), bez roli. Zgodność
 * z funkcją bazy dla każdej roli sprawdza `tests/rls-historia-ksef.test.ts`.
 * Zakup wysłał sprzedawca, więc jego UPO też nie przyjdzie (baza pyta tylko o sprzedaż).
 */
export async function readUpoExpected(
  supabase: Pick<SupabaseClient, 'from'>,
  invoice: UpoInvoice,
): Promise<boolean | null> {
  if (invoice.direction === 'incoming') return false;
  if (invoice.origin !== 'ksef_import') return true;
  const sent = (column: string, value: string) =>
    supabase.from('ksef_submissions').select('id').eq('tenant_id', invoice.tenant_id).eq(column, value).limit(1);
  const results = await Promise.all([
    sent('invoice_id', invoice.id),
    ...(invoice.ksef_number
      ? [sent('response_ksef_number', invoice.ksef_number), sent('original_ksef_number', invoice.ksef_number)]
      : []),
  ]);
  if (results.some(({ data }) => data && data.length > 0)) return true;
  return results.some(({ data, error }) => error || !data) ? null : false;
}
