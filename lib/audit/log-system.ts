import { createAdminClient } from '@/lib/supabase/server';
import type { AuditLogEntry } from './log';

/**
 * Wersja logAudit dla kontekstów BEZ HTTP headers
 * (Inngest jobs, cron-y, migracje).
 *
 * Domyślnie połyka błąd zapisu; `throwOnError` dla wpisów będących znacznikiem (G1-POAKCEPT).
 *
 * Pomija IP; user_agent ustawiony na identyfikator jobu / systemu.
 */
export async function logAuditSystem(
  entry: AuditLogEntry,
  options: { throwOnError?: boolean } = {},
): Promise<void> {
  try {
    const supabase = createAdminClient();
    const { error } = await supabase.from('audit_logs').insert({
      tenant_id: entry.tenantId,
      user_id: entry.userId ?? null,
      action: entry.action,
      entity_type: entry.entityType ?? null,
      entity_id: entry.entityId ?? null,
      metadata: {
        ...entry.metadata,
        source: 'system',
      },
      ip_address: null,
      user_agent: 'inngest-job',
    });

    if (error) {
      console.error('[audit/system] write_failed');
      if (options.throwOnError) throw new Error('audit write failed');
    }
  } catch (e) {
    console.error('[audit/system] write_failed');
    if (options.throwOnError) throw e instanceof Error ? e : new Error('audit write failed');
  }
}
