import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * QAL-09 (sesja 28a planu skalowania): produkcja ucina każdą odpowiedź
 * PostgREST do 1000 wierszy (`PGRST_DB_MAX_ROWS`), po cichu i bez błędu.
 * Raport tygodniowy, `/admin/system` i `/admin/users` zakładały, że dostają
 * wszystko, więc przy większej tabeli podawały liczby z jej kawałka. Lista kont
 * brała też tylko pierwszą stronę GoTrue (1000 kont).
 *
 * Atrapa niżej ucina jak serwer, a testy porównują wynik z pełnym zbiorem.
 */

vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/admin-guard', () => ({ requireAdmin: async () => ({ userId: 'operator' }) }));

type Row = Record<string, unknown>;

const MAX_ROWS = 1000;
/** Dłuższej listy w `.in()` bramka nie przyjmie (adres ponad 8 KB, patrz `lib/pagination/in-list.ts`). */
const MAX_IN_VALUES = 200;

const db = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  users: [] as Array<{ id: string; email: string; created_at: string }>,
  failing: new Set<string>(),
}));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const predicates: Array<(r: Row) => boolean> = [];
      const orders: Array<{ column: string; ascending: boolean }> = [];
      let head = false;
      let limit = Number.POSITIVE_INFINITY;
      let tooLong = false;
      const compare = (a: unknown, b: unknown) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);
      const q = {
        select: (_columns: string, opts?: { head?: boolean }) => { head = Boolean(opts?.head); return q; },
        eq: (k: string, v: unknown) => { predicates.push((r) => r[k] === v); return q; },
        neq: (k: string, v: unknown) => { predicates.push((r) => r[k] != null && r[k] !== v); return q; },
        is: (k: string, v: unknown) => { predicates.push((r) => (r[k] ?? null) === v); return q; },
        in: (k: string, vs: unknown[]) => {
          if (vs.length > MAX_IN_VALUES) tooLong = true;
          predicates.push((r) => vs.includes(r[k]));
          return q;
        },
        gte: (k: string, v: string) => { predicates.push((r) => r[k] != null && String(r[k]) >= v); return q; },
        gt: (k: string, v: string) => { predicates.push((r) => r[k] != null && String(r[k]) > v); return q; },
        ilike: () => { predicates.push(() => false); return q; },
        order: (column: string, opts?: { ascending?: boolean }) => {
          orders.push({ column, ascending: opts?.ascending ?? true });
          return q;
        },
        limit: (n: number) => { limit = n; return q; },
        then: (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) => {
          if (tooLong || db.failing.has(table)) {
            const error = { message: tooLong ? 'Request-URI Too Large' : 'canceling statement due to statement timeout' };
            return Promise.resolve({ data: null, count: null, error, status: tooLong ? 414 : 500 }).then(ok, fail);
          }
          const rows = (db.tables[table] ?? []).filter((r) => predicates.every((p) => p(r)));
          rows.sort((a, b) => {
            for (const { column, ascending } of orders) {
              const c = compare(a[column], b[column]);
              if (c !== 0) return ascending ? c : -c;
            }
            return 0;
          });
          const data = head ? null : rows.slice(0, Math.min(limit, MAX_ROWS));
          return Promise.resolve({ data, count: rows.length, error: null, status: 200 }).then(ok, fail);
        },
      };
      return q;
    },
    auth: {
      admin: {
        // GoTrue też stronicuje: jedna strona to najwyżej 1000 kont.
        listUsers: async ({ page, perPage }: { page: number; perPage: number }) => {
          const size = Math.min(perPage, MAX_ROWS);
          return { data: { users: db.users.slice((page - 1) * size, page * size) }, error: null };
        },
        getUserById: async (id: string) => ({ data: { user: db.users.find((u) => u.id === id) }, error: null }),
      },
    },
  }),
}));

