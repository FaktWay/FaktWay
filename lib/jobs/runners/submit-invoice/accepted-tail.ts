/**
 * Ogon po akceptacji faktury (G1-POAKCEPT): zdarzenie UPO, zdarzenie sukcesu
 * (mail, webhook, dzwonek, kolejka offline) i audyt sukcesu.
 *
 * Skąd: worker zabity po kroku `save-ksef-number` kończył ponowienie na
 * strażniku idempotencji (faktura już `accepted`), więc ogon przepadał.
 * Wydzielony z `../submit-invoice.ts`; wspólny dla świeżej akceptacji
 * i dokończenia po restarcie.
 *
 * Znacznik ukończenia to wpis audytu `invoice.submit_succeeded`, zapisywany
 * OSTATNI. Śmierć między zdarzeniem a audytem daje powtórkę zdarzeń
 * (co najmniej raz, nigdy zero): mail ma `idempotencyKey` per faktura
 * (`invoice-accepted/<id>`), UPO i dzwonek znoszą powtórkę.
 */
import * as Sentry from '@sentry/nextjs';
import { logAuditSystem } from '@/lib/audit/log-system';
import { createAdminClient } from '@/lib/supabase/server';
import { findSubmissionPayloads } from '@/lib/ksef/submission-log';
import { recordXmlDocument } from '@/lib/storage/xml-documents';
import type { JobContext } from '@/lib/jobs/registry';
import type { KsefEnvironment } from '@/types/ksef';
import type { SubmitOutcome } from './shared';

type Step = JobContext['step'];

export interface AcceptedTailArgs {
  step: Step;
  tenantId: string;
  invoiceId: string;
  nip: string;
  env: KsefEnvironment;
  ksefNumber: string;
  via: SubmitOutcome['via'] | 'restart-recovery';
  sessionReferenceNumber?: string;
  fromOfflineQueue?: boolean;
  offlineQueueId?: string;
}

/** Zdarzenie UPO, zdarzenie sukcesu, na końcu audyt (znacznik ukończenia). */
export async function sendAcceptedTail(a: AcceptedTailArgs): Promise<void> {
  const { step, tenantId, invoiceId, nip, env, ksefNumber } = a;

  await step.sendEvent('trigger-upo-download', {
    name: 'invoice/upo.requested',
    // Limit „3 naraz per NIP” w pg-boss działa tylko z grupą (AUD-92).
    groupId: nip,
    data: {
      invoiceId,
      tenantId,
      // `nip` powędruje do `downloadUpoJob` jako klucz concurrency
      // (`{ key: 'data.nip', limit: 3 }`) — limit per-tenant zapobiega
      // zalaniu KSeF /upo żądaniami z jednego podmiotu.
      nip,
      ksefNumber,
      environment: env,
      // KSeF 2.0 trzyma UPO w zasobach sesji (AUD-17). Po restarcie brak: job UPO bierze z historii.
      sessionReferenceNumber: a.sessionReferenceNumber,
    },
  });

  await step.sendEvent('emit-success', {
    name: 'invoice/submit.succeeded',
    data: {
      invoiceId,
      tenantId,
      ksefNumber,
      environment: env,
      fromOfflineQueue: a.fromOfflineQueue,
      offlineQueueId: a.offlineQueueId,
    },
  });

  await step.run('audit-success', async () => {
    await logAuditSystem({
      action: 'invoice.submit_succeeded',
      tenantId,
      entityType: 'invoice',
      entityId: invoiceId,
      metadata: { ksefNumber, via: a.via },
    });
  });
}

/** Czy ogon po akceptacji tej faktury już się skończył (jest wpis audytu sukcesu). Błąd odczytu rzuca. */
async function tailAlreadyDone(tenantId: string, invoiceId: string): Promise<boolean> {
  const { data, error } = await (await createAdminClient())
    .from('audit_logs')
    .select('id')
    .eq('tenant_id', tenantId)
    .eq('entity_type', 'invoice')
    .eq('entity_id', invoiceId)
    .eq('action', 'invoice.submit_succeeded')
    .limit(1)
    .maybeSingle();
  if (error) throw new Error('Nie można sprawdzić, czy akceptacja faktury została dokończona');
  return Boolean(data);
}

/** Wiersz `xml_documents` z dowodu w historii wysyłek; fail-soft jak w `save-accepted.ts`. */
async function recoverXmlDocument(a: AcceptedTailArgs, logger: JobContext['logger']): Promise<void> {
  const { tenantId, invoiceId } = a;
  try {
    const { data, error } = await (await createAdminClient())
      .from('invoices')
      .select('xml_storage_path')
      .eq('id', invoiceId)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (error) throw new Error('Nie można odczytać ścieżki pliku XML faktury');
    const path = (data as { xml_storage_path?: string | null } | null)?.xml_storage_path;
    const payloads = path ? await findSubmissionPayloads(tenantId, invoiceId) : [];
    const proof = payloads.find((p) => p.xmlStoragePath === path);
    if (path && proof) {
      await recordXmlDocument({ tenantId, invoiceId, storagePath: path, sha256Hash: proof.hash, verifyStoredBytes: true });
      return;
    }
    // Skrót z obecnego pliku nie dowodzi, że to ten plik poszedł do KSeF (C-12).
    Sentry.captureMessage('KSeF: faktura przyjęta, po restarcie workera bez dowodu pliku, bez wiersza xml_documents', {
      level: 'warning',
      tags: { area: 'ksef.xml-documents', kind: 'no-payload-hash' },
      extra: { tenantId, invoiceId, via: 'restart-recovery' },
    });
  } catch (e) {
    logger.error('Nie zapisano xml_documents dla przyjętej faktury po restarcie', {
      invoiceId,
      error: e instanceof Error ? e.message : String(e),
    });
    Sentry.captureException(e, { tags: { area: 'ksef.xml-documents' }, extra: { invoiceId } });
  }
}

/**
 * Strażnik idempotencji zobaczył fakturę już przyjętą. Jeśli poprzedni przebieg
 * nie doszedł do audytu sukcesu, dokończ: wiersz `xml_documents` (zapis jest
 * no-opem, gdy wiersz już jest) i ogon. Błąd odczytu znacznika rzuca zwykły
 * Error, czyli ponowienie, bo cicha pomyłka tu gubi zdarzenie sukcesu.
 */
export async function finishAcceptedAfterRestart(a: AcceptedTailArgs, logger: JobContext['logger']): Promise<void> {
  if (await tailAlreadyDone(a.tenantId, a.invoiceId)) return;
  logger.warn('Faktura przyjęta, a ogon po akceptacji niedokończony (restart workera?) — dokańczam', {
    invoiceId: a.invoiceId,
  });
  await recoverXmlDocument(a, logger);
  await sendAcceptedTail(a);
}
