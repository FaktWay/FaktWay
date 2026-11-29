import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

/**
 * O3, D42: po terminie z D40 usuwamy także faktury wysłane do KSeF (dowód
 * wysyłki zostaje w KSeF przez 10 lat, art. 112aa ustawy o VAT), ale tylko za
 * wyłącznikiem `retentionKsefInvoicesEnabled` (średnia pewność, do potwierdzenia
 * przez prawnika). Faktura w kolejce albo w wysyłce zostaje zawsze (strażnik
 * 00132 odmawia jej każdej roli). Atrapa bazy odwzorowuje strażnika po
 * migracji 00240: service_role usuwa wiersz po terminie, chyba że faktura jest
 * w kolejce, w trybie offline albo w wysyłce. Ta sama ścieżka na prawdziwej bazie:
 * `tests/rls-retencja-o3.test.ts`.
 */

type Row = Record<string, unknown>;
const m = vi.hoisted(() => ({
  invoices: [] as Row[],
  flaga: { stan: false as boolean | 'blad' },
  pliki: [] as string[],
  dziennik: [] as Array<{ action: string; entityId: string; metadata?: Record<string, unknown> }>,
}));

vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlagForExecution: async (flag: string) => {
    expect(flag).toBe('retentionKsefInvoicesEnabled');
    if (m.flaga.stan === 'blad') throw new Error('Nie udało się sprawdzić wyłącznika funkcji');
    return m.flaga.stan;
  },
}));
vi.mock('@/lib/retention/wylacznik', () => ({ czyRetencjaD40Wlaczona: async () => false }));
vi.mock('@/lib/retention/uprzedzenia-baza', () => ({
  uprzedzeniaZBazy: { czyWlaczone: async () => false, pobierz: async () => [], wyslij: async () => 'wyslano', zapisz: async () => undefined },
}));
vi.mock('@/lib/retention/invoice-files', () => ({
  collectInvoiceStorageKeys: async (_c: unknown, invoice: { id: string }) => ({ r2: [invoice.id], glacier: [], foreign: 0 }),
  deleteInvoiceStorage: async (keys: { r2: string[] }) => {
    m.pliki.push(...keys.r2);
    return keys.r2.length;
  },
}));
vi.mock('@/lib/audit/log-system', () => ({
  logAuditSystem: async (e: { action: string; entityId: string; metadata?: Record<string, unknown> }) => {
    m.dziennik.push({ action: e.action, entityId: e.entityId, metadata: e.metadata });
  },
}));

/** Strażnik cyklu KSeF po 00240: po terminie service_role omija tylko ślady wysyłki, nie kolejkę i wysyłkę. */
const strazKsef = (r: Row) => ['queued', 'offline_queued', 'sending'].includes(String(r.ksef_status));

vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => ({
    // D41: uzupełnienie kopii cykli (00239) nie dotyczy tych scenariuszy.
    rpc: async () => ({ data: 0, error: null }),
    from: (table: string) => {
      const predicates: Array<(r: Row) => boolean> = [];
      let tryb: 'select' | 'update' | 'delete' = 'select';
      let patch: Row = {};
      let limit = Infinity;
      const q = {
        select: () => q,
        update: (p: Row) => { tryb = 'update'; patch = p; return q; },
        delete: () => { tryb = 'delete'; return q; },
        is: (k: string, v: unknown) => { predicates.push((r) => r[k] === v); return q; },
        not: (k: string) => { predicates.push((r) => r[k] != null); return q; },
        lt: (k: string, v: string) => { predicates.push((r) => r[k] != null && Date.parse(String(r[k])) < Date.parse(v)); return q; },
        gt: (k: string, v: string) => { predicates.push((r) => String(r[k]) > v); return q; },
        eq: (k: string, v: unknown) => { predicates.push((r) => r[k] === v); return q; },
        in: (k: string, v: unknown[]) => { predicates.push((r) => v.includes(r[k])); return q; },
        order: () => q,
        limit: (n: number) => { limit = n; return q; },
        then: (ok: (v: unknown) => unknown) => {
          const wiersze = table === 'invoices' ? m.invoices : [];
          const trafione = wiersze.filter((r) => predicates.every((p) => p(r)));
          if (tryb === 'delete') {
            if (trafione.some(strazKsef)) {
              return Promise.resolve({ data: null, error: { code: '42501', message: 'KSeF document cannot be deleted by this role' } }).then(ok);
            }
            const usuwane = new Set(trafione.map((r) => r.id));
            m.invoices = m.invoices.filter((r) => !usuwane.has(r.id));
            return Promise.resolve({ data: null, error: null }).then(ok);
          }
          if (tryb === 'update') {
            for (const r of trafione) Object.assign(r, patch);
            return Promise.resolve({ data: null, error: null }).then(ok);
          }
          return Promise.resolve({ data: trafione.slice(0, limit).map((r) => ({ ...r })), error: null }).then(ok);
        },
      };
      return q;
    },
  }),
}));

