import { PowrotDoMiesiaca } from '@/components/biuro/powrot-do-miesiaca';
import { ManualExpenseForm } from '@/components/expenses/manual-expense-form';
import { adresWydatkow, powrotZDokumentu, type ParametryPowrotu } from '@/lib/biuro/powrot';
import { monthRange } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';
import { getPageContext } from '@/lib/supabase/page-context';

export const dynamic = 'force-dynamic';

/**
 * Koszt wpisany ręcznie (plan kompletnej aplikacji, krok 3.8, część 1):
 * formularz dla aktywnej firmy. Zwolnienie z VAT (nieudany odczyt to granica błędu panelu)
 * tylko do podpowiedzi o odliczeniu; zapis liczy to samo po stronie serwera.
 *
 * `?miesiac=RRRR-MM`: biuro dodaje koszt z „Miesiąca klienta”. Formularz proponuje dzień z tego miesiąca,
 * a po zapisie i „Anuluj” wraca do niego. Koszt z pytaniem o sprzedawcę otwiera się najpierw, z tym samym powrotem.
 */
export default async function NewManualExpensePage({ searchParams }: { searchParams?: ParametryPowrotu }) {
  const { supabase, tenantId } = await getPageContext();
  const powrot = await powrotZDokumentu(tenantId, searchParams);
  const dzis = todayInWarsaw();
  // Zakończony miesiąc: jego ostatni dzień. Trwający: dzisiaj, bo przyszłej daty zapis nie przyjmuje.
  const ostatniDzien = powrot && monthRange(powrot.miesiac).to;
  const proponowana = ostatniDzien && ostatniDzien < dzis ? ostatniDzien : undefined;
  const vatExempt = isSubjectiveVatExemption(await readTenantVatExemption(supabase, tenantId));

  return (
    <div className="flex flex-col gap-6">
      {powrot ? <PowrotDoMiesiaca href={powrot.href} /> : null}
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Wpisz koszt ręcznie</h1>
        <p className="text-muted-foreground text-sm">Koszt bez zdjęcia: opłata bez faktury, składka, drobny zakup.</p>
      </div>
      <ManualExpenseForm
        tenantId={tenantId}
        today={dzis}
        vatExempt={vatExempt}
        powrot={powrot ?? undefined}
        lista={powrot ? adresWydatkow(powrot.miesiac, powrot.filtry) : undefined}
        proponowanaData={proponowana}
      />
    </div>
  );
}
