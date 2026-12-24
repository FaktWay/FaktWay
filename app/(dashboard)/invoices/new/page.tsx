import { FirmaKarty } from '@/components/dashboard/firma-karty';
import { InvoiceTypeSelector } from '@/components/invoices/invoice-type-selector';
import { getPageContext } from '@/lib/supabase/page-context';

export default async function NewInvoicePage() {
  const { tenantId } = await getPageContext();
  return <FirmaKarty id={tenantId}><InvoiceTypeSelector /></FirmaKarty>;
}
