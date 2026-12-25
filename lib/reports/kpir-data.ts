import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { outgoingRowsToPln } from '@/lib/exports/currency-guard';
import { assertKsefExpensesReadyForPln } from '@/lib/expenses/ksef-currency-review';
import { filterExpensesForKsefEnvironment } from '@/lib/expenses/ksef-environment';
import { assertOcrExpensesReadyForPln } from '@/lib/expenses/ocr-currency-review';
import { brakiPojazdow, czytajPojazdyZUe } from '@/lib/expenses/pojazd-z-ue';
import { kosztyBezSrodkow } from '@/lib/expenses/srodek-trwaly-dane';
import { sprawdzDubleKosztow, ZdublowanyKosztError } from '@/lib/expenses/jeden-koszt-dokumentu';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { RECEIPT_REVENUE_COLUMNS, ReceiptInvoiceRevenueError, receiptInvoiceNumbers, receiptRevenueRow } from '@/lib/invoices/receipt-revenue-guard';
import { fetchSettledAdvancesNet } from '@/lib/invoices/settled-advances';
import { assertAcceptedInvoiceEnvironmentComplete } from '@/lib/ksef/accounting-provenance';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import type { PageContext } from '@/lib/supabase/page-context';

/**
 * Odczyt KPiR za miesiąc (`/reports/kpir`) — wyjęty ze strony do funkcji
 * (plan Finora §9, E8), żeby testy pilnowały danych, a nie znaczników.
 * Logika 1:1 jak dotąd w stronie:
 *
 * - środowisko KSeF najpierw (`requireConfiguredKsefEnvironment`), potem
 *   kontrola proweniencji przyjętych faktur okresu — obie RZUCAJĄ;
 * - koszty: `is_deductible = true`, pełne strony, filtr środowiska KSeF,
 *   koszt KSeF w walucie obcej zatrzymuje raport (C-11) — baner, nie kwoty;
 *   ten sam dokument kosztu dwa razy (zdjęcie i Skrzynka KSeF) też (FZ-022),
 *   i koszt ze zdjęcia w walucie bez potwierdzonych złotych (FZ-042);
 * - przychody: sprzedaż przyjęta w aktywnym środowisku, waluta PLN, a ROZ
 *   liczy tylko resztę ponad zaliczki (`fetchSettledAdvancesNet`).
 *
 * Domyślny okres to miesiąc „dziś” w Polsce (§2.4 pkt 10); granice
 * z arytmetyki UTC, bez strefy procesu.
 */

export type { KpirExpenseRow, KpirInvoiceRow, KpirTotals } from '@/lib/reports/kpir-totals';
export { kpirInvoiceRevenue, kpirTotals } from '@/lib/reports/kpir-totals';
import type { KpirExpenseRow, KpirInvoiceRow } from '@/lib/reports/kpir-totals';

export interface KpirSearchParams {
  month?: string;
  year?: string;
}

export interface KpirData {
  month: number;
  year: number;
  /** RRRR-MM-01 */
  periodStart: string;
  /** Ostatni dzień miesiąca, RRRR-MM-DD. */
  periodEnd: string;
  expenses: KpirExpenseRow[];
  invoices: KpirInvoiceRow[];
  /** Waluty nie do potwierdzenia (także koszt bez złotych, FZ-042), FP albo ten sam dokument kosztu dwa razy: raport wstrzymany (bez tabeli). */
  currencyBlocked: string | null;
  /** Zaliczek ROZ nie dało się odczytać: baner nad tabelą. */
  settledError: string | null;
}

function clampMonth(m: number): number {
  if (!Number.isFinite(m)) return 1;
  return Math.min(12, Math.max(1, Math.floor(m)));
}

function clampYear(y: number, fallback: number): number {
  if (!Number.isFinite(y)) return fallback;
  const yi = Math.floor(y);
  if (yi < 2000 || yi > 2100) return fallback;
  return yi;
}

/** Miesiąc i granice okresu z parametrów adresu; domyślnie miesiąc „dziś” w Polsce. */
export function resolveKpirPeriod(sp: KpirSearchParams, now: Date = new Date()) {
  const today = todayInWarsaw(now);
  const nowYear = Number(today.slice(0, 4));
  const month = clampMonth(Number(sp.month ?? Number(today.slice(5, 7))));
  const year = clampYear(Number(sp.year ?? nowYear), nowYear);
  const periodStart = `${year}-${String(month).padStart(2, '0')}-01`;
  const periodEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { month, year, periodStart, periodEnd };
}

