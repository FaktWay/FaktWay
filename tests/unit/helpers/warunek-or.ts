import { orPredicate } from '@/lib/demo/fake-postgrest';

/**
 * `or(...)` dla atrap odczytu faktur sprzedaży. Przepuszcza tylko dwa dokładne
 * warunki: początek okresu VAT (`filtryOkresuVat` z `lib/exports/okres-vat.ts`)
 * i środowisko KSeF razem z fakturami bez środowiska. Każdy inny przerywa test,
 * więc zgubiony albo zmieniony warunek nie przejdzie po cichu.
 */
const OKRES_VAT = /^issue_date\.gte\.(\d{4}-\d{2}-\d{2}),sale_date\.gte\.\1,fa3_data->saleDates->>unclear\.eq\.true$/;
const SRODOWISKO = /^ksef_environment\.eq\.(?:test|demo|production),ksef_environment\.is\.null$/;

export function warunekOr<T extends object>(filter: string): (row: T) => boolean {
  if (!OKRES_VAT.test(filter) && !SRODOWISKO.test(filter)) throw new Error(`Unexpected OR filter ${filter}`);
  const spelnia = orPredicate(filter);
  return (row) => spelnia(row as Record<string, unknown>);
}
