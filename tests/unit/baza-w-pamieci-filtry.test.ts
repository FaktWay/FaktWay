import { describe, expect, it } from 'vitest';

import { memoryClient } from './helpers/baza-w-pamieci';

/** Atrapa bazy ma filtrować jak PostgREST: `null` nie spełnia porównania, a `->>` daje tekst. */
describe('baza w pamięci: filtry jak w PostgREST', () => {
  const db = () => memoryClient({
    invoices: [
      { id: 'bez-daty', sale_date: null, fa3_data: { saleDates: { unclear: true } } },
      { id: 'z-data', sale_date: '2027-01-30', fa3_data: null },
    ],
  });
  const ids = async (q: ReturnType<ReturnType<typeof memoryClient>['from']>) => ((await q).data as { id: string }[]).map((r) => r.id);

  it('`null` nie spełnia gte, gt, lte ani lt', async () => {
    const q = () => db().from('invoices').select('id');
    expect(await ids(q().gte('sale_date', '2026-01-01'))).toEqual(['z-data']);
    expect(await ids(q().gt('sale_date', '2026-01-01'))).toEqual(['z-data']);
    expect(await ids(q().lte('sale_date', '2028-01-01'))).toEqual(['z-data']);
    expect(await ids(q().lt('sale_date', '2028-01-01'))).toEqual(['z-data']);
  });

  it('`->>` porównuje się z tekstem, `->` z wartością', async () => {
    const q = () => db().from('invoices').select('id');
    expect(await ids(q().eq('fa3_data->saleDates->>unclear', 'true'))).toEqual(['bez-daty']);
    expect(await ids(q().eq('fa3_data->saleDates->unclear', true))).toEqual(['bez-daty']);
  });
});
