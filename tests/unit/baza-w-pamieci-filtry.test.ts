import { describe, expect, it } from 'vitest';

import { orPredicate } from '@/lib/demo/fake-postgrest';
import { filtryOkresuVat } from '@/lib/exports/okres-vat';

import { memoryClient } from './helpers/baza-w-pamieci';
import { warunekOr } from './helpers/warunek-or';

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
    expect(await ids(q().lte('sale_date', 'zzzz'))).toEqual(['z-data']);
    expect(await ids(q().lt('sale_date', 'zzzz'))).toEqual(['z-data']);
  });

  it('`->>` porównuje się z tekstem, `->` z wartością', async () => {
    const q = () => db().from('invoices').select('id');
    expect(await ids(q().eq('fa3_data->saleDates->>unclear', 'true'))).toEqual(['bez-daty']);
    expect(await ids(q().eq('fa3_data->saleDates->unclear', true))).toEqual(['bez-daty']);
  });
});

describe('or(...) w atrapach', () => {
  const [od] = filtryOkresuVat('2027-01-01', '2027-01-31');
  const niejasna = { saleDates: { unclear: true } };

  it.each<[string, Record<string, unknown>, boolean]>([
    ['wystawiona w okresie', { issue_date: '2027-01-02', sale_date: null, fa3_data: null }, true],
    ['sprzedaż w okresie', { issue_date: '2026-12-28', sale_date: '2027-01-02', fa3_data: null }, true],
    ['obie daty wcześniejsze', { issue_date: '2026-12-28', sale_date: '2026-12-20', fa3_data: null }, false],
    ['`null` nie spełnia porównania', { issue_date: '2026-12-28', sale_date: null, fa3_data: null }, false],
    ['niejasna data: `->>` daje tekst', { issue_date: '2026-12-28', sale_date: null, fa3_data: niejasna }, true],
    ['jasna data', { issue_date: '2026-12-28', sale_date: null, fa3_data: { saleDates: { unclear: false } } }, false],
  ])('początek okresu VAT: %s', (_nazwa, row, wynik) => {
    expect(orPredicate(od)(row)).toBe(wynik);
    expect(warunekOr(od)(row)).toBe(wynik);
  });

  it('środowisko: to samo albo brak, inne nie', () => {
    const spelnia = warunekOr<{ ksef_environment: string | null }>('ksef_environment.eq.test,ksef_environment.is.null');
    expect(['test', null, 'production'].map((ksef_environment) => spelnia({ ksef_environment }))).toEqual([true, true, false]);
  });

  it('zagnieżdżone i nieznane warunki przerywają test', () => {
    expect(() => orPredicate('and(a.eq.1,b.eq.2),c.is.null')).toThrow('nieobsługiwane');
    for (const zly of ['issue_date.gte.2027-01-01', 'ksef_environment.eq.test', od.replace('sale_date', 'due_date')]) {
      expect(() => warunekOr(zly)).toThrow('Unexpected OR filter');
    }
  });
});
