import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * „Nie teraz" i „Nigdy więcej takich" — co naprawdę zapisuje akcja serwerowa
 * (plan FLO 2, K2.16).
 *
 * Ten plik istnieje, bo test mutacyjny pokazał lukę: reguła ciszy miała
 * własne testy, ale nikt nie sprawdzał, CZYM woła ją akcja. Podmiana
 * `proposal.topic_key` na `proposal.kind` w `dismissProposal` przechodziła
 * wtedy bez jednego czerwonego testu — a to jest dokładnie ta jedna linijka,
 * od której zależy, czy „nie chcę tej faktury" wycisza jedną sprawę, czy
 * całą funkcję.
 */

const fake = vi.hoisted(() => ({ client: null as unknown, role: 'owner' }));

vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

vi.mock('@/lib/supabase/auth-context', () => ({
  requireUserAndActiveOrg: async () => ({
    tenantId: 'ten-1',
    user: { id: 'user-1' },
    role: fake.role,
  }),
}));

vi.mock('@/lib/flo/db-types', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/flo/db-types')>()),
  floDb: () => fake.client,
}));

import { dismissProposal } from '@/app/actions/flo';
import { listMutedKinds, listMutedSubjects } from '@/lib/flo/decisions';
import { createProposal, type CreateProposalInput } from '@/lib/flo/proposals';

import { createFakeDb } from './flo-fake-db';

const TENANT = 'ten-1';
const KIND = 'onboarding.step';
const NOW = new Date('2026-09-23T10:00:00.000Z');
const noKill = async () => false;

let db: ReturnType<typeof createFakeDb>;

function seedCard(id: string, topicKey: string) {
  return {
    id,
    tenant_id: TENANT,
    kind: KIND,
    topic_key: topicKey,
    status: 'open',
    expires_at: '2026-10-23T00:00:00.000Z',
    dismissed_reason: null,
  };
}

function card(topicKey: string): CreateProposalInput {
  return {
    tenantId: TENANT,
    kind: KIND,
    topicKey,
    title: 'Dokończ konfigurację',
    body: 'Zostały dwa kroki.',
    fingerprint: 'fp',
    expiresAt: new Date(NOW.getTime() + 7 * 86_400_000),
  };
}

beforeEach(() => {
  db = createFakeDb({
    // Rodzaj wpuszczony wpisem operatora — test nie ma zależeć od tego,
    // czy akurat jest w kanarku.
    flo_kind_flags: [{ tenant_id: TENANT, kind: KIND, enabled: true, reason: 'test' }],
    flo_proposals: [
      seedCard('p-adobe', `${KIND}:adobe`),
      seedCard('p-adobe-2', `${KIND}:adobe`),
      seedCard('p-ovh', `${KIND}:ovh`),
      seedCard('p-never', `${KIND}:google`),
    ],
  });
  fake.client = db.client;
  fake.role = 'owner';
});

