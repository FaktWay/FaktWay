import { readCompletePages } from '@/lib/accounting/read-complete-pages';
import { documentKey, nip10 } from '@/lib/expenses/document-identity';
import { kpirCostAmount } from '@/lib/categorization/kpir-cost';
import { KSEF_INVOICE_CATEGORY, KSEF_INVOICE_COST_SOURCE } from '@/lib/dashboard/ksef-invoice-cost';
import { assertKsefExpensesReadyForPln } from '@/lib/expenses/ksef-currency-review';
import { assertOcrExpensesReadyForPln } from '@/lib/expenses/ocr-currency-review';
import { stanyPojazdow } from '@/lib/expenses/pojazd-z-ue';
import { srodkiTrwale, type KosztDoProgu } from '@/lib/expenses/srodek-trwaly-dane';
import { kosztyZObcymVat } from '@/lib/expenses/zakup-z-zagranicy';
import { sprawdzDubleKosztow, sprawdzPodejrzenia, type KosztZId } from '@/lib/expenses/jeden-koszt-dokumentu';
import { filterExpensesForKsefEnvironment } from '@/lib/expenses/ksef-environment';
import { costDocumentType, documentAllowsVatDeduction } from '@/lib/expenses/vat-deduction-document';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import type { PageContext } from '@/lib/supabase/page-context';
import { roundToCents } from '@/lib/xml/invoice-calculator';

export { costHref, isKsefInvoiceCost, KSEF_INVOICE_CATEGORY, KSEF_INVOICE_COST_SOURCE } from '@/lib/dashboard/ksef-invoice-cost';

/**
 * Koszty — dwie drogi odczytu, obie tutaj:
 *
 * 1. `getCosts` — WYDATKI jak w KPiR (plan Finora §2.4 pkt 12), ta sama
 *    droga co eksport (`fetchExpensesForExport`): `expenses` z
 *    `is_deductible = true` w zakresie dat → `readCompletePages` →
 *    `filterExpensesForKsefEnvironment` → `assertKsefExpensesReadyForPln`.
 *    Czytają ją ekrany tabeli wydatków i Skrzynki (rozliczenie klienta).
 * 2. `getCostsWithKsefPurchases` — PEŁNE koszty kart Pulpitu, Przepływów
 *    i Analiz (PLAN-PRAWDZIWE-DANE E10, decyzja Bartosza D-K 23.10.2026):
 *    wydatki z drogi 1 plus faktury zakupu z KSeF, do których wydatku nie ma
 *    (archiwum z historii KSeF, faktura ze Skrzynki przed utworzeniem
 *    wydatku). Faktura i jej wydatek to JEDEN koszt (00121) — liczy się
 *    wydatek. KPiR, JPK, eksporty i tabela `expenses` się nie zmieniają.
 */

export interface CostEntry {
  id: string;
  issueDate: string;
  /**
   * Źródło wydatku (`ksef_inbox` = faktura ze skrzynki KSeF) — P9 liczy z niego
   * koszty skrzynki. Faktura zakupu z KSeF bez wydatku: `KSEF_INVOICE_COST_SOURCE`
   * (`id` to wtedy id faktury, nie wydatku — `costHref`).
   */
  source: string;
  sellerNip: string | null;
  sellerName: string | null;
  /** Koszt jak w KPiR: `kpirCostAmount` (netto + VAT bez prawa do odliczenia). */
  cost: number;
  /** Wypływ pieniędzy: `gross_amount` z tego samego wiersza. */
  outflow: number;
  /**
   * VAT do odliczenia: `vat_deductible_amount` tylko dla dokumentów, które
   * dają odliczenie (`documentAllowsVatDeduction`, ta sama reguła co
   * JPK_V7M: rodzaj i data wystawienia), inaczej 0. Dokument z VAT innego
   * kraju (odpowiedź przy koszcie, Z-101) też daje 0, jak w JPK_V7M (Z-142).
   */
  vatDeductible: number;
  /**
   * Plan Finora P10 (analiza kosztów): kategoria z `category_label` (`null`,
   * gdy wydatek jej nie ma), VAT naliczony z dokumentu (`vat_amount`, bez
   * reguły odliczenia) i czy wydatek jest opisany (`is_reviewed`).
   */
  categoryLabel: string | null;
  vat: number;
  /** Numer dokumentu (faktura, paragon) — lista operacji na `/przeplywy`. */
  documentNumber: string | null;
  /**
   * Czy wydatek zatwierdzono (dane z OCR i KSeF czekają na akceptację).
   * Faktura z KSeF bez wydatku: `false`, ale nie jest „do opisania” — nie ma
   * czego opisać w Wydatkach (`isKsefInvoiceCost` rozstrzyga przed tym polem).
   */
  isReviewed: boolean;
}

