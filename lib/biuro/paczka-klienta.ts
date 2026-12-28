/**
 * Folder jednego klienta w paczce miesiąca biura (Z-181). Dokumenty układa ten sam kod co archiwum firmy
 * (`layOutDocuments`), a tu dochodzi KPiR. Pliku, którego nie da się zrobić, nie ma, a powód stoi w spisie klienta.
 */

import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import { ArchiveTooLargeError, ENVIRONMENT_UNKNOWN, layOutDocuments, type ArchiveMissing, type ExtraPart, type LaidOutDocuments } from '@/lib/archiwum/paczka';
import type { BiuroKlientRow } from '@/lib/biuro/db-types';
import type { BrakKlienta } from '@/lib/biuro/paczka-miesiaca';
import { monthRange } from '@/lib/expenses/month';
import { fetchInvoicesForExport, type FetchedInvoiceData } from '@/lib/exports/data-fetcher';
import { exportScopeFor } from '@/lib/exports/export-scope';
import { generateKpirXlsx } from '@/lib/exports/kpir-generator';
import { czytelnyPowodEksportu } from '@/lib/jobs/runners/exports-generate';
import { AcceptedInvoiceEnvironmentIncompleteError } from '@/lib/ksef/accounting-provenance';
import { czytajWersjeProfilu } from '@/lib/ksiegowosc/profil';
import { wersjaMiesiaca } from '@/lib/ksiegowosc/ten-miesiac';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';

export interface KlientDoZlozenia {
  tenantId: string;
  rodzaj: BiuroKlientRow['rodzaj'];
}

export const ZA_DUZY_KLIENT = 'Dokumenty tego klienta za miesiąc przekraczają 150 MB, więc nie mieszczą się w paczce. Otwórz je na stronie klienta.';
export const BLAD_KLIENTA = 'Nie udało się ułożyć dokumentów tego klienta. Napisz do nas, a dokumenty otwórz na stronie klienta.';

const KPIR_BLAD = 'nie udało się zrobić pliku KPiR. Napisz do nas; plik zrobisz też w dokumentach klienta: Księgowość, Eksport.';
const KPIR_BEZ_FORMY =
  'FaktWay nie zna formy opodatkowania tej firmy, więc nie wie, czy prowadzi ona KPiR. Gdy prowadzi, plik zrobisz w dokumentach klienta: Księgowość, Eksport.';
const KPIR_NOTA_BRAKU = 'KPiR: plik nie powstał, powód jest w części „Braki”.';

const bezKpir = (powod: string): ExtraPart => ({ name: 'KPiR', missing: { dokument: 'KPiR za miesiąc', plik: 'KPiR', powod }, note: KPIR_NOTA_BRAKU });

/** Powód odmowy eksportu, która nie minie przy ponowieniu; `null`: awaria, więc zadanie ma się ponowić. */
function odmowaEksportu(e: unknown): string | null {
  if (e instanceof AcceptedInvoiceEnvironmentIncompleteError) return ENVIRONMENT_UNKNOWN;
  return e instanceof Error && czytelnyPowodEksportu(e) ? e.message : null;
}

/** Forma opodatkowania tak jak na stronie klienta: bez włączonego modułu księgowości jej nie czytamy (NZ-WYL-01). */
async function formaKlienta(db: SupabaseClient, tenantId: string, miesiac: string) {
  if (!(await czyKsiegowoscWlaczona(db, tenantId, 'ten_miesiac')).wlaczony) return null;
  return wersjaMiesiaca(await czytajWersjeProfilu(db, tenantId), miesiac)?.forma ?? null;
}

