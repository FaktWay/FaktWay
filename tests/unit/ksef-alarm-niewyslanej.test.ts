import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

/**
 * B2b-2 (plan „zero zgubionych faktur”, reguła RP-TERM-05): faktura, która nie
 * poszła do KSeF, daje klientowi mail i alarm tego samego dnia, a operatorowi
 * alarm — także gdy minęła termin niewysłana.
 *
 * Przed naprawą: przy awarii (`INFRA`) klient dostawał „Faktura odrzucona przez
 * KSeF” po każdym wyczerpaniu zadania (seria przy dłuższej awarii), faktura
 * stojąca w kolejce nie dawała nic, a po terminie nie było żadnego sygnału.
 *
 * Prawdziwe: runnery, treść powiadomienia, terminy B2a. Atrapy: baza w pamięci,
 * GoTrue, Resend, Web Push, kanał operatora, FLO, Sentry.
 */

const T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const OWNER_EMAIL = 'wlasciciel@example.test';
const NUMBER = 'FV/2026/11/20';

type Row = Record<string, unknown>;

const m = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  failInsert: new Set<string>(),
  unsentEmail: vi.fn(),
  failedEmail: vi.fn(),
  push: vi.fn(),
  alert: vi.fn(),
  proposal: vi.fn(),
  captureMessage: vi.fn(),
}));

function columnValue(row: Row, key: string): unknown {
  const [root, ...path] = key.split(/->>?/);
  let value: unknown = row[root!];
  for (const part of path) value = value && typeof value === 'object' ? (value as Row)[part] : undefined;
  return value;
}

/** Warunek kursora z `applyCursorFilter`: `kol.lt.X,and(kol.eq.X,id.lt.Y)`. */
function cursorFilter(expression: string): (r: Row) => boolean {
  const match = /^(\w+)\.(lt|gt)\."?([^",]+)"?,and\(\1\.eq\."?[^",]+"?,id\.(?:lt|gt)\."?([^")]+)"?\)$/.exec(expression);
  if (!match) throw new Error(`atrapa: nieznany filtr or(${expression})`);
  const [, column, op, value, id] = match;
  const past = (a: string, b: string) => (op === 'lt' ? a < b : a > b);
  return (r) => {
    const v = String(r[column!]);
    return past(v, value!) || (v === value && past(String(r.id), id!));
  };
}

function client() {
  return {
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = [];
      const orders: Array<{ key: string; ascending: boolean }> = [];
      let op: 'select' | 'insert' = 'select';
      let payload: Row[] = [];
      let head = false;
      let max = Infinity;
      const execute = () => {
        if (op === 'insert') {
          if (m.failInsert.has(table)) return { data: null, error: { code: 'XX000', message: 'insert down' }, count: null };
          for (const row of payload) (m.tables[table] ??= []).push({ id: `${table}-${m.tables[table]!.length + 1}`, created_at: new Date().toISOString(), ...row });
          return { data: null, error: null, count: null };
        }
        let rows = (m.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
        rows = [...rows].sort((a, b) => {
          for (const { key, ascending } of orders) {
            const diff = String(a[key] ?? '').localeCompare(String(b[key] ?? ''));
            if (diff !== 0) return ascending ? diff : -diff;
          }
          return 0;
        }).slice(0, max);
        return { data: head ? null : rows.map((r) => ({ ...r })), error: null, count: rows.length };
      };
      const q = {
        select: (_columns?: string, options?: { head?: boolean }) => { head = Boolean(options?.head); return q; },
        insert: (row: Row | Row[]) => { op = 'insert'; payload = Array.isArray(row) ? row : [row]; return q; },
        eq: (k: string, v: unknown) => { filters.push((r) => columnValue(r, k) === v); return q; },
        in: (k: string, vs: unknown[]) => { filters.push((r) => vs.includes(columnValue(r, k))); return q; },
        gte: (k: string, v: string) => { filters.push((r) => String(columnValue(r, k) ?? '') >= v); return q; },
        or: (expression: string) => { filters.push(cursorFilter(expression)); return q; },
        order: (key: string, o?: { ascending?: boolean }) => { orders.push({ key, ascending: o?.ascending ?? true }); return q; },
        limit: (n: number) => { max = n; return q; },
        maybeSingle: async () => { const r = execute(); return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error }; },
        then: <A, B>(ok: (v: ReturnType<typeof execute>) => A, fail?: (e: unknown) => B) => Promise.resolve(execute()).then(ok, fail),
      };
      return q;
    },
    rpc: async (fn: string) => ({ data: null, error: { code: 'PGRST202', message: `Could not find the function public.${fn}` } }),
    auth: { admin: { getUserById: async (id: string) => ({ data: { user: { id, email: OWNER_EMAIL } }, error: null }) } },
  };
}

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => client() }));
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: async () => client() }));
vi.mock('@/lib/email/send', () => ({
  sendInvoiceUnsentEmail: m.unsentEmail,
  sendInvoiceFailedEmail: m.failedEmail,
  sendInvoiceAcceptedEmail: vi.fn(),
  sendInvoiceDuplicateDecisionEmail: vi.fn(),
}));
vi.mock('@/lib/push/sender', () => ({ sendPushToUser: m.push, sendPushToTenant: vi.fn() }));
vi.mock('@/lib/alerts/slack', () => ({ alertCritical: m.alert }));
vi.mock('@/lib/flo/proposals', () => ({ createProposal: m.proposal }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: m.captureMessage, addBreadcrumb: vi.fn() }));

