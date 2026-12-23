import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import type { Database } from '@/types/database';
import type { KsefEnvironment } from '@/types/ksef';

type InvoiceRow = Database['public']['Tables']['invoices']['Row'];

/** Stały stan (są przyjęte faktury bez środowiska), nie awaria odczytu: wołający pokazuje komunikat z wyjściem. */
export class AcceptedInvoiceEnvironmentIncompleteError extends Error {
  constructor() {
    super('Accepted invoices require KSeF environment reconciliation');
    this.name = 'AcceptedInvoiceEnvironmentIncompleteError';
  }
}

/**
 * An environment filter alone could silently omit historical production
 * invoices whose provenance is NULL. Block a legal read until the whole
 * requested period has a verified environment, then apply the filter.
 * The caller supplies either a tenant-scoped session client or a trusted
 * admin client with an explicit tenant filter.
 *
 * Z-072: odczyt po okresie VAT bierze też faktury wystawione po miesiącu
 * sprzedaży, więc podaje swój `wybor` (filtry zapytania i dokładny warunek).
 * Kontrola obejmuje wtedy dokładnie te same faktury co odczyt; po samej dacie
 * wystawienia taka faktura bez środowiska znikałaby z kwoty bez słowa.
 */
export async function assertAcceptedInvoiceEnvironmentComplete(
  client: SupabaseClient,
  params: {
    tenantId: string;
    periodStart: string;
    periodEnd: string;
    direction: 'outgoing' | 'incoming' | 'both';
    environment: KsefEnvironment;
    wybor?: { filtry: readonly string[]; nalezy: (row: InvoiceRow) => boolean };
  },
): Promise<void> {
  const { wybor } = params;
  if (wybor) {
    const rows = await readCompletePagesByKey<InvoiceRow>('invoices (środowisko KSeF)', async ({ afterId, limit, count, head }) => {
      let q = client.from('invoices')
        .select('*', count ? { count: 'exact', head } : undefined)
        .eq('tenant_id', params.tenantId)
        .eq('ksef_status', 'accepted')
        .or(`ksef_environment.is.null,ksef_environment.neq.${params.environment}`);
      if (params.direction !== 'both') q = q.eq('direction', params.direction);
      for (const filtr of wybor.filtry) q = q.or(filtr);
      if (afterId !== null) q = q.gt('id', afterId);
      const wynik = await q.order('id', { ascending: true }).limit(limit);
      return { data: wynik.data as InvoiceRow[] | null, count: wynik.count, error: wynik.error };
    });
    if (rows.some(wybor.nalezy)) throw new AcceptedInvoiceEnvironmentIncompleteError();
    return;
  }

  let query = client.from('invoices')
    .select('id', { count: 'exact', head: true })
    .eq('tenant_id', params.tenantId)
    .eq('ksef_status', 'accepted')
    .or(`ksef_environment.is.null,ksef_environment.neq.${params.environment}`)
    .gte('issue_date', params.periodStart)
    .lte('issue_date', params.periodEnd);
  if (params.direction !== 'both') query = query.eq('direction', params.direction);

  const { count, error } = await query;
  if (error || typeof count !== 'number') {
    throw new Error('KSeF environment reconciliation check is unavailable');
  }
  if (count > 0) {
    throw new AcceptedInvoiceEnvironmentIncompleteError();
  }
}
