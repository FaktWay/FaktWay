import { ExpensesVatCell } from '@/components/expenses/finora/expense-stat-cells';
import { StatSlot } from '@/components/expenses/finora/stat-slot';
import { miesiacKafli, monthLabel, parseExpenseMonth } from '@/lib/expenses/month';
import { getPageContext } from '@/lib/supabase/page-context';

export const dynamic = 'force-dynamic';

/** Kafel nad listą Wydatków otwartą za wybrany miesiąc (Z-166): liczy ten sam miesiąc co lista. */
export default async function KafelVat({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const wybrany = miesiacKafli(await searchParams);
  if (wybrany === null) return null;
  const { supabase, tenantId } = await getPageContext();
  const month = parseExpenseMonth(wybrany);
  const label = `VAT do odliczenia za ${monthLabel(month)}`;
  return (
    <StatSlot label={label}>
      <ExpensesVatCell supabase={supabase} tenantId={tenantId} month={month} label={label} />
    </StatSlot>
  );
}
