import { requireImportJobTenant } from './tenant-boundary';
/**
 * Inngest: import z wgranego pliku (JPK_FA, CSV).
 */

import { NonRetriableError } from '../errors';
import type { JobContext } from '@/lib/jobs/registry';

import type { ParsedInvoice } from '@/lib/import/fa3-parser';
import { parseCsv, type CsvSource } from '@/lib/import/csv-parsers';
import { downloadImportFile } from '@/lib/import/file-storage';
import { parseJpkFaXml } from '@/lib/import/jpk-fa-parser';
import { processImportedInvoices } from '@/lib/import/import-engine';
import { createAdminClient } from '@/lib/supabase/server';
import { BLAD_ENCJI_DTD } from '@/lib/xml/odwolania-znakow';

import { importFileUploaded } from '../events';

/**
 * Obsługa po wyczerpaniu prób (Etap 7): wspólna dla Inngest `onFailure`
 * i pg-boss `onExhausted` — oznacza job importu pliku jako nieudany,
 * żeby pasek postępu w UI nie wisiał w nieskończoność.
 */
export async function onBulkImportExhausted(
  failureErr: Error,
  data: { importJobId: string; tenantId: string },
): Promise<void> {
  const { importJobId, tenantId } = data;
  await requireImportJobTenant(importJobId, tenantId);
  const supabase = createAdminClient();
  // Ponowienie nie pomoże przy pliku z encjami w DTD: klient dostaje powód i co zrobić (Z-013).
  // Innych treści błędów nie pokazujemy, bo są techniczne.
  const failureMsg = failureErr.message.includes(BLAD_ENCJI_DTD)
    ? `Import się nie udał: ${BLAD_ENCJI_DTD}.`
    : 'Nie udało się zakończyć importu. Spróbuj ponownie.';
  const { error } = await supabase
    .from('import_jobs')
    .update({
      status: 'failed',
      completed_at: new Date().toISOString(),
      progress_percent: 100,
      progress_message: failureMsg,
    })
    .eq('id', importJobId)
    .eq('tenant_id', tenantId);
  if (error) throw new Error(error.message);
}

/**
 * Runner joba (worker pg-boss).
 * Rejestracja pg-boss: lib/jobs/handlers/package-c.ts
 */
export async function runBulkImportFile(data: Parameters<typeof importFileUploaded.create>[0], { step }: JobContext) {
    const { importJobId, tenantId, filePath, source } = data;
    await requireImportJobTenant(importJobId, tenantId, source, filePath);

    const supabase = createAdminClient();

    await step.run('mark-parsing', async () => {
      const { error } = await supabase
        .from('import_jobs')
        .update({
          status: 'parsing',
          started_at: new Date().toISOString(),
          progress_message: 'Wczytujemy plik...',
          progress_percent: 10,
        })
        .eq('id', importJobId)
        .eq('tenant_id', tenantId);
      if (error) throw new Error(error.message);
    });

    const fileContent = await step.run('download-file', async () => {
      const buffer = await downloadImportFile(filePath, tenantId);
      return buffer.toString('utf-8');
    });

    const parseResult = await step.run('parse-file', async (): Promise<{
      invoices: ParsedInvoice[];
      warnings: string[];
    }> => {
      try {
        let invoices: ParsedInvoice[] = [];
        let warnings: string[] = [];

        if (source === 'jpk_fa') {
          const result = parseJpkFaXml(fileContent);
          invoices = result.invoices;
          warnings = result.warnings;
        } else {
          const csvSource = source.replace('_csv', '') as CsvSource;
          const result = parseCsv(fileContent, csvSource);
          invoices = result.invoices;
          warnings = result.warnings;
        }

        return { invoices, warnings };
      } catch (e) {
        throw new NonRetriableError(
          `Parse error: ${e instanceof Error ? e.message : 'unknown'}`,
        );
      }
    });

    await step.run('update-found-count', async () => {
      const { error } = await supabase
        .from('import_jobs')
        .update({
          invoices_found: parseResult.invoices.length,
          progress_message: `Znaleziono ${parseResult.invoices.length} faktur`,
          progress_percent: 50,
          status: 'extracting',
          warnings: parseResult.warnings,
        })
        .eq('id', importJobId)
        .eq('tenant_id', tenantId);
      if (error) throw new Error(error.message);
    });

    const processResult = await step.run('process-invoices', async () => {
      const { error: statusErr } = await supabase
        .from('import_jobs')
        .update({
          status: 'deduplicating',
          progress_percent: 75,
          progress_message: 'Analizujemy kontrahentów i produkty...',
        })
        .eq('id', importJobId)
        .eq('tenant_id', tenantId);
      if (statusErr) throw new Error(statusErr.message);

      return processImportedInvoices({
        tenantId,
        importJobId,
        invoices: parseResult.invoices,
        source,
      });
    });

    await step.run('mark-completed', async () => {
      const { error } = await supabase
        .from('import_jobs')
        .update({
          status: 'completed',
          completed_at: new Date().toISOString(),
          progress_percent: 100,
          progress_message: 'Import zakończony',
          invoices_imported: processResult.invoicesImported,
          contractors_created: processResult.contractorsCreated,
          contractors_updated: processResult.contractorsUpdated,
          products_created: processResult.productsCreated,
          warnings: [...parseResult.warnings, ...processResult.warnings],
        })
        .eq('id', importJobId)
        .eq('tenant_id', tenantId);
      if (error) throw new Error(error.message);
    });

    return {
      success: true as const,
      imported: processResult.invoicesImported,
    };
}

