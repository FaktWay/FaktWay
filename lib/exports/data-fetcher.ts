// lib/exports/data-fetcher.ts
// Pobieranie danych z DB do eksportów (uniform interface)

import type { SupabaseClient } from '@supabase/supabase-js';
import { numerDokumentu, numerZOryginalu } from '@/lib/import/numer-z-importu';
import { fetchAdvanceSettlementRows } from '@/lib/invoices/advance-settlement';
import {
  assertKsefExpensesReadyForPln,
  type KsefExpenseForPlnReport,
} from '@/lib/expenses/ksef-currency-review';
import { isReceiptInvoiceFa3 } from '@/lib/invoices/receipt-invoice';
import { GTU_CODES, isGtuCode } from '@/lib/invoices/line-codes';
import { fetchSettledAdvancesNet } from '@/lib/invoices/settled-advances';
import { parseVatUe } from '@/lib/invoices/vat-ue';
import { miesiaceSporu, NAZWY_PRZYCZYN, przyczynaKorekty, sporPrzyczyn, type PrzyczynaKorekty } from '@/lib/ksiegowosc/korekty';
import { czytajOdpowiedziKorekt } from '@/lib/ksiegowosc/korekty-dane';
import { korektyZBrakiem } from '@/lib/ksiegowosc/korekty-vat';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { createAdminClient } from '@/lib/supabase/admin';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { assertAcceptedInvoiceEnvironmentComplete } from '@/lib/ksef/accounting-provenance';
import { filterExpensesForKsefEnvironment } from '@/lib/expenses/ksef-environment';
import { sprawdzDubleKosztow, type ParaKosztow } from '@/lib/expenses/jeden-koszt-dokumentu';
import { assertOcrExpensesReadyForPln } from '@/lib/expenses/ocr-currency-review';
import { bezPojazdowZUe } from '@/lib/expenses/pojazd-z-ue';
import { kosztyBezSrodkow, SrodekTrwalyError, type KosztDoProgu } from '@/lib/expenses/srodek-trwaly-dane';
import { odmowPrzyZakupieZZagranicy } from '@/lib/expenses/zakup-z-zagranicy';
import { costDocumentType } from '@/lib/expenses/vat-deduction-document';
import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import type { KsefEnvironment } from '@/types/ksef';
import type { Database, Json } from '@/types/database';

import { fakturaDoParagonu, filtryOkresuVat, nalezyDoOkresuVat, okresVatSprzedazy, SpornaKorektaVatError, type PowodSpornejKorekty, type OkresVatSprzedazy, type OkresVatWejscie, type ZakresSprzedazy } from './okres-vat';
import type { JpkFaInputData, JpkInvoice, JpkInvoiceLine } from './jpk-fa-generator';
import { jpkAnnotationsFromJson, type Fa3Markers } from '@/lib/xml/fa3-annotations';
import type { KsefLineFields } from '@/lib/import/fa3-line-amounts';
import { correctionStateAmounts, lineAmounts } from '@/lib/invoices/calculator';
import type { InvoiceLine } from '@/types/invoice-types';

type InvoiceRow = Database['public']['Tables']['invoices']['Row'];
type LineItemRow = Database['public']['Tables']['invoice_line_items']['Row'];

export interface FetchInvoicesParams {
  tenantId: string;
  periodStart: string;
  periodEnd: string;
  direction: 'issued' | 'received' | 'both';
  includeCorrections?: boolean;
  /** KPiR/JPK_V7M need deductible costs even when received invoices are omitted. */
  includeExpenses?: boolean;
  /**
   * C6: sprzedaż wybierana według okresu VAT (`okres-vat.ts`), nie daty
   * wystawienia. Tylko JPK_V7M; KPiR, JPK_FA i CSV zostają po dacie wystawienia.
   */
  okresVat?: boolean;
}

/**
 * Koszt w eksporcie — z `expenses`, tego samego źródła, z którego liczy KPiR
 * w aplikacji (`app/(dashboard)/reports/kpir`). Do 26.09 eksport brał koszty
 * z faktur otrzymanych: bez paragonów, wszystko w kol. 13, z naszą firmą jako
 * „kontrahentem” i bez decyzji klienta (`is_deductible`). Faktura ze skrzynki
 * istnieje jako faktura I jako koszt — koszty z jednego źródła, więc bez
 * podwójnego liczenia.
 */
export interface ExportExpense {
  id: string;
  issueDate: string;
  documentNumber: string;
  /** invoice | simplified_invoice | receipt | other */
  documentType: string;
  sellerName: string;
  sellerNip: string | null;
  sellerAddress: string | null;
  netAmount: number;
  vatAmount: number;
  grossAmount: number;
  /** VAT, który klient może odliczyć — nie zawsze cały `vatAmount`. */
  vatDeductibleAmount: number;
  /** col_10 | col_11 | col_12 | col_13 | col_15 (B+R w aplikacji) | … */
  kpirColumn: string | null;
  categoryLabel: string | null;
  /** Numer KSeF faktury, z której powstał koszt (skrzynka) — JPK_V7M(3) NrKSeF. */
  ksefNumber?: string | null;
}

export interface FetchedInvoiceData {
  issuer: JpkFaInputData['issuer'];
  issuedInvoices: JpkInvoice[];
  receivedInvoices: JpkInvoice[];
  /** Koszty do KPiR i JPK_V7M — tylko gdy eksport obejmuje stronę kosztów. */
  expenses: ExportExpense[];
  /** Z-077: pary kosztów, na które klient odpowiedział „dwa różne dokumenty” (do zmiany odpowiedzi na ekranie VAT). */
  paryKosztow?: ParaKosztow[];
}

export async function fetchInvoicesForExport(
  params: FetchInvoicesParams,
  /**
   * Zadania eksportu czytają kluczem serwisowym; strona VAT modułu księgowości
   * (K6) podaje klienta z sesji, więc odczyt idzie przez RLS firmy.
   */
  client?: ReturnType<typeof createAdminClient>,
): Promise<FetchedInvoiceData> {
  // Najpierw środowisko KSeF, dopiero potem klucz serwisowy.
  const environment = requireConfiguredKsefEnvironment();
  const supabase = client ?? createAdminClient();

  const needIssued =
    params.direction === 'issued' || params.direction === 'both';
  const needReceived =
    params.direction === 'received' || params.direction === 'both';
  const needExpenses = params.includeExpenses ?? needReceived;

  const okres = { tenantId: params.tenantId, periodStart: params.periodStart, periodEnd: params.periodEnd, environment };
  if (params.okresVat === true && needIssued) {
    // Z-072: sprzedaż po okresie VAT, więc kontrola obejmuje te same faktury co odczyt niżej.
    await assertAcceptedInvoiceEnvironmentComplete(supabase, {
      ...okres,
      direction: 'outgoing',
      wybor: {
        filtry: filtryOkresuVat(params.periodStart, params.periodEnd),
        nalezy: (row) => wierszWOkresieVat(row, params.periodStart, params.periodEnd),
      },
    });
    if (needReceived) await assertAcceptedInvoiceEnvironmentComplete(supabase, { ...okres, direction: 'incoming' });
  } else {
    await assertAcceptedInvoiceEnvironmentComplete(supabase, {
      ...okres,
      direction: params.direction === 'issued' ? 'outgoing' :
        params.direction === 'received' ? 'incoming' : 'both',
    });
  }

  // Trzy zapytania niezależne od siebie — odpalane równolegle.
  // Wcześniej szły sekwencyjnie (tenant → issued → received), co dla okresu
  // miesięcznego dawało 3 round-tripy do Postgresa. Promise.all ścina to do 1.
  const [tenantResult, issuedRows, receivedRows] = await Promise.all([
    supabase
      .from('tenants')
      .select('nip, name, address_json')
      .eq('id', params.tenantId)
      .single(),
    needIssued
      ? fetchInvoiceRows(supabase, {
          tenantId: params.tenantId,
          environment,
          direction: 'issued',
          periodStart: params.periodStart,
          periodEnd: params.periodEnd,
          includeCorrections: params.includeCorrections,
          okresVat: params.okresVat,
        })
      : Promise.resolve<InvoiceRow[]>([]),
    needReceived
      ? fetchInvoiceRows(supabase, {
          tenantId: params.tenantId,
          environment,
          direction: 'received',
          periodStart: params.periodStart,
          periodEnd: params.periodEnd,
          includeCorrections: params.includeCorrections,
        })
      : Promise.resolve<InvoiceRow[]>([]),
  ]);

  if (tenantResult.error || !tenantResult.data) {
    throw new Error('Tenant not found');
  }

  // Przed jakimkolwiek liczeniem: odmowa, gdy korekta może należeć do tego miesiąca, a miesiąca VAT przy jej przyczynie nie rozstrzygamy.
  const answeredCauses = params.okresVat === true && needIssued ? await answeredCorrectionCauses(supabase, params, environment, issuedRows) : null;

  const issuer: JpkFaInputData['issuer'] = {
    nip: tenantResult.data.nip ?? '',
    name: tenantResult.data.name ?? '',
    address: parseIssuerAddress(tenantResult.data.address_json),
  };

  // Mapowanie rows → JpkInvoice też idzie równolegle dla obu kierunków
  // (każde robi swoje SELECT-y na liniach + parentach).
  const [issuedInvoices, receivedInvoices, { koszty: expenses, pary }, settledAdvances, advanceRows] = await Promise.all([
    mapRowsToJpkInvoices(supabase, issuedRows, params.tenantId, environment, answeredCauses),
    mapRowsToJpkInvoices(supabase, receivedRows, params.tenantId, environment),
    needExpenses
      ? fetchExpensesForExport(supabase, params, environment)
      : { koszty: [], pary: [] },
    fetchSettledAdvancesNet(supabase, params.tenantId, issuedRows),
    fetchAdvanceSettlementRows(supabase, params.tenantId, issuedRows),
  ]);

  // ROZ niesie pełną wartość zamówienia; KPiR odejmuje zaliczki, które już
  // policzył, a JPK_FA — jak faktura w KSeF — wykazuje kwoty po ich odjęciu.
  // `mapRowsToJpkInvoices` zachowuje kolejność wierszy.
  issuedRows.forEach((row, i) => {
    const settled = settledAdvances.get(row.id);
    if (settled !== undefined) issuedInvoices[i].settledAdvancesNet = settled;
    const rows = advanceRows.get(row.id);
    if (rows !== undefined) issuedInvoices[i].advanceSettlement = rows;
  });

  return { issuer, issuedInvoices, receivedInvoices, expenses, ...(pary.length > 0 ? { paryKosztow: pary } : {}) };
}

