import { requireAdmin } from '@/lib/auth/admin-guard';
import { createAdminClient } from '@/lib/supabase/admin';

export interface InvoiceUpo {
  status: string;
  downloadAttempts: number;
  lastAttemptAt: string | null;
  lastError: string | null;
}

/** Wpis UPO faktury na karcie operatora (Z-011). `null`: wpisu nie ma. */
export async function getInvoiceUpo(invoiceId: string): Promise<InvoiceUpo | null> {
  await requireAdmin();
  const { data, error } = await createAdminClient()
    .from('upo_receipts')
    .select('status, download_attempts, last_attempt_at, last_error')
    .eq('invoice_id', invoiceId)
    .maybeSingle();
  if (error) throw new Error(`upo_receipts: ${error.message}`);
  if (!data) return null;
  return { status: data.status, downloadAttempts: data.download_attempts, lastAttemptAt: data.last_attempt_at, lastError: data.last_error };
}
