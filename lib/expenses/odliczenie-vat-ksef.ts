/**
 * Odliczenie kosztu ze skrzynki KSeF po odczytaniu pliku (Z-156). Koszt powstaje też wtedy, gdy pliku chwilowo nie da się pobrać
 * (429 z KSeF, magazyn), a wtedy nocleg i gastronomię widać tylko z nazwy sprzedawcy. Ponowienie ma już pozycje z pliku,
 * więc wynajem sali w hotelu wraca do odliczenia, a nocleg od firmy bez „hotelu” w nazwie z niego wychodzi.
 *
 * Raz: warunek `payment_terms IS NULL` znaczy, że pliku jeszcze nikt nie odczytał (warunki płatności zapisują się zaraz potem).
 * Poprawka dotyczy tylko kosztu, którego człowiek jeszcze nie zatwierdził, a kwota jest ta, którą wpisał program. To ta sama chwila
 * co powstanie kosztu ze skrzynki: do miesiąca wchodzi nowy, nieopisany koszt. Koszt już zatwierdzony zostaje bez zmian, a właściwą
 * kwotę proponuje jego formularz (`proponowaneOdliczenie`). Poprawka ma wpis w dzienniku zmian.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { logAuditSystem } from '@/lib/audit/log-system';
import { odliczenieNowegoKosztu } from '@/lib/categorization/bez-odliczenia-vat';
import { AKCJA_ODLICZENIA } from '@/lib/expenses/odliczenie-vat-dane';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';

export async function poprawOdliczeniePoPliku(
  supabase: SupabaseClient,
  { tenantId, invoiceId, pozycje }: { tenantId: string; invoiceId: string; pozycje: string[] },
): Promise<{ poprawiono: boolean }> {
  if (pozycje.length === 0) return { poprawiono: false };
  const { data: koszt, error } = await supabase
    .from('expenses')
    .select('id, seller_name, vat_amount, vat_deductible_amount, is_reviewed, categorization_confidence, updated_at')
    .eq('tenant_id', tenantId).eq('ksef_invoice_id', invoiceId).is('payment_terms', null)
    .maybeSingle();
  if (error) throw new Error(`Nie można sprawdzić odliczenia VAT kosztu: ${error.message}`);
  // Pewność powyżej 0,9 sama oznacza koszt jako opisany (`auto-categorize-inbox.ts`), więc to jeszcze nie decyzja człowieka.
  if (!koszt || (koszt.is_reviewed === true && !(Number(koszt.categorization_confidence ?? 0) > 0.9))) return { poprawiono: false };

  // Koszt z faktury w obcej walucie ma 0,00 zł do przeglądu przez człowieka, także bez kursu.
  const { data: faktura, error: waluta } = await supabase.from('invoices').select('currency').eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
  if (waluta) throw new Error(`Nie można sprawdzić waluty faktury z KSeF: ${waluta.message}`);
  if (faktura?.currency?.trim().toUpperCase() !== 'PLN') return { poprawiono: false };

  const vat = Number(koszt.vat_amount ?? 0);
  const zNazwy = odliczenieNowegoKosztu(vat, { sprzedawca: koszt.seller_name });
  const zPliku = odliczenieNowegoKosztu(vat, { sprzedawca: koszt.seller_name, pozycje });
  if (zPliku === zNazwy || Number(koszt.vat_deductible_amount ?? 0) !== zNazwy) return { poprawiono: false };
  if (isSubjectiveVatExemption(await readTenantVatExemption(supabase, tenantId))) return { poprawiono: false };

  const { data: decyzje, error: dziennik } = await supabase
    .from('audit_logs').select('id').eq('tenant_id', tenantId).eq('entity_type', 'expense').eq('entity_id', koszt.id).eq('action', AKCJA_ODLICZENIA).limit(1);
  if (dziennik) throw new Error(`Nie można sprawdzić decyzji o odliczeniu VAT: ${dziennik.message}`);
  if ((decyzje ?? []).length > 0) return { poprawiono: false };

  // Wpis przed zmianą: gdy się nie uda, krok wraca od zera i kwota nie zmienia się bez śladu.
  await logAuditSystem({
    action: 'expense.vat_deduction_corrected', tenantId, entityType: 'expense', entityId: koszt.id,
    metadata: { vatDeductibleAmount: zPliku, before: zNazwy, invoiceId },
  }, { throwOnError: true });
  // `updated_at`: zapis człowieka między odczytem a tym zapisem wygrywa.
  const { data, error: zapis } = await supabase
    .from('expenses').update({ vat_deductible_amount: zPliku })
    .eq('id', koszt.id).eq('tenant_id', tenantId).eq('updated_at', koszt.updated_at).select('id');
  if (zapis) throw new Error(`Nie można poprawić odliczenia VAT kosztu: ${zapis.message}`);
  return { poprawiono: (data ?? []).length > 0 };
}