/**
 * Koszty okresu, które klient uznał za koszt (`is_deductible`) — ten sam
 * filtr co KPiR w aplikacji. Czytane stronami: PostgREST ucina odpowiedź
 * na 1000 wierszach, a ucięta lista kosztów wyglądałaby na udany eksport.
 */
async function fetchExpensesForExport(
  supabase: ReturnType<typeof createAdminClient>,
  params: FetchInvoicesParams,
  environment: KsefEnvironment,
): Promise<{ koszty: ExportExpense[]; pary: ParaKosztow[] }> {
  const rows = await readCompletePagesByKey('expenses', ({ afterId, limit, count, head }) => {
    let query = supabase
      .from('expenses')
      .select('id, source, ksef_invoice_id, issue_date, document_number, document_type, seller_name, seller_nip, seller_address, net_amount, vat_amount, gross_amount, vat_deductible_amount, kpir_column, category_label, categorization_method, is_reviewed, ocr_extracted_data', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', params.tenantId)
      .eq('is_deductible', true)
      .gte('issue_date', params.periodStart)
      .lte('issue_date', params.periodEnd);
    if (afterId !== null) query = query.gt('id', afterId);
    return query.order('id', { ascending: true }).limit(limit);
  });

  // Z-093: samochód z innego kraju UE nie wchodzi do KPiR ani do VAT. Czekający zatrzymuje okres, a VAT zatrzymuje też załatwiony:
  // `okresVat` podaje czytajVat i zadanie JPK_V7M, a drugi format z kosztami to KPiR (export-scope.ts).
  // Koszty wybiera wyżej zawsze `issue_date`, także przy `okresVat` (ten dotyczy tylko sprzedaży).
  const bezPojazdow = await bezPojazdowZUe(supabase, params.tenantId, { od: params.periodStart, doDnia: params.periodEnd, koszty: rows, vat: params.okresVat === true });
  // Z-101: VAT od zakupu z zagranicy nalicza kupujący, a FaktWay go nie liczy, więc VAT i JPK_V7M odmawiają. KPiR bez zmian.
  const obcyVat = params.okresVat === true ? await odmowPrzyZakupieZZagranicy(supabase, params.tenantId, params.periodStart, params.periodEnd) : null;
  // Dokument z VAT innego kraju (odpowiedź przy koszcie) nie należy do ewidencji zakupu JPK_V7M: bez wiersza, netta i odliczenia.
  const doRaportu = obcyVat ? bezPojazdow.filter((k) => !obcyVat.has(String(k.id))) : bezPojazdow;
  const wSrodowisku = await filterExpensesForKsefEnvironment(supabase, params.tenantId, environment, doRaportu);
  // Z-106: środka trwałego nie ma w KPiR, a zakup powyżej 10 000 zł bez decyzji zatrzymuje okres. VAT od niego się odlicza, więc JPK_V7M go ma.
  // Koszty mają tylko te dwa pliki (export-scope.ts, pilnuje tego test). Bez flagi odmawiamy: pominięta nie może wpisać ceny w koszty.
  const eligible = params.okresVat === true ? wSrodowisku : await bezSrodkowTrwalych(supabase, params.tenantId, wSrodowisku);
  eligible.sort((a, b) =>
    a.issue_date.localeCompare(b.issue_date) || a.id.localeCompare(b.id));
  // FZ-042: koszt ze zdjęcia w walucie bez potwierdzonych złotych zatrzymuje
  // eksport, zamiast wejść do KPiR i JPK_V7M z kwotami w walucie jako złote.
  assertOcrExpensesReadyForPln(eligible.map((row) => ({
    source: typeof row.source === 'string' ? row.source : null,
    ksef_invoice_id: typeof row.ksef_invoice_id === 'string' ? row.ksef_invoice_id : null,
    issue_date: String(row.issue_date),
    document_number: typeof row.document_number === 'string' ? row.document_number : null,
    ocr_extracted_data: (row.ocr_extracted_data ?? null) as Json,
  })));
  // FZ-022: ta sama faktura ze zdjęcia (albo ręczna) i ze Skrzynki KSeF to dwa
  // koszty; KPiR i JPK_V7M wpisałyby koszt i VAT do odliczenia podwójnie.
  // Z-077: podejrzenie bez odpowiedzi klienta też zatrzymuje eksport.
  // Szukane także wśród środków trwałych (Z-106): ich kopia nie może wejść w koszty po cichu.
  const pary = await sprawdzDubleKosztow(supabase, params.tenantId, wSrodowisku.map((row) => ({
    id: String(row.id),
    seller_nip: typeof row.seller_nip === 'string' ? row.seller_nip : null,
    document_number: typeof row.document_number === 'string' ? row.document_number : null,
    issue_date: String(row.issue_date),
    seller_name: typeof row.seller_name === 'string' ? row.seller_name : null,
    source: typeof row.source === 'string' ? row.source : null,
    ksef_invoice_id: typeof row.ksef_invoice_id === 'string' ? row.ksef_invoice_id : null,
    document_type: typeof row.document_type === 'string' ? row.document_type : null,
    ocr_extracted_data: row.ocr_extracted_data,
    gross_amount: Number(row.gross_amount ?? 0),
    vat_deductible_amount: Number(row.vat_deductible_amount ?? 0),
    kpir_column: typeof row.kpir_column === 'string' ? row.kpir_column : null,
  })));
  const out = eligible.map((row) => ({
    id: String(row.id),
    issueDate: String(row.issue_date),
    documentNumber: typeof row.document_number === 'string' ? row.document_number : '',
    // Paragon z NIP ze zdjęcia jest zapisany jako `invoice`; rodzaj z odczytu OCR (krok 1.3).
    documentType: costDocumentType({
      document_type: typeof row.document_type === 'string' ? row.document_type : 'invoice',
      source: typeof row.source === 'string' ? row.source : null,
      ksef_invoice_id: typeof row.ksef_invoice_id === 'string' ? row.ksef_invoice_id : null,
      ocr_extracted_data: row.ocr_extracted_data,
    }),
    sellerName: typeof row.seller_name === 'string' ? row.seller_name : '',
    sellerNip: typeof row.seller_nip === 'string' && row.seller_nip.trim() ? row.seller_nip.trim() : null,
    sellerAddress: typeof row.seller_address === 'string' ? row.seller_address : null,
    netAmount: Number(row.net_amount ?? 0),
    vatAmount: Number(row.vat_amount ?? 0),
    grossAmount: Number(row.gross_amount ?? 0),
    vatDeductibleAmount: Number(row.vat_deductible_amount ?? 0),
    kpirColumn: typeof row.kpir_column === 'string' ? row.kpir_column : null,
    categoryLabel: typeof row.category_label === 'string' ? row.category_label : null,
  }));
  /** Only the reconciled costs may contribute a NrKSeF to the exported file. */
  const linked = new Map<string, string>();
  for (const row of eligible) {
    if (typeof row.ksef_invoice_id === 'string') {
      linked.set(String(row.id), row.ksef_invoice_id);
    }
  }
  // C-11: koszt KSeF w walucie obcej trafia do pliku tylko po przeglądzie
  // i ze śladem kursu — inaczej eksport się zatrzymuje.
  const currencyRows: KsefExpenseForPlnReport[] = eligible.map((row) => ({
    source: typeof row.source === 'string' ? row.source : null,
    ksef_invoice_id: typeof row.ksef_invoice_id === 'string' ? row.ksef_invoice_id : null,
    issue_date: String(row.issue_date),
    is_reviewed: row.is_reviewed === true,
    ocr_extracted_data: (row.ocr_extracted_data ?? null) as Json,
  }));
  await assertKsefExpensesReadyForPln(currencyRows, async (ids) => {
    const { data, error } = await supabase
      .from('invoices')
      .select('id, currency')
      .eq('tenant_id', params.tenantId)
      .in('id', ids);
    if (error) throw new Error('Nie można sprawdzić walut faktur KSeF w eksporcie');
    return new Map((data ?? []).map((row) => [row.id, row.currency]));
  });
  await attachKsefNumbers(supabase, params.tenantId, out, linked);
  return { koszty: out, pary };
}

async function bezSrodkowTrwalych<T extends object>(supabase: ReturnType<typeof createAdminClient>, tenantId: string, koszty: T[]): Promise<T[]> {
  const { koszty: zostaja, braki } = await kosztyBezSrodkow(supabase, tenantId, koszty as (T & KosztDoProgu & { document_number: string | null })[]);
  if (braki[0]) throw new SrodekTrwalyError(braki[0].komunikat);
  return zostaja;
}

const KSEF_LOOKUP_CHUNK = 200;

/**
 * Numer KSeF faktury, z której powstał koszt (skrzynka) — JPK_V7M(3) wymaga
 * go w wierszu zakupu (NrKSeF), inaczej BFK. Osobne zapytanie zamiast
 * osadzenia: między `expenses` a `invoices` jest więcej niż jeden klucz obcy.
 */
export async function attachKsefNumbers(
  supabase: ReturnType<typeof createAdminClient>,
  tenantId: string,
  expenses: ExportExpense[],
  linked: ReadonlyMap<string, string>,
): Promise<void> {
  const invoiceIds = [...new Set(linked.values())];
  const numbers = new Map<string, string>();
  for (let i = 0; i < invoiceIds.length; i += KSEF_LOOKUP_CHUNK) {
    const { data, error } = await supabase
      .from('invoices')
      .select('id, ksef_number')
      .eq('tenant_id', tenantId)
      .in('id', invoiceIds.slice(i, i + KSEF_LOOKUP_CHUNK));
    // Błąd to nie „brak numeru” — inaczej plik po cichu dostałby BFK.
    if (error) throw new Error(`invoices (numery KSeF kosztów): ${error.message}`);
    for (const row of (data ?? []) as Array<{ id: string; ksef_number: string | null }>) {
      if (row.ksef_number?.trim()) numbers.set(row.id, row.ksef_number.trim());
    }
  }
  for (const expense of expenses) {
    const invoiceId = linked.get(expense.id);
    expense.ksefNumber = invoiceId ? (numbers.get(invoiceId) ?? null) : null;
  }
}

async function fetchInvoiceRows(
  supabase: ReturnType<typeof createAdminClient>,
  params: {
    tenantId: string;
    environment: KsefEnvironment;
    direction: 'issued' | 'received';
    periodStart: string;
    periodEnd: string;
    includeCorrections?: boolean;
    okresVat?: boolean;
  },
): Promise<InvoiceRow[]> {
  // C6: sprzedaż po okresie VAT. Zapytanie bierze faktury z datą wystawienia
  // albo sprzedaży w okresie, a ostateczny wybór robi `okres-vat.ts`.
  const poOkresieVat = params.okresVat === true && params.direction === 'issued';
  const rows = await readCompletePagesByKey('invoices', ({ afterId, limit, count, head }) => {
    let query = supabase
      .from('invoices')
      .select('*', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', params.tenantId)
      .eq('direction', params.direction === 'issued' ? 'outgoing' : 'incoming')
      .eq('ksef_status', 'accepted')
      .eq('ksef_environment', params.environment);
    // Okres VAT: nadzbiór po obu datach, dokładny wybór robi `okres-vat.ts`.
    const [od, doDnia] = filtryOkresuVat(params.periodStart, params.periodEnd);
    query = poOkresieVat
      ? query.or(od).or(doDnia)
      : query.gte('issue_date', params.periodStart).lte('issue_date', params.periodEnd);

    if (params.includeCorrections === false) {
      query = query.eq('invoice_kind', 'regular');
    }
    if (afterId !== null) query = query.gt('id', afterId);
    return query.order('id', { ascending: true }).limit(limit);
  });
  if (poOkresieVat) {
    const wybrane = rows.filter((row) => wierszWOkresieVat(row, params.periodStart, params.periodEnd));
    return wybrane.sort((a, b) => a.issue_date.localeCompare(b.issue_date) || a.id.localeCompare(b.id));
  }
  return rows.sort((a, b) =>
    a.issue_date.localeCompare(b.issue_date) || a.id.localeCompare(b.id));
}

/** Pola wiersza `invoices`, z których wynika miesiąc VAT sprzedaży. */
export type WierszOkresuVat = Pick<InvoiceRow, 'invoice_type' | 'issue_date' | 'sale_date' | 'fa3_data'> & {
  invoice_kind: string | null;
  origin: string | null;
};

export function okresVatWiersza(row: WierszOkresuVat): OkresVatSprzedazy {
  return okresVatSprzedazy(okresVatWejscieZWiersza(row));
}

/** Ten sam wybór dla odczytu, dla kontroli środowiska KSeF (Z-072) i dla Pulpitu (Z-089). */
export function wierszWOkresieVat(row: WierszOkresuVat, periodStart: string, periodEnd: string): boolean {
  return nalezyDoOkresuVat(okresVatWejscieZWiersza(row), periodStart, periodEnd, zakresySprzedazyZFa3(row.fa3_data));
}

/**
 * Dokument do paragonu na Pulpicie (Z-142): `bez_podatku` albo `bez_kwoty`, gdy miesiąc nie ma kwoty; `null`: bez oznaczenia FP.
 * Brak kwoty dają też niejasne dni sprzedaży z importu oraz korekta, zaliczka i rozliczenie z oznaczeniem FP: strona VAT odmawia ich
 * w `amountsOf`, a sama korekta bez kwoty faktury do paragonu dałaby na Pulpicie VAT ujemny. FaktWay sam takiej korekty nie wystawia:
 * odmawia jej przed zapisem (`receiptCorrectionRefusal` w `lib/invoices/issue-correction.ts`), więc przychodzi tylko z importu.
 */
export function fakturaDoParagonuWiersza(row: WierszOkresuVat): 'bez_podatku' | 'bez_kwoty' | null {
  const wejscie = okresVatWejscieZWiersza(row);
  if (wejscie.ksefMarkers?.fp !== true) return null;
  return fakturaDoParagonu(wejscie)?.bezPodatku === true && wejscie.importedSaleDateUnclear !== true ? 'bez_podatku' : 'bez_kwoty';
}

/** Dni sprzedaży z `fa3_data.saleDates` (import KSeF, `lib/import/fa3-content.ts`): pozycje i okres. */
function zakresySprzedazyZFa3(fa3: Json | null): ZakresSprzedazy[] {
  const daty = isRecordJson(fa3) && isRecordJson(fa3.saleDates) ? fa3.saleDates : {};
  const dzien = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  const pozycje = Array.isArray(daty.lines)
    ? daty.lines.flatMap((l: unknown) => (isRecordJson(l) && dzien(l.date) ? [{ od: l.date, doDnia: l.date }] : []))
    : [];
  const { period } = daty;
  return isRecordJson(period) && dzien(period.from) && dzien(period.to) ? [...pozycje, { od: period.from, doDnia: period.to }] : pozycje;
}

/**
 * Z-131: dni sprzedaży pozycji przy niejasnej dacie. `undefined`, gdy plik ma okres albo import nie potwierdził
 * (`saleDates.onlySeveralDays`), że odczytał wszystkie daty, a faktura jest w złotych.
 */
export function dniPozycji(daty: Record<string, unknown>): string[] | undefined {
  if (daty.unclear !== true || daty.onlySeveralDays !== true || daty.period || !Array.isArray(daty.lines)) return undefined;
  const dni = daty.lines.map((l: unknown) => (isRecordJson(l) && typeof l.date === 'string' ? l.date : ''));
  return dni.length > 0 && dni.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)) ? dni : undefined;
}

