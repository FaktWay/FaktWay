/**
 * Treść z oryginału KSeF przy fakturze ze skrzynki i lista poprawianych faktur przy korekcie z importu (Z-090).
 *
 * Skrzynka zapisuje same metadane. Tu ten sam parser co w imporcie (`parseFa3Xml`, `fa3ImportContent`) czyta
 * zapisany plik i dopisuje do `fa3_data`:
 * - `parsed`: rodzaj z pliku, stawki pozycji, kraj obu stron i `correctedInvoices`. Nie cały `ParsedInvoice`:
 *   listy czytają `fa3_data` w całości, a kwoty i warunki płatności mają już swoje miejsca;
 * - `annotations`, `annotationProblems`, `saleDates`, `ksefMarkers` w kształcie importu (`contentFa3Fields`),
 *   z jedną różnicą: dzień dostawy jest w `saleDates.day`, bo kolumna `sale_date` zostaje bez zmian.
 *
 * Kwoty, koszt, kategoria, daty w kolumnach, `invoice_type`, `parent_invoice_id` i status się nie zmieniają.
 *
 * `_ksefContent` mówi, czy plik był już czytany: `ok`, `unreadable` (nie da się odczytać) albo `no-file` (nie ma go
 * w magazynie mimo kilku prób). W dwóch ostatnich przypadkach faktura nie ma `parsed`: „nie wiemy”, a nie „nie ma”.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { fa3ImportContent, type ImportSaleDates } from '@/lib/import/fa3-content';
import { parseFa3Xml, type ParsedInvoice } from '@/lib/import/fa3-parser';
import { contentFa3Fields } from '@/lib/import/imported-invoice-row';
import { decodeKsefXml } from '@/lib/import/ksef-xml-archive';
import { fa3Record } from '@/lib/ksef/inbox-pending';
import { downloadFromR2 } from '@/lib/storage/r2';
import { isTenantStoragePath } from '@/lib/storage/tenant-path';
import type { KsefEnvironment } from '@/types/ksef';

export const CONTENT_FIELD = '_ksefContent';
const ATTEMPTS_FIELD = '_ksefContentAttempts';
type ContentState = 'ok' | 'unreadable' | 'no-file';

/** Faktur każdego rodzaju na przebieg: pobrania z magazynu idą po kolei. */
export const CONTENT_BACKFILL_LIMIT = 100;
/** Tyle razy magazyn musi odpowiedzieć, że pliku nie ma, zanim program przestanie go szukać. */
export const CONTENT_BACKFILL_MAX_ATTEMPTS = 6;
/** Tyle innych błędów magazynu z rzędu to jego awaria: przebieg się kończy i żadna faktura nie traci próby. */
const STORAGE_FAILURES_IN_ROW = 3;

/**
 * Dni dostawy do zapisu przy fakturze ze skrzynki. Okres jest tu niejasny tak samo jak kilka dni: nie ma jednego
 * dnia, od którego zależy miesiąc. Zaliczka i korekta nie mają `day` (P_6 znaczy tam co innego, `fa3ImportContent`).
 */
function inboxSaleDates(saleDate: string | null, dates: ImportSaleDates | undefined): (ImportSaleDates & { day?: string }) | undefined {
  if (dates?.unclear || dates?.period) return { ...dates, unclear: true };
  return saleDate ? { ...dates, day: saleDate } : dates;
}

function inboxContent(inv: ParsedInvoice): Record<string, unknown> {
  const content = fa3ImportContent(inv);
  return {
    ...contentFa3Fields({ ...content, saleDates: inboxSaleDates(content.saleDate, content.saleDates) }),
    parsed: {
      ...(inv.invoiceTypeCode ? { invoiceTypeCode: inv.invoiceTypeCode } : {}),
      lines: inv.lines.map(({ position, vatRate }) => ({ position, vatRate })),
      seller: { countryCode: inv.seller.countryCode },
      buyer: { countryCode: inv.buyer.countryCode },
      ...(inv.correctedInvoices ? { correctedInvoices: inv.correctedInvoices } : {}),
    },
  };
}

