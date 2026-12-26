/**
 * Odliczenie kosztu ze skrzynki KSeF po odczytaniu pliku (Z-156). Koszt powstaje też wtedy, gdy pliku chwilowo nie da się pobrać
 * (429 z KSeF, magazyn), a wtedy nocleg i gastronomię widać tylko z nazwy sprzedawcy. Ponowienie ma już pozycje, więc wynajem
 * sali w hotelu wraca do odliczenia, a nocleg od firmy bez „hotelu” w nazwie z niego wychodzi.
 *
 * Raz i tylko przy koszcie, którego nikt jeszcze nie dotknął: nieopisany (`is_reviewed = false`), bez decyzji o odliczeniu, bez
 * akceptacji księgowej, z kwotą wpisaną przez program, z fakturą w złotych i z bieżącego miesiąca. Za miniony miesiąc plik JPK_V7M
 * mógł już pójść, więc tam kwotę zmienia tylko człowiek. Każdy inny koszt zostaje, a kwotę ustala człowiek w formularzu
 * (`proponowaneOdliczenie`, `czyZeroDoSprawdzenia`). `payment_terms IS NULL` znaczy, że pliku jeszcze nikt nie odczytał.
 */
import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { logAuditSystem } from '@/lib/audit/log-system';
import { odliczenieNowegoKosztu } from '@/lib/categorization/bez-odliczenia-vat';
import { zdanieMinionyMiesiac } from '@/lib/expenses/odliczenie-vat';
import { AKCJA_ODLICZENIA } from '@/lib/expenses/odliczenie-vat-dane';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';

interface Wejscie { tenantId: string; invoiceId: string; pozycje: string[] }

/** Poprawka jest dodatkiem: błąd zostawia kwotę z nazwy i zdanie w formularzu, a termin i rachunek zapisują się dalej. */
export async function poprawOdliczeniePoPliku(supabase: SupabaseClient, wejscie: Wejscie): Promise<{ poprawiono: boolean }> {
  try {
    return await popraw(supabase, wejscie);
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'expenses.vat_deduction' }, extra: { tenantId: wejscie.tenantId, invoiceId: wejscie.invoiceId } });
    return { poprawiono: false };
  }
}

async function popraw(supabase: SupabaseClient, { tenantId, invoiceId, pozycje }: Wejscie): Promise<{ poprawiono: boolean }> {
  const bezZmian = { poprawiono: false };
  if (pozycje.length === 0) return bezZmian;
  const { data: koszt, error } = await supabase
    .from('expenses').select('id, issue_date, seller_name, vat_amount, vat_deductible_amount, updated_at')
    .eq('tenant_id', tenantId).eq('ksef_invoice_id', invoiceId).eq('is_reviewed', false).is('payment_terms', null).maybeSingle();
  // Najwyżej jeden wiersz: jedna faktura ma jeden koszt z KSeF (indeks z 00121), a jej kopia nie ma `ksef_invoice_id`.
  if (error) throw new Error(`Nie można sprawdzić odliczenia VAT kosztu: ${error.message}`);
  if (!koszt || zdanieMinionyMiesiac(String(koszt.issue_date), todayInWarsaw()) !== null) return bezZmian;

  const vat = Number(koszt.vat_amount ?? 0);
  const zNazwy = odliczenieNowegoKosztu(vat, { sprzedawca: koszt.seller_name });
  const zPliku = odliczenieNowegoKosztu(vat, { sprzedawca: koszt.seller_name, pozycje });
  if (zPliku === zNazwy || Number(koszt.vat_deductible_amount ?? 0) !== zNazwy) return bezZmian;

  const [faktura, decyzje, akceptacje] = await Promise.all([
    supabase.from('invoices').select('currency').eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle(),
    supabase.from('audit_logs').select('id').eq('tenant_id', tenantId).eq('entity_type', 'expense').eq('entity_id', koszt.id).eq('action', AKCJA_ODLICZENIA).limit(1),
    supabase.from('expense_acceptances').select('expense_id').eq('tenant_id', tenantId).eq('expense_id', koszt.id).limit(1),
  ]);
  const blad = faktura.error ?? decyzje.error ?? akceptacje.error;
  if (blad) throw new Error(`Nie można sprawdzić, czy wolno poprawić odliczenie VAT kosztu: ${blad.message}`);
  if (faktura.data?.currency?.trim().toUpperCase() !== 'PLN' || (decyzje.data ?? []).length > 0 || (akceptacje.data ?? []).length > 0) return bezZmian;
  if (isSubjectiveVatExemption(await readTenantVatExemption(supabase, tenantId))) return bezZmian;

  // `updated_at` i `is_reviewed`: zapis człowieka między odczytem a tym zapisem wygrywa. Wpis dopiero po udanej zmianie;
  // jego błąd idzie do Sentry i nie wywraca kroku, bo ponowienie nie znalazłoby już nic do zmiany.
  const { data, error: zapis } = await supabase
    .from('expenses').update({ vat_deductible_amount: zPliku })
    .eq('id', koszt.id).eq('tenant_id', tenantId).eq('is_reviewed', false).eq('updated_at', koszt.updated_at).select('id');
  if (zapis) throw new Error(`Nie można poprawić odliczenia VAT kosztu: ${zapis.message}`);
  if ((data ?? []).length === 0) return bezZmian;
  const bezWpisu = await logAuditSystem({
    action: 'expense.vat_deduction_corrected', tenantId, entityType: 'expense', entityId: koszt.id,
    metadata: { vatDeductibleAmount: zPliku, before: zNazwy, invoiceId },
  }, { throwOnError: true }).then(() => null, (e: unknown) => e);
  if (bezWpisu) Sentry.captureException(bezWpisu, { tags: { area: 'expenses.vat_deduction' }, extra: { tenantId, expenseId: koszt.id } });
  return { poprawiono: true };
}