/** C6: pola wiersza `invoices`, z których `okres-vat.ts` wylicza okres (te same flagi co przy mapowaniu do JpkInvoice). */
function okresVatWejscieZWiersza(row: WierszOkresuVat): OkresVatWejscie {
  const flags = importedContentFlags(row.origin, row.fa3_data);
  return {
    invoiceType: mapInvoiceKind(row.invoice_kind),
    importedDocumentType: importedDocumentType(row),
    issueDate: row.issue_date,
    saleDate: row.sale_date ?? undefined,
    annotations: annotationsFromFa3(row.fa3_data),
    importedSaleDateUnclear: flags.importedSaleDateUnclear,
    importedSaleDays: flags.importedSaleDays,
    ksefMarkers: flags.ksefMarkers,
  };
}

// ============================================================================
// Mapping: DB rows → JpkInvoice
// ============================================================================

async function mapRowsToJpkInvoices(
  supabase: ReturnType<typeof createAdminClient>,
  rows: InvoiceRow[],
  tenantId: string,
  environment: KsefEnvironment,
  answeredCauses: ReadonlyMap<string, PrzyczynaKorekty> | null = null,
): Promise<JpkInvoice[]> {
  if (rows.length === 0) return [];

  // Parents (faktury korygowane: numer i GTU pozycji) i linie pozycji są
  // niezależne — jeden SELECT po `invoices`, drugi po `invoice_line_items`.
  // Promise.all ścina latencję per direction o ~50% przy paczkach miesięcznych.
  const [parentById, linesByInvoiceId] = await Promise.all([
    fetchParentInvoices(supabase, rows, tenantId, environment),
    resolveLinesForInvoices(supabase, rows),
  ]);

  return rows.map((row) => {
    const invoice = mapInvoiceRow(row, linesByInvoiceId.get(row.id) ?? [], parentById);
    const answered = answeredCauses?.get(row.id);
    return answered ? { ...invoice, correctionCause: answered } : invoice;
  });
}

