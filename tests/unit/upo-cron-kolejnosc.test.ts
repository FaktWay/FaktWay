import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { JobContext } from '@/lib/jobs/registry';

/**
 * UPO-02 (nocny zespół, 02.12.2026): cron „UPO zaległe” (`upo-retry-stale`)
 * bierze co godzinę najwyżej 50 wpisów `pending`/`failed` starszych niż 24 h,
 * od najstarszego. Wpis, który nie ma szans (np. firma bez poświadczeń KSeF:
 * NO_CREDENTIALS, albo brak numeru sesji: NO_SESSION_REFERENCE), zostaje
 * `failed` na zawsze, a cron ponawia
 * go w każdym przebiegu („nie odpuszczamy”). Gdy takich wpisów jest 50, nowsza
 * zaległość, np. po chwilowej awarii KSeF w innej firmie, nigdy nie wchodzi
 * do okna i klient nie dostaje UPO. Kolejka ma najpierw brać wpisy z najmniejszą
 * liczbą prób, a dopiero wśród nich najstarsze.
 *
 * Prawdziwy runner; atrapa tylko bazy (wzór: tests/unit/upo-tenant-boundaries.test.ts,
 * tu z sortowaniem po kilku kolumnach, jak robi to PostgREST).
 */

type Row = Record<string, unknown>;
const mocks = vi.hoisted(() => ({ admin: vi.fn(), sentry: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: mocks.admin }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.admin }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: mocks.sentry, addBreadcrumb: vi.fn() }));

import { runUpoRetryStale } from '@/lib/jobs/runners/upo-retry-stale';
import { UPO_IDENTITY_MISMATCH } from '@/lib/jobs/runners/upo-identity';

const FIRMA_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FIRMA_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOWA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NOWY_WPIS = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const NUMER = 'TEST-UPO-REFERENCE';
const DWA_DNI_TEMU = () => new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

const faktura = (patch: Row = {}): Row => ({
  id: NOWA, tenant_id: FIRMA_A, direction: 'outgoing', ksef_number: NUMER, ksef_status: 'accepted',
  ksef_environment: 'test', internal_number: 'TEST-1', issue_date: '2026-01-01', gross_total: 123,
  buyer_data: { name: 'Nabywca Testowy' }, buyer_nip: '1234567890', seller_nip: '1234567890',
  created_at: '2000-01-01', updated_at: '2000-01-01', ksef_accepted_at: '2000-01-01', submitted_to_ksef_at: '2000-01-01',
  tenants: { id: FIRMA_A, name: 'Firma Testowa', nip: '1234567890' }, ...patch,
});
const wpis = (patch: Row = {}): Row => ({
  id: NOWY_WPIS, tenant_id: FIRMA_A, invoice_id: NOWA, ksef_number: NUMER, ksef_environment: 'test',
  status: 'failed', download_attempts: 0, last_error: null, created_at: '2000-01-01', ...patch,
});

let tables: Record<string, Row[]>;

