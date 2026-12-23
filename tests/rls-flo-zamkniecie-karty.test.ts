import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Zamknięcie karty FLO i zapis decyzji w jednej transakcji (Z-067, 00246), na
 * prawdziwej bazie i prawdziwą ścieżką: `dismissProposal` i `executeProposal`.
 * Atrapy: sesja, dziennik, wyłącznik i fakty, z których liczy się odcisk karty.
 *
 * Błąd zapisu decyzji wymusza licznik na końcu zakresu INTEGER: następne
 * dodanie kończy się w bazie błędem, bez atrapy i bez zmiany schematu.
 */

const ORG = '06700670-0000-4000-8000-00000000000a';
const OBCA = '06700670-0000-4000-8000-00000000000b';
const KIND = 'wrapped.ready';
const MAX_INT = 2_147_483_647;
const NOW = new Date('2026-11-20T10:00:00.000Z');

const m = vi.hoisted(() => ({ client: null as unknown, userId: '', audit: vi.fn(async (_wpis: unknown) => undefined) }));

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/supabase/auth-context', () => ({
  requireUserAndActiveOrg: async () => ({
    tenantId: '06700670-0000-4000-8000-00000000000a', user: { id: m.userId }, role: 'owner',
  }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: m.audit }));
vi.mock('@/lib/feature-flags/global-flags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async () => false,
}));
vi.mock('@/lib/flo/fingerprint', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/flo/fingerprint')>()),
  assertFresh: async () => undefined,
}));

import { dismissProposal } from '@/app/actions/flo';
import { createApproval } from '@/lib/flo/approval';
import { approvalOperationHash, proposalApprovalVersion } from '@/lib/flo/approval-version';
import type { FloDbClient, FloProposalRow } from '@/lib/flo/db-types';
import { closeProposal, MUTE_AFTER_DISMISSALS, MUTE_DAYS, silenceVerdict, readDecisionRows } from '@/lib/flo/decisions';
import { executeProposal } from '@/lib/flo/execute';
import { registerFloHandler, resetFloHandlers, type FloHandler } from '@/lib/flo/handlers';

import { muteKind, muteSubject, recordDecision, recordSubjectDismissal } from './helpers/flo-wzorzec-decyzji';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const auth = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, { auth })
  : (null as unknown as SupabaseClient);
m.client = admin;
const db = admin as unknown as FloDbClient;

const EMAIL = 'rls-flo-zamkniecie@ksef-saas.test';
const PASS = 'RlsFloZamkniecie2026Aa!';

async function ok<T extends { error: { message: string } | null }>(zapytanie: PromiseLike<T>): Promise<T> {
  const wynik = await zapytanie;
  if (wynik.error) throw new Error(wynik.error.message);
  return wynik;
}

async function karta(temat: string, pola: Record<string, unknown> = {}): Promise<FloProposalRow> {
  const { data } = await ok(
    admin.from('flo_proposals').insert({
      tenant_id: ORG, kind: KIND, topic_key: `${KIND}:${temat}`, title: 'Karta', body: 'Treść',
      payload: { stare: 1 }, fingerprint: 'fp', expires_at: '2099-01-01T00:00:00.000Z', ...pola,
    }).select('*').single(),
  );
  return data as FloProposalRow;
}

const odczyt = async (id: string) =>
  (await ok(admin.from('flo_proposals').select('*').eq('id', id).single())).data as FloProposalRow;

/** Pamięć decyzji z datami jako ISO, żeby dało się ją porównać z wzorcem. */
async function pamiec(tenant = ORG) {
  const { data } = await ok(admin.from('flo_decisions').select('*').eq('tenant_id', tenant).order('kind'));
  const iso = (v: string | null) => (v === null ? null : new Date(v).toISOString());
  return (data ?? []).map(({ tenant_id: _firma, ...d }) => ({ ...d, muted_until: iso(d.muted_until), last_at: iso(d.last_at) }));
}

const wpisz = (kind: string, pola: Record<string, unknown>) =>
  ok(admin.from('flo_decisions').insert({ tenant_id: ORG, kind, last_at: '2026-11-01T00:00:00.000Z', ...pola }));

