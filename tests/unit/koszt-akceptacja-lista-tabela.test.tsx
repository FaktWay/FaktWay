import { describe, expect, it } from 'vitest';

import { expensesColumnsFor } from '@/components/expenses/finora/expenses-table';

/**
 * Krok 6.2, część 5b: kolumna „Akceptacja” (z filtrem) na liście kosztów
 * pojawia się tylko wtedy, gdy któryś koszt ma decyzję księgowej.
 */

const row = (acceptance?: string) => ({ acceptance }) as never;

describe('kolumny listy kosztów', () => {
  it('bez decyzji księgowej lista ma te same kolumny co dotąd', () => {
    const ids = expensesColumnsFor([row('awaiting'), row()]).map((c) => c.id ?? (c as { accessorKey?: string }).accessorKey);
    expect(ids).not.toContain('acceptance');
  });

  it('z decyzją księgowej dochodzi kolumna „Akceptacja” przed Akcjami, z wartością filtra równą stanowi', () => {
    const cols = expensesColumnsFor([row('accepted')]);
    const ids = cols.map((c) => c.id ?? (c as { accessorKey?: string }).accessorKey);
    expect(ids.indexOf('acceptance')).toBe(ids.length - 2);
    expect(ids[ids.length - 1]).toBe('actions');
    const col = cols.find((c) => c.id === 'acceptance') as unknown as {
      accessorFn: (r: unknown) => string;
      meta: { filterVariant: string };
    };
    expect(col.meta.filterVariant).toBe('select');
    expect(col.accessorFn(row('needs_changes'))).toBe('needs_changes');
    expect(col.accessorFn(row())).toBe('unknown');
  });
});
