/**
 * Odczyt KPiR za rok (plan księgowości JDG, K7). Liczy `zbudujKpir`
 * z `kpir.ts`; tu są tylko zapytania, klientem z sesji (RLS):
 * - faktury sprzedaży jak ewidencja przychodów (`czytajFakturyRoku`, K3);
 * - koszty jak KPiR w aplikacji (`lib/reports/kpir-data.ts`): uznane za
 *   koszt (`is_deductible`), pełne strony, filtr środowiska KSeF, a koszt
 *   z KSeF w walucie obcej bez przeglądu zatrzymuje księgę (C-11), tak jak
 *   koszt ze zdjęcia w walucie bez potwierdzonych złotych (FZ-042);
 * - bez samochodów z innego kraju UE (Z-093): czekający daje brak w dniu dokumentu;
 * - bez środków trwałych i zakupów powyżej 10 000 zł, które czekają na decyzję (Z-106): te dają brak;
 * - wpisy ręczne z kolumną KPiR (00171) i wersje profilu (chyba że poda je
 *   wołający, który już je przeczytał);
 * - zapłacone składki społeczne z `tax_settlements` (K7.3, D21): Fundusz Pracy
 *   i FS jako koszt w dniu zapłaty;
 * - spisy z natury roku (K7.4, D19) dla pliku JPK_PKPIR i widoku.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { kpirCostAmount } from '@/lib/categorization/kpir-cost';
import { attachKsefNumbers, type ExportExpense } from '@/lib/exports/data-fetcher';
import { assertKsefExpensesReadyForPln, KsefExpenseCurrencyNotSupportedError } from '@/lib/expenses/ksef-currency-review';
import { sprawdzDubleKosztow, PodejrzanyDubelError, zdublowanyDokument, type ParaKosztow, type ZdublowanyDokument } from '@/lib/expenses/jeden-koszt-dokumentu';
import { filterExpensesForKsefEnvironment } from '@/lib/expenses/ksef-environment';
import { assertOcrExpensesReadyForPln, KosztBezPotwierdzonychZlotychError } from '@/lib/expenses/ocr-currency-review';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import type { BrakEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { czytajFakturyRoku, KOMUNIKAT_ODCZYT, KOMUNIKAT_SRODOWISKO, type OpcjeOdczytu } from '@/lib/ksiegowosc/ewidencja-dane';
import { zaplatyFunduszuPracy, zbudujKpir, zmianyPodzialu, type KosztKpir, type Kpir, type WpisKpir, type ZaplaconeSkladki } from '@/lib/ksiegowosc/kpir';
import { brakiPojazdow, czytajPojazdyZUe } from '@/lib/expenses/pojazd-z-ue';
import { kosztyBezSrodkow } from '@/lib/expenses/srodek-trwaly-dane';
import { czytajWersjeProfilu, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import type { Pytanie } from '@/lib/ksiegowosc/pytania';
import { czytajSpisy, type Spis } from '@/lib/ksiegowosc/spis-z-natury';
import { czytajWpisyKpir, type RodzajWpisu } from '@/lib/ksiegowosc/wpisy-reczne';
import type { createAdminClient } from '@/lib/supabase/admin';
import type { Json } from '@/types/database';

export type WynikKpir =
  | { ok: true; kpir: Kpir; wpisy: (WpisKpir & { rodzaj: RodzajWpisu })[]; wersje: WersjaProfilu[]; spisy: Spis[]; pytania: Pytanie[]; paryKosztow?: ParaKosztow[] }
  /** `paryKosztow`: o co zapytać, gdy zatrzymuje podejrzenie dubla (Z-077). */
  | { ok: false; komunikat: string; paryKosztow?: readonly ParaKosztow[] };

const KOLUMNY_KOSZTU =
  'id, source, ksef_invoice_id, issue_date, document_number, document_type, seller_name, seller_nip, seller_address, ' +
  'net_amount, vat_amount, gross_amount, vat_deductible_amount, kpir_column, category_label, categorization_method, ' +
  'is_reviewed, ocr_extracted_data';

