import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

/**
 * E1-W10-d (plan „zero zgubionych faktur”, sekcja 8): skrzynka nadrabia faktury
 * w kilku przebiegach (E1-W10-b). Każdy przebieg z nowymi fakturami wysyłał push
 * z tym samym `tag`, a service worker ma wtedy `renotify`, więc telefon dzwonił
 * znowu. Każdy przebieg nadpisywał też kartę FLO dnia (`expense.inbox:<dzień>`),
 * więc karta pokazywała tylko ostatnią paczkę.
 *
 * Prawdziwe: runner, zapytanie o metadane ze stronami, klient HTTP KSeF, zapis
 * HWM, karta FLO (`buildInboxSummaryProposal` i `createProposal`). Atrapy: HTTP
 * (KSeF i wysyłka pushu), baza w pamięci, sesja i poświadczenia KSeF, globalny
 * wyłącznik agenta.
 */

type Row = Record<string, unknown>;

const NOW = Date.parse('2026-11-02T11:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DATA = { tenantId: TENANT, nip: '1234567890', environment: 'test' as const };

const st = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  ksefInvoices: [] as Array<Record<string, unknown>>,
  push: vi.fn(),
  /** Tyle następnych zapisów kursora skrzynki skończy się błędem. */
  failCursorWrites: 0,
  /** Błąd odczytu tej tabeli (karta FLO). */
  failSelect: null as string | null,
}));

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/supabase/admin-queries', () => ({
  getTenantKsefCredentials: vi.fn(async () => ({ type: 'token', nip: '1234567890', token: 'fikcyjny' })),
}));
vi.mock('@/lib/ksef/session-cache', () => ({
  ksefSessionCache: {
    getSession: vi.fn(async () => ({ accessToken: 'token-dostepu' })),
    invalidate: vi.fn(),
  },
}));
vi.mock('@/lib/feature-flags/global-flags', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getGlobalFlag: async () => false,
}));
vi.mock('@/lib/push/sender', () => ({ sendPushToTenant: st.push }));

/** Baza w pamięci. `upsert` jak PostgREST: nadpisuje tylko podane kolumny. */
function fakeDb() {
  return {
    rpc: async (name: string) => {
      if (name === 'ksef_inbox_poll_state') return { data: [], error: null };
      if (name === 'finish_ksef_inbox_poll') return { data: null, error: null };
      return { data: null, error: { message: `nieznane RPC ${name}` } };
    },
    from: (table: string) => {
      const rows = () => (st.tables[table] ??= []);
      const filters: Array<(r: Row) => boolean> = [];
      let op: 'select' | 'insert' | 'upsert' | 'update' = 'select';
      let payload: Row[] = [];
      let max = Number.POSITIVE_INFINITY;
      const run = (): { data: Row[] | null; error: { message: string; code?: string } | null } => {
        if (op === 'insert') {
          const inserted: Row[] = payload.map((r, i) => ({
            status: 'open',
            ...r,
            id: `${table}-${String(r.ksef_number ?? rows().length + i)}`,
          }));
          rows().push(...inserted);
          return { data: inserted, error: null };
        }
        if (op === 'upsert') {
          if (table === 'ksef_inbox_cursor' && st.failCursorWrites > 0) {
            st.failCursorWrites -= 1;
            return { data: null, error: { message: 'fixture: zapis kursora' } };
          }
          for (const r of payload) {
            const current = rows().find((c) => c.tenant_id === r.tenant_id);
            if (current) Object.assign(current, r);
            else rows().push({ ...r });
          }
          return { data: null, error: null };
        }
        if (op === 'select' && st.failSelect === table) {
          return { data: null, error: { message: `fixture: odczyt ${table}` } };
        }
        const found = rows().filter((r) => filters.every((f) => f(r)));
        if (op === 'update') {
          for (const r of found) Object.assign(r, payload[0]);
          return { data: found, error: null };
        }
        return { data: found.slice(0, max), error: null };
      };
      const q = {
        select: () => q,
        eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q; },
        in: (c: string, v: unknown[]) => { filters.push((r) => v.includes(r[c])); return q; },
        gt: (c: string, v: string) => { filters.push((r) => String(r[c]) > v); return q; },
        order: () => q,
        limit: (n: number) => { max = n; return q; },
        insert: (r: Row | Row[]) => { op = 'insert'; payload = [r].flat(); return q; },
        upsert: (r: Row) => { op = 'upsert'; payload = [r]; return q; },
        update: (r: Row) => { op = 'update'; payload = [r]; return q; },
        maybeSingle: async () => {
          const result = run();
          return { data: result.data?.[0] ?? null, error: result.error };
        },
        then: (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) =>
          Promise.resolve(run()).then(ok, fail),
      };
      return q;
    },
  };
}

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeDb() }));
// Bez `async`: `lib/audit/log-system.ts` woła go bez `await`, runner z `await`.
vi.mock('@/lib/supabase/server', () => ({ createAdminClient: () => fakeDb() }));