/**
 * Komunikat `filterExpensesForKsefEnvironment`, gdy nie da się ODCZYTAĆ
 * faktur KSeF (błąd PostgREST-a). To awaria odczytu, nie brak uzgodnienia —
 * klient nie ma czego uzgadniać, więc dostaje inny tekst.
 */
const PROVENANCE_READ_FAILED = 'KSeF expense invoice provenance check is unavailable';

const EXPENSE_COLUMNS =
  'id, source, ksef_invoice_id, issue_date, seller_nip, seller_name, document_number, category_label, categorization_method, net_amount, vat_amount, gross_amount, vat_deductible_amount, document_type, is_reviewed, ocr_extracted_data, kpir_column';

/**
 * Koszty z zakresu `[from, toExclusive)` (daty RRRR-MM-DD), posortowane po
 * `issue_date`, potem `id`.
 *
 * Wyjątki (karta pokazuje ich treść klientowi, więc są po polsku):
 * - niepełny odczyt stron — komunikat z `readCompletePages`;
 * - błąd odczytu faktur KSeF przy sprawdzaniu środowiska — „Nie można
 *   sprawdzić środowiska kosztów KSeF” (oryginał w `cause`);
 * - koszt ze skrzynki KSeF bez uzgodnionego środowiska — „Koszty ze skrzynki
 *   KSeF wymagają uzgodnienia środowiska KSeF” (oryginał w `cause`);
 * - koszt KSeF w walucie obcej bez przeglądu i kursu —
 *   `KsefExpenseCurrencyNotSupportedError` bez zmian;
 * - ten sam dokument kosztu dwa razy (zdjęcie i Skrzynka KSeF) —
 *   `ZdublowanyKosztError` z numerem dokumentu (FZ-022);
 * - koszt ze zdjęcia w walucie bez potwierdzonych złotych —
 *   `KosztBezPotwierdzonychZlotychError` z numerem dokumentu (FZ-042).
 */