async function kpir(db: SupabaseClient, { tenantId, rodzaj }: KlientDoZlozenia, miesiac: string, nip: string): Promise<ExtraPart> {
  if (rodzaj === 'spolka') return { name: 'KPiR', note: 'KPiR: FaktWay nie robi jej dla spółek.' };
  const forma = await formaKlienta(db, tenantId, miesiac);
  if (forma === null) return bezKpir(KPIR_BEZ_FORMY);
  if (forma === 'ryczalt') {
    return {
      name: 'KPiR',
      note: 'KPiR: nie dotyczy, bo firma jest na ryczałcie. Ewidencję przychodów FaktWay zapisuje tylko jako JPK_EWP, a ten plik wymaga danych podatnika, których FaktWay nie przechowuje. Sprzedaż jest w faktury.csv.',
    };
  }

  const { from: periodStart, to: periodEnd } = monthRange(miesiac);
  const scope = exportScopeFor('kpir_excel');
  let dane: FetchedInvoiceData;
  try {
    dane = await fetchInvoicesForExport({
      tenantId, periodStart, periodEnd,
      direction: scope.invoiceDirection, includeCorrections: scope.includeCorrections, includeExpenses: scope.includeExpenses,
    });
  } catch (e) {
    const powod = odmowaEksportu(e);
    if (powod === null) throw e;
    return bezKpir(powod);
  }
  if (dane.issuedInvoices.length === 0 && dane.expenses.length === 0) {
    return { name: 'KPiR', note: 'KPiR: w tym miesiącu nie ma sprzedaży ani kosztów, więc plik nie powstał.' };
  }
  try {
    const content = await generateKpirXlsx({ issuer: dane.issuer, periodStart, periodEnd, issuedInvoices: dane.issuedInvoices, expenses: dane.expenses });
    return { name: 'KPiR', file: { filename: `KPiR_${nip}_${miesiac}.xlsx`, content }, note: 'KPiR: ten sam generator co w eksporcie FaktWay.' };
  } catch (e) {
    // Generator nie pyta bazy ani magazynu, więc ponowienie dałoby ten sam błąd.
    console.error('[biuro] KPiR w paczce, firma', tenantId, e instanceof Error ? e.message : e);
    return bezKpir(odmowaEksportu(e) ?? KPIR_BLAD);
  }
}

export function ulozKlienta(db: SupabaseClient, paczkaId: string, klient: KlientDoZlozenia, miesiac: string, maxSourceBytes: number): Promise<LaidOutDocuments> {
  const { from: periodStart, to: periodEnd } = monthRange(miesiac);
  return layOutDocuments(
    { id: paczkaId, tenantId: klient.tenantId, kind: 'biuro', periodStart, periodEnd },
    { maxSourceBytes, extra: async (nip) => [await kpir(db, klient, miesiac, nip)] },
  );
}

/** Numery dokumentów zostają w spisie klienta, a tu stoi ich liczba. */
export function pogrupujBraki(braki: readonly ArchiveMissing[]): BrakKlienta[] {
  const wedlugPowodu = new Map<string, BrakKlienta>();
  for (const { plik, powod: pelny, powodOgolny: tresc = pelny } of braki) {
    // Komunikaty eksportu mają długie myślniki, spis klienta też je zamienia.
    const powod = tresc.replace(/\s*[—–]\s*/g, ', ');
    const klucz = JSON.stringify([plik, powod]);
    const dotad = wedlugPowodu.get(klucz);
    if (dotad) dotad.liczba++;
    else wedlugPowodu.set(klucz, { plik, powod, liczba: 1 });
  }
  return [...wedlugPowodu.values()];
}

/**
 * Błąd z danych jednego klienta, którego ponowienie nie zmieni: taki klient wypada z paczki z powodem, a reszta idzie
 * dalej. `null`: wszystko inne, także błąd bazy, magazynu i brak pamięci (RangeError), więc zadanie ma się ponowić.
 */
export function powodBleduKlienta(e: unknown): string | null {
  if (e instanceof ArchiveTooLargeError) return ZA_DUZY_KLIENT;
  // `fetch failed` też jest TypeError, ale ma przyczynę: to zerwane połączenie, a nie dane klienta.
  const zDanych = (e instanceof TypeError || e instanceof SyntaxError) && e.cause === undefined;
  return zDanych ? BLAD_KLIENTA : null;
}
