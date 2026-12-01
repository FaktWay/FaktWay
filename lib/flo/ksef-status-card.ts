/**
 * Zapis karty `ksef.status` (X-01) dla faktury przyjętej przez KSeF.
 *
 * Piszą ją dwa zadania, które `submit-invoice` uruchamia tuż po sobie:
 * `notify-user` stawia kartę, `download-upo` odświeża ją po pobraniu UPO.
 * Kolejność nie jest ustalona, więc po zapisie karty „czekam” czytamy UPO
 * jeszcze raz: jeśli w międzyczasie przyszło, karta jest pisana od nowa.
 * Pobrane UPO nie wraca do niepobranego, więc jedno powtórzenie wystarcza.
 */

import { floDb } from '@/lib/flo/db-types';
import {
  buildKsefStatusProposal,
  evaluateSubmission,
  ksefStatusTopicKey,
} from '@/lib/flo/functions/ksef-status';
import { createProposal } from '@/lib/flo/proposals';
import { createAdminClient } from '@/lib/supabase/admin';
import type { Database } from '@/types/database';

type UpoStatus = Database['public']['Enums']['upo_status_enum'];

/**
 * Stany `upo_receipts`, w których UPO jest pobrane: plik w magazynie
 * (`downloaded`) albo już w archiwum (`archived`). Wiersz `pending` powstaje
 * przed pierwszą próbą pobrania (`download-upo.ts`, krok `upsert-upo-record`),
 * a `failed` zostaje po nieudanej, więc sam wiersz niczego nie dowodzi. Ten sam
 * zbiór liczy przegląd dokumentów (`UPO_PRESENT` w `lib/flo/functions/audit-sweep.ts`).
 */
const UPO_DOWNLOADED: ReadonlySet<unknown> = new Set<UpoStatus>(['downloaded', 'archived']);

interface CardIds {
  tenantId: string;
  invoiceId: string;
  ksefNumber: string;
}

async function readHasUpo({ tenantId, invoiceId }: CardIds): Promise<boolean> {
  const { data: receipts, error } = await createAdminClient()
    .from('upo_receipts')
    .select('status')
    .eq('invoice_id', invoiceId)
    .eq('tenant_id', tenantId);
  if (error) throw new Error(`Nie można odczytać poświadczenia odbioru do karty Flo: ${error.message}`);
  // Pusta lista to „poświadczenia nie ma”, a brak listy to awaria odczytu.
  if (!Array.isArray(receipts)) throw new Error('Odczyt poświadczenia odbioru do karty Flo bez listy wierszy');
  return receipts.some((receipt: { status: unknown }) => UPO_DOWNLOADED.has(receipt.status));
}

/**
 * Błąd odczytu rzuca: karta nie powstaje i nie nadpisuje otwartej, bo
 * zgadywany stan UPO byłby nieprawdą. Wołający decyduje, co z błędem.
 */
export async function writeKsefStatusCard(ids: CardIds): Promise<void> {
  const { tenantId, invoiceId, ksefNumber } = ids;
  const { data: invoice, error: invoiceError } = await createAdminClient()
    .from('invoices')
    .select('internal_number, ksef_status, updated_at')
    .eq('id', invoiceId)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (invoiceError) throw new Error(`Nie można odczytać faktury do karty Flo: ${invoiceError.message}`);
  // Wołający przed chwilą znalazł fakturę, więc brak wiersza to odpowiedź
  // spoza umowy (np. pusta odpowiedź bramki), nie stan danych.
  if (!invoice) throw new Error('Odczyt faktury do karty Flo bez wiersza i bez błędu');

  const write = async (hasUpo: boolean) => {
    const snapshot = {
      invoiceId,
      invoiceNumber: invoice.internal_number ?? ksefNumber ?? 'bez numeru',
      state: 'accepted' as const,
      hasUpo,
      since: invoice.updated_at ?? new Date().toISOString(),
      attempts: 1,
    };
    const proposal = buildKsefStatusProposal({
      tenantId,
      snapshot,
      verdict: evaluateSubmission(snapshot, new Date()),
    });
    if (proposal) await createProposal(proposal);
  };

  const hasUpo = await readHasUpo(ids);
  await write(hasUpo);
  if (!hasUpo && (await readHasUpo(ids))) await write(true);
}

/**
 * Po pobraniu UPO: aktualizuje otwartą kartę tej faktury. Nie stawia nowej:
 * `upo-retry-stale` dociąga UPO także do dawno przyjętych faktur, a karta
 * ukryta przez klienta ma zostać ukryta.
 */
export async function refreshKsefStatusCard(ids: CardIds): Promise<void> {
  const { data: open, error } = await floDb()
    .from('flo_proposals')
    .select('id')
    .eq('tenant_id', ids.tenantId)
    .eq('topic_key', ksefStatusTopicKey(ids.invoiceId))
    .eq('status', 'open')
    .maybeSingle();
  if (error) throw new Error(`Nie można odczytać karty Flo do odświeżenia: ${error.message}`);
  if (open) await writeKsefStatusCard(ids);
}
