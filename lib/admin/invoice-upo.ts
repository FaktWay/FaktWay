import { requireAdmin } from '@/lib/auth/admin-guard';
import { createAdminClient } from '@/lib/supabase/admin';

export interface InvoiceUpo {
  status: string;
  downloadAttempts: number;
  lastAttemptAt: string | null;
  lastError: string | null;
}

/**
 * UPO faktury na karcie operatora (Z-011). `expected: false`: tej faktury automat nie pobiera, bo
 * nie jest przyjętą sprzedażą albo UPO nie istnieje (historia z KSeF bez naszej wysyłki, faktura spoza
 * KSeF). Odpowiada na to baza, ten sam predykat `ksef_upo_expected` co w automacie i strażniku.
 */
export async function getInvoiceUpo(invoiceId: string): Promise<{ expected: boolean; receipt: InvoiceUpo | null }> {
  await requireAdmin();
  const supabase = createAdminClient();
  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    .select('id')
    .eq('id', invoiceId)
    .eq('direction', 'outgoing')
    .eq('ksef_status', 'accepted')
    .filter('ksef_upo_expected', 'eq', 'true')
    .maybeSingle();
  if (invoiceError) throw new Error(`invoices: ${invoiceError.message}`);
  if (!invoice) return { expected: false, receipt: null };

  const { data, error } = await supabase
    .from('upo_receipts')
    .select('status, download_attempts, last_attempt_at, last_error')
    .eq('invoice_id', invoiceId)
    .maybeSingle();
  if (error) throw new Error(`upo_receipts: ${error.message}`);
  return {
    expected: true,
    receipt: data
      ? { status: data.status, downloadAttempts: data.download_attempts, lastAttemptAt: data.last_attempt_at, lastError: data.last_error }
      : null,
  };
}