export async function getCosts(
  supabase: PageContext['supabase'],
  tenantId: string,
  range: { from: string; toExclusive: string },
): Promise<CostEntry[]> {
  const environment = requireConfiguredKsefEnvironment();

  const rows = await readCompletePages('Nie można odczytać kosztów', (from, to) =>
    supabase
      .from('expenses')
      .select(EXPENSE_COLUMNS, { count: 'exact' })
      .eq('tenant_id', tenantId)
      .eq('is_deductible', true)
      .gte('issue_date', range.from)
      .lt('issue_date', range.toExclusive)
      .order('id', { ascending: true })
      .range(from, to),
  );

  let visible: typeof rows;
  try {
    visible = await filterExpensesForKsefEnvironment(supabase, tenantId, environment, rows);
  } catch (cause) {
    // Funkcja wspólna z eksportem rzuca po angielsku; klient widzi ten tekst.
    if (cause instanceof Error && cause.message === PROVENANCE_READ_FAILED) {
      throw new Error('Nie można sprawdzić środowiska kosztów KSeF', { cause });
    }
    throw new Error('Koszty ze skrzynki KSeF wymagają uzgodnienia środowiska KSeF', { cause });
  }

  // C-11: koszt KSeF w walucie obcej bez przeglądu i kursu zatrzymuje kartę.
  await assertKsefExpensesReadyForPln(
    visible.map((row) => ({
      source: row.source,
      ksef_invoice_id: row.ksef_invoice_id,
      issue_date: row.issue_date,
      is_reviewed: row.is_reviewed === true,
      ocr_extracted_data: row.ocr_extracted_data ?? null,
    })),
    async (ids) => {
      const { data, error } = await supabase
        .from('invoices')
        .select('id, currency')
        .eq('tenant_id', tenantId)
        .in('id', ids);
      if (error) throw new Error('Nie można sprawdzić walut faktur KSeF');
      return new Map((data ?? []).map((row) => [row.id as string, row.currency as string | null]));
    },
  );

  // FZ-042: koszt ze zdjęcia w walucie bez potwierdzonych złotych zatrzymuje kartę.
  assertOcrExpensesReadyForPln(visible);

  // FZ-022: ta sama faktura ze zdjęcia (albo ręczna) i ze Skrzynki KSeF to dwa
  // koszty; karta zatrzymuje się z numerem dokumentu zamiast liczyć go dwa razy.
  // Z-077: tak samo przy podejrzeniu bez odpowiedzi klienta (numer zapisany inaczej, paragony z różną kwotą).
  await sprawdzDubleKosztow(supabase, tenantId, visible);

  visible.sort((a, b) =>
    a.issue_date.localeCompare(b.issue_date) || a.id.localeCompare(b.id));

  // Z-093: samochód z innego kraju UE to wydane pieniądze (`outflow`), ale nie koszt ani VAT do odliczenia.
  // Z-142: o odpowiedź „VAT innego kraju” pytamy tylko, gdy jest VAT do odliczenia; koszt w KPiR i wydatek od niej nie zależą.
  const [zUe, obcyVat] = await Promise.all([
    visible.length > 0 ? stanyPojazdow(supabase, tenantId) : new Map<string, never>(),
    visible.some((row) => Number(row.vat_deductible_amount ?? 0) !== 0) ? kosztyZObcymVat(supabase, tenantId) : new Set<string>(),
  ]);
  // Z-106: tak samo środek trwały i zakup powyżej 10 000 zł, który czeka na decyzję, ale VAT od nich się odlicza.
  const srodki = await srodkiTrwale(supabase, tenantId, visible.filter((row) => !zUe.has(row.id)));
  const pozaKosztami = (id: string) => zUe.has(id) || (srodki.get(id)?.stan ?? 'zwykly_koszt') !== 'zwykly_koszt';

  return visible.map((row) => ({
    id: row.id,
    issueDate: row.issue_date,
    source: String(row.source),
    sellerNip: typeof row.seller_nip === 'string' && row.seller_nip.trim()
      ? row.seller_nip.trim()
      : null,
    sellerName: typeof row.seller_name === 'string' && row.seller_name.trim()
      ? row.seller_name
      : null,
    // PIT bez zmian do odpowiedzi księgowej (krok 1.3): paragon z NIP z 2027 r. dalej netto.
    cost: pozaKosztami(row.id) ? 0 : kpirCostAmount(row),
    outflow: Number(row.gross_amount ?? 0),
    // Ta sama reguła co JPK_V7M: rodzaj (paragon z NIP ze zdjęcia z odczytu OCR) i data wystawienia.
    vatDeductible: !zUe.has(row.id) && !obcyVat.has(row.id) && documentAllowsVatDeduction({ documentType: costDocumentType(row), issueDate: row.issue_date, grossAmount: row.gross_amount })
      ? Number(row.vat_deductible_amount ?? 0)
      : 0,
    categoryLabel: typeof row.category_label === 'string' && row.category_label.trim()
      ? row.category_label.trim()
      : null,
    vat: Number(row.vat_amount ?? 0),
    documentNumber: typeof row.document_number === 'string' && row.document_number.trim()
      ? row.document_number.trim()
      : null,
    isReviewed: row.is_reviewed === true,
  }));
}

/**
 * Suma `cost` dla każdego klucza miesiąca `RRRR-MM` z `monthKeys`, w tej
 * samej kolejności, zaokrąglona do groszy. Koszt spoza kluczy jest pomijany.
 */
export function sumCostsByMonth(
  entries: readonly CostEntry[],
  monthKeys: readonly string[],
): number[] {
  const byMonth = new Map<string, number>();
  for (const entry of entries) {
    const key = entry.issueDate.slice(0, 7);
    byMonth.set(key, (byMonth.get(key) ?? 0) + entry.cost);
  }
  return monthKeys.map((key) => roundToCents(byMonth.get(key) ?? 0));
}