/** Porównanie jak w Postgresie: liczby jako liczby, reszta jako tekst. */
function porownaj(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

function client() {
  return { from(table: string) {
    const predicates: Array<(r: Row) => boolean> = [];
    const order: Array<{ key: string; ascending: boolean }> = [];
    let operation: 'select' | 'update' = 'select';
    let patch: Row = {};
    let joinInvoice = false;
    let one = false;
    let max = Infinity;
    const execute = () => {
      let rows = (tables[table] ?? []).filter((r) => predicates.every((check) => check(r)));
      if (order.length) {
        rows = rows.toSorted((a, b) => {
          for (const { key, ascending } of order) {
            const wynik = porownaj(a[key], b[key]);
            if (wynik !== 0) return ascending ? wynik : -wynik;
          }
          return 0;
        });
      }
      rows = rows.slice(0, max);
      if (operation === 'update') rows.forEach((r) => Object.assign(r, patch));
      const result = rows.map((r) => ({ ...r, ...(joinInvoice ? {
        invoices: (tables.invoices ?? []).find((inv) => inv.id === r.invoice_id) ?? null,
      } : {}) }));
      return { data: one ? result[0] ?? null : result, error: null };
    };
    const builder = {
      select: (cols = '') => { joinInvoice = /invoices(!inner)?\(/.test(cols); return builder; },
      // Pole wyliczane 00155: wszystkie faktury w teście to wysyłki FaktWay.
      filter: (column: string, operator: string, value: unknown) => {
        expect([column, operator, value]).toEqual([
          table === 'upo_receipts' ? 'invoices.ksef_upo_expected' : 'ksef_upo_expected', 'eq', 'true',
        ]);
        return builder;
      },
      eq: (key: string, value: unknown) => { predicates.push((r) => r[key] === value); return builder; },
      gt: (key: string, value: string) => { predicates.push((r) => String(r[key]) > value); return builder; },
      in: (key: string, value: unknown[]) => { predicates.push((r) => value.includes(r[key])); return builder; },
      lt: (key: string, value: string) => { predicates.push((r) => String(r[key]) < value); return builder; },
      not: (key: string) => { predicates.push((r) => r[key] != null); return builder; },
      is: (key: string) => {
        if (key === 'upo_receipts') {
          predicates.push((r) => !(tables.upo_receipts ?? []).some((w) => w.invoice_id === r.id));
        } else {
          predicates.push((r) => r[key] == null);
        }
        return builder;
      },
      or: (filter: string) => {
        if (filter === 'last_error.is.null,last_error.neq.' + UPO_IDENTITY_MISMATCH) {
          predicates.push((r) => r.last_error == null || r.last_error !== UPO_IDENTITY_MISMATCH);
        } else if (filter.startsWith('submitted_to_ksef_at.lt.')) {
          // Skan faktur bez daty przyjęcia: w teście każda faktura ma datę przyjęcia.
          predicates.push(() => false);
        } else throw new Error(`Nieoczekiwany filtr or: ${filter}`);
        return builder;
      },
      order: (key: string, options?: { ascending?: boolean }) => {
        order.push({ key, ascending: options?.ascending !== false });
        return builder;
      },
      limit: (n: number) => { max = n; return builder; },
      update: (zmiana: Row) => { operation = 'update'; patch = zmiana; return builder; },
      maybeSingle: () => { one = true; return Promise.resolve(execute()); },
      single: () => { one = true; return Promise.resolve(execute()); },
      then: <T = ReturnType<typeof execute>, E = never>(resolve?: ((v: ReturnType<typeof execute>) => T | PromiseLike<T>) | null,
        reject?: ((e: unknown) => E | PromiseLike<E>) | null) => Promise.resolve(execute()).then(resolve, reject),
    };
    return builder;
  } };
}

const sendEvent = vi.fn();
const context: JobContext = { attempt: 0, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_name, fn) => fn(), sleep: vi.fn(), sendEvent, scheduleAfter: vi.fn() } };

/** 50 wpisów bez szans w firmie A: najstarsze, każdy po wielu nieudanych przebiegach crona. */
function wpisyBezSzans(liczba = 50, proby = 30): void {
  for (let i = 0; i < liczba; i++) {
    const id = '44444444-4444-4444-8444-' + String(i).padStart(12, '0');
    tables.invoices.push(faktura({ id }));
    tables.upo_receipts.push(wpis({
      id: '55555555-5555-4555-8555-' + String(i).padStart(12, '0'),
      invoice_id: id, download_attempts: proby, last_error: 'Brak aktywnej sesji KSeF — sprawdź certyfikat',
    }));
  }
}

function wyslaneFaktury(): string[] {
  return sendEvent.mock.calls.flatMap((call) => (call[1] as Array<{ data: { invoiceId: string } }>).map((e) => e.data.invoiceId));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('KSEF_ENV', 'test');
  tables = { invoices: [], upo_receipts: [] };
  mocks.admin.mockImplementation(client);
});
afterEach(() => vi.unstubAllEnvs());

