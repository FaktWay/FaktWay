/**
 * Pole „VAT do odliczenia” przy zapisanym koszcie (Z-156): czy je pokazać i czy serwer przyjmie wpisaną kwotę.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { bladOdliczenia } from '@/lib/expenses/odliczenie-vat';
import { czytajStanPojazdu, type StanPrzyKoszcie } from '@/lib/expenses/pojazd-z-ue';
import { costDocumentType, documentAllowsVatDeduction, type CostDocumentRow } from '@/lib/expenses/vat-deduction-document';
import { czytajZapisZakupu, type ZapisZakupu } from '@/lib/expenses/zakup-z-zagranicy';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';

/** Wpis w dzienniku zmian, że kwotę odliczenia przy koszcie ustalił człowiek. */
export const AKCJA_ODLICZENIA = 'expense.vat_deduction_set';

/** Czynny podatnik i polski VAT: bez zwolnienia z art. 113, samochodu z UE i odpowiedzi „VAT innego kraju” (Z-101). `null`: nie udało się odczytać. */
async function czyOdlicza(supabase: SupabaseClient, tenantId: string, pojazd: StanPrzyKoszcie | 'blad' | null, zapis: ZapisZakupu | null | 'blad'): Promise<boolean | null> {
  if (pojazd === 'blad' || zapis === 'blad') return null;
  if ((pojazd !== null && pojazd.stan !== 'zwykly') || zapis?.odpowiedz === 'obcy_vat') return false;
  try {
    return !isSubjectiveVatExemption(await readTenantVatExemption(supabase, tenantId));
  } catch {
    console.error('[koszty] VAT do odliczenia: nie można odczytać zwolnienia z VAT');
    return null;
  }
}

/** Czy strona kosztu pokazuje pole. Rodzaj i datę dokumentu sprawdza formularz, bo datę da się w nim zmienić. */
export async function czyPoleOdliczenia(
  supabase: SupabaseClient, tenantId: string, pojazd: StanPrzyKoszcie | 'blad' | null, zapis: ZapisZakupu | null | 'blad',
): Promise<boolean> {
  return (await czyOdlicza(supabase, tenantId, pojazd, zapis)) === true;
}

/** Odmowa zapisu wpisanej kwoty albo `null`. Żądanie jest niezaufane, więc warunki pola sprawdzamy drugi raz. */
export async function odmowaOdliczenia(
  supabase: SupabaseClient, tenantId: string, koszt: CostDocumentRow & { id: string },
  zapis: { kwota: unknown; vat: number; data: string; brutto: number; kwotyWWalucie: boolean },
): Promise<string | null> {
  const blad = bladOdliczenia(zapis.kwota, zapis.vat);
  if (blad || zapis.kwota === 0) return blad;
  if (zapis.kwotyWWalucie) return 'VAT do odliczenia wpisuje się dopiero, gdy kwoty kosztu są w złotych.';
  if (!documentAllowsVatDeduction({ documentType: costDocumentType(koszt), issueDate: zapis.data, grossAmount: zapis.brutto })) {
    return 'Z tego dokumentu VAT się nie odlicza: odliczenie daje faktura.';
  }
  const [pojazd, zakup] = await Promise.all([czytajStanPojazdu(supabase, koszt.id), czytajZapisZakupu(supabase, koszt.id)]);
  const odlicza = await czyOdlicza(supabase, tenantId, pojazd, zakup);
  if (odlicza === null) return 'Nie udało się sprawdzić, czy ten VAT można odliczyć, więc kosztu nie zapisaliśmy. Spróbuj ponownie za chwilę.';
  return odlicza ? null : 'Przy tym koszcie VAT się nie odlicza: firma jest zwolniona z VAT, VAT jest z innego kraju albo to samochód z innego kraju UE.';
}