// ─── Pełne koszty kart: faktury zakupu z KSeF + wydatki (E10, D-K) ────────

/** Faktury zakupu z KSeF: Skrzynka i archiwum z historii (`processImportedInvoices`, `ksef_history`). */
const KSEF_PURCHASE_ORIGINS = ['ksef_inbox', 'ksef_import'];

/**
 * Nazwa sprzedawcy: `seller_data` (historia) albo metadane Skrzynki
 * (`fa3_data.seller`) — ścieżką JSON, bez czytania całego `fa3_data`.
 * Wydatki powiązane z fakturą (`ksef_invoice_id`) w tym samym zapytaniu —
 * osadzenie po kluczu obcym (jak `critical-alerts-monitor`), bez odczytu
 * na każdą setkę faktur.
 */
const PURCHASE_COLUMNS =
  'id, issue_date, internal_number, ksef_number, seller_nip, seller_data, ksef_seller_name:fa3_data->seller->>name, net_total, vat_total, gross_total, currency, linked_expenses:expenses!expenses_ksef_invoice_id_fkey(id)';

/** Tyle NIP-ów na jedno `.in()` — długość adresu PostgREST-a. */
const LOOKUP_CHUNK = 100;

/**
 * Faktura zakupu z KSeF w walucie obcej, do której nie ma jeszcze wydatku.
 * Kursu przy fakturze nie zapisujemy (Skrzynka ma tylko metadane), a kurs
 * NBP i przegląd kwot ma wydatek (`auto-categorize-inbox`) — bez niego nie
 * zgadujemy złotówek, karta stoi (wzór C-11). Wyjście dla klienta: wydatek
 * z tej faktury w Wydatkach (Skrzynka tworzy go po pobraniu; od chwili, gdy
 * istnieje, decyduje on i karta rusza). Wyjście operatora: cron
 * `inbox-backfill` ponawia kategoryzację faktur z `_pendingFullFetch`.
 */
export class KsefPurchaseCurrencyError extends Error {
  constructor(documentNumber: string, currency: string) {
    super(
      `Raport wstrzymany: faktura zakupu ${documentNumber} z KSeF jest w ${currency || 'nieznanej walucie'}. ` +
        'Sprawdź jej przeliczenie na złote w Wydatkach.',
    );
    this.name = 'KsefPurchaseCurrencyError';
  }
}

