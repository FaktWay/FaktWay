/**
 * Pole „VAT do odliczenia” przy zapisanym koszcie (Z-156): czy je pokazać, co proponuje i czy serwer przyjmie wpisaną kwotę.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { MIESIACE_DZIENNIKA } from '@/lib/audit/retencja';
import { odliczenieNowegoKosztu } from '@/lib/categorization/bez-odliczenia-vat';
import { bladOdliczenia, pozycjeZOdczytu, type PoleOdliczenia } from '@/lib/expenses/odliczenie-vat';
import { wczytajWarunkiPlatnosciKsef } from '@/lib/expenses/platnosc-kosztu-ksef';
import { czytajStanPojazdu, type StanPrzyKoszcie } from '@/lib/expenses/pojazd-z-ue';
import { costDocumentType, documentAllowsVatDeduction, type CostDocumentRow } from '@/lib/expenses/vat-deduction-document';
import { czytajZapisZakupu, type ZapisZakupu } from '@/lib/expenses/zakup-z-zagranicy';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';
import { createAdminClient } from '@/lib/supabase/admin';

/** Wpis w dzienniku zmian, że kwotę odliczenia przy koszcie ustalił człowiek. */
export const AKCJA_ODLICZENIA = 'expense.vat_deduction_set';
/** Pole weszło na `main` 26.12.2026 (#1490), a na produkcji jest dopiero od pierwszego wydania, więc wcześniejszej decyzji nie ma. */
const PIERWSZA_DECYZJA = '2026-12-26T00:00:00Z';

/**
 * Dziennik trzyma wpisy 12 miesięcy. Kosztowi, którego decyzji mógłby już nie pamiętać, program niczego nie proponuje:
 * inaczej po roku zabrałby odliczenie noclegu kupionego do odsprzedaży.
 */
export function dziennikPamietaDecyzje(utworzono: string, teraz: Date): boolean {
  const najwczesniej = new Date(Math.max(Date.parse(utworzono), Date.parse(PIERWSZA_DECYZJA)));
  najwczesniej.setUTCMonth(najwczesniej.getUTCMonth() + MIESIACE_DZIENNIKA);
  return teraz.getTime() < najwczesniej.getTime();
}

type Koszt = CostDocumentRow & { id: string; tenant_id: string; created_at: string };

/** Nazwy pozycji: ze zdjęcia z zapisanego odczytu, z KSeF z pliku w archiwum. `null`: nie wiadomo, więc
 * bez propozycji. Tak jest przy błędzie odczytu i wtedy, gdy ta osoba nie widzi faktury (`wczytajWarunkiPlatnosciKsef`: brak wiersza to
 * `blad`, a `brak-pliku` znaczy widoczną fakturę bez pliku w archiwum). */
export async function pozycjeKosztu(supabase: SupabaseClient, tenantId: string, koszt: CostDocumentRow): Promise<string[] | null> {
  if (!koszt.ksef_invoice_id) return pozycjeZOdczytu(koszt.ocr_extracted_data);
  const plik = await wczytajWarunkiPlatnosciKsef(supabase, { tenantId, invoiceId: koszt.ksef_invoice_id });
  return plik.stan === 'blad' ? null : plik.stan === 'odczytano' ? plik.pozycje : [];
}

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

/**
 * Czy kwotę ustalił człowiek. Kwotę zapisują tylko: zadania zdjęcia i skrzynki razem z poprawką po odczycie pliku (program), wpis ręczny i `reviewExpense`; listy tych
 * miejsc pilnuje `tests/unit/koszt-odliczenie-vat-pole.test.tsx`. `reviewExpense` bez wpisu odmawia, a wpis ręczny niesie decyzję
 * także w `expense.created_manually`. Ręczny koszt bez żadnego wpisu znaczy, że dziennik wtedy zawiódł: nie wiadomo, więc `true`.
 *
 * Klucz serwisowy, bo pusty wynik z sesji mógłby znaczyć „tej osobie nie wolno czytać dziennika”, a nie „nikt nie ustalił”, i formularz
 * nadpisałby decyzję. Najpierw klient z sesji musi widzieć ten koszt w tej firmie (RLS), inaczej wynik to „nie wiadomo” i dziennika
 * nikt nie czyta. Na ekran idzie samo tak albo nie.
 */
async function czyUstalone(supabase: SupabaseClient, koszt: Koszt, teraz: Date): Promise<boolean> {
  if (!dziennikPamietaDecyzje(koszt.created_at, teraz)) return true;
  const widoczny = await supabase.from('expenses').select('id').eq('id', koszt.id).eq('tenant_id', koszt.tenant_id).maybeSingle();
  if (widoczny.error || !widoczny.data) return true;
  const { data, error } = await createAdminClient().from('audit_logs').select('action, metadata')
    .eq('tenant_id', koszt.tenant_id).eq('entity_type', 'expense').eq('entity_id', koszt.id).in('action', [AKCJA_ODLICZENIA, 'expense.created_manually']).limit(50);
  if (error) {
    console.error('[koszty] VAT do odliczenia: nie można odczytać dziennika zmian');
    return true;
  }
  const wpisy = (data ?? []) as { action: string; metadata: { vatDeductibleSet?: boolean } | null }[];
  return wpisy.some((w) => w.action === AKCJA_ODLICZENIA || w.metadata?.vatDeductibleSet === true) || (koszt.source === 'manual' && wpisy.length === 0);
}

/** Pole przy koszcie albo `null`, gdy go nie ma. Rodzaj i datę dokumentu sprawdza formularz, bo datę da się w nim zmienić. */
export async function wczytajPoleOdliczenia(
  supabase: SupabaseClient, koszt: Koszt, pojazd: StanPrzyKoszcie | 'blad' | null, zapis: ZapisZakupu | null | 'blad', teraz = new Date(),
): Promise<PoleOdliczenia | null> {
  if (!(await czyOdlicza(supabase, koszt.tenant_id, pojazd, zapis))) return null;
  const [pozycje, ustalone] = await Promise.all([pozycjeKosztu(supabase, koszt.tenant_id, koszt), czyUstalone(supabase, koszt, teraz)]);
  return { pozycje, ustalone: ustalone || pozycje === null };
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

/**
 * Czy kwota to decyzja człowieka: inna niż ta, którą program wpisałby sam. Przy zwykłym dokumencie kwota w dotychczasowej proporcji
 * po zmianie VAT (`zProporcji`) nią nie jest, a przy noclegu i gastronomii każda kwota inna niż 0,00 zł jest. Bez odczytanego pliku
 * nie wiadomo, więc tak.
 */
export async function czyDecyzjaCzlowieka(
  supabase: SupabaseClient, tenantId: string, koszt: CostDocumentRow, zapis: { kwota: number; vat: number; sprzedawca: string; zProporcji: number | null },
): Promise<boolean> {
  const pozycje = await pozycjeKosztu(supabase, tenantId, koszt);
  if (pozycje === null) return true;
  const zProgramu = odliczenieNowegoKosztu(zapis.vat, { sprzedawca: zapis.sprzedawca, pozycje });
  return zapis.kwota !== zProgramu && (zProgramu === 0 || zapis.kwota !== zapis.zProporcji);
}