describe('UPO-02: cron zaległych UPO nie głodzi nowszych zaległości', () => {
  it('nowsza zaległość innej firmy wchodzi do przebiegu mimo 50 starszych wpisów bez szans', async () => {
    wpisyBezSzans();
    tables.invoices.push(faktura({ id: NOWA, tenant_id: FIRMA_B, tenants: { id: FIRMA_B, name: 'Druga Firma', nip: '1234567890' } }));
    tables.upo_receipts.push(wpis({ tenant_id: FIRMA_B, download_attempts: 1, created_at: DWA_DNI_TEMU(), last_error: 'KSeF zwrócił HTTP 503 kody:-' }));

    await runUpoRetryStale(context);

    expect(wyslaneFaktury()).toContain(NOWA);
  });

  it('wpis „pending” bez żadnej próby też wchodzi przed wpisami bez szans', async () => {
    wpisyBezSzans();
    tables.invoices.push(faktura({ id: NOWA }));
    tables.upo_receipts.push(wpis({ status: 'pending', download_attempts: 0, created_at: DWA_DNI_TEMU() }));

    await runUpoRetryStale(context);

    expect(wyslaneFaktury()).toContain(NOWA);
  });

  it('wpisy bez szans dalej wracają (cron nie odpuszcza), tylko po wpisach z mniejszą liczbą prób', async () => {
    wpisyBezSzans(3, 30);
    tables.invoices.push(faktura({ id: NOWA }));
    tables.upo_receipts.push(wpis({ download_attempts: 2, created_at: DWA_DNI_TEMU() }));

    await runUpoRetryStale(context);

    const wyslane = wyslaneFaktury();
    expect(wyslane).toHaveLength(4);
    expect(wyslane[0]).toBe(NOWA);
  });

  it.each([51, 60, 100, 149])(
    'niezmiennik: gdy nieudane próby podbijają licznik, każdy z %i wpisów bez szans dostaje próbę w ceil(N/50) przebiegach',
    async (liczba) => {
      for (let i = 0; i < liczba; i++) {
        const id = '66666666-6666-4666-8666-' + String(i).padStart(12, '0');
        tables.invoices.push(faktura({ id }));
        tables.upo_receipts.push(wpis({
          id: '77777777-7777-4777-8777-' + String(i).padStart(12, '0'), invoice_id: id,
          download_attempts: 30, created_at: new Date(Date.UTC(2001, 0, 1, 0, 0, i)).toISOString(),
        }));
      }
      const dostaly = new Set<string>();

      for (let przebieg = 0; przebieg < Math.ceil(liczba / 50); przebieg++) {
        sendEvent.mockClear();
        await runUpoRetryStale(context);
        for (const invoiceId of wyslaneFaktury()) {
          dostaly.add(invoiceId);
          // Jak `mark-failed` w `download-upo`: nieudana próba podbija licznik.
          const w = tables.upo_receipts.find((r) => r.invoice_id === invoiceId)!;
          w.download_attempts = (w.download_attempts as number) + 1;
        }
      }

      expect(tables.upo_receipts.filter((w) => !dostaly.has(w.invoice_id as string))).toHaveLength(0);
    },
  );

  it('przy równej liczbie prób pierwszeństwo ma starszy wpis', async () => {
    const STARSZA = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    tables.invoices.push(faktura({ id: NOWA }), faktura({ id: STARSZA }));
    tables.upo_receipts.push(
      wpis({ download_attempts: 1, created_at: DWA_DNI_TEMU() }),
      wpis({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', invoice_id: STARSZA, download_attempts: 1, created_at: '2020-01-01' }),
    );

    await runUpoRetryStale(context);

    expect(wyslaneFaktury()).toEqual([STARSZA, NOWA]);
  });
});