/** Prawdziwa zgoda: żeton i wykonanie, jak w `approveFloProposal`. */
async function wykonaj(row: FloProposalRow, now = new Date()) {
  const wersja = proposalApprovalVersion(row);
  const approvalId = await createApproval({
    proposalId: row.id, tenantId: ORG, userId: m.userId,
    snapshot: { approvalVersion: 1, proposalVersion: wersja, operationHash: approvalOperationHash(wersja), input: null },
  }, db);
  return executeProposal(
    { proposalId: row.id, tenantId: ORG, userId: m.userId, approvalId, proposalVersion: wersja }, now, db,
  );
}

function wykonawca(handler: FloHandler) {
  resetFloHandlers();
  registerFloHandler(KIND, handler);
}

const rpc = (klient: SupabaseClient, id: string, pola: Record<string, unknown> = {}) =>
  klient.rpc('flo_close_proposal', {
    p_proposal_id: id, p_tenant_id: ORG, p_from_status: 'open', p_decision: 'not_now', p_user_id: m.userId,
    p_now: NOW.toISOString(), p_mute_after: MUTE_AFTER_DISMISSALS,
    p_mute_until: new Date(NOW.getTime() + MUTE_DAYS * 86_400_000).toISOString(), p_payload: null, ...pola,
  });

async function cleanup() {
  for (const tabela of ['flo_approvals', 'flo_proposals', 'flo_decisions', 'flo_kind_flags']) {
    await ok(admin.from(tabela).delete().in('tenant_id', [ORG, OBCA]));
  }
}