import { runInboxPollTenant } from '@/lib/jobs/runners/inbox-polling';

function context(): JobContext {
  return {
    attempt: 0,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    step: { run: async (_n, fn) => fn(), sleep: vi.fn(), sendEvent: async () => undefined, scheduleAfter: vi.fn() },
  };
}

/** `count` faktur po 123 zł, co sekundę od `startMs`, numerowane od `first`. */
function invoices(startMs: number, count: number, first = 0) {
  return Array.from({ length: count }, (_, i) => {
    const at = new Date(startMs + i * 1000).toISOString();
    return {
      ksefNumber: `5260001246-20261101-${String(first + i).padStart(12, '0')}-00`,
      invoiceNumber: `FV ${first + i}/2026`,
      acquisitionDate: at,
      permanentStorageDate: at,
      issueDate: at.slice(0, 10),
      invoiceType: 'Vat',
      seller: { nip: '5260001246', name: 'Dostawca' },
      buyer: { identifier: { type: 'Nip', value: '1234567890' } },
      currency: 'PLN',
      grossAmount: 123,
      netAmount: 100,
      vatAmount: 23,
    };
  });
}

/** Atrapa KSeF po HTTP: faktury z okna po dacie trwałego zapisu, strony jak w OpenAPI. */
const fakeFetch = vi.fn(async (url: string, init: { body?: string }) => {
  const parsed = new URL(url);
  const body = JSON.parse(init.body ?? '{}') as { dateRange: { from: string; to: string } };
  const pageOffset = Number(parsed.searchParams.get('pageOffset') ?? 0);
  const pageSize = Number(parsed.searchParams.get('pageSize') ?? 250);
  const hwm = new Date(Date.now() - MINUTE).toISOString();
  const from = Date.parse(body.dateRange.from);
  const to = Math.min(Date.parse(body.dateRange.to), Date.parse(hwm));
  const inWindow = st.ksefInvoices.filter((inv) => {
    const at = Date.parse(inv.permanentStorageDate as string);
    return at >= from && at <= to;
  });
  return new Response(JSON.stringify({
    invoices: inWindow.slice(pageOffset * pageSize, (pageOffset + 1) * pageSize),
    hasMore: (pageOffset + 1) * pageSize < inWindow.length,
    isTruncated: false,
    permanentStorageHwmDate: hwm,
  }), { status: 200, headers: { 'content-type': 'application/json' } });
});

/** Przebieg skrzynki w chwili `at`. */
async function runAt(at: number) {
  vi.setSystemTime(at);
  return runInboxPollTenant(DATA, context());
}

function liveCard() {
  const cards = (st.tables.flo_proposals ?? []).filter((c) => c.status === 'open');
  expect(cards).toHaveLength(1);
  return cards[0] as { title: string; body: string; payload: { documentIds: string[]; needsDecisionIds: string[] } };
}

