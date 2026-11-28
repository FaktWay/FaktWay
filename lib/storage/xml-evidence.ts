/**
 * Skrót SHA-256 pliku XML przyjętej faktury (plan zero D2, C-12, C-20).
 *
 * Czytelnicy dowodu treści (PDF z KODEM I, „Pobierz XML” w portalu księgowej)
 * biorą skrót z `xml_documents`. Wiersz zapisuje `saveAcceptedInvoice`
 * fail-soft, więc faktura przyjęta w KSeF może go nie mieć. Wtedy skrót czytamy
 * z próby, która dostała numer KSeF (`ksef_submissions`, plik próby D5: ta sama
 * ścieżka co `invoices.xml_storage_path`), ale oddajemy go dopiero po
 * `recordXmlDocument` z porównaniem bajtów pliku w magazynie. Skrót policzony
 * z obecnego pliku bez tego porównania nie dowodzi, że to plik z KSeF (C-12).
 *
 * Ponowienie od zera: wiersz jest nadpisywany tylko zapisem idempotentnym
 * (UNIQUE tenant_id + invoice_id z 00164, ten sam plik to no-op), więc
 * powtórny odczyt niczego nie psuje. Brak dowodu: PDF bez KODU I z komunikatem
 * B14, w portalu 404, alarm w Sentry (tag `ksef.xml-evidence`); operator:
 * `docs/runbooks/ksef-error-codes.md`, „Faktura przyjęta bez wiersza xml_documents”.
 */
import * as Sentry from '@sentry/nextjs';

import { isTenantStoragePath } from './tenant-path';
import { recordXmlDocument } from './xml-documents';

interface Chain {
  select: (columns: string) => Chain;
  eq: (column: string, value: string) => Chain;
  in: (column: string, values: string[]) => Chain;
  not: (column: string, op: string, value: null) => Chain;
  order: (column: string, options: { ascending: boolean }) => Chain;
  limit: (n: number) => Chain;
  maybeSingle: () => Promise<{ data: Record<string, unknown> | null; error: unknown }>;
}

export interface XmlEvidenceClient {
  from: (table: string) => unknown;
}

export interface XmlEvidenceInvoice {
  id: string;
  tenant_id: string;
  xml_storage_path: string | null;
  ksef_number: string | null;
}

const SHA256_HEX = /^[0-9a-f]{64}$/i;

function alarm(kind: string, invoice: XmlEvidenceInvoice): void {
  Sentry.captureMessage('KSeF: faktura przyjęta bez dowodu treści XML (xml_documents)', {
    level: 'warning',
    tags: { area: 'ksef.xml-evidence', kind },
    extra: { tenantId: invoice.tenant_id, invoiceId: invoice.id },
  });
}

/** Skrót (hex) pliku XML faktury albo `null`, gdy nie ma dowodu. */
export async function readXmlEvidenceHash(
  admin: XmlEvidenceClient,
  invoice: XmlEvidenceInvoice,
): Promise<string | null> {
  const path = invoice.xml_storage_path;
  if (!path || !isTenantStoragePath(path, invoice.tenant_id)) return null;
  const db = (table: string) => admin.from(table) as Chain;

  const { data, error } = await db('xml_documents')
    .select('sha256_hash')
    .eq('storage_path', path)
    .eq('tenant_id', invoice.tenant_id)
    .eq('invoice_id', invoice.id)
    .maybeSingle();
  if (error) return null;
  const stored = typeof data?.sha256_hash === 'string' ? data.sha256_hash : null;
  if (stored) return stored;

  // Brak wiersza: dowodem może być tylko próba, która dostała numer KSeF.
  if (!invoice.ksef_number) return null;
  const attempt = await db('ksef_submissions')
    .select('request_payload_hash')
    .eq('tenant_id', invoice.tenant_id)
    .eq('invoice_id', invoice.id)
    .eq('xml_storage_path', path)
    .in('status', ['accepted', 'sent'])
    .not('request_payload_hash', 'is', null)
    .order('attempted_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const hash = typeof attempt.data?.request_payload_hash === 'string'
    ? attempt.data.request_payload_hash.toLowerCase()
    : null;
  if (attempt.error || !hash || !SHA256_HEX.test(hash)) {
    alarm('no-attempt-hash', invoice);
    return null;
  }
  try {
    await recordXmlDocument({
      tenantId: invoice.tenant_id,
      invoiceId: invoice.id,
      storagePath: path,
      sha256Hash: hash,
      verifyStoredBytes: true,
    });
  } catch {
    alarm('bytes-not-verified', invoice);
    return null;
  }
  alarm('restored-from-attempt', invoice);
  return hash;
}