import { runKsefUnsentAlarm } from '@/lib/jobs/runners/ksef-unsent-alarm';
import { runNotifyFailure } from '@/lib/jobs/runners/notify-user';
import { getRegisteredJobs } from '@/lib/jobs/registry';
import { CRON_JOBS } from '@/lib/jobs/queues';
import { unsentTexts } from '@/lib/ksef/unsent-invoice';
import '@/lib/jobs/handlers/package-a';

const ctx = (): JobContext => ({
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_n, fn) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
});

/** Czas polski w listopadzie = UTC+1. 20.11.2026 to piątek. */
const at = (warsaw: string) => vi.setSystemTime(new Date(`${warsaw}:00+01:00`));
const iso = (warsaw: string) => new Date(`${warsaw}:00+01:00`).toISOString();

function invoice(extra: Row = {}): Row {
  return {
    id: ID, tenant_id: T, direction: 'outgoing', internal_number: NUMBER, invoice_kind: 'regular',
    issue_date: '2026-11-20', ksef_status: 'failed', ksef_number: null, last_error_code: 'INFRA',
    updated_at: iso('2026-11-20T10:00'), ...extra,
  };
}
function seed(...invoices: Row[]) {
  m.tables = {
    invoices,
    ksef_submissions: [],
    audit_logs: [],
    memberships: [{ organization_id: T, user_id: OWNER, role: 'owner', status: 'active', joined_at: '2026-01-02T08:00:00.000Z' }],
  };
}
const event = (code = 'INFRA', error = 'Awaria po naszej stronie') => ({
  tenantId: T, invoiceId: ID, environment: 'test' as const, error, errorCode: code,
});
const mails = () => m.unsentEmail.mock.calls.map(([, payload]) => payload as Record<string, unknown>);
const operatorText = () => m.alert.mock.calls.map((call) => JSON.stringify(call)).join('\n');

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubEnv('KSEF_ENV', 'test');
  m.failInsert = new Set();
  m.unsentEmail.mockResolvedValue({ sent: true, messageId: 'msg-1' });
  m.failedEmail.mockResolvedValue({ sent: true, messageId: 'msg-2' });
  m.push.mockResolvedValue({ sent: 1, failed: 0 });
  m.alert.mockResolvedValue(undefined);
  m.proposal.mockResolvedValue(undefined);
  at('2026-11-20T12:00');
  seed(invoice());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('zdarzenie „wysyłka nieudana” (runNotifyFailure)', () => {
  it('awaria to nie odrzucenie: mail „jeszcze nie wyszła” z numerem i terminem, bez „odrzucona”', async () => {
    await runNotifyFailure(event(), ctx());

    expect(m.failedEmail).not.toHaveBeenCalled();
    expect(m.unsentEmail).toHaveBeenCalledTimes(1);
    expect(m.unsentEmail.mock.calls[0]![0]).toBe(OWNER_EMAIL);
    expect(mails()[0]).toMatchObject({ invoiceId: ID, invoiceNumber: NUMBER, deadline: '2026-11-23', variant: 'auto' });
    expect(m.proposal).not.toHaveBeenCalled();
    expect(m.push).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(m.push.mock.calls[0])).not.toMatch(/odrzuc/i);
    expect(JSON.stringify(m.push.mock.calls[0])).toContain(NUMBER);
    // Z-154: firma faktury, żeby adres otworzył ją, a nie firmę akurat wybraną.
    expect(m.push.mock.calls[0]![3]).toBe(T);
  });

  it('weekend awarii: kolejne wyczerpania zadania nie dają serii maili ani pushy', async () => {
    await runNotifyFailure(event(), ctx());
    for (const when of ['2026-11-20T15:00', '2026-11-21T09:00', '2026-11-22T20:00', '2026-11-23T08:00']) {
      at(when);
      await runNotifyFailure(event('KSEF_UNAVAILABLE', `KSeF nie odpowiada ${when}`), ctx());
      await runKsefUnsentAlarm(ctx());
    }

    expect(m.unsentEmail).toHaveBeenCalledTimes(1);
    expect(m.push).toHaveBeenCalledTimes(1);
    expect(m.failedEmail).not.toHaveBeenCalled();
  });

  it('klient wrócił już do szkicu: o starej awarii nie piszemy', async () => {
    seed(invoice({ ksef_status: 'draft', last_error_code: null }));

    await runNotifyFailure(event(), ctx());

    expect(m.failedEmail).not.toHaveBeenCalled();
    expect(m.unsentEmail).not.toHaveBeenCalled();
    expect(m.push).not.toHaveBeenCalled();
  });

  it('odrzucenie treści przez KSeF zostaje jak dotąd', async () => {
    seed(invoice({ ksef_status: 'rejected', last_error_code: 'KSEF_REJECTED' }));

    await runNotifyFailure(event('KSEF_REJECTED', 'Błąd 450'), ctx());

    expect(m.failedEmail).toHaveBeenCalledTimes(1);
    expect(m.unsentEmail).not.toHaveBeenCalled();
  });

  it('błąd Resend: push wychodzi, zadanie rzuca, ponowienie wysyła mail z tym samym kluczem i nie dzwoni drugi raz', async () => {
    m.unsentEmail.mockRejectedValueOnce(new Error('Resend 503'));

    await expect(runNotifyFailure(event(), ctx())).rejects.toThrow('Resend 503');
    await runNotifyFailure(event(), ctx());

    expect(m.unsentEmail).toHaveBeenCalledTimes(2);
    expect(m.unsentEmail.mock.calls[0]![2]).toEqual(m.unsentEmail.mock.calls[1]![2]);
    expect(m.push).toHaveBeenCalledTimes(1);
  });

  it('zapis śladu pada: zadanie rzuca, ponowienie wysyła z tym samym kluczem idempotencji', async () => {
    m.failInsert.add('audit_logs');
    await expect(runNotifyFailure(event(), ctx())).rejects.toThrow('insert down');
    m.failInsert.clear();
    await runNotifyFailure(event(), ctx());

    expect(m.unsentEmail.mock.calls[0]![2]).toEqual({ idempotencyKey: `ksef-unsent/${ID}/2026-11-23/auto` });
    expect(m.unsentEmail.mock.calls[1]![2]).toEqual(m.unsentEmail.mock.calls[0]![2]);
  });
});

