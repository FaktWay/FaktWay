import { describe, expect, it, vi } from 'vitest';

import {
  ACCEPTANCE_LIST_LABELS,
  ACCEPTANCE_LIST_UNKNOWN_LABEL,
  parseAcceptanceListStates,
  showAcceptanceColumn,
} from '@/lib/expenses/acceptance-list';
import { loadAcceptanceStatuses } from '@/lib/expenses/acceptance-list-load';

/**
 * Plan kompletnej aplikacji, krok 6.2, część 5b: filtr akceptacji kosztu na
 * liście kosztów. Stan to ten sam co na ekranie kosztu (`acceptanceStatus`):
 * decyzja dotyczy tylko treści, którą księgowa widziała (niezmiennik 3).
 */

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

describe('parseAcceptanceListStates (odpowiedź expense_acceptance_list_states)', () => {
  it('mapuje wiersze na stany; nieznany status albo zły kształt to null (nigdy „zaakceptowany” z domysłu)', () => {
    const ok = parseAcceptanceListStates([
      { expense_id: A, status: 'accepted' },
      { expense_id: B, status: 'changed_after_acceptance' },
    ]);
    expect(ok?.get(A)).toBe('accepted');
    expect(ok?.get(B)).toBe('changed_after_acceptance');
    expect(parseAcceptanceListStates([{ expense_id: A, status: 'approved' }])).toBeNull();
    expect(parseAcceptanceListStates([{ expense_id: 'x', status: 'accepted' }])).toBeNull();
    expect(parseAcceptanceListStates({ expense_id: A })).toBeNull();
    expect(parseAcceptanceListStates(null)).toBeNull();
  });
});

describe('loadAcceptanceStatuses', () => {
  it('pyta bazę o podane koszty i zwraca stany; koszt bez wiersza to „czeka”, nie „zaakceptowany”', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ expense_id: A, status: 'accepted' }], error: null });
    const load = await loadAcceptanceStatuses({ rpc }, [A, B]);
    expect(rpc).toHaveBeenCalledWith('expense_acceptance_list_states', { p_expense_ids: [A, B] });
    expect(load).toEqual({ ok: true, statuses: new Map([[A, 'accepted'], [B, 'awaiting']]) });
  });

  it('bez kosztów nie woła bazy', async () => {
    const rpc = vi.fn();
    expect(await loadAcceptanceStatuses({ rpc }, [])).toEqual({ ok: true, statuses: new Map() });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('błąd bazy, wyjątek i zły kształt to ok:false z komunikatem (fail-closed: lista nie udaje, że zna stan)', async () => {
    for (const rpc of [
      vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } }),
      vi.fn().mockRejectedValue(new Error('sieć')),
      vi.fn().mockResolvedValue({ data: [{ expense_id: A, status: '???' }], error: null }),
    ]) {
      const load = await loadAcceptanceStatuses({ rpc }, [A]);
      expect(load.ok).toBe(false);
      if (!load.ok) expect(load.error).toMatch(/akceptacj/i);
    }
  });
});

describe('kolumna akceptacji na liście kosztów', () => {
  it('etykiety krótkie, po jednej na stan, a stan nieznany ma własną', () => {
    expect(Object.keys(ACCEPTANCE_LIST_LABELS).sort()).toEqual(
      ['accepted', 'awaiting', 'changed_after_acceptance', 'changed_after_needs_changes', 'needs_changes'],
    );
    expect(ACCEPTANCE_LIST_LABELS.accepted).toBe('Zaakceptowany');
    expect(ACCEPTANCE_LIST_LABELS.needs_changes).toBe('Do poprawy');
    expect(ACCEPTANCE_LIST_LABELS.changed_after_acceptance).toMatch(/zmieniony po akceptacji/i);
    expect(ACCEPTANCE_LIST_UNKNOWN_LABEL).toMatch(/nie sprawdzono/i);
  });

  it('kolumna i filtr pojawiają się dopiero, gdy któryś koszt ma decyzję księgowej (firma bez księgowej nic nie widzi)', () => {
    expect(showAcceptanceColumn([{ acceptance: 'awaiting' }, {}])).toBe(false);
    expect(showAcceptanceColumn([])).toBe(false);
    expect(showAcceptanceColumn([{ acceptance: 'awaiting' }, { acceptance: 'needs_changes' }])).toBe(true);
    expect(showAcceptanceColumn([{ acceptance: 'changed_after_acceptance' }])).toBe(true);
    expect(showAcceptanceColumn([{ acceptance: 'accepted' }, { acceptance: undefined }, { acceptance: 'awaiting' }, { acceptance: undefined }])).toBe(true);
    void C;
  });
});