/**
 * Z-076: odpowiedź o przyczynie korekty ma pierwszeństwo przed przyczyną zapisaną przy wystawieniu, tak samo jak w ewidencji i KPiR: to
 * jeden fakt, z którego wynika miesiąc w VAT i w podatku dochodowym (D35). Zwraca przyczyny do podmiany w fakturach okresu.
 * Odpowiedź liczy się w VAT tylko wtedy, gdy przyjęły ją księgi (`korektyZBrakiem`): brak w ewidencji i KPiR to także odmowa VAT. Odmawia też, gdy
 * miesiąca VAT przy nowej przyczynie nie rozstrzygamy (`okresVatNierozstrzygniety`) i po wyłączeniu modułu, bo odpowiedzi wtedy w programie
 * nie widać (NZ-WYL-01). Odmowa jest za miesiąc wystawienia korekty i za każdy inny, do którego może należeć (`miesiaceSporu`), także gdy
 * korektę wystawiono później. Tak samo, gdy przyczyną bez ustalonego miesiąca VAT (`BEZ_MIESIACA_VAT`) jest ta zapisana na samej korekcie: wtedy
 * odpowiedź ani wyłącznik niczego nie zmieniają. Tylko przy sprzedaży do VAT (`okresVat`): inne pliki od przyczyny nie zależą. Odmowę łapią oba miejsca
 * z `okresVat`: `vat-dane.ts` i `exports-generate.ts`. Błąd odczytu odpowiedzi, a przy innej przyczynie także wyłącznika, zatrzymuje VAT.
 */
async function answeredCorrectionCauses(
  supabase: ReturnType<typeof createAdminClient>,
  { tenantId, periodStart, periodEnd }: Pick<FetchInvoicesParams, 'tenantId' | 'periodStart' | 'periodEnd'>,
  environment: KsefEnvironment,
  issuedRows: readonly InvoiceRow[],
): Promise<Map<string, PrzyczynaKorekty>> {
  const answers = await czytajOdpowiedziKorekt(supabase, tenantId);
  const known = new Set(issuedRows.map((row) => row.id));
  const others = [
    ...(await fetchSalesByIds(supabase, tenantId, environment, [...answers.keys()].filter((id) => !known.has(id)))),
    ...(await fetchCorrectionsWithoutVatMonth(supabase, tenantId, environment)),
  ];
  const causeOf = (row: InvoiceRow) => answers.get(row.id)?.przyczyna ?? przyczynaKorekty(row.correction_cause);
  const isDispute = (row: InvoiceRow) => sporPrzyczyn(row.correction_cause, answers.get(row.id));
  const changed = [...new Map([...issuedRows, ...others].map((row) => [row.id, row])).values()]
    .filter(isCorrectionRow)
    .flatMap((row) => {
      const przyczyna = causeOf(row);
      return przyczyna && (isDispute(row) || BEZ_MIESIACA_VAT.includes(przyczyna)) ? [{ row, przyczyna }] : [];
    });
  if (changed.length === 0) return new Map();
  const parents = new Map((await fetchSalesByIds(supabase, tenantId, environment, changed.flatMap(({ row }) => row.parent_invoice_id ?? []))).map((row) => [row.id, row]));
  const [from, to] = [periodStart.slice(0, 7), periodEnd.slice(0, 7)];
  const possible = changed
    .filter(({ row, przyczyna }) => {
      // `issuedRows` to już wybór okresu (`wierszWOkresieVat`), więc taka korekta jest w pliku.
      if (known.has(row.id)) return true;
      // Poprawiana faktura jest nieznana albo sama jest korektą: dnia sprzedaży nie znamy.
      const parent = row.parent_invoice_id ? parents.get(row.parent_invoice_id) : undefined;
      const sprzedaz = parent && !isCorrectionRow(parent) ? (parent.sale_date ?? parent.issue_date) : null;
      // Miesiąc VAT poprawianej faktury nie zawsze jest miesiącem sprzedaży (np. zaliczka, faktura przed dostawą): rozstrzyga ta sama
      // funkcja, która przydziela faktury do pliku.
      if (parent && wierszWOkresieVat(parent, periodStart, periodEnd)) return true;
      return miesiaceSporu({ dataWystawienia: row.issue_date, sprzedaz }, przyczyna, from).some((m) => m >= from && m <= to);
    })
    .sort(({ row: a }, { row: b }) => a.issue_date.localeCompare(b.issue_date) || a.id.localeCompare(b.id));
  if (possible.length === 0) return new Map();
  const disputes = possible.flatMap(({ row }) => (isDispute(row) ? [row] : []));
  const { wlaczony } = disputes.length > 0 ? await czyKsiegowoscWlaczona(supabase, tenantId, 'ewidencja') : { wlaczony: false };
  const withoutLedger = wlaczony ? await korektyZBrakiem(supabase as unknown as SupabaseClient, tenantId, disputes) : new Set<string>();
  for (const { row, przyczyna } of possible) {
    const okres: PowodSpornejKorekty = { rodzaj: 'okres', przyczyna: NAZWY_PRZYCZYN[przyczyna], zOdpowiedzi: isDispute(row) };
    const powod: PowodSpornejKorekty | null = !okres.zOdpowiedzi
      ? okres
      : !wlaczony
        ? { rodzaj: 'ukryta' }
        : withoutLedger.has(row.id)
          ? { rodzaj: 'brak' }
          : okresVatNierozstrzygniety(przyczyna, row)
            ? okres
            : null;
    if (!powod) continue;
    const numer = numerDokumentu({ internal_number: row.internal_number, origin: row.origin, numer_z_oryginalu: numerZOryginalu(row.fa3_data) }) ?? row.ksef_number ?? '';
    throw new SpornaKorektaVatError({ numer, numerKsef: row.ksef_number, dataWystawienia: row.issue_date }, powod);
  }
  return new Map(possible.filter(({ row }) => known.has(row.id)).map(({ row, przyczyna }) => [row.id, przyczyna]));
}