import { runRetentionDelete } from '@/lib/jobs/runners/retention-delete';
import { blokadaKsef } from '@/lib/retention/plan-usuniecia';

const ctx = {
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_n: string, fn: () => unknown) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
} as unknown as JobContext;

const TERAZ = '2034-11-20T03:00:00.000Z';
const PO_TERMINIE = '2034-11-19T23:00:00.000Z';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const faktura = (n: number, z: Row = {}): Row => ({
  id: id(n), tenant_id: 't-1', internal_number: `FV/${n}`, issue_date: '2024-11-15', xml_storage_path: `t-1/${n}.xml`,
  pdf_storage_path: null, archive_storage_path: null, parent_invoice_id: null, scheduled_deletion_at: PO_TERMINIE,
  ksef_status: 'accepted', submitted_to_ksef_at: '2024-11-15T10:00:00.000Z', offline_idempotency_key: null, ...z,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(TERAZ));
  m.pliki = [];
  m.dziennik = [];
  m.flaga.stan = false;
});
afterEach(() => vi.useRealTimers());

describe('blokadaKsef(faktura, usuwajWyslane): D42', () => {
  const wyslana = { ksef_status: 'accepted', submitted_to_ksef_at: '2024-11-15T10:00:00.000Z', offline_idempotency_key: 'k' };

  it('bez wyłącznika: każdy ślad wysyłki blokuje (zachowanie sprzed O3)', () => {
    expect(blokadaKsef(wyslana)).toBe(true);
    expect(blokadaKsef({ ksef_status: 'draft', offline_idempotency_key: 'k' })).toBe(true);
  });

  it('z wyłącznikiem: blokuje tylko kolejka, tryb offline w kolejce i wysyłka', () => {
    expect(blokadaKsef(wyslana, true)).toBe(false);
    expect(blokadaKsef({ ksef_status: 'failed', submitted_to_ksef_at: '2024-11-15T10:00:00.000Z' }, true)).toBe(false);
    for (const ksef_status of ['queued', 'offline_queued', 'sending']) expect(blokadaKsef({ ksef_status }, true)).toBe(true);
  });
});

describe('retention-delete a faktury wysłane do KSeF (D42)', () => {
  it('wyłącznik wyłączony: faktura wysłana do KSeF zostaje z plikami i dostaje nowy termin', async () => {
    m.invoices = [faktura(1), faktura(2, { ksef_status: 'draft', submitted_to_ksef_at: null })];
    await expect(runRetentionDelete(ctx)).resolves.toMatchObject({ deleted: 1, postponed: 1 });
    expect(m.invoices.map((r) => r.id)).toEqual([id(1)]);
    expect(m.pliki).toEqual([id(2)]);
  });

  it('wyłącznik włączony: usuwa fakturę wysłaną do KSeF (pliki i wiersz) i zapisuje to w audycie', async () => {
    m.flaga.stan = true;
    m.invoices = [faktura(1), faktura(2, { ksef_status: 'draft', submitted_to_ksef_at: null }), faktura(3, { offline_idempotency_key: 'k-3' })];
    await expect(runRetentionDelete(ctx)).resolves.toMatchObject({ deleted: 3, postponed: 0 });
    expect(m.invoices).toEqual([]);
    expect(m.pliki.sort()).toEqual([id(1), id(2), id(3)]);
    const wpis = m.dziennik.find((d) => d.action === 'retention.deletion_executed' && d.entityId === id(1));
    expect(wpis?.metadata).toMatchObject({ ksefSubmitted: true });
    expect(m.dziennik.find((d) => d.entityId === id(2))?.metadata).toMatchObject({ ksefSubmitted: false });
  });

  it('wyłącznik włączony: faktura w kolejce albo w wysyłce dalej zostaje (strażnik 00132 odmawia każdej roli)', async () => {
    m.flaga.stan = true;
    m.invoices = [faktura(1, { ksef_status: 'sending' }), faktura(2, { ksef_status: 'queued' }), faktura(3, { ksef_status: 'offline_queued' }), faktura(4)];
    await expect(runRetentionDelete(ctx)).resolves.toMatchObject({ deleted: 1, postponed: 3 });
    expect(m.invoices.map((r) => r.id).sort()).toEqual([id(1), id(2), id(3)]);
    expect(m.pliki).toEqual([id(4)]);
  });

  it('błąd odczytu wyłącznika: fail-closed (faktura wysłana zostaje), reszta paczki idzie, jest ostrzeżenie', async () => {
    m.flaga.stan = 'blad';
    m.invoices = [faktura(1), faktura(2, { ksef_status: 'draft', submitted_to_ksef_at: null })];
    await expect(runRetentionDelete(ctx)).resolves.toMatchObject({ deleted: 1, postponed: 1 });
    expect(m.invoices.map((r) => r.id)).toEqual([id(1)]);
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('wyłącznik'), expect.anything());
  });
});