describe('cron alarmu (runKsefUnsentAlarm)', () => {
  it('jest zarejestrowany i chodzi do końca dnia', () => {
    expect(getRegisteredJobs().map((j) => j.queue)).toContain('cron.ksef-unsent-alarm');
    expect(CRON_JOBS.find((c) => c.queue === 'cron.ksef-unsent-alarm')?.cron).toBe('3,18,33,48,58 * * * *');
  });

  it('faktura z błędem bez zdarzenia (zgubione zlecenie): klient i operator dostają alarm raz', async () => {
    seed(invoice({ last_error_code: 'ENQUEUE_LOST' }));

    await runKsefUnsentAlarm(ctx());
    await runKsefUnsentAlarm(ctx());

    expect(m.unsentEmail).toHaveBeenCalledTimes(1);
    expect(mails()[0]).toMatchObject({ variant: 'uncertain' });
    expect(m.alert).toHaveBeenCalledTimes(1);
    expect(operatorText()).toContain(ID);
    expect(operatorText()).not.toContain(OWNER_EMAIL);
  });

  it.each([
    ['KSEF_PAUSED', 'paused'],
    ['NO_CERTIFICATE', 'setup'],
    ['CREDENTIALS_UNAVAILABLE', 'manual'],
    ['NOT_IN_KSEF', 'manual'],
    ['RESULT_UNCERTAIN', 'uncertain'],
    ['INFRA', 'auto'],
  ])('kod %s → treść „%s”', async (code, variant) => {
    seed(invoice({ last_error_code: code }));

    await runKsefUnsentAlarm(ctx());

    expect(mails()[0]).toMatchObject({ variant });
  });

  it('faktura w kolejce: po 2 godzinach bez postępu alarm, świeższa jeszcze nie', async () => {
    seed(
      invoice({ ksef_status: 'queued', last_error_code: null, updated_at: iso('2026-11-20T09:50') }),
      invoice({ id: ID2, internal_number: 'FV/2', ksef_status: 'sending', last_error_code: null, updated_at: iso('2026-11-20T11:50') }),
    );

    await runKsefUnsentAlarm(ctx());

    expect(mails().map((p) => p.invoiceId)).toEqual([ID]);
    expect(mails()[0]).toMatchObject({ variant: 'in-progress' });
  });

  it('faktura utknęła w wysyłce: nie twierdzimy, że nie dotarła', async () => {
    seed(invoice({ ksef_status: 'sending', last_error_code: null, updated_at: iso('2026-11-20T09:00') }));

    await runKsefUnsentAlarm(ctx());

    expect(mails()[0]).toMatchObject({ variant: 'uncertain' });
  });

  it('duża awaria: alarm podaje pełną liczbę, wymienia partię, reszta idzie w następnym przebiegu', async () => {
    seed(...Array.from({ length: 50 }, (_, n) => invoice({
      id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, internal_number: `FV/${n}`,
    })));

    expect((await runKsefUnsentAlarm(ctx())).pending).toBe(50);
    expect((await runKsefUnsentAlarm(ctx())).pending).toBe(10);
    expect(m.alert).toHaveBeenCalledTimes(2);
  });

  it('czekanie na kolejną próbę (godzina z harmonogramu i Retry-After) to jeszcze nie alarm', async () => {
    seed(invoice({ ksef_status: 'sending', last_error_code: null, updated_at: iso('2026-11-20T10:55') }));

    await runKsefUnsentAlarm(ctx());

    expect(m.unsentEmail).not.toHaveBeenCalled();
    expect(m.alert).not.toHaveBeenCalled();
  });

  it('obietnica automatu nie ucisza klienta: tekst mówi, że drugiej wiadomości nie będzie', async () => {
    await runNotifyFailure(event(), ctx());

    const texts = unsentTexts('auto', NUMBER, '2026-11-23');
    expect(texts.todo).toContain('Nie wyślemy drugiej wiadomości o tym terminie');
  });

  it('piątek przed północą: wystarczy 5 minut bez postępu, alarm nie czeka do soboty', async () => {
    at('2026-11-20T23:58');
    seed(invoice({ ksef_status: 'queued', last_error_code: null, updated_at: iso('2026-11-20T23:50') }));

    await runKsefUnsentAlarm(ctx());

    expect(m.unsentEmail).toHaveBeenCalledTimes(1);
  });

  it('zwykła faktura po terminie, nadal niewysłana: jeden sygnał dla operatora', async () => {
    at('2026-11-24T00:03');
    seed(invoice());
    m.tables.audit_logs = [];

    const first = await runKsefUnsentAlarm(ctx());
    await runKsefUnsentAlarm(ctx());

    expect(first.missed).toBe(1);
    expect(m.alert).toHaveBeenCalledTimes(1);
    expect(operatorText()).toMatch(/po terminie/i);
    expect(operatorText()).toContain(ID);
    expect(m.unsentEmail).not.toHaveBeenCalled();
  });

  it('najpierw alarm przed terminem, po terminie osobny sygnał operatora', async () => {
    await runKsefUnsentAlarm(ctx());
    at('2026-11-24T00:03');
    await runKsefUnsentAlarm(ctx());

    expect(m.alert).toHaveBeenCalledTimes(2);
    expect(m.unsentEmail).toHaveBeenCalledTimes(1);
  });

  it('dokument specjalny: termin to dzień wystawienia', async () => {
    seed(invoice({ invoice_kind: 'correction' }));

    await runKsefUnsentAlarm(ctx());

    expect(mails()[0]).toMatchObject({ deadline: '2026-11-20' });
  });

  it('przyjęta, odrzucona, przychodząca i czekająca na decyzję o duplikacie: klient nic nie dostaje', async () => {
    seed(
      invoice({ ksef_status: 'accepted', ksef_number: 'x' }),
      invoice({ id: ID2, ksef_status: 'rejected', last_error_code: 'KSEF_REJECTED' }),
      invoice({ id: '44444444-4444-4444-8444-444444444444', direction: 'incoming' }),
      invoice({ id: '55555555-5555-4555-8555-555555555555', last_error_code: 'KSEF_DUPLICATE_RECONCILE' }),
    );

    await runKsefUnsentAlarm(ctx());

    expect(m.unsentEmail).not.toHaveBeenCalled();
  });

  it('kanał operatora pada: bez śladu, następny przebieg ponawia; klient nie dostaje drugiego maila', async () => {
    m.alert.mockRejectedValueOnce(new Error('Telegram down'));

    await expect(runKsefUnsentAlarm(ctx())).rejects.toThrow('Telegram down');
    await runKsefUnsentAlarm(ctx());

    expect(m.alert).toHaveBeenCalledTimes(2);
    expect(m.unsentEmail).toHaveBeenCalledTimes(1);
  });

  it('błąd maila przy jednej fakturze nie zatrzymuje pozostałych', async () => {
    seed(invoice(), invoice({ id: ID2, internal_number: 'FV/2' }));
    m.unsentEmail.mockRejectedValueOnce(new Error('Resend 503'));

    const report = await runKsefUnsentAlarm(ctx());

    expect(report.errors).toBe(1);
    expect(m.unsentEmail).toHaveBeenCalledTimes(2);
    expect(m.alert).toHaveBeenCalledTimes(1);
  });

  it('więcej niż strona odczytu: żadna faktura nie ginie za już powiadomionymi', async () => {
    const many = Array.from({ length: 130 }, (_, n) => invoice({
      id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, internal_number: `FV/${n}`,
    }));
    seed(...many);

    await runKsefUnsentAlarm(ctx());
    await runKsefUnsentAlarm(ctx());

    expect(new Set(mails().map((p) => p.invoiceId)).size).toBe(130);
    expect(m.unsentEmail).toHaveBeenCalledTimes(130);
  });
});