/** Przyczyny, przy których miesiąca VAT nie ustalamy ani w górę, ani w dół (do Z-091). */
const BEZ_MIESIACA_VAT: readonly PrzyczynaKorekty[] = ['bledny_nip', 'cofniecie_korekty'];

/**
 * Wszystkie korekty firmy z taką przyczyną zapisaną na nich samych, bez granicy dat: korekta należy do okresu także wtedy, gdy wystawiono ją po nim
 * (miesiąc sprzedaży) albo przed nim (faktura sprzed dostawy). Okres wybiera wołający, tak samo jak przy odpowiedziach.
 */
async function fetchCorrectionsWithoutVatMonth(supabase: ReturnType<typeof createAdminClient>, tenantId: string, environment: KsefEnvironment): Promise<InvoiceRow[]> {
  return readCompletePagesByKey('invoices', ({ afterId, limit, count, head }) => {
    let query = supabase
      .from('invoices')
      .select('*', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('direction', 'outgoing')
      .eq('ksef_status', 'accepted')
      .eq('ksef_environment', environment)
      .in('correction_cause', [...BEZ_MIESIACA_VAT]);
    if (afterId !== null) query = query.gt('id', afterId);
    return query.order('id', { ascending: true }).limit(limit);
  });
}

/**
 * Korekta, której miesiąca VAT FaktWay nie rozstrzyga. Kierunek jak w `addRowAmounts` (`JpkV7mCorrectionPeriodError`): suma netto albo suma VAT
 * ze wszystkich stawek powyżej zera, a sumy korekty to różnice z nagłówka. Zmiana samej stawki w górę ma VAT w górę, więc też tu wpada: błąd z dnia sprzedaży, który zwiększa
 * podatek albo sprzedaż (art. 29a ust. 17 ustawy o VAT), błędny NIP i cofnięcie korekty. Zmniejszenie i nowa okoliczność: miesiąc wystawienia.
 */
function okresVatNierozstrzygniety(przyczyna: PrzyczynaKorekty, row: InvoiceRow): boolean {
  if (BEZ_MIESIACA_VAT.includes(przyczyna)) return true;
  return przyczyna !== 'nowa_okolicznosc' && (Number(row.net_total ?? 0) > 0 || Number(row.vat_total ?? 0) > 0);
}

/** Korekta z FaktWay albo z importu. */
const isCorrectionRow = (row: InvoiceRow) => mapInvoiceKind(row.invoice_kind) === 'correction' || importedDocumentType(row) === 'KOR';

/** Przyjęta sprzedaż firmy o tych `id`, z tego środowiska KSeF. */
async function fetchSalesByIds(supabase: ReturnType<typeof createAdminClient>, tenantId: string, environment: KsefEnvironment, ids: readonly string[]): Promise<InvoiceRow[]> {
  const unique = [...new Set(ids)];
  const rows: InvoiceRow[] = [];
  for (let from = 0; from < unique.length; from += 100) {
    const batch = unique.slice(from, from + 100);
    rows.push(...(await readCompletePagesByKey('invoices', ({ afterId, limit, count, head }) => {
      let query = supabase
        .from('invoices')
        .select('*', count ? { count: 'exact', head } : undefined)
        .eq('tenant_id', tenantId)
        .eq('direction', 'outgoing')
        .eq('ksef_status', 'accepted')
        .eq('ksef_environment', environment)
        .in('id', batch);
      if (afterId !== null) query = query.gt('id', afterId);
      return query.order('id', { ascending: true }).limit(limit);
    })));
  }
  return rows;
}

/** Faktura korygowana: numer i oznaczenia GTU jej pozycji (krok 2.6, część 2b-2). */
interface ParentInvoice {
  number: string;
  gtu: string[];
  /** Pozycje dokumentu faktury z oznaczeniem GTU albo bez (krok 2.6, część 2b-3). */
  lines: NonNullable<JpkInvoice['correctedInvoiceLines']>;
}

/**
 * Pozycje dokumentu faktury (`fa3_data.lines`): nazwa i oznaczenie GTU tak,
 * jak są zapisane (bez spacji na brzegach, także kod spoza listy). Faktura
 * z importu nie ma `fa3_data.lines` (oznaczenia z pliku są dla całej faktury).
 */
function gtuLinesOfFa3(fa3: unknown): NonNullable<JpkInvoice['correctedInvoiceLines']> {
  if (!isRecordJson(fa3) || !Array.isArray(fa3.lines)) return [];
  return fa3.lines.flatMap((l) => {
    if (!isRecordJson(l) || typeof l.name !== 'string') return [];
    const gtu = typeof l.gtuCode === 'string' ? l.gtuCode.trim() : '';
    return [{ name: l.name, ...(gtu ? { gtuCode: gtu } : {}) }];
  });
}

/**
 * Oznaczenia GTU pozycji z dokumentu faktury (`fa3_data`), tak jak są zapisane:
 * `lines[].gtuCode` faktury FaktWay i `ksefMarkers.gtu` faktury z importu.
 * Kody z listy w kolejności XSD JPK_V7M, inne (np. „(element złożony)” z pliku)
 * na końcu: każde oznaczenie się liczy, także nieczytelne.
 */
export function gtuMarkingsOfFa3(fa3: unknown): string[] {
  if (!isRecordJson(fa3)) return [];
  const fromLines = Array.isArray(fa3.lines)
    ? fa3.lines.flatMap((l) => (isRecordJson(l) && typeof l.gtuCode === 'string' && l.gtuCode.trim() ? [l.gtuCode.trim()] : []))
    : [];
  const markers = isRecordJson(fa3.ksefMarkers) && Array.isArray(fa3.ksefMarkers.gtu) ? fa3.ksefMarkers.gtu : [];
  const fromFile = markers.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim());
  const all = new Set([...fromLines, ...fromFile]);
  return [...GTU_CODES.filter((c) => all.has(c)), ...[...all].filter((c) => !isGtuCode(c))];
}

