import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ error: null as { message: string } | null }));
vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => ({ from: () => ({ insert: async () => ({ error: m.error }) }) }),
}));

import { logAuditSystem } from '@/lib/audit/log-system';

const entry = { action: 'invoice.submit_succeeded' as const, tenantId: 't', entityType: 'invoice', entityId: 'i' };

describe('logAuditSystem: błąd zapisu', () => {
  beforeEach(() => {
    m.error = { message: 'db down' };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('domyślnie połyka błąd (jak dotąd)', async () => {
    await expect(logAuditSystem(entry)).resolves.toBeUndefined();
  });

  it('z throwOnError rzuca, żeby znacznik nie ginął po cichu', async () => {
    await expect(logAuditSystem(entry, { throwOnError: true })).rejects.toThrow();
  });
});