/** Zaległość na dwa przebiegi: strona (250) i reszta (50). */
function backlog() {
  st.ksefInvoices = invoices(NOW - 2 * HOUR, 300);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubEnv('KSEF_ENV', 'test');
  vi.stubGlobal('fetch', fakeFetch);
  st.tables = {
    ksef_inbox_cursor: [{ tenant_id: TENANT, window_to: new Date(NOW - 3 * HOUR).toISOString() }],
    flo_kind_flags: [{ tenant_id: TENANT, kind: 'expense.review', enabled: true, reason: null }],
  };
  st.ksefInvoices = [];
  st.failCursorWrites = 0;
  st.failSelect = null;
  st.push.mockReset();
  st.push.mockResolvedValue({ sent: 1, failed: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('skrzynka: nadrabianie w kilku przebiegach (E1-W10-d)', () => {
  it('jeden sygnał na telefon, a karta dnia ma wszystkie paczki', async () => {
    backlog();

    await runAt(NOW);
    await runAt(NOW + 5 * MINUTE);

    expect(st.tables.invoices).toHaveLength(300);
    expect(st.push).toHaveBeenCalledTimes(1);
    const card = liveCard();
    expect(new Set(card.payload.documentIds).size).toBe(300);
    expect(card.payload.documentIds).toHaveLength(300);
    expect(card.title).toContain('300 nowych kosztów');
    // 300 × 123 zł.
    expect(card.body.replace(/\s/g, '')).toContain('36900');
  });

  it('po końcu nadrabiania następna nowa faktura znów dzwoni i dochodzi do karty', async () => {
    backlog();
    await runAt(NOW);
    await runAt(NOW + 5 * MINUTE);

    st.ksefInvoices.push(...invoices(NOW + 10 * MINUTE, 1, 900));
    await runAt(NOW + 20 * MINUTE);

    expect(st.push).toHaveBeenCalledTimes(2);
    expect(liveCard().payload.documentIds).toHaveLength(301);
  });

  it('dokumenty „do decyzji” z wcześniejszej paczki zostają na karcie', async () => {
    backlog();
    st.ksefInvoices[0] = { ...st.ksefInvoices[0]!, seller: { nip: '1111111111', name: 'Nieznany' }, grossAmount: 900 };

    await runAt(NOW);
    const firstNeeds = [...liveCard().payload.needsDecisionIds];
    await runAt(NOW + 5 * MINUTE);

    expect(firstNeeds.length).toBeGreaterThan(0);
    expect(liveCard().payload.needsDecisionIds).toEqual(expect.arrayContaining(firstNeeds));
  });

  it('nadrabianie dłuższe niż doba po pierwszym sygnale dzwoni jeszcze raz', async () => {
    st.ksefInvoices = invoices(NOW - 2 * HOUR, 600);

    await runAt(NOW);
    await runAt(NOW + 25 * HOUR);

    expect(st.push).toHaveBeenCalledTimes(2);
  });

  it('push, który nie dotarł do nikogo, nie ucisza następnego przebiegu', async () => {
    backlog();
    st.push.mockResolvedValueOnce({ sent: 0, failed: 1 });

    await runAt(NOW);
    await runAt(NOW + 5 * MINUTE);

    expect(st.push).toHaveBeenCalledTimes(2);
  });

  it('błąd pushu nie ucisza następnego przebiegu', async () => {
    backlog();
    st.push.mockRejectedValueOnce(new Error('push down'));

    await runAt(NOW);
    await runAt(NOW + 5 * MINUTE);

    expect(st.push).toHaveBeenCalledTimes(2);
  });

  it('ponowienie po błędzie zapisu HWM nie dzwoni i nie zdwaja dokumentów na karcie', async () => {
    backlog();
    st.failCursorWrites = 1;

    await expect(runAt(NOW)).rejects.toThrow('zapis kursora');
    // Ponowienie od zera: faktury są już w bazie, więc przebieg tylko zapisuje HWM.
    await runAt(NOW + MINUTE);

    expect(st.push).toHaveBeenCalledTimes(1);
    expect(liveCard().payload.documentIds).toHaveLength(250);
  });

  it('błąd odczytu karty nie nadpisuje jej samą ostatnią paczką', async () => {
    backlog();
    await runAt(NOW);

    st.failSelect = 'flo_proposals';
    await runAt(NOW + 5 * MINUTE);

    expect(st.tables.invoices).toHaveLength(300);
    expect(liveCard().payload.documentIds).toHaveLength(250);
  });
});

describe('Z-129: błąd odczytu odbiorców pusha o nowej fakturze', () => {
  const blad = (name: string) => Object.assign(new Error('awaria biuro_pracownicy'), { name });

  it('push jest ponawiany w tym samym przebiegu i wychodzi raz, a faktura jest zapisana raz', async () => {
    st.ksefInvoices = invoices(NOW - 2 * HOUR, 1);
    st.push.mockRejectedValueOnce(blad('PushReadError'));
    await runAt(NOW);
    // Pierwsza próba padła przed wysyłką (`PushReadError`), druga się udała.
    expect(await Promise.allSettled(st.push.mock.results.map((r) => r.value))).toMatchObject([{ status: 'rejected' }, { status: 'fulfilled' }]);
    expect(st.push.mock.calls[1]).toEqual(st.push.mock.calls[0]);
    expect(st.tables.invoices).toHaveLength(1);
  });

  it('inny błąd (część mogła już wyjść): bez ponowienia', async () => {
    st.ksefInvoices = invoices(NOW - 2 * HOUR, 1);
    st.push.mockRejectedValueOnce(blad('Error'));
    await runAt(NOW);
    expect(st.push).toHaveBeenCalledTimes(1);
  });
});
