import 'server-only';

import { revalidatePath } from 'next/cache';

import { podejrzanePary, zdublowanyDokument, type KosztZId } from '@/lib/expenses/jeden-koszt-dokumentu';
import { filterExpensesForKsefEnvironment } from '@/lib/expenses/ksef-environment';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { kosztDoWylaczenia, kwotyOdpowiedzi, odpowiedziDubla } from '@/lib/ksiegowosc/pytanie-dubla';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import type { KontekstZapisu, OdpowiedzWejscie, WynikWpisu } from '@/lib/ksiegowosc/ewidencja-zapis';

/**
 * Zapis odpowiedzi „ten sam dokument” albo „dwa różne dokumenty” (Z-077). Parę sprawdzamy tymi samymi zasadami co
 * odczyt, na świeżych kosztach; rolę, firmę, blokadę wierszy, wyłączenie kosztu i ślad w audycie robi jedna
 * transakcja w bazie (`dubel_kosztu_zapisz`, 00269).
 *
 * Miesiąc już wysłany do urzędu nie zamyka pytania, tak samo jak nie zamyka zwykłego „Uwzględnij w KPiR”. Do odpowiedzi
 * kwot tego miesiąca nie ma, więc odmowa zabrałaby jedyną drogę do policzenia korekty. Że następny plik będzie korektą,
 * mówi pytanie, a po zmianie kwot ekran VAT (`zmianaPoWyslaniu`). Okna okresu (`pozaOknem`) tu nie ma, bo odpowiedź nie
 * podaje okresu: koszt zostaje przy swojej dacie, a miesiąc z żądania to tylko ekran, z którego przyszła.
 *
 * Klient biura też odpowiada: to jego koszt i jego wiedza o dokumencie, a biuro widzi wynik w swoim odczycie.
 *
 * Ponowienie: gdy koszt jest już wyłączony tak, jak chce odpowiedź, kończy się sukcesem bez zapisu, a powtórzone
 * „dwa różne dokumenty” baza zwraca jako `unchanged`. Koszt wyłączony wcześniej ręcznie idzie tą samą drogą, bo pytania już
 * nie ma, a ślad w audycie zostawiła tamta zmiana (zapis kosztu w `lib/expenses/review.ts`, ta sama transakcja).
 */

const NIE_MA_PYTANIA = 'Tego pytania już nie ma, bo koszty się zmieniły. Po odświeżeniu widać aktualne pytania.';
const BLAD = 'Nie udało się zapisać odpowiedzi i nic się nie zmieniło. Można spróbować jeszcze raz.';
const NIEDOSTEPNE = 'Księgowość jest chwilowo niedostępna dla tej firmy. Przy jednym z kosztów można wyłączyć „Uwzględnij w KPiR”.';

/** Oba UUID z klucza pary (`kluczPary`). */
function idPary(klucz: string): [string, string] | null {
  const uuid = (h: string) => h.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  return /^[0-9a-f]{64}$/.test(klucz) ? [uuid(klucz.slice(0, 32)), uuid(klucz.slice(32))] : null;
}

export async function zapiszOdpowiedzDubla({ client, tenantId }: KontekstZapisu, w: OdpowiedzWejscie): Promise<WynikWpisu> {
  const ids = w.dotyczy === 'koszt' ? idPary(w.dotyczyId) : null;
  if (!ids || ids[0] === ids[1]) return { success: false, error: NIE_MA_PYTANIA };

  let koszty: (KosztZId & { source: string; ksef_invoice_id: string | null; is_deductible: boolean })[];
  try {
    // Pytanie stoi przy KPiR i przy VAT (ryczałt ma tylko VAT); flaga firmy i globalny stop są wspólne.
    if (!(await czyKsiegowoscWlaczona(client, tenantId, 'vat')).wlaczony) return { success: false, error: NIEDOSTEPNE };
    const { data, error } = await client
      .from('expenses')
      .select('id, source, ksef_invoice_id, issue_date, document_number, document_type, seller_nip, gross_amount, vat_deductible_amount, kpir_column, ocr_extracted_data, is_deductible')
      .eq('tenant_id', tenantId)
      .in('id', ids)
      .limit(2);
    if (error) return { success: false, error: BLAD };
    // Koszt z KSeF z innego środowiska nie liczy się w odczytach, więc nie może „zostać” zamiast zdjęcia.
    koszty = await filterExpensesForKsefEnvironment(client, tenantId, requireConfiguredKsefEnvironment(), (data ?? []) as typeof koszty);
  } catch {
    return { success: false, error: BLAD };
  }

  const [para] = zdublowanyDokument(koszty) ? [] : podejrzanePary(koszty);
  if (!para) return { success: false, error: NIE_MA_PYTANIA };
  const opcja = odpowiedziDubla(para).find((o) => o.wartosc === w.odpowiedz.dokument && Object.keys(w.odpowiedz).length === 1);
  if (!opcja) return { success: false, error: 'Takiej odpowiedzi nie ma na liście albo kwota kosztu się zmieniła. Po odświeżeniu widać aktualne odpowiedzi.', pole: 'dokument' };

  const wylacz = kosztDoWylaczenia(para, opcja.dokument);
  const poza = koszty.filter((k) => !k.is_deductible);
  if (poza.length > 0) return poza.length === 1 && poza[0]!.id === wylacz?.id ? { success: true } : { success: false, error: NIE_MA_PYTANIA };

  // Funkcja dojdzie do types/database.ts po wgraniu 00269 (typy z produkcji).
  const kwoty = kwotyOdpowiedzi(para, opcja.dokument);
  const { data, error } = await client.rpc('dubel_kosztu_zapisz', {
    p_firma: tenantId,
    p_koszt_a: ids[0],
    p_koszt_b: ids[1],
    p_dokument: opcja.dokument,
    p_wylacz: wylacz?.id ?? null,
    p_brutto_zostaje: kwoty?.zostaje ?? null,
    p_brutto_wylaczany: kwoty?.wylaczany ?? null,
  });
  const { status, code } = (data ?? {}) as { status?: string; code?: string };
  // Koszt zniknął albo zmienił się między odczytem a zapisem: ponowienie nic nie da, a świeża lista tak.
  if (!error && code === 'changed') return { success: false, error: NIE_MA_PYTANIA };
  if (error || (status !== 'saved' && status !== 'unchanged')) return { success: false, error: BLAD };
  for (const sciezka of ['/expenses', '/reports/kpir', '/reports/ewidencja', '/reports/vat', '/reports/ten-miesiac']) revalidatePath(sciezka);
  return { success: true };
}