interface WierszKosztu {
  id: string;
  source: string;
  ksef_invoice_id: string | null;
  issue_date: string;
  document_number: string | null;
  document_type: string;
  seller_name: string;
  seller_nip: string | null;
  seller_address: string | null;
  net_amount: number | string | null;
  vat_amount: number | string | null;
  gross_amount: number | string | null;
  vat_deductible_amount: number | string | null;
  kpir_column: string | null;
  category_label: string | null;
  categorization_method: string | null;
  is_reviewed: boolean;
  ocr_extracted_data: Json;
}

const doGroszy = (zl: number) => Math.round(zl * 100);

/** Identyfikator sprzedawcy jak K_4A/K_4B: NIP z 10 cyfr, inaczej brak. */
function identyfikator(nip: string | null): { kraj: string | null; identyfikator: string | null } {
  const cyfry = (nip ?? '').replace(/\D/g, '');
  return cyfry.length === 10 ? { kraj: 'PL', identyfikator: cyfry } : { kraj: null, identyfikator: null };
}

/**
 * Brak KPiR przy zdublowanym dokumencie kosztu: numer, data i źródła (gdy są),
 * sprzedawca i co dalej (bez trybu rozkazującego, D8).
 */
export function komunikatDublaKosztu(d: Pick<ZdublowanyDokument, 'numer' | 'sprzedawca' | 'ile' | 'data' | 'zrodla'>): string {
  const data = d.data ? ` z ${formatIsoDatePl(d.data)}` : '';
  const zrodla = d.zrodla && d.zrodla.length > 0 ? d.zrodla.join(' i ') : 'np. zdjęcie i ta sama faktura ze Skrzynki KSeF';
  return (
    `Dokument ${d.numer}${data} od ${d.sprzedawca} jest w kosztach ${d.ile} razy (${zrodla}), więc KPiR teraz nie liczymy, żeby nie wpisać kosztu podwójnie. ` +
    'Do KPiR wchodzi jeden koszt tego dokumentu, a przy pozostałych w Kosztach wyłącza się „Uwzględnij w KPiR”. Dokument celowo podzielony na kilka kosztów sprawdzimy po zgłoszeniu w Pomocy.'
  );
}

export const KOMUNIKAT_WALUTA_KOSZTU =
  'Część kosztów z KSeF jest w walucie obcej i czeka na przegląd kursu, więc KPiR teraz nie liczymy. Przegląd jest w Kosztach.';