export async function getKpirData(
  supabase: PageContext['supabase'],
  tenantId: string,
  sp: KpirSearchParams,
  now: Date = new Date(),
): Promise<KpirData> {
  const environment = requireConfiguredKsefEnvironment();
  const { month, year, periodStart, periodEnd } = resolveKpirPeriod(sp, now);

  await assertAcceptedInvoiceEnvironmentComplete(supabase, {
    tenantId, periodStart, periodEnd, direction: 'outgoing', environment,
  });

  const expenses = await readCompletePagesByKey('expenses', ({ afterId, limit, count, head }) => {
    let query = supabase
      .from('expenses')
      .select('*', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('is_deductible', true)
      .gte('issue_date', periodStart)
      .lte('issue_date', periodEnd);
    if (afterId !== null) query = query.gt('id', afterId);
    return query.order('id', { ascending: true }).limit(limit);
  });
  // Z-093: samochód z innego kraju UE jest poza KPiR, a dopóki czeka na rozliczenie, wstrzymuje raport.
  // Te same granice co odczyt kosztów wyżej: `issue_date` od periodStart do periodEnd włącznie.
  const pojazdy = await czytajPojazdyZUe(supabase, tenantId, periodStart, periodEnd);
  const [pojazdCzeka] = await brakiPojazdow(supabase, tenantId, pojazdy);
  const pojazdyIds = new Set(pojazdy.map((p) => p.expenseId));
  const doKpir = (await filterExpensesForKsefEnvironment(
    supabase, tenantId, environment, expenses,
  )).filter((e) => !pojazdyIds.has(e.id));
  // Z-106: tak samo zakup powyżej 10 000 zł, który czeka na decyzję, i środek trwały. Koszty czyta `select('*')`, więc wiersz ma też `categorization_method`.
  const { koszty: visibleExpenses, braki: [drogiCzeka] } = await kosztyBezSrodkow(supabase, tenantId, doKpir);
  visibleExpenses.sort((a, b) =>
    a.issue_date.localeCompare(b.issue_date) || a.id.localeCompare(b.id));

  // C-11: koszt KSeF w walucie obcej wchodzi do KPiR dopiero z przeglądem
  // i śladem kursu; bez tego raport się zatrzymuje, zamiast liczyć EUR jak zł.
  let currencyError: string | null = null;
  try {
    await assertKsefExpensesReadyForPln(visibleExpenses, async (ids) => {
      const { data, error } = await supabase
        .from('invoices')
        .select('id, currency')
        .eq('tenant_id', tenantId)
        .in('id', ids);
      if (error) throw new Error('Nie można sprawdzić walut faktur KSeF');
      return new Map((data ?? []).map((row) => [row.id as string, row.currency as string | null]));
    });
  } catch (error) {
    currencyError = error instanceof Error ? error.message : 'Nie można potwierdzić walut kosztów KSeF';
  }

  // FZ-042: koszt ze zdjęcia w walucie bez potwierdzonych złotych też zatrzymuje raport.
  try {
    assertOcrExpensesReadyForPln(visibleExpenses);
  } catch (error) {
    currencyError ??= error instanceof Error ? error.message : 'Nie można potwierdzić walut kosztów';
  }

  const fetchedInvoices = await readCompletePagesByKey('invoices', ({ afterId, limit, count, head }) => {
    let query = supabase
      .from('invoices')
      .select(
        `id, internal_number, issue_date, sale_date, gross_total, net_total, buyer_data, invoice_kind, advance_invoice_ids, currency, fx_rate:fa3_data->exchangeRate, fx_lines:fa3_data->lines, ${RECEIPT_REVENUE_COLUMNS}`,
        count ? { count: 'exact', head } : undefined,
      )
      .eq('tenant_id', tenantId)
      .eq('direction', 'outgoing')
      .eq('ksef_status', 'accepted')
      .eq('ksef_environment', environment)
      .gte('issue_date', periodStart)
      .lte('issue_date', periodEnd);
    if (afterId !== null) query = query.gt('id', afterId);
    return query.order('id', { ascending: true }).limit(limit);
  });
  fetchedInvoices.sort((a, b) =>
    a.issue_date.localeCompare(b.issue_date) || a.id.localeCompare(b.id));

  // Krok 2.1 (D56): faktura w walucie obcej z kursem z faktury wchodzi w złotych; bez kursu odmowa.
  let invoices = fetchedInvoices;
  let outgoingCurrencyError: string | null = null;
  try {
    invoices = outgoingRowsToPln(fetchedInvoices);
  } catch (error) {
    outgoingCurrencyError = error instanceof Error ? error.message : 'Nie można potwierdzić walut sprzedaży';
  }
  // Krok 1.2 (ustalenie 1 z #509): FP nie jest sprzedażą do policzenia, bo sprzedaż
  // z paragonu weszła raportem z kasy. Miesiąc z FP: raport wstrzymany z numerem
  // faktury (strona pokazuje link do niej), bez kwot.
  const receiptNumbers = receiptInvoiceNumbers(invoices.map(receiptRevenueRow));
  const receiptError = receiptNumbers.length > 0 ? new ReceiptInvoiceRevenueError(receiptNumbers).message : null;
  // FZ-022: ten sam dokument wśród kosztów dwa razy (np. zdjęcie i ta sama
  // faktura ze Skrzynki KSeF) to podwójny koszt: raport wstrzymany z numerem.
  // Z-077: tak samo podejrzenie bez odpowiedzi klienta. Błąd odczytu odpowiedzi rzuca dalej.
  const duplicateError = await sprawdzDubleKosztow(supabase, tenantId, doKpir).then(
    () => null,
    (error: unknown) => {
      if (error instanceof ZdublowanyKosztError) return error.message;
      throw error;
    },
  );
  const currencyBlocked = pojazdCzeka?.komunikat ?? drogiCzeka?.komunikat ?? currencyError ?? duplicateError ?? outgoingCurrencyError ?? receiptError;

  // ROZ niesie pełną wartość zamówienia — przychód liczy tylko resztę ponad
  // zaliczki, które KPiR już ma (`kpirRevenueNet`). Bez tej sumy przychód
  // z ROZ byłby zawyżony — błąd idzie na baner nad tabelą.
  let settledError: string | null = null;
  let settled = new Map<string, number>();
  if (!currencyBlocked) {
    try {
      settled = await fetchSettledAdvancesNet(supabase, tenantId, invoices);
    } catch (e) {
      settledError = e instanceof Error ? e.message : 'Nie można odczytać zaliczek';
    }
  }
  const invoiceRows: KpirInvoiceRow[] = invoices.map((inv) => ({
    ...inv,
    settled_advances_net: settled.get(inv.id) ?? null,
  }));

  return {
    month, year, periodStart, periodEnd,
    expenses: visibleExpenses,
    invoices: invoiceRows,
    currencyBlocked,
    settledError,
  };
}