/** Import zapisał już treść, a z niej powstaje JPK: dochodzi sama lista poprawianych faktur. */
function importedCorrection(inv: ParsedInvoice, fa3: Record<string, unknown>): Record<string, unknown> {
  return inv.correctedInvoices ? { parsed: { ...fa3Record(fa3.parsed), correctedInvoices: inv.correctedInvoices } } : {};
}

function readOriginal(bytes: Buffer): ParsedInvoice | null {
  try {
    return parseFa3Xml(decodeKsefXml(bytes), { allowForeignCurrency: true, requireWellFormed: true });
  } catch {
    return null;
  }
}

type InvoiceKey = { tenantId: string; invoiceId: string };

/**
 * Jeden zapis `fa3_data` na podstawie świeżego odczytu. Znaczniki kosztu leżą w tym samym polu, a piszą je inne
 * zadania, więc zapis przechodzi tylko, gdy od odczytu nikt faktury nie zmienił (`updated_at` ustawia wyzwalacz
 * bazy). `false`: ktoś był szybszy albo treść już jest; fakturę dobierze następny przebieg.
 */
async function patchFa3(
  client: SupabaseClient,
  { tenantId, invoiceId }: InvoiceKey,
  patch: (row: { origin: string; fa3: Record<string, unknown> }) => Record<string, unknown>,
): Promise<boolean> {
  const { data: row, error } = await client
    .from('invoices').select('id, origin, fa3_data, updated_at').eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
  if (error || !row) throw new Error(`Treść z KSeF: nie można odczytać faktury: ${error?.message ?? 'brak wiersza'}`);
  const fa3 = fa3Record(row.fa3_data);
  if (fa3[CONTENT_FIELD]) return false;
  const { data: saved, error: saveError } = await client
    .from('invoices')
    .update({ fa3_data: { ...fa3, ...patch({ origin: row.origin as string, fa3 }) } })
    .eq('id', invoiceId).eq('tenant_id', tenantId).eq('updated_at', row.updated_at)
    .select('id').maybeSingle();
  if (saveError) throw new Error(`Treść z KSeF: nie można zapisać faktury: ${saveError.message}`);
  return Boolean(saved);
}

function reportMissing(state: ContentState, invoiceIds: string[]) {
  if (invoiceIds.length === 0) return;
  Sentry.captureMessage(
    state === 'no-file' ? 'Treść z KSeF: brak pliku faktury w magazynie' : 'Treść z KSeF: pliku faktury nie da się odczytać',
    { level: 'warning', tags: { area: 'ksef.inbox-content' }, extra: { invoiceIds } },
  );
}

async function saveContent(client: SupabaseClient, key: InvoiceKey, bytes: Buffer): Promise<'saved' | 'unreadable' | 'skipped'> {
  const inv = readOriginal(bytes);
  const state: ContentState = inv ? 'ok' : 'unreadable';
  const saved = await patchFa3(client, key, ({ origin, fa3 }) => ({
    ...(inv ? (origin === 'ksef_inbox' ? inboxContent(inv) : importedCorrection(inv, fa3)) : {}),
    [CONTENT_FIELD]: state,
  }));
  return !saved ? 'skipped' : inv ? 'saved' : 'unreadable';
}

/** Treść z bajtów świeżo zapisanego oryginału. Ponowienie niczego nie zmienia: treść zapisuje się raz. */
export async function saveContentFromOriginal(client: SupabaseClient, { bytes, ...key }: InvoiceKey & { bytes: Buffer }): Promise<void> {
  if ((await saveContent(client, key, bytes)) === 'unreadable') reportMissing('unreadable', [key.invoiceId]);
}

/** Magazyn odpowiedział, że pliku nie ma. Limit czasu, brak połączenia i odmowa dostępu to jego awaria, a nie brak pliku. */
const isMissingFile = (e: unknown): boolean => {
  const { name, $metadata } = (e ?? {}) as { name?: string; $metadata?: { httpStatusCode?: number } };
  return name === 'NoSuchKey' || name === 'NotFound' || $metadata?.httpStatusCode === 404;
};

