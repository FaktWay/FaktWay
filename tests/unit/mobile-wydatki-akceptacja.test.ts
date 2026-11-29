import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Akceptacja kosztu dla telefonu (plan kompletnej aplikacji, krok 6.2, część
 * 5b, dane dla telefonu): prawdziwe trasy `app/api/mobile/v1/wydatki/akceptacja`
 * i `.../{id}/akceptacja` oraz `lib/api/mobile/wydatki-akceptacja.ts`; atrapy
 * tylko dla bramki uwierzytelnienia, klienta z tokenem (RPC i odczyt wiersza)
 * i Sentry. Funkcje bazy i RLS na prawdziwej bazie: `tests/rls-akceptacja-*.test.ts`.
 */

const m = vi.hoisted(() => ({ rpc: vi.fn(), maybeSingle: vi.fn(), captured: vi.fn() }));

vi.mock('@sentry/nextjs', () => ({ captureException: m.captured, captureMessage: m.captured }));
vi.mock('@/lib/api/mobile/auth', () => ({
  authenticateMobileRequest: async () => ({
    ok: true,
    caller: {
      requestId: 'req-1',
      headers: {},
      user: { id: USER },
      org: { tenantId: TENANT, role: 'owner' },
      db: {
        rpc: m.rpc,
        from: (table: string) => {
          const q = {
            select: () => q,
            eq: () => q,
            maybeSingle: () => (table === 'expenses' ? m.maybeSingle() : Promise.resolve({ data: { name: 'Ewa Księgowa' }, error: null })),
          };
          return q;
        },
      },
    },
  }),
}));

const USER = '44444444-4444-4444-8444-444444444444';
const TENANT = 'aaaaaaaa-0000-4000-8000-000000000001';
const E1 = '11111111-1111-4111-8111-111111111111';
const E2 = '22222222-2222-4222-8222-222222222222';
const FP = '0123456789abcdef0123456789abcdef';

const { GET: listaRoute } = await import('@/app/api/mobile/v1/wydatki/akceptacja/route');
const { GET: kosztRoute } = await import('@/app/api/mobile/v1/wydatki/[id]/akceptacja/route');

const listaReq = (ids: string) => new Request(`https://faktway.test/api/mobile/v1/wydatki/akceptacja?ids=${ids}`);
const kosztCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const req = new Request('https://faktway.test/x');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /wydatki/akceptacja (lista)', () => {
  it('oddaje stany z jednej reguły bazy i flagę kolumny tylko przy decyzji księgowej', async () => {
    m.rpc.mockResolvedValue({
      data: [
        { expense_id: E1, status: 'needs_changes' },
        { expense_id: E2, status: 'awaiting' },
      ],
      error: null,
    });
    const res = await listaRoute(listaReq(`${E1},${E2}`));
    expect(res.status).toBe(200);
    expect(m.rpc).toHaveBeenCalledWith('expense_acceptance_list_states', { p_expense_ids: [E1, E2] });
    expect(await res.json()).toEqual({
      pokazAkceptacje: true,
      akceptacje: [
        { wydatekId: E1, stan: 'needs_changes', etykieta: 'Do poprawy' },
        { wydatekId: E2, stan: 'awaiting', etykieta: 'Czeka na akceptację' },
      ],
    });
  });

  it('firma bez żadnej decyzji nie dostaje kolumny', async () => {
    m.rpc.mockResolvedValue({ data: [{ expense_id: E1, status: 'awaiting' }], error: null });
    const body = await (await listaRoute(listaReq(E1))).json();
    expect(body.pokazAkceptacje).toBe(false);
  });

  it('koszt, którego baza nie zwróciła, czeka na akceptację (nie „zaakceptowany”)', async () => {
    m.rpc.mockResolvedValue({ data: [], error: null });
    const body = await (await listaRoute(listaReq(E1))).json();
    expect(body.akceptacje).toEqual([{ wydatekId: E1, stan: 'awaiting', etykieta: 'Czeka na akceptację' }]);
  });

  it('błąd bazy i zły kształt to 503 do ponowienia, nigdy zgadywany stan', async () => {
    m.rpc.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    expect((await listaRoute(listaReq(E1))).status).toBe(503);
    m.rpc.mockResolvedValueOnce({ data: [{ expense_id: E1, status: 'maybe' }], error: null });
    expect((await listaRoute(listaReq(E1))).status).toBe(503);
  });

  it('zły identyfikator, brak identyfikatorów i ponad 100 to 400 bez zapytania do bazy', async () => {
    expect((await listaRoute(listaReq('nie-uuid'))).status).toBe(400);
    expect((await listaRoute(listaReq(''))).status).toBe(400);
    const many = Array.from({ length: 101 }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`).join(',');
    expect((await listaRoute(listaReq(many))).status).toBe(400);
    expect(m.rpc).not.toHaveBeenCalled();
  });
});

describe('GET /wydatki/{id}/akceptacja (szczegóły)', () => {
  const state = (over: Record<string, unknown> = {}) => ({
    current_fingerprint: FP,
    decision: 'needs_changes',
    reason: 'Brak numeru dokumentu',
    decided_by: '55555555-5555-4555-8555-555555555555',
    decided_at: '2026-11-20T10:00:00Z',
    is_current: true,
    ...over,
  });

  it('oddaje stan, powód dla firmy, osobę i datę; bez odcisku', async () => {
    m.maybeSingle.mockResolvedValue({ data: { id: E1 }, error: null });
    m.rpc.mockResolvedValue({ data: state(), error: null });
    const res = await kosztRoute(req, kosztCtx(E1));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      akceptacja: {
        stan: 'needs_changes',
        etykieta: 'Do poprawy',
        powod: 'Brak numeru dokumentu',
        decydowala: 'Ewa Księgowa',
        decyzjaZ: '2026-11-20T10:00:00Z',
      },
    });
    expect(JSON.stringify(body)).not.toContain(FP);
  });

  it('decyzja dla starej treści to stan „zmieniony po uwagach”', async () => {
    m.maybeSingle.mockResolvedValue({ data: { id: E1 }, error: null });
    m.rpc.mockResolvedValue({ data: state({ is_current: false }), error: null });
    const body = await (await kosztRoute(req, kosztCtx(E1))).json();
    expect(body.akceptacja.stan).toBe('changed_after_needs_changes');
  });

  it('koszt spoza firmy to 404, zły identyfikator też', async () => {
    m.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect((await kosztRoute(req, kosztCtx(E1))).status).toBe(404);
    expect((await kosztRoute(req, kosztCtx('x'))).status).toBe(404);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('błąd odczytu to 503', async () => {
    m.maybeSingle.mockResolvedValue({ data: { id: E1 }, error: null });
    m.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
    expect((await kosztRoute(req, kosztCtx(E1))).status).toBe(503);
  });
});
