import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Krok 6.4, D38: tryb tylko do odczytu po końcu abonamentu. Prawdziwe wejście
 * akcji (`requireUserAndActiveOrg`, `requireOrgRole`), prawdziwa akcja
 * `saveInvoiceDefaultsAction` i prawdziwy odczyt flagi; mockowane tylko SDK
 * logowania i baza (tabele `memberships`, `global_feature_flags`, `subscriptions`).
 */

type Row = Record<string, unknown> | null;
const h = vi.hoisted(() => ({
  flag: null as Row,
  flagError: false,
  sub: null as Row,
  subError: false,
  subReads: 0,
  written: vi.fn(),
  tenantId: '11111111-1111-4111-8111-111111111111',
}));

vi.mock('@/lib/cache/redis', () => ({ cached: async (_k: string, _t: number, f: () => unknown) => f() }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => ({ value: h.tenantId }) }),
}));
vi.mock('@/lib/auth/panel-mfa-request', () => ({
  getRequestPanelMfaState: async () => ({ status: 'verified', user: { id: 'u1', email: 'u@example.test' } }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/invoices/invoice-defaults', async (orig) => ({
  ...(await orig<typeof import('@/lib/invoices/invoice-defaults')>()),
  writeInvoiceDefaults: h.written,
  deleteInvoiceDefaults: h.written,
}));
vi.mock('@/lib/supabase/server', () => {
  const admin = {
    from(table: string) {
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'order', 'limit']) q[m] = () => q;
      q.maybeSingle = async () => {
        if (table === 'memberships') return { data: { role: 'owner', status: 'active' }, error: null };
        if (table === 'global_feature_flags') {
          return h.flagError ? { data: null, error: { message: 'x' } } : { data: h.flag, error: null };
        }
        if (table === 'subscriptions') {
          h.subReads += 1;
          return h.subError ? { data: null, error: { message: 'x' } } : { data: h.sub, error: null };
        }
        return { data: null, error: null };
      };
      return q;
    },
  };
  return { createClient: async () => ({}), createAdminClient: () => admin };
});

import { deleteExpenseAction, reviewExpenseAction } from '@/app/actions/expenses';
import { decideKsefCopyAction } from '@/app/actions/kopia-faktury-ksef';
import { decideReceiptMatchAction } from '@/app/actions/receipt-invoice-match';
import { saveInvoiceDefaultsAction } from '@/app/actions/invoice-defaults';
import {
  czyPoKoncuAbonamentu,
  KOMUNIKAT_BLAD_ABONAMENTU,
  KOMUNIKAT_TYLKO_ODCZYT,
} from '@/lib/billing/dostep-tylko-odczyt';
import { requireOrgRole, requireUserAndActiveOrg } from '@/lib/supabase/auth-context';

const NOW = new Date('2026-12-01T12:00:00Z');
const input = { paymentMethod: null, paymentDays: null, accountantCopyEmail: null };

beforeEach(() => {
  h.flag = { enabled: true };
  h.flagError = false;
  h.sub = { status: 'canceled', trial_end: null };
  h.subError = false;
  h.subReads = 0;
  h.written.mockReset();
  h.written.mockResolvedValue(null);
});

describe('reguła D38 pkt 1 (czysta)', () => {
  it.each([
    ['canceled', null, true],
    ['unpaid', null, true],
    ['incomplete_expired', null, true],
    ['paused', null, true],
    ['trialing', '2026-11-30T00:00:00Z', true],
    ['trialing', '2026-12-05T00:00:00Z', false],
    ['active', null, false],
    ['past_due', null, false],
    ['incomplete', null, false],
  ])('%s, trial_end %s => tylko odczyt: %s', (status, trial_end, oczekiwane) => {
    expect(czyPoKoncuAbonamentu({ status, trial_end }, NOW)).toBe(oczekiwane);
  });
  it('firma bez subskrypcji ma pełny dostęp', () => {
    expect(czyPoKoncuAbonamentu(null, NOW)).toBe(false);
  });
});

describe('bramka zapisu we wspólnym wejściu akcji', () => {
  it('po rezygnacji prawdziwa akcja zapisu odmawia komunikatem i niczego nie zapisuje', async () => {
    const result = await saveInvoiceDefaultsAction(input, h.tenantId);
    expect(result).toEqual({ success: false, error: KOMUNIKAT_TYLKO_ODCZYT });
    expect(KOMUNIKAT_TYLKO_ODCZYT).toContain('Ustawienia > Abonament');
    expect(h.written).not.toHaveBeenCalled();
  });

  it('akcje z własnym catch wokół wejścia (wydatki, kopia KSeF, dopasowanie paragonu) oddają komunikat trybu odczytu, nie "Brak autoryzacji"', async () => {
    const id = '22222222-2222-4222-8222-222222222222';
    const id2 = '33333333-3333-4333-8333-333333333333';
    const wyniki = [
      await reviewExpenseAction(id, {}),
      await deleteExpenseAction(id),
      await decideKsefCopyAction(id, null),
      await decideReceiptMatchAction(id, id2),
    ];
    for (const w of wyniki) expect(w).toEqual({ success: false, error: KOMUNIKAT_TYLKO_ODCZYT });
  });

  it('akcje odczytu i eksportu (allowReadOnly) działają po rezygnacji', async () => {
    await expect(requireUserAndActiveOrg(undefined, { allowReadOnly: true })).resolves.toMatchObject({ tenantId: h.tenantId });
    await expect(requireOrgRole(['owner', 'admin'], { allowReadOnly: true })).resolves.toMatchObject({ role: 'owner' });
    expect(h.subReads).toBe(0);
  });

  it('past_due i aktywna subskrypcja zapisują normalnie', async () => {
    for (const status of ['past_due', 'active']) {
      h.sub = { status, trial_end: null };
      await expect(requireUserAndActiveOrg()).resolves.toMatchObject({ tenantId: h.tenantId });
    }
  });

  it('flaga wyłączona, brak wiersza albo błąd odczytu flagi: zachowanie sprzed kroku, bez czytania subskrypcji', async () => {
    for (const set of [() => { h.flag = { enabled: false }; }, () => { h.flag = null; }, () => { h.flagError = true; }]) {
      h.flag = { enabled: true }; h.flagError = false;
      set();
      await expect(requireUserAndActiveOrg()).resolves.toMatchObject({ tenantId: h.tenantId });
    }
    expect(h.subReads).toBe(0);
  });

  it('błąd odczytu subskrypcji przy włączonej fladze odmawia z prośbą o ponowienie', async () => {
    h.subError = true;
    await expect(requireUserAndActiveOrg()).rejects.toMatchObject({ name: 'ActionAuthError', message: KOMUNIKAT_BLAD_ABONAMENTU });
  });

  it('firma bez żadnej subskrypcji zapisuje normalnie', async () => {
    h.sub = null;
    await expect(requireUserAndActiveOrg()).resolves.toMatchObject({ tenantId: h.tenantId });
  });
});

describe('lista akcji, które D38 pkt 3 zostawia działające', () => {
  it.each([
    'app/actions/archiwum.ts',
    'app/actions/exports.ts',
    'app/actions/command-search.ts',
    'app/actions/app-notifications.ts',
    'app/actions/push-subscriptions.ts',
  ])('%s przekazuje allowReadOnly', async (file) => {
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(file, 'utf8')).toContain('allowReadOnly: true');
  });
});