async function fetchParentInvoices(
  supabase: ReturnType<typeof createAdminClient>,
  rows: InvoiceRow[],
  tenantId: string,
  environment: KsefEnvironment,
): Promise<Map<string, ParentInvoice>> {
  const ids = [
    ...new Set(
      rows
        .map((r) => r.parent_invoice_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  ];
  const map = new Map<string, ParentInvoice>();
  if (ids.length === 0) return map;

  // Bound the IN-list as well as the response; corrections can reference
  // parents outside the exported period. `fa3_data`: GTU pozycji faktury
  // korygowanej (krok 2.6, część 2b-2), cały dokument, bez aliasów ścieżek.
  for (let from = 0; from < ids.length; from += 100) {
    const batch = ids.slice(from, from + 100);
    const { data, count, error } = await supabase
      .from('invoices')
      .select('id, internal_number, ksef_number, origin, fa3_data', { count: 'exact' })
      .eq('tenant_id', tenantId)
      .eq('direction', rows[0]!.direction)
      .eq('ksef_status', 'accepted')
      .eq('ksef_environment', environment)
      .in('id', batch);
    if (error) throw new Error(error.message);
    if (!data || count !== batch.length || data.length !== batch.length) {
      throw new Error('Linked invoice not found in organization');
    }
    for (const p of data) {
      if (!batch.includes(p.id)) throw new Error('Linked invoice not found in organization');
      map.set(p.id, {
        number: numerDokumentu({ internal_number: p.internal_number, origin: p.origin, numer_z_oryginalu: numerZOryginalu(p.fa3_data) }) ?? p.ksef_number ?? '',
        gtu: gtuMarkingsOfFa3(p.fa3_data),
        lines: gtuLinesOfFa3(p.fa3_data),
      });
    }
  }
  // A parent UUID is writable invoice data, not proof of ownership.
  // Missing/foreign parents must not produce an incomplete accounting export.
  if (map.size !== ids.length) {
    throw new Error('Linked invoice not found in organization');
  }
  return map;
}

async function resolveLinesForInvoices(
  supabase: ReturnType<typeof createAdminClient>,
  rows: InvoiceRow[],
): Promise<Map<string, JpkInvoiceLine[]>> {
  const byId = new Map<string, JpkInvoiceLine[]>();
  const missingIds: string[] = [];

  for (const row of rows) {
    const fromFa = linesFromFa3Data(row.fa3_data);
    if (fromFa.length > 0) {
      byId.set(row.id, fromFa);
    } else {
      missingIds.push(row.id);
    }
  }

  if (missingIds.length > 0) {
    const grouped = new Map<string, LineItemRow[]>();
    for (let from = 0; from < missingIds.length; from += 100) {
      const batch = missingIds.slice(from, from + 100);
      const dbLines = await readCompletePagesByKey('invoice_line_items', ({ afterId, limit, count, head }) => {
        let query = supabase
          .from('invoice_line_items')
          .select(
            // vat_amount: VAT pozycji z tabeli, nie przeliczany (main).
            'id, invoice_id, ordinal, name, unit, quantity, unit_price_net, net_amount, vat_rate, vat_amount',
            count ? { count: 'exact', head } : undefined,
          )
          .in('invoice_id', batch);
        if (afterId !== null) query = query.gt('id', afterId);
        return query.order('id', { ascending: true }).limit(limit);
      });
      dbLines.sort((a, b) =>
        a.invoice_id.localeCompare(b.invoice_id) ||
        a.ordinal - b.ordinal || a.id.localeCompare(b.id));
      for (const item of dbLines) {
        if (!batch.includes(item.invoice_id)) throw new Error('Invoice line belongs to another invoice');
        const list = grouped.get(item.invoice_id) ?? [];
        list.push(item as LineItemRow);
        grouped.set(item.invoice_id, list);
      }
    }

    for (const id of missingIds) {
      const list = grouped.get(id) ?? [];
      byId.set(
        id,
        list.map((item) => mapDbLineItemToJpk(item)),
      );
    }
  }

  return byId;
}

function mapInvoiceRow(
  row: InvoiceRow,
  lines: JpkInvoiceLine[],
  parentById: Map<string, ParentInvoice>,
): JpkInvoice {
  // Obie strony dokumentu. Faktury ze skrzynki KSeF nie mają `seller_data`
  // ani `buyer_data` — strony leżą w metadanych w `fa3_data` (seller:
  // { nip, name }, buyer: { identifier: { value }, name }).
  const fa3 = readBuyerDataJson(row.fa3_data) as Record<string, unknown>;
  const fa3Seller = readBuyerDataJson((fa3.seller ?? null) as Json | null);
  const fa3Buyer = (fa3.buyer ?? {}) as {
    name?: unknown;
    vatUeNumber?: unknown;
    identifier?: { type?: unknown; value?: unknown };
  };

  const buyerData = readBuyerDataJson(row.buyer_data);
  const nipFromJson =
    typeof buyerData.nip === 'string' ? buyerData.nip.trim() : undefined;
  // Metadane KSeF (import historii) mają typ identyfikatora: „VatUe” to numer
  // VAT-UE, nie NIP (AUD-70). Numer, którego nie da się rozebrać, zostaje
  // tam, gdzie był dotąd — w polu NIP.
  const fa3IdentifierVatUe =
    fa3Buyer.identifier?.type === 'VatUe' ? vatUeOf(fa3Buyer.identifier.value) : null;
  const fa3BuyerNip =
    !fa3IdentifierVatUe && typeof fa3Buyer.identifier?.value === 'string'
      ? fa3Buyer.identifier.value.trim()
      : undefined;
  const buyerNip = nipFromJson || row.buyer_nip?.trim() || fa3BuyerNip || undefined;
  // Nabywca z UE: `buyer_nip` NULL, numer w `buyer_data` (BuyerParty) albo
  // w kopii faktury w `fa3_data.buyer`. Tylko gdy nie ma NIP-u.
  const buyerVatUe = buyerNip
    ? undefined
    : (vatUeOf(buyerData.vatUeNumber) ?? vatUeOf(fa3Buyer.vatUeNumber) ?? fa3IdentifierVatUe)?.normalized;
  const buyerName =
    buyerData.name ?? (typeof fa3Buyer.name === 'string' ? fa3Buyer.name : '');

  const sellerData = readBuyerDataJson(row.seller_data);
  const sellerNip =
    (typeof sellerData.nip === 'string' ? sellerData.nip.trim() : '') ||
    row.seller_nip?.trim() ||
    (typeof fa3Seller.nip === 'string' ? fa3Seller.nip.trim() : '') ||
    undefined;
  const sellerName = sellerData.name ?? fa3Seller.name ?? '';
  const sellerAddress = formatBuyerAddress(sellerData) || undefined;

  let correctedNumber: string | undefined;
  let correctedGtu: string[] = [];
  let correctedLines: NonNullable<JpkInvoice['correctedInvoiceLines']> = [];
  if (row.invoice_kind === 'correction' && row.parent_invoice_id) {
    const parent = parentById.get(row.parent_invoice_id);
    correctedNumber = parent?.number;
    correctedGtu = parent?.gtu ?? [];
    correctedLines = parent?.lines ?? [];
  }

  // C5c: faktura z importu KSeF — pola pozycji z pliku (P_9B / P_11A…) dla JPK_FA.
  const attached = row.origin === 'ksef_import' ? attachKsefLineFields(lines, row.fa3_data) : { lines, problems: [] };
  const contentFlags = importedContentFlags(row.origin, row.fa3_data);
  const lineProblems = [...(contentFlags.importedLineAmountProblems ?? []), ...attached.problems];

  return {
    invoiceNumber: numerDokumentu({ internal_number: row.internal_number, origin: row.origin, numer_z_oryginalu: numerZOryginalu(row.fa3_data) }) ?? row.ksef_number ?? '',
    currency: row.currency,
    ...exchangeRateOf(row.fa3_data),
    invoiceType: mapInvoiceKind(row.invoice_kind),
    importedDocumentType: importedDocumentType(row),
    importedFromKsef: row.origin === 'ksef_import',
    issueDate: row.issue_date,
    saleDate: row.sale_date ?? row.issue_date,
    paymentDueDate: row.payment_due_date ?? undefined,

    buyerNip,
    buyerVatUe,
    buyerName,
    buyerAddress: formatBuyerAddress(buyerData),
    sellerNip,
    sellerName,
    sellerAddress,

    netTotal: Number(row.net_total ?? 0),
    vatTotal: Number(row.vat_total ?? 0),
    grossTotal: Number(row.gross_total ?? 0),

    lines: attached.lines,

    correctedInvoiceNumber: correctedNumber,
    correctionReason: row.correction_reason ?? undefined,
    ...(correctedGtu.length ? { correctedInvoiceGtu: correctedGtu } : {}),
    ...(correctedLines.length ? { correctedInvoiceLines: correctedLines } : {}),
    ...correctionStatesFields(row),
    ...correctionGtuSourceFields(row),
    ...(row.invoice_kind === 'correction' ? { correctionCause: correctionCauseOf(row.correction_cause) } : {}),
    ksefNumber: row.ksef_number ?? undefined,
    annotations: annotationsFromFa3(row.fa3_data),
    ...contentFlags,
    ...(lineProblems.length ? { importedLineAmountProblems: lineProblems } : {}),
  };
}

/**
 * S-01: korekta „przed/po” ma na wierszu pozycje w stanie PO (tak zapisuje je
 * `createCorrectionInvoiceAction`), a oba stany leżą w kopercie
 * `special_data.correctionData` (A4b). JPK liczy z nich różnicę stawek, tak
 * jak faktura korygująca w KSeF. Brak kopert: odmowa w `amountsOf`, nie stan po.
 */
function correctionStatesFields(row: InvoiceRow): Pick<JpkInvoice, 'correctionStates' | 'correctionStatesMissing'> {
  if (row.invoice_kind !== 'correction' || row.correction_type !== 'before_after') return {};
  const envelope = correctionEnvelope(row);
  const states = correctionStatesOf(envelope?.linesBefore, envelope?.linesAfter);
  return states ? { correctionStates: states } : { correctionStatesMissing: true };
}

/** D35: przyczyna korekty z kolumny (00222, 00293); wartość spoza listy to „nieznana”. */
const correctionCauseOf = (value: string | null | undefined): JpkInvoice['correctionCause'] => przyczynaKorekty(value);

/** Koperta korekty FaktWay (`special_data.correctionData`, A4b) albo `undefined`. */
function correctionEnvelope(row: InvoiceRow): Record<string, unknown> | undefined {
  const data = isRecordJson(row.special_data) ? row.special_data.correctionData : undefined;
  return isRecordJson(data) ? data : undefined;
}

/**
 * Krok 2.6, część 2b-3: rodzaj korekty i jej stany z koperty, z oznaczeniami
 * GTU pozycji (koperta niesie kody pozycji faktury korygowanej), do oznaczeń GTU
 * wiersza korekty w JPK_V7M (`gtuOfCorrection`). Brak albo nieczytelna koperta:
 * stan `null`, czyli FaktWay nie wie, których pozycji korekta dotyczy.
 */
function correctionGtuSourceFields(row: InvoiceRow): Pick<JpkInvoice, 'correctionGtuSource'> {
  if (row.invoice_kind !== 'correction') return {};
  const type = row.correction_type;
  if (type !== 'cancellation' && type !== 'before_after' && type !== 'amount_change') return {};
  const envelope = correctionEnvelope(row);
  const before = envelopeLines(envelope?.linesBefore);
  const states = type === 'before_after' ? correctionStatesOf(envelope?.linesBefore, envelope?.linesAfter) : null;
  return {
    correctionGtuSource: {
      correctionType: type,
      linesBefore: states?.before ?? (before ? jpkLines(before, before.map(lineAmounts)) : null),
      linesAfter: type === 'before_after' ? states?.after ?? null : null,
    },
  };
}

/** Pozycja stanu korekty z koperty z numerem pozycji (`ordinal` albo kolejność). */
type EnvelopeLine = InvoiceLine & { position: number };

/**
 * Pozycje stanu korekty z koperty (z kwotami z zapisu stanu przed,
 * `recordedAmounts`, i ceną brutto pozycji od brutto) albo `null`, gdy koperta
 * ich nie ma albo są nieczytelne.
 */
function envelopeLines(raw: unknown): EnvelopeLine[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const lines: EnvelopeLine[] = [];
  for (const [i, item] of raw.entries()) {
    if (!isRecordJson(item)) return null;
    const quantity = Number(item.quantity);
    const unitPriceNet = Number(item.unitPriceNet);
    const vatRate = String(item.vatRate ?? '');
    if (!Number.isFinite(quantity) || !Number.isFinite(unitPriceNet) || !vatRate) return null;
    const recorded = isRecordJson(item.recordedAmounts) ? item.recordedAmounts : undefined;
    const recordedAmounts = recorded && [recorded.netAmount, recorded.vatAmount, recorded.grossAmount].every((v) => typeof v === 'number' && Number.isFinite(v))
      ? { netAmount: recorded.netAmount as number, vatAmount: recorded.vatAmount as number, grossAmount: recorded.grossAmount as number }
      : undefined;
    lines.push({
      position: typeof item.ordinal === 'number' ? item.ordinal : i + 1,
      name: typeof item.name === 'string' ? item.name : '',
      unit: typeof item.unit === 'string' ? item.unit : 'szt.',
      quantity,
      unitPriceNet,
      vatRate: vatRate as InvoiceLine['vatRate'],
      ...(recordedAmounts ? { recordedAmounts } : {}),
      // Faktura liczona od brutto w kopercie bez kwot zapisu: kwoty od ceny brutto, jak w pliku FA(3) KOR.
      ...(typeof item.unitPriceGross === 'number' && item.unitPriceGross > 0 ? { unitPriceGross: item.unitPriceGross } : {}),
      // Krok 2.6, część 2b-3: GTU pozycji faktury korygowanej z koperty (tylko kod z listy).
      ...(isGtuCode(item.gtuCode) ? { gtuCode: item.gtuCode } : {}),
    });
  }
  return lines;
}

function jpkLines(lines: EnvelopeLine[], amounts: ReadonlyArray<{ netAmount: number; vatAmount: number }>): JpkInvoiceLine[] {
  return lines.map((line, i) => ({
    position: line.position,
    name: line.name,
    unit: line.unit,
    quantity: line.quantity,
    unitPriceNet: line.unitPriceNet,
    ...(line.unitPriceGross !== undefined ? { unitPriceGross: line.unitPriceGross } : {}),
    netAmount: amounts[i]!.netAmount,
    vatRate: line.vatRate,
    vatAmount: amounts[i]!.vatAmount,
    ...(isGtuCode(line.gtuCode) ? { gtuCode: line.gtuCode } : {}),
  }));
}

/**
 * Stany korekty „przed/po” z koperty z kwotami jak w pliku FA(3) KOR
 * (`correctionStateAmounts`): stan przed z kwot zapisu faktury korygowanej,
 * pozycja bez zmian z tymi samymi kwotami w stanie po. Koperta sprzed zapisu
 * kwot (bez `recordedAmounts`) liczy stan przed od ilości × ceny.
 */
export function correctionStatesOf(rawBefore: unknown, rawAfter: unknown): { before: JpkInvoiceLine[]; after: JpkInvoiceLine[] } | null {
  const before = envelopeLines(rawBefore);
  const after = envelopeLines(rawAfter);
  if (!before || !after) return null;
  const amounts = correctionStateAmounts(before, after);
  return { before: jpkLines(before, amounts.before), after: jpkLines(after, amounts.after) };
}

/** Kurs z faktury w walucie obcej (`fa3_data.exchangeRate.rate`, krok 2.1, D56): brak albo zły kurs to brak klucza. */
function exchangeRateOf(fa3: Json | null): { exchangeRate?: number } {
  const rate = isRecordJson(fa3) && isRecordJson(fa3.exchangeRate) ? fa3.exchangeRate.rate : undefined;
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? { exchangeRate: rate } : {};
}

/** Adnotacje z `fa3_data.annotations` (#60, #75, #79; C5b: import KSeF) — JPK_FA: P_16–P_19C. */
export function annotationsFromFa3(fa3: Json | null): JpkInvoice['annotations'] {
  if (!fa3 || typeof fa3 !== 'object' || Array.isArray(fa3)) return undefined;
  return jpkAnnotationsFromJson((fa3 as Record<string, unknown>).annotations);
}

const isRecordJson = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * C5b: flagi treści z pliku KSeF dla `amountsOf` — wspólne dla pobierania
 * danych eksportu i gotowości paczki (`jpk-fa-readiness`). Przyjmuje
 * `fa3_data` albo jego pola wybrane aliasami.
 */
export function importedContentFlags(
  origin: string | null | undefined,
  fa3: unknown,
): Pick<JpkInvoice,
  'importedAnnotationsMissing' | 'importedAnnotationProblems' | 'importedSaleDateUnclear' | 'importedSaleDays' | 'ksefMarkers' |
  'importedLineAmountProblems' | 'importedTotalsUnknown'> {
  const o = isRecordJson(fa3) ? fa3 : {};
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : []);
  const problems = strings(o.annotationProblems);
  const lineProblems = strings(o.lineAmountProblems);
  const fileMarkers = isRecordJson(o.ksefMarkers) ? (o.ksefMarkers as Fa3Markers) : undefined;
  // Krok 1.2: faktura do paragonu wystawiona w FaktWay (`fa3_data.receipt`) ma
  // w pliku KSeF `Fa/FP` = 1 jak FP z importu, więc to samo oznaczenie: JPK_V7M
  // wykazuje ją typem dokumentu FP bez podatku należnego (art. 109 ust. 3d),
  // a JPK_FA i CSV, które nie mają oznaczenia FP, odmawiają.
  const markers = isReceiptInvoiceFa3(o) ? { ...fileMarkers, fp: true as const } : fileMarkers;
  const saleDates = isRecordJson(o.saleDates) ? o.saleDates : undefined;
  const saleDays = saleDates ? dniPozycji(saleDates) : undefined;
  return {
    ...(origin === 'ksef_import' && !isRecordJson(o.annotations) ? { importedAnnotationsMissing: true } : {}),
    ...(problems.length ? { importedAnnotationProblems: problems } : {}),
    ...(saleDates?.unclear === true ? { importedSaleDateUnclear: true } : {}),
    ...(saleDays ? { importedSaleDays: saleDays } : {}),
    ...(markers ? { ksefMarkers: markers } : {}),
    // C5c: kwoty pozycji z pliku KSeF nieprzeniesione wiernie (ceny brutto, VAT od sumy stawki).
    ...(lineProblems.length ? { importedLineAmountProblems: lineProblems } : {}),
    ...(o.lineAmountTotalsUnknown === true ? { importedTotalsUnknown: true } : {}),
  };
}

/**
 * C5c: pola pozycji z pliku KSeF (`fa3_data.ksefLineFields`) do pozycji JPK
 * po numerze pozycji. Pozycja bez pary — powód zatrzymania (JPK nie zapisze
 * wyliczonego netto zamiast ceny brutto z pliku).
 */
export function attachKsefLineFields(
  lines: JpkInvoiceLine[],
  fa3: unknown,
): { lines: JpkInvoiceLine[]; problems: string[] } {
  const raw = isRecordJson(fa3) && Array.isArray(fa3.ksefLineFields) ? fa3.ksefLineFields : null;
  if (!raw) return { lines, problems: [] };
  const byOrdinal = new Map<number, Omit<KsefLineFields, 'ordinal'>>();
  for (const item of raw) {
    if (!isRecordJson(item) || typeof item.ordinal !== 'number') continue;
    const { ordinal, ...fields } = item as unknown as KsefLineFields;
    byOrdinal.set(ordinal, fields);
  }
  const problems: string[] = [];
  const out = lines.map((line) => {
    const fields = byOrdinal.get(line.position);
    if (!fields) problems.push(`pozycja ${line.position} bez pól z pliku KSeF`);
    return fields ? { ...line, ksefFields: fields } : line;
  });
  return { lines: out, problems };
}

/**
 * W9 (C5a): import historii KSeF zapisuje korektę, zaliczkę i ROZ jako
 * `invoice_kind = regular` (bez powiązań), a rodzaj z pliku zostaje
 * w `invoice_type`. JPK nie może ich policzyć jak zwykłej sprzedaży.
 */
function importedDocumentType(row: Pick<WierszOkresuVat, 'invoice_kind' | 'invoice_type'>): JpkInvoice['importedDocumentType'] {
  if (row.invoice_kind !== 'regular') return undefined;
  const type = (row.invoice_type ?? '').toUpperCase();
  return type === 'KOR' || type === 'ZAL' || type === 'ROZ' ? type : undefined;
}

function mapInvoiceKind(
  kind: string | null,
): JpkInvoice['invoiceType'] {
  switch (kind) {
    case 'correction':
      return 'correction';
    case 'advance':
      return 'advance';
    case 'final':
      return 'final';
    default:
      return 'regular';
  }
}

function mapDbLineItemToJpk(item: LineItemRow): JpkInvoiceLine {
  return {
    position: item.ordinal,
    name: item.name ?? '',
    unit: item.unit ?? 'szt.',
    quantity: Number(item.quantity ?? 1),
    unitPriceNet: Number(item.unit_price_net ?? 0),
    netAmount: Number(item.net_amount ?? 0),
    vatRate: String(item.vat_rate ?? '23'),
    vatAmount: item.vat_amount == null ? undefined : Number(item.vat_amount),
  };
}

function linesFromFa3Data(fa3: Json | null): JpkInvoiceLine[] {
  if (!fa3 || typeof fa3 !== 'object' || Array.isArray(fa3)) return [];
  const rawLines = (fa3 as Record<string, unknown>).lines;
  if (!Array.isArray(rawLines)) return [];
  const pricesGross = (fa3 as Record<string, unknown>).pricesGross === true;

  const out: JpkInvoiceLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line || typeof line !== 'object' || Array.isArray(line)) continue;
    const o = line as Record<string, unknown>;
    out.push({
      position:
        typeof o.ordinal === 'number' && Number.isFinite(o.ordinal)
          ? o.ordinal
          : i + 1,
      name: typeof o.name === 'string' ? o.name : '',
      unit: typeof o.unit === 'string' ? o.unit : 'szt.',
      quantity:
        typeof o.quantity === 'number' && Number.isFinite(o.quantity)
          ? o.quantity
          : Number(o.quantity) || 1,
      unitPriceNet:
        typeof o.unitPriceNet === 'number' && Number.isFinite(o.unitPriceNet)
          ? o.unitPriceNet
          : Number(o.unitPriceNet) || 0,
      netAmount:
        typeof o.netAmount === 'number' && Number.isFinite(o.netAmount)
          ? o.netAmount
          : Number(o.netAmount) || 0,
      vatRate: String(o.vatRate ?? '23'),
      vatAmount:
        typeof o.vatAmount === 'number' && Number.isFinite(o.vatAmount) ? o.vatAmount : undefined,
      // Krok 2.6, część 2b-2: GTU pozycji z dokumentu faktury (JPK_V7M, `gtuOfRow`).
      // Kod spoza listy nie przeszedłby XSD FA(3), więc przyjęta faktura go nie ma.
      ...(isGtuCode(o.gtuCode) ? { gtuCode: o.gtuCode } : {}),
      // Faktura FaktWay w cenach brutto: JPK_FA podaje to, co faktura (P_9B, P_11A
      // zamiast netto, art. 106e ust. 8), jak wiersz importu od brutto (C5c).
      ...(pricesGross && typeof o.unitPriceGross === 'number' && typeof o.grossAmount === 'number'
        ? { ksefFields: { P_8B: Number(o.quantity) || 0, P_9B: o.unitPriceGross, P_11A: o.grossAmount } }
        : {}),
    });
  }
  return out;
}

