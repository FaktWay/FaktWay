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
 * `service_role`, a strona czyta sesją użytkownika; zgodność sprawdza `tests/rls-historia-ksef.test.ts`.
 * Zakup wysłał sprzedawca, więc jego UPO też nie przyjdzie (baza pyta tylko o sprzedaż).
 */
export async function readUpoExpected(
  supabase: Pick<SupabaseClient, 'from'>,
  invoice: UpoInvoice,
): Promise<boolean | null> {
  if (invoice.direction === 'incoming') return false;
  if (invoice.origin !== 'ksef_import') return true;
  const sent = [`invoice_id.eq.${invoice.id}`];
  if (invoice.ksef_number) {
    sent.push(`response_ksef_number.eq."${invoice.ksef_number}"`, `original_ksef_number.eq."${invoice.ksef_number}"`);
  }
  const { data, error } = await supabase.from('ksef_submissions').select('id')
    .eq('tenant_id', invoice.tenant_id).or(sent.join(',')).limit(1);
  return error || !data ? null : data.length > 0;
}