describe('dismissProposal — co ląduje w pamięci decyzji', () => {
  it('„Nie teraz" zapisuje odpowiedź o SPRAWIE, nie o rodzaju', async () => {
    await dismissProposal('p-adobe', 'not_now');

    const keys = db.tables.flo_decisions.map((row) => row.kind);
    expect(keys).toEqual([`${KIND}:adobe`]);
    expect(keys).not.toContain(KIND);
  });

  it('REGRESJA: dwa „nie teraz" o różnych sprawach nie zamykają rodzaju', async () => {
    await dismissProposal('p-adobe', 'not_now');
    await dismissProposal('p-ovh', 'not_now');

    expect(await listMutedKinds(TENANT, NOW, db.client)).toEqual([]);
    // Temat, o który jeszcze nie pytaliśmy — inaczej zadziałałaby zwykła
    // deduplikacja („jeden temat = jedna żywa karta"), a nie cisza.
    const result = await createProposal(card(`${KIND}:notion`), db.client, noKill);
    expect(result.status).toBe('created');
  });

  it('dwa „nie teraz" o tej samej sprawie zamykają tę jedną sprawę', async () => {
    await dismissProposal('p-adobe', 'not_now');
    await dismissProposal('p-adobe-2', 'not_now');

    expect(await listMutedSubjects(TENANT, NOW, db.client)).toEqual([
      { topicKey: `${KIND}:adobe`, mutedUntil: expect.any(String) },
    ]);
    expect(
      (await createProposal(card(`${KIND}:adobe`), db.client, noKill)).status,
    ).toBe('muted');
    expect(
      (await createProposal(card(`${KIND}:notion`), db.client, noKill)).status,
    ).toBe('created');
  });

  it('„Nigdy więcej takich" zamyka cały rodzaj — bo to jasna prośba', async () => {
    await dismissProposal('p-never', 'never');

    expect(await listMutedKinds(TENANT, NOW, db.client)).toEqual([KIND]);
    expect(
      (await createProposal(card(`${KIND}:cokolwiek`), db.client, noKill)).status,
    ).toBe('muted');
  });

  it('„Skończyliśmy współpracę" zamyka JEDNĄ sprawę, nie cały rodzaj', async () => {
    // Karta P-03 pyta o konkretnego klienta. Gdyby ten przycisk uciszał
    // rodzaj, jedna zakończona współpraca zabrałaby pytania o wszystkich
    // pozostałych klientów.
    await dismissProposal('p-adobe', 'never_subject');

    expect(await listMutedSubjects(TENANT, NOW, db.client)).toEqual([
      { topicKey: `${KIND}:adobe`, mutedUntil: expect.any(String) },
    ]);
    expect(await listMutedKinds(TENANT, NOW, db.client)).toEqual([]);
    expect(
      (await createProposal(card(`${KIND}:notion`), db.client, noKill)).status,
    ).toBe('created');
  });

  it('karta znika z wątku z właściwym powodem', async () => {
    await dismissProposal('p-adobe', 'not_now');
    await dismissProposal('p-never', 'never');

    const rows = db.tables.flo_proposals;
    expect(rows.find((r) => r.id === 'p-adobe')).toMatchObject({
      status: 'dismissed',
      dismissed_reason: 'not_now',
      dismissed_by: 'user-1',
      dismissed_at: expect.any(String),
    });
    expect(rows.find((r) => r.id === 'p-never')).toMatchObject({
      status: 'dismissed',
      dismissed_reason: 'never',
    });
  });

  it('cudzej karty nie da się odrzucić', async () => {
    db.tables.flo_proposals.push({
      ...seedCard('obca', `${KIND}:obca`),
      tenant_id: 'ten-2',
    });

    await dismissProposal('obca', 'not_now');

    expect(db.tables.flo_decisions).toHaveLength(0);
    expect(db.tables.flo_proposals.find((r) => r.id === 'obca')!.status).toBe('open');
  });
});

describe('dismissProposal: odmowa oddaje powód i nic nie zapisuje (Z-052)', () => {
  it.each([
    ['rola member', 'p-adobe', 'not_now', 'member', 'forbidden'],
    ['nieznana odpowiedź', 'p-adobe', 'accepted', 'owner', 'unknown_answer'],
    ['karta już zamknięta', 'p-zamknieta', 'not_now', 'owner', 'closed'],
    ['karta cudzej firmy', 'p-obca', 'not_now', 'owner', 'closed'],
  ])('%s', async (_opis, id, mode, role, reason) => {
    fake.role = role;
    db.tables.flo_proposals.push(
      { ...seedCard('p-zamknieta', `${KIND}:done`), status: 'done' },
      { ...seedCard('p-obca', `${KIND}:obca`), tenant_id: 'ten-2' },
    );
    const before = structuredClone(db.tables);

    expect(await dismissProposal(id, mode as never)).toEqual({ ok: false, reason, message: expect.any(String) });
    expect(db.tables).toEqual(before);
  });

  it('przyjęte odrzucenie oddaje ok', async () => {
    expect(await dismissProposal('p-adobe', 'not_now')).toEqual({ ok: true });
  });
});

describe('„Pytaj za każdym razem” to wybór, a nie odmowa (Z-052)', () => {
  const RULE = 'expense.rule';
  const rule = (seller: string): CreateProposalInput => ({ ...card(`${RULE}:${seller}`), kind: RULE });
  const answerAll = async (kind: string, subjects: string[]) => {
    for (const s of subjects) {
      db.tables.flo_proposals.push({ ...seedCard(`${kind}-${s}`, `${kind}:${s}`), kind });
      expect(await dismissProposal(`${kind}-${s}`, 'not_now')).toEqual({ ok: true });
    }
  };

  it('pięciu sprzedawców nie ucisza reguł, a o żadnego z nich agent nie pyta przez 90 dni', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    try {
      db.tables.flo_kind_flags.push({ tenant_id: TENANT, kind: RULE, enabled: true, reason: 'test' });
      const sellers = ['A', 'B', 'C', 'D', 'E'];
      await answerAll(RULE, sellers);
      expect((await createProposal(rule('F'), db.client, noKill)).status).toBe('created');

      vi.setSystemTime(new Date(NOW.getTime() + 89 * 86_400_000));
      for (const s of sellers) expect((await createProposal(rule(s), db.client, noKill)).status).toBe('muted');
    } finally {
      vi.useRealTimers();
    }
  });

  it('cztery różne sprawy odrzucone „Nie teraz” dalej uciszają rodzaj', async () => {
    await answerAll(KIND, ['a', 'b', 'c', 'd']);
    expect((await createProposal(card(`${KIND}:nowa`), db.client, noKill)).status).toBe('muted');
  });
});