export interface BuyerDataJson {
  name?: string;
  nip?: string;
  /** BuyerParty: numer VAT-UE z prefiksem kraju (nabywca z UE, AUD-70). */
  vatUeNumber?: unknown;
  address?: {
    addressLine1?: string;
    addressLine2?: string;
  };
  addressLine1?: string;
  addressLine2?: string;
}

function readBuyerDataJson(json: Json | null): BuyerDataJson {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return {};
  }
  return json as BuyerDataJson;
}

/** Numer VAT-UE z JSON-a — tylko poprawny (prefiks z listy UE, wzorzec FA(3)). */
function vatUeOf(value: unknown): ReturnType<typeof parseVatUe> {
  return typeof value === 'string' ? parseVatUe(value) : null;
}

// ============================================================================
// Helpers
// ============================================================================

function parseIssuerAddress(
  json: Json | null,
): JpkFaInputData['issuer']['address'] | undefined {
  if (!json) return undefined;

  if (typeof json === 'string') {
    const t = json.trim();
    return t ? { street: t, country: 'PL' } : undefined;
  }

  if (typeof json !== 'object' || Array.isArray(json)) return undefined;

  const a = json as Record<string, unknown>;
  const countryCode =
    typeof a.countryCode === 'string'
      ? a.countryCode.slice(0, 2).toUpperCase()
      : 'PL';
  const line1 =
    typeof a.addressLine1 === 'string' ? a.addressLine1 : undefined;
  const line2 =
    typeof a.addressLine2 === 'string' ? a.addressLine2 : undefined;

  let postCode: string | undefined;
  let city: string | undefined;
  if (line2) {
    const m = /^(\d{2}-\d{3})\s+(.+)$/.exec(line2.trim());
    if (m) {
      postCode = m[1];
      city = m[2].trim();
    } else {
      city = line2.trim();
    }
  }

  return {
    country: countryCode,
    street: line1,
    city,
    postCode,
  };
}

/** Adres nabywcy z `buyer_data` w jednej linii (KPiR w module księgowości, K7: K_5B). */
export function formatBuyerAddress(buyerData: BuyerDataJson): string {
  const nested = buyerData.address;
  if (nested && (nested.addressLine1 || nested.addressLine2)) {
    return [nested.addressLine1, nested.addressLine2].filter(Boolean).join(', ');
  }
  if (buyerData.addressLine1 || buyerData.addressLine2) {
    return [buyerData.addressLine1, buyerData.addressLine2]
      .filter(Boolean)
      .join(', ');
  }
  return '';
}