interface PurchaseRow {
  id: string;
  issue_date: string;
  internal_number: string | null;
  ksef_number: string | null;
  seller_nip: string | null;
  seller_data: unknown;
  ksef_seller_name: unknown;
  net_total: number | string | null;
  vat_total: number | string | null;
  gross_total: number | string | null;
  currency: string | null;
  /** Wydatki z `ksef_invoice_id` = ta faktura (00121: najwyżej jeden). */
  linked_expenses: Array<{ id: string }> | null;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

function purchaseNumber(row: PurchaseRow): string | null {
  return text(row.internal_number) ?? text(row.ksef_number);
}

function sellerNameOf(row: PurchaseRow): string | null {
  const data = row.seller_data;
  const fromData = data && typeof data === 'object' && !Array.isArray(data)
    ? text((data as Record<string, unknown>).name)
    : null;
  return fromData ?? text(row.ksef_seller_name);
}

/**
 * Faktury zakupu, które mają już wydatek — więc liczy się wydatek, nie faktura:
 *
 * - wydatek powiązany (`ksef_invoice_id`, 00121: najwyżej jeden na fakturę;
 *   osadzony w odczycie faktur), bez względu na `is_deductible` — wydatek
 *   wyłączony z kosztów (waluta do przeglądu, koszt prywatny) wyłącza też
 *   fakturę, jak w KPiR;
 * - ten sam dokument wpisany ręcznie albo z OCR, bez powiązania: ten sam NIP
 *   sprzedawcy i numer (numer faktury jest unikalny u wystawcy). Bez daty —
 *   OCR potrafi wziąć datę sprzedaży zamiast wystawienia. Zapytanie szuka
 *   NIP-u w zapisie 10 cyfr (tak zapisują OCR i Skrzynka); NIP wpisany ręcznie
 *   z kreskami nie zostanie rozpoznany i dokument policzy się dwa razy.
 */
async function purchasesWithExpense(
  supabase: PageContext['supabase'],
  tenantId: string,
  purchases: readonly PurchaseRow[],
): Promise<{ covered: Set<string>; koszty: KosztSprzedawcy[] }> {
  const covered = new Set<string>();
  const koszty: KosztSprzedawcy[] = [];
  for (const purchase of purchases) {
    if ((purchase.linked_expenses?.length ?? 0) > 0) covered.add(purchase.id);
  }

  const byDocument = new Map<string, string[]>();
  for (const purchase of purchases) {
    if (covered.has(purchase.id)) continue;
    const nip = nip10(purchase.seller_nip);
    const number = documentKey(purchaseNumber(purchase));
    if (!nip || !number) continue;
    const key = `${nip}|${number}`;
    byDocument.set(key, [...(byDocument.get(key) ?? []), purchase.id]);
  }
  const nips = [...new Set([...byDocument.keys()].map((key) => key.slice(0, 10)))];
  for (let start = 0; start < nips.length; start += LOOKUP_CHUNK) {
    const chunk = nips.slice(start, start + LOOKUP_CHUNK);
    const rows = await readCompletePages('Nie można odczytać kosztów', (from, to) =>
      supabase
        .from('expenses')
        .select('id, seller_nip, document_number, issue_date, source, ksef_invoice_id, document_type, gross_amount, vat_deductible_amount, kpir_column, ocr_extracted_data, is_deductible', { count: 'exact' })
        .eq('tenant_id', tenantId)
        .is('ksef_invoice_id', null)
        .in('seller_nip', chunk)
        .order('id', { ascending: true })
        .range(from, to),
    );
    koszty.push(...(rows as KosztSprzedawcy[]));
    for (const row of rows) {
      const nip = nip10(row.seller_nip);
      const number = documentKey(row.document_number);
      if (!nip || !number) continue;
      for (const id of byDocument.get(`${nip}|${number}`) ?? []) covered.add(id);
    }
  }
  return { covered, koszty };
}

/** Koszt spoza KSeF sprzedawcy, od którego jest faktura z KSeF bez wydatku. */
type KosztSprzedawcy = KosztZId & { issue_date: string; is_deductible: boolean };

/** Faktura z KSeF bez wydatku w postaci do porównania z kosztami (Z-077). */
const jakKoszt = (row: PurchaseRow): KosztZId => ({
  id: row.id,
  source: 'ksef_inbox',
  ksef_invoice_id: row.id,
  seller_nip: row.seller_nip,
  document_number: purchaseNumber(row),
  issue_date: row.issue_date,
  gross_amount: row.gross_total,
});

/**
 * Faktura zakupu jako koszt — tak, jak zaksięgowałaby ją Skrzynka
 * (`auto-categorize-inbox`): czynny podatnik odlicza VAT (koszt = netto),
 * firma zwolniona podmiotowo nie (koszt = brutto, `kpirCostAmount`).
 * Korekta ma kwoty różnicy ze znakiem — koszt i wypływ wychodzą ujemne.
 */
function purchaseCost(row: PurchaseRow, vatExempt: boolean): CostEntry {
  const net = Number(row.net_total ?? 0);
  const vat = Number(row.vat_total ?? 0);
  const vatDeductible = vatExempt ? 0 : vat;
  return {
    id: row.id,
    issueDate: row.issue_date,
    source: KSEF_INVOICE_COST_SOURCE,
    sellerNip: text(row.seller_nip),
    sellerName: sellerNameOf(row),
    cost: kpirCostAmount({ net_amount: net, vat_amount: vat, vat_deductible_amount: vatDeductible, document_type: 'invoice' }),
    outflow: Number(row.gross_total ?? 0),
    vatDeductible,
    categoryLabel: KSEF_INVOICE_CATEGORY,
    vat,
    documentNumber: purchaseNumber(row),
    isReviewed: false,
  };
}

/**
 * PEŁNE koszty z zakresu `[from, toExclusive)` dla kart Pulpitu, Przepływów
 * i Analiz (E10, D-K) — jedna definicja:
 *
 * - wydatki jak w KPiR (`getCosts`: ręczne, OCR, import, ze Skrzynki);
 * - faktury zakupu z KSeF w aktywnym środowisku (`direction = 'incoming'`,
 *   przyjęte, pochodzenie Skrzynka albo historia), do których nie ma
 *   wydatku (`purchasesWithExpense`): kategoria „Faktury z KSeF”, koszt
 *   netto do wyniku (`cost`), brutto do przepływów (`outflow`); powyżej
 *   10 000 zł koszt 0, jak czekający wydatek (Z-106).
 *
 * Posortowane po dacie dokumentu, potem `id`. Wyjątki kart jak w `getCosts`
 * oraz `KsefPurchaseCurrencyError` (faktura w walucie obcej bez wydatku).
 * `czytajZwolnienie`: Pulpit podaje odczyt pamiętany na żądanie.
 */
export async function getCostsWithKsefPurchases(
  supabase: PageContext['supabase'],
  tenantId: string,
  range: { from: string; toExclusive: string },
  czytajZwolnienie: typeof readTenantVatExemption = readTenantVatExemption,
): Promise<CostEntry[]> {
  const environment = requireConfiguredKsefEnvironment();
  const [expenses, purchases] = await Promise.all([
    getCosts(supabase, tenantId, range),
    readCompletePages<PurchaseRow>('Nie można odczytać faktur zakupu z KSeF', (from, to) =>
      supabase
        .from('invoices')
        .select(PURCHASE_COLUMNS, { count: 'exact' })
        .eq('tenant_id', tenantId)
        .eq('direction', 'incoming')
        .eq('ksef_status', 'accepted')
        .eq('ksef_environment', environment)
        .in('origin', KSEF_PURCHASE_ORIGINS)
        .gte('issue_date', range.from)
        .lt('issue_date', range.toExclusive)
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ]);
  if (purchases.length === 0) return expenses;

  const { covered, koszty } = await purchasesWithExpense(supabase, tenantId, purchases);
  const remaining = purchases.filter((purchase) => !covered.has(purchase.id));
  if (remaining.length === 0) return expenses;

  // C-11: bez kursu przy fakturze nie zgadujemy złotówek.
  const foreign = remaining.find((purchase) => purchase.currency?.trim().toUpperCase() !== 'PLN');
  if (foreign) {
    throw new KsefPurchaseCurrencyError(
      purchaseNumber(foreign) ?? foreign.id,
      foreign.currency?.trim().toUpperCase() ?? '',
    );
  }

  // Z-077: faktura z KSeF, która nie ma jeszcze wydatku, i podobny koszt z tego okresu (numer zapisany inaczej) policzyłyby się dwa razy.
  const wOkresie = koszty.filter((k) => k.is_deductible && k.issue_date >= range.from && k.issue_date < range.toExclusive);
  await sprawdzPodejrzenia(supabase, tenantId, [...remaining.map(jakKoszt), ...wOkresie]);

  const vatExempt = isSubjectiveVatExemption(await czytajZwolnienie(supabase, tenantId));
  const zFaktur = remaining.map((purchase) => ({ purchase, wpis: purchaseCost(purchase, vatExempt) }));
  // Z-106: w KPiR takiej faktury nie ma, dopóki nie powstanie z niej koszt, więc powyżej 10 000 zł do tego czasu też nie jest tu kosztem.
  const drogie = await srodkiTrwale(supabase, tenantId, zFaktur.map(({ purchase, wpis }): KosztDoProgu => ({
    id: purchase.id,
    ksef_invoice_id: purchase.id,
    issue_date: purchase.issue_date,
    net_amount: purchase.net_total,
    vat_amount: purchase.vat_total,
    gross_amount: purchase.gross_total,
    vat_deductible_amount: wpis.vatDeductible,
    document_type: 'invoice',
    seller_nip: wpis.sellerNip,
    seller_name: wpis.sellerName,
    kpir_column: null,
    category_label: null,
    categorization_method: null,
    ocr_extracted_data: null,
  })));
  return [...expenses, ...zFaktur.map(({ purchase, wpis }) => ((drogie.get(purchase.id)?.stan ?? 'zwykly_koszt') !== 'zwykly_koszt' ? { ...wpis, cost: 0 } : wpis))]
    .sort((a, b) => a.issueDate.localeCompare(b.issueDate) || a.id.localeCompare(b.id));
}
