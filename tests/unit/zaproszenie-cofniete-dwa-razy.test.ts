import { beforeEach, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb } from '../helpers/fake-supabase-memory';

/**
 * Z-114: drugie cofnięcie tego samego zaproszenia. Akcja odmawia i nie zmienia daty, ale żaden test
 * tego nie pilnował. Prawdziwa jest akcja; atrapy to baza w pamięci, rola i dziennik.
 */
const FIRMA = '11111111-1111-4111-8111-111111111111';
const ZAPROSZENIE = '33333333-3333-4333-8333-333333333333';
const PIERWSZE = new Date('2026-12-24T08:00:00.000Z');
const DRUGIE = new Date('2026-12-24T09:00:00.000Z');

const m = vi.hoisted(() => ({ klient: vi.fn(), audyt: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: m.audyt }));
vi.mock('@/lib/supabase/server', () => ({ createClient: m.klient, createAdminClient: m.klient }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({
  ...(await orig<typeof import('@/lib/supabase/auth-context')>()),
  requireOrgRole: async () => ({ supabase: m.klient(), tenantId: FIRMA, user: { id: 'u-1' }, role: 'owner' }),
}));

import { revokeInvitationAction } from '@/app/actions/organizations';

let db: MemoryDb;
beforeEach(() => {
  vi.clearAllMocks();
  db = memoryDb({ organization_invitations: [{ id: ZAPROSZENIE, organization_id: FIRMA, accepted_at: null, revoked_at: null }] });
  m.klient.mockImplementation(() => fakeSupabase(db));
  vi.useFakeTimers({ now: PIERWSZE, toFake: ['Date'] });
  return () => vi.useRealTimers();
});

it('druga próba daje odmowę, zostawia pierwszą datę i nie dopisuje dziennika', async () => {
  expect(await revokeInvitationAction(ZAPROSZENIE, FIRMA)).toEqual({ success: true });
  vi.setSystemTime(DRUGIE);
  expect(await revokeInvitationAction(ZAPROSZENIE, FIRMA)).toEqual({ success: false, error: expect.stringContaining('nie da się cofnąć') });

  expect(db.tables.organization_invitations![0]!.revoked_at).toBe(PIERWSZE.toISOString());
  expect(m.audyt).toHaveBeenCalledTimes(1);
});