type Candidate = { id: string; tenant_id: string; xml_storage_path: string };

async function candidates(client: SupabaseClient, environment: KsefEnvironment): Promise<Candidate[]> {
  const withFile = () => client
    .from('invoices').select('id, tenant_id, xml_storage_path')
    .eq('ksef_status', 'accepted').eq('ksef_environment', environment)
    .not('xml_storage_path', 'is', null).is(`fa3_data->>${CONTENT_FIELD}`, null);
  const batches = await Promise.all([
    withFile().eq('origin', 'ksef_inbox').eq('direction', 'incoming').is('fa3_data->parsed', null)
      .order('created_at', { ascending: true }).limit(CONTENT_BACKFILL_LIMIT),
    withFile().eq('origin', 'ksef_import').eq('invoice_type', 'KOR').is('fa3_data->parsed->correctedInvoices', null)
      .order('created_at', { ascending: true }).limit(CONTENT_BACKFILL_LIMIT),
  ]);
  return batches.flatMap(({ data, error }) => {
    if (error) throw new Error(`Treść z KSeF: nie można odczytać faktur do uzupełnienia: ${error.message}`);
    return (data ?? []) as Candidate[];
  });
}

/**
 * Wcześniejsze faktury ze skrzynki i korekty z importu: treść z plików w magazynie, bez żądań do KSeF.
 * Ponowienie po każdym kroku zaczyna od zapytania o faktury bez treści, więc nie powtarza zapisanych.
 * Faktura, której nie da się odczytać, pobrać albo zapisać, nie zatrzymuje pozostałych.
 */
export async function backfillContent(client: SupabaseClient, environment: KsefEnvironment): Promise<{ scanned: number; saved: number; unreadable: number; noFile: number }> {
  const rows = await candidates(client, environment);
  const unreadable: string[] = [];
  const noFile: string[] = [];
  const errors: unknown[] = [];
  let saved = 0;
  let storageFailuresInRow = 0;
  for (const row of rows) {
    const key = { tenantId: row.tenant_id, invoiceId: row.id };
    let bytes: Buffer | null = null;
    try {
      // Ścieżka spoza folderu firmy nigdy nie da jej pliku, więc liczy się jak brak pliku.
      if (isTenantStoragePath(row.xml_storage_path, row.tenant_id)) bytes = await downloadFromR2(row.xml_storage_path, row.tenant_id);
    } catch (e) {
      if (!isMissingFile(e)) {
        errors.push(e);
        storageFailuresInRow += 1;
        if (storageFailuresInRow >= STORAGE_FAILURES_IN_ROW) break;
        continue;
      }
    }
    storageFailuresInRow = 0;
    try {
      if (bytes) {
        const result = await saveContent(client, key, bytes);
        if (result === 'saved') saved += 1;
        if (result === 'unreadable') unreadable.push(row.id);
      } else {
        let attempts = 0;
        const counted = await patchFa3(client, key, ({ fa3 }) => {
          attempts = (Number(fa3[ATTEMPTS_FIELD]) || 0) + 1;
          return { [ATTEMPTS_FIELD]: attempts, ...(attempts >= CONTENT_BACKFILL_MAX_ATTEMPTS ? { [CONTENT_FIELD]: 'no-file' satisfies ContentState } : {}) };
        });
        if (counted && attempts >= CONTENT_BACKFILL_MAX_ATTEMPTS) noFile.push(row.id);
      }
    } catch (e) {
      errors.push(e);
    }
  }
  reportMissing('unreadable', unreadable);
  reportMissing('no-file', noFile);
  if (errors.length > 0) {
    Sentry.captureException(errors[0], { tags: { area: 'ksef.inbox-content' }, extra: { failed: errors.length } });
  }
  return { scanned: rows.length, saved, unreadable: unreadable.length, noFile: noFile.length };
}