import { getInngestJobStats, getKsefHealthHistory } from '@/lib/admin/system';
import { getAdminUserDetail, listAdminUsers } from '@/lib/admin/users';
import { getDailyMetrics } from '@/lib/observability/business-metrics';

const NOW = new Date('2026-11-30T12:00:00.000Z');
const MINUTE = 60_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
/** Identyfikator niezwiązany z czasem (jak losowe uuid): kolejność po `id` to nie kolejność w czasie. */
const id = (i: number) => `id-${String((i * 7919) % 10007).padStart(5, '0')}`;
const TOTAL = 2500;

/**
 * 2500 wpisów co minutę, od najstarszego. Awaria 30 minut w najnowszej części
 * (za pierwszym tysiącem w każdej kolejności po czasie rosnąco).
 */
function healthRows(): Row[] {
  return Array.from({ length: TOTAL }, (_, i) => {
    const down = i >= 2000 && i < 2030;
    return {
      id: id(i), env: 'test', level: down ? 'down' : 'operational', response_time_ms: 200,
      consecutive_failures: down ? i - 1999 : 0, is_mf_outage: false, error_short: null,
      recorded_at: ago((TOTAL - i) * MINUTE),
    };
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubEnv('KSEF_ENV', 'test');
  db.tables = {};
  db.users = [];
  db.failing.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('raport tygodniowy', () => {
  it('przestój KSeF z całego tygodnia, nie z pierwszych 1000 wpisów', async () => {
    db.tables = { ksef_health_log: healthRows() };

    const metrics = await getDailyMetrics(7 * 24);

    expect(metrics.ksefDowntimeMinutes).toBe(30);
    expect(metrics.ksefMaxConsecutiveFailures).toBe(30);
  });

  it('płatności: liczba i suma ze wszystkich, nie z pierwszych 1000', async () => {
    db.tables = {
      stripe_payments: Array.from({ length: TOTAL }, (_, i) => ({
        id: id(i), status: 'succeeded', amount_cents: 100, paid_at: ago((i + 1) * MINUTE),
      })),
    };

    const metrics = await getDailyMetrics(7 * 24);

    expect(metrics.paymentsSucceeded).toBe(TOTAL);
    expect(metrics.paymentsTotalGrossPln).toBe(TOTAL);
  });

  it('błąd odczytu stronami to nadal „brak danych”, nie 0', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    db.failing.add('ksef_health_log');

    const metrics = await getDailyMetrics(7 * 24);

    expect(metrics.ksefDowntimeMinutes).toBeNull();
    expect(metrics.ksefMaxConsecutiveFailures).toBeNull();
  });
});

describe('/admin/system', () => {
  it('oś czasu KSeF: wszystkie wpisy doby, od najstarszego do najnowszego', async () => {
    // Co 30 sekund: 2500 wpisów mieści się w 24 godzinach.
    db.tables = {
      ksef_health_log: healthRows().map((row, i) => ({ ...row, recorded_at: ago(((TOTAL - i) * MINUTE) / 2) })),
    };

    const entries = await getKsefHealthHistory('test', 24);

    expect(entries).toHaveLength(TOTAL);
    expect(entries.at(-1)?.recordedAt).toBe(ago(MINUTE / 2));
    const times = entries.map((e) => e.recordedAt);
    expect(times).toEqual([...times].sort());
  });

  it('joby: liczniki ze wszystkich przebiegów doby', async () => {
    db.tables = {
      inngest_run_log: Array.from({ length: TOTAL }, (_, i) => ({
        id: id(i), event_name: i < 1500 ? 'cron.czesty' : 'cron.rzadki',
        status: i % 10 === 0 ? 'failed' : 'succeeded', duration_ms: 100,
        created_at: ago((i + 1) * 30_000),
      })),
    };

    const stats = await getInngestJobStats(24);

    expect(stats).toEqual([
      { eventName: 'cron.czesty', totalRuns: 1500, successCount: 1350, errorCount: 150, avgDurationMs: 100, lastRunAt: ago(30_000) },
      { eventName: 'cron.rzadki', totalRuns: 1000, successCount: 900, errorCount: 100, avgDurationMs: 100, lastRunAt: ago(1501 * 30_000) },
    ]);
  });

  it('błąd odczytu to błąd strony, nie pusta lista', async () => {
    db.failing.add('inngest_run_log').add('ksef_health_log');

    await expect(getInngestJobStats(24)).rejects.toThrow('statement timeout');
    await expect(getKsefHealthHistory('test', 24)).rejects.toThrow('statement timeout');
  });
});

describe('/admin/users', () => {
  const TENANT = { name: 'Firma Testowa', nip: '1234567890', ksef_verified_at: null, ksef_verified_environment: null };
  const account = (i: number) => ({
    id: `konto-${i}`, email: `konto-${i}@example.test`, created_at: ago((i + 1) * MINUTE),
  });

  it('lista ma wszystkie konta i organizacje, także za pierwszym tysiącem', async () => {
    db.users = Array.from({ length: 2300 }, (_, i) => account(i));
    db.tables = {
      memberships: db.users.map((u, i) => ({
        id: id(i), user_id: u.id, organization_id: `firma-${i}`, status: 'active',
        joined_at: ago((i + 1) * MINUTE), tenants: TENANT,
      })),
    };

    const result = await listAdminUsers({ q: 'konto-2299@' });
    const all = await listAdminUsers();

    expect(all.total).toBe(2300);
    expect(result.items).toEqual([
      expect.objectContaining({ userId: 'konto-2299', orgCount: 1, primaryOrgName: 'Firma Testowa' }),
    ]);
  });

  it('główna organizacja to najnowsza, choć odczyt idzie po id', async () => {
    db.users = [account(0)];
    db.tables = {
      memberships: ['stara', 'nowa', 'srednia'].map((name, i) => ({
        id: `czlonkostwo-${i}`, user_id: 'konto-0', organization_id: name, status: 'active',
        joined_at: ago([3, 1, 2][i]! * MINUTE), tenants: { ...TENANT, name },
      })),
    };

    const { items } = await listAdminUsers();

    expect(items[0]).toMatchObject({ orgCount: 3, primaryOrgName: 'nowa' });
  });

  it('błąd odczytu organizacji to błąd strony, nie konta bez firm', async () => {
    db.users = [account(0)];
    db.failing.add('memberships');

    await expect(listAdminUsers()).rejects.toThrow('statement timeout');
  });

  it('szczegóły konta: liczby faktur i wydatków z bazy, nie z uciętej listy', async () => {
    db.users = [account(0)];
    db.tables = {
      memberships: ['a', 'b'].map((name) => ({
        id: name, user_id: 'konto-0', organization_id: `firma-${name}`, status: 'active', role: 'owner',
        joined_at: ago(MINUTE), tenants: TENANT,
      })),
      invoices: Array.from({ length: TOTAL }, (_, i) => ({ id: id(i), tenant_id: i < 1800 ? 'firma-a' : 'firma-b' })),
      expenses: Array.from({ length: 1200 }, (_, i) => ({ id: id(i), tenant_id: 'firma-b' })),
    };

    const detail = await getAdminUserDetail('konto-0');

    expect(detail?.memberships).toEqual([
      expect.objectContaining({ organizationId: 'firma-a', invoiceCount: 1800, expenseCount: 0 }),
      expect.objectContaining({ organizationId: 'firma-b', invoiceCount: 700, expenseCount: 1200 }),
    ]);
  });

  it('błąd liczenia faktur to błąd strony, nie 0 faktur', async () => {
    db.users = [account(0)];
    db.tables = {
      memberships: [{ id: 'a', user_id: 'konto-0', organization_id: 'firma-a', status: 'active', joined_at: ago(MINUTE), tenants: TENANT }],
    };
    db.failing.add('invoices');

    await expect(getAdminUserDetail('konto-0')).rejects.toThrow('statement timeout');
  });
});