describe.skipIf(!hasDatabase)('zamknięcie karty FLO i decyzja w jednej transakcji (Z-067)', () => {
  beforeAll(async () => {
    const { data: konta } = await ok(admin.auth.admin.listUsers({ page: 1, perPage: 1000 }));
    const jest = konta.users.find((u) => u.email === EMAIL);
    m.userId = jest?.id ??
      (await ok(admin.auth.admin.createUser({ email: EMAIL, password: PASS, email_confirm: true }))).data.user!.id;
    await ok(
      admin.from('tenants').upsert(
        [ORG, OBCA].map((id, i) => ({ id, nip: '1234567890', name: `Firma Zamknięcie ${i + 1}` })), { onConflict: 'id' },
      ),
    );
  });

  beforeEach(async () => {
    await cleanup();
    m.audit.mockClear();
    await ok(admin.from('flo_kind_flags').insert({ tenant_id: ORG, kind: KIND, enabled: true, reason: 'test' }));
    wykonawca(async () => ({ summary: 'ok' }));
  });

  afterAll(async () => {
    if (hasDatabase) await cleanup();
  });

  it('odrzucenie: błąd zapisu decyzji zostawia kartę otwartą i nie zmienia pamięci', async () => {
    const k = await karta('a');
    await wpisz(k.topic_key, { dismissed: MAX_INT });
    const przed = await pamiec();

    const wynik = await rpc(admin, k.id);
    expect(wynik.error?.message).toMatch(/integer out of range/);
    await expect(dismissProposal(k.id, 'not_now')).rejects.toThrow(/integer out of range/);

    expect(await odczyt(k.id)).toEqual(k);
    expect(await pamiec()).toEqual(przed);
  });

  it.each(['rodzaju', 'sprawy'])('po wykonaniu: błąd zapisu decyzji %s zostawia kartę w „wykonuję” z wpisem w dzienniku', async (czego) => {
    const k = await karta('a');
    // Przy sprawie rodzaj zapisuje się pierwszy, więc widać, że i on się cofnął.
    await wpisz(czego === 'rodzaju' ? KIND : k.topic_key, { accepted: MAX_INT });
    const przed = await pamiec();

    await expect(wykonaj(k)).rejects.toThrow(/stan propozycji nie zapisany/);

    expect(await odczyt(k.id)).toMatchObject({ status: 'executing', executed_at: null, payload: { stare: 1 } });
    expect(await pamiec()).toEqual(przed);
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'flo.proposal.executed', metadata: expect.objectContaining({ stateWriteFailed: true }),
    }));
  });

  it('dwa odrzucenia tej samej karty naraz zapisują jedną decyzję', async () => {
    const k = await karta('a');
    const wyniki = await Promise.all(Array.from({ length: 8 }, () => rpc(admin, k.id)));
    expect(wyniki.map((w) => w.error)).toEqual(Array(8).fill(null));
    expect(wyniki.filter((w) => w.data === true)).toHaveLength(1);
    expect(await pamiec()).toMatchObject([{ kind: k.topic_key, dismissed: 1, muted_until: null }]);

    const druga = await karta('b');
    await Promise.all([dismissProposal(druga.id, 'not_now'), dismissProposal(druga.id, 'not_now')]);
    expect(await pamiec()).toMatchObject([{ dismissed: 1 }, { kind: druga.topic_key, dismissed: 1 }]);
  });

  it('przyjęcie naraz dwóch kart tego samego rodzaju podnosi jego licznik o dwa', async () => {
    // Pięć par: przed zmianą odczyt i zapis osobno gubiły decyzję tylko przy złym przeplocie.
    for (let para = 1; para <= 5; para++) {
      const [a, b] = await Promise.all([karta(`a${para}`), karta(`b${para}`)]);
      // Oba wykonania kończą się w tej samej chwili.
      let czekaja = 0;
      let start = () => {};
      const razem = new Promise<void>((r) => { start = r; });
      wykonawca(async () => {
        if (++czekaja === 2) start();
        await razem;
        return { summary: 'ok' };
      });
      expect(await Promise.all([wykonaj(a!), wykonaj(b!)])).toEqual([{ ok: true }, { ok: true }]);
      expect((await pamiec()).find((d) => d.kind === KIND)).toMatchObject({ accepted: para * 2 });
    }
  });

  it('karta w innym stanie, cudza albo nieistniejąca: false i nic się nie zmienia', async () => {
    for (const status of ['approved', 'executing', 'done', 'expired', 'dismissed', 'blocked']) {
      const k = await karta(status, { status });
      expect(await rpc(admin, k.id)).toMatchObject({ data: false, error: null });
      expect(await odczyt(k.id)).toEqual(k);
    }
    const otwarta = await karta('otwarta');
    for (const [id, pola] of [
      [otwarta.id, { p_decision: 'accepted', p_from_status: 'executing' }],
      [otwarta.id, { p_tenant_id: OBCA }],
      ['06700670-0000-4000-8000-0000000000ff', {}],
    ] as const) {
      expect(await rpc(admin, id, pola)).toMatchObject({ data: false, error: null });
    }
    expect(await odczyt(otwarta.id)).toEqual(otwarta);
    expect(await pamiec()).toEqual([]);
    expect(await pamiec(OBCA)).toEqual([]);
  });

  it('nieznana decyzja, brak osoby albo progu: błąd, karta otwarta', async () => {
    const k = await karta('a');
    for (const pola of [
      { p_decision: 'cokolwiek' }, { p_decision: null }, { p_user_id: null }, { p_now: null },
      { p_mute_after: null }, { p_mute_until: null },
    ]) {
      expect((await rpc(admin, k.id, pola)).error?.code).toBe('22023');
    }
    expect(await odczyt(k.id)).toEqual(k);
  });

  it('cisza w sprawie bez odmowy ucisza tylko tę sprawę, nie zmienia dismissed i nie liczy się do ciszy rodzaju', async () => {
    const tematy = ['a', 'b', 'c', 'd', 'e'];
    // Jedna ze spraw ma już dawne odrzucenie: cisza nie może go odświeżyć.
    await wpisz(`${KIND}:a`, { dismissed: 1, last_at: '2026-01-01T00:00:00.000Z' });
    for (const temat of tematy) {
      const k = await karta(temat);
      expect(await closeProposal({ proposalId: k.id, tenantId: ORG, userId: m.userId, decision: 'silence_subject' }, NOW, db)).toBe(true);
      expect(await odczyt(k.id)).toMatchObject({ status: 'dismissed', dismissed_reason: 'silence_subject', dismissed_by: m.userId });
    }
    const koniec = new Date(NOW.getTime() + MUTE_DAYS * 86_400_000).toISOString();
    const zapisane = await pamiec();
    expect(zapisane.map((d) => [d.kind, d.accepted, d.dismissed, d.muted_until])).toEqual(
      tematy.map((t) => [`${KIND}:${t}`, 0, t === 'a' ? 1 : 0, koniec]),
    );
    expect(zapisane[0]).toMatchObject({ last_at: '2026-01-01T00:00:00.000Z' });

    const wiersze = await readDecisionRows(ORG, db);
    expect(silenceVerdict(wiersze, KIND, `${KIND}:a`, NOW)).toEqual({ silenced: true, reason: 'subject' });
    expect(silenceVerdict(wiersze, KIND, `${KIND}:nowa`, NOW)).toEqual({ silenced: false });
  });

  it('odrzucona karta ma osobę i czas odpowiedzi, wykonana ma ładunek z cofnięciem', async () => {
    const odrzucona = await karta('a');
    const od = Date.now();
    await dismissProposal(odrzucona.id, 'never_subject');
    const po = await odczyt(odrzucona.id);
    expect(po).toMatchObject({ status: 'dismissed', dismissed_reason: 'never_subject', dismissed_by: m.userId, executed_at: null });
    expect(Date.parse(po.dismissed_at!)).toBeGreaterThanOrEqual(od);
    expect(Date.parse(po.dismissed_at!)).toBeLessThanOrEqual(Date.now());

    const undo = { at: NOW.toISOString(), table: 'expenses' as const, rowId: 'x', before: { is_reviewed: false }, after: { is_reviewed: true } };
    wykonawca(async () => ({ summary: 'ok', undo }));
    const wykonana = await karta('b');
    const teraz = new Date();
    expect(await wykonaj(wykonana, teraz)).toEqual({ ok: true });
    const done = await odczyt(wykonana.id);
    expect(done).toMatchObject({
      status: 'done', approved_by: m.userId, dismissed_by: null, dismissed_at: null, dismissed_reason: null,
      payload: { stare: 1, undo, undoableUntil: '2026-11-20T10:10:00.000Z' },
    });
    expect(new Date(done.executed_at!).toISOString()).toBe(teraz.toISOString());

    // Karta bez ładunku to `{}`, nie NULL: baza NULL nie przyjmie, więc cofnięcie nie zginie.
    const brak = await admin.from('flo_proposals').update({ payload: null }).eq('id', wykonana.id);
    expect(brak.error?.code).toBe('23502');
    const pusta = await karta('c', { payload: {} });
    expect(await wykonaj(pusta)).toEqual({ ok: true });
    expect((await odczyt(pusta.id)).payload).toEqual({ undo, undoableUntil: '2026-11-20T10:10:00.000Z' });
  });

  it('authenticated i anon nie mają prawa wykonać funkcji', async () => {
    const k = await karta('a');
    const anon = createClient(environment!.url, environment!.anonKey, { auth });
    const zalogowany = createClient(environment!.url, environment!.anonKey, { auth });
    await ok(zalogowany.auth.signInWithPassword({ email: EMAIL, password: PASS }));
    for (const klient of [anon, zalogowany]) {
      expect((await rpc(klient, k.id)).error?.code).toBe('42501');
    }
    expect(await odczyt(k.id)).toEqual(k);
  });

  it('liczniki i daty ciszy są takie same jak przed zmianą, w każdej kolejności odpowiedzi', async () => {
    // Wzorzec to kod sprzed zmiany, wołany tak, jak wołały go akcja i wykonawca.
    const wzorzec = {
      not_now: (t: string, now: Date) => recordSubjectDismissal(OBCA, t, now, db),
      never: (_t: string, now: Date) => muteKind(OBCA, KIND, now, db),
      never_subject: (t: string, now: Date) => muteSubject(OBCA, t, now, db),
      accepted: async (t: string, now: Date) => {
        await recordDecision(OBCA, KIND, 'accepted', now, db);
        await recordDecision(OBCA, t, 'accepted', now, db);
      },
    };
    const decyzje = Object.keys(wzorzec) as (keyof typeof wzorzec)[];
    // Każda para i trójka zaczynająca się od dwóch „nie teraz”, na tej samej sprawie.
    const ciagi = [
      ...decyzje.flatMap((a) => decyzje.map((b) => [a, b])),
      ...decyzje.map((c) => ['not_now', 'not_now', c] as const),
    ];
    for (const ciag of ciagi) {
      await ok(admin.from('flo_decisions').delete().in('tenant_id', [ORG, OBCA]));
      for (const [krok, decision] of ciag.entries()) {
        // Przez zmianę czasu: 90 dni to 90 × 24 godziny.
        const now = new Date(Date.UTC(2026, 9, 20 + krok, 10, 0, 0, 123));
        const k = await karta('ta-sama', { status: decision === 'accepted' ? 'executing' : 'open' });
        expect(await closeProposal({ proposalId: k.id, tenantId: ORG, userId: m.userId, decision }, now, db)).toBe(true);
        await wzorzec[decision](k.topic_key, now);
        expect(await pamiec(), `${ciag.join(' → ')}, krok ${krok + 1}`).toEqual(await pamiec(OBCA));
      }
    }
  });
});