/** Koszty roku z KSeF i spoza KSeF, z numerem KSeF powiązanej faktury. */
async function koszty(client: SupabaseClient, tenantId: string, rok: number, wersje: Promise<readonly WersjaProfilu[]>): Promise<{ koszty: KosztKpir[]; braki: BrakEwidencji[]; pary: ParaKosztow[] } | { komunikat: string; pary?: readonly ParaKosztow[] }> {
  const srodowisko = requireConfiguredKsefEnvironment();
  const wiersze = await readCompletePagesByKey<WierszKosztu>('kpir: koszty', async ({ afterId, limit, count, head }) => {
    let q = client
      .from('expenses')
      .select(KOLUMNY_KOSZTU, count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('is_deductible', true)
      .gte('issue_date', `${rok}-01-01`)
      .lte('issue_date', `${rok}-12-31`);
    if (afterId !== null) q = q.gt('id', afterId);
    const wynik = await q.order('id', { ascending: true }).limit(limit);
    return { data: wynik.data as WierszKosztu[] | null, count: wynik.count, error: wynik.error };
  });
  // Z-093: osobny odczyt, bo sprawa trwa także przy wyłączonym „Uwzględnij w KPiR”.
  // Po odczycie kosztów: koszt zapisany w międzyczasie ma już swoją sprawę.
  const pojazdy = await czytajPojazdyZUe(client, tenantId, `${rok}-01-01`, `${rok}-12-31`);
  const zUe = new Set(pojazdy.map((p) => p.expenseId));
  // F11-C2: wydatki na reprezentację nie są kosztem (art. 23 ust. 1 pkt 23 ustawy o PIT).
  const doKsiegi = (await filterExpensesForKsefEnvironment(client, tenantId, srodowisko, wiersze)).filter(
    (w) => !czyReprezentacja(w.category_label) && !zUe.has(w.id),
  );
  // Brak zatrzymuje sumy okresu tak jak samochód z UE. Koszt po decyzji przechodzi dalej kontrolę waluty niżej.
  const { koszty: widoczne, braki: drogie } = await kosztyBezSrodkow(client, tenantId, doKsiegi, await wersje);
  try {
    await assertKsefExpensesReadyForPln(widoczne, async (ids) => {
      const { data, error } = await client.from('invoices').select('id, currency').eq('tenant_id', tenantId).in('id', ids);
      if (error) throw new Error('Nie można sprawdzić walut faktur KSeF');
      return new Map(((data ?? []) as { id: string; currency: string | null }[]).map((r) => [r.id, r.currency]));
    });
  } catch (e) {
    // Do Kosztów odsyła tylko koszt w walucie bez przeglądu; błąd zapytania to błąd odczytu (`czytajKpir`).
    if (e instanceof KsefExpenseCurrencyNotSupportedError) return { komunikat: KOMUNIKAT_WALUTA_KOSZTU };
    throw e;
  }
  // FZ-042: kwot w walucie bez potwierdzonych złotych nie wpisujemy do księgi jako złotych.
  try {
    assertOcrExpensesReadyForPln(widoczne);
  } catch (e) {
    if (e instanceof KosztBezPotwierdzonychZlotychError) return { komunikat: e.message };
    throw e;
  }
  // F11-C1: KPiR ma jeden wiersz na dowód; ten sam dokument dwa razy to podwójny koszt
  // (np. zdjęcie i ta sama faktura ze Skrzynki). Klucz wspólny z eksportem (FZ-022).
  // Szukany także wśród zakupów powyżej 10 000 zł (Z-106): kopia środka trwałego nie może wejść w koszty po cichu.
  const dubel = zdublowanyDokument(doKsiegi);
  if (dubel) return { komunikat: komunikatDublaKosztu(dubel) };
  // Z-077: podejrzenie bez odpowiedzi klienta zatrzymuje księgę tym samym zdaniem co eksport i VAT. Zakres jak wyżej.
  let pary: ParaKosztow[];
  try {
    pary = await sprawdzDubleKosztow(client, tenantId, doKsiegi);
  } catch (e) {
    if (e instanceof PodejrzanyDubelError) return { komunikat: e.message, pary: e.pary };
    throw e;
  }

  // Numer KSeF faktury, z której powstał koszt (K_3B), tą samą drogą co eksport.
  const zNumerem: ExportExpense[] = widoczne.map((w) => ({
    id: w.id,
    issueDate: w.issue_date,
    documentNumber: w.document_number ?? '',
    documentType: w.document_type,
    sellerName: w.seller_name,
    sellerNip: w.seller_nip,
    sellerAddress: w.seller_address,
    netAmount: Number(w.net_amount ?? 0),
    vatAmount: Number(w.vat_amount ?? 0),
    grossAmount: Number(w.gross_amount ?? 0),
    vatDeductibleAmount: Number(w.vat_deductible_amount ?? 0),
    kpirColumn: w.kpir_column,
    categoryLabel: w.category_label,
  }));
  await attachKsefNumbers(
    client as unknown as ReturnType<typeof createAdminClient>,
    tenantId,
    zNumerem,
    new Map(widoczne.filter((w) => w.ksef_invoice_id).map((w) => [w.id, w.ksef_invoice_id as string])),
  );

  const pozycje = widoczne.map((w, i) => ({
    id: w.id,
    data: w.issue_date,
    dowod: (w.document_number ?? '').trim(),
    numerKsef: zNumerem[i].ksefNumber ?? null,
    kontrahent: { nazwa: w.seller_name, adres: w.seller_address, ...identyfikator(w.seller_nip) },
    opis: w.category_label?.trim() || 'Zakup',
    kolumnaAplikacji: w.kpir_column,
    kwotaGr: doGroszy(kpirCostAmount(w)),
  }));
  return { koszty: pozycje, braki: [...(await brakiPojazdow(client, tenantId, pojazdy)), ...drogie], pary };
}

interface WierszZaplaty {
  id: string;
  okres: string;
  wersja: number;
  kwota_gr: number | string;
  zaplacone_o: string;
  spoleczne_bez_fp: number | string | null;
}

/**
 * Zapłacone wersje składek społecznych firmy (wszystkie lata: dopłata za okres
 * z poprzedniego roku liczy przyrost od wcześniejszej zapłaty). Przed 00168
 * tabeli nie ma: to brak zapłat, nie awaria.
 */
async function zaplaconeSkladki(client: SupabaseClient, tenantId: string): Promise<ZaplaconeSkladki[]> {
  const wiersze = await readCompletePagesByKey<WierszZaplaty>('kpir: zapłacone składki', async ({ afterId, limit, count, head }) => {
    let q = client
      .from('tax_settlements')
      .select('id, okres, wersja, kwota_gr, zaplacone_o, spoleczne_bez_fp:migawka->spoleczneBezFpGr', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('rodzaj', 'zus_spoleczne')
      .eq('status', 'zaplacone');
    if (afterId !== null) q = q.gt('id', afterId);
    const wynik = await q.order('id', { ascending: true }).limit(limit);
    // Przed wgraniem 00168: Postgres 42P01, PostgREST PGRST205.
    if (wynik.error && (wynik.error.code === '42P01' || wynik.error.code === 'PGRST205')) return { data: [], count: 0, error: null };
    return { data: wynik.data as WierszZaplaty[] | null, count: wynik.count, error: wynik.error };
  });
  return wiersze.map((w) => ({
    id: w.id,
    okres: w.okres.slice(0, 7),
    wersja: w.wersja,
    kwotaGr: Number(w.kwota_gr),
    spoleczneBezFpGr: Number(w.spoleczne_bez_fp ?? 0),
    zaplaconeO: w.zaplacone_o,
  }));
}

export async function czytajKpir(client: SupabaseClient, tenantId: string, rok: number, opcje: OpcjeOdczytu = {}): Promise<WynikKpir> {
  // Faktury (z kursami NBP) i reszta księgi naraz; błąd faktur ma pierwszeństwo.
  const profil = opcje.wersje ? Promise.resolve([...opcje.wersje]) : czytajWersjeProfilu(client, tenantId);
  const reszta = Promise.all([
    koszty(client, tenantId, rok, profil),
    czytajWpisyKpir(client, tenantId, `${rok}-01-01`, `${rok}-12-31`),
    profil,
    zaplaconeSkladki(client, tenantId),
    czytajSpisy(client, tenantId, rok),
  ]).then(
    (r) => ({ ok: true as const, r }),
    (e: unknown) => ({ ok: false as const, e }),
  );
  const faktury = await czytajFakturyRoku(client, tenantId, rok, opcje);
  const odczyt = await reszta;
  if (!faktury.ok) return faktury;
  if (!odczyt.ok) {
    const e = odczyt.e;
    console.error('[kpir] odczyt', e instanceof Error ? e.message : e);
    return { ok: false, komunikat: e instanceof Error && e.message.includes('environment') ? KOMUNIKAT_SRODOWISKO : KOMUNIKAT_ODCZYT };
  }
  const [k, wpisy, wersje, skladki, spisy] = odczyt.r;
  if ('komunikat' in k) return { ok: false, komunikat: k.komunikat, ...(k.pary ? { paryKosztow: k.pary } : {}) };
  const zaplatyFp = zaplatyFunduszuPracy(skladki);
  return {
    ok: true,
    kpir: {
      ...zbudujKpir({ rok, faktury: faktury.faktury, koszty: k.koszty, wpisy, zaplatyFp, zmianyPodzialu: zmianyPodzialu(skladki), czekajace: k.braki, wersje, kursy: faktury.kursy }),
      ...(faktury.czekajaceZPoprzednichLat ? { czekajaceZPoprzednichLat: faktury.czekajaceZPoprzednichLat } : {}),
    },
    wpisy,
    wersje,
    spisy,
    pytania: faktury.pytania,
    ...(k.pary.length > 0 ? { paryKosztow: k.pary } : {}),
  };
}

/**
 * Kategoria „Reprezentacja” (także nadana przez Skrzynkę albo OCR, np. dla
 * restauracji): wydatki na reprezentację, w tym usługi gastronomiczne, nie są
 * kosztem uzyskania przychodu (art. 23 ust. 1 pkt 23 ustawy o PIT), więc nie
 * wchodzą do KPiR ani JPK_PKPIR (F11-C2). Koszt zostaje w Kosztach.
 */
function czyReprezentacja(kategoria: string | null): boolean {
  return /^\s*reprezentacj/i.test(kategoria ?? '');
}

