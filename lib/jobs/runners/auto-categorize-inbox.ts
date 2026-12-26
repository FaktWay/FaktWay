/**
 * Po zapisaniu faktury przychodzącej z inbox KSeF — tworzymy `expenses` z kategoryzacją KPiR.
 */

import * as Sentry from '@sentry/nextjs';

import { NonRetriableError } from '../errors';
import type { JobContext } from '@/lib/jobs/registry';

import { categorizeExpense } from '@/lib/categorization';
import { odliczenieNowegoKosztu } from '@/lib/categorization/bez-odliczenia-vat';
import {
  fpInvoiceFacts,
  fpMarkerFromXml,
  isSureReceiptMatch,
  RECEIPT_MATCH_LIMIT,
  receiptCandidates,
  receiptMatchWindow,
  type FpMarker,
  type ReceiptCandidateRow,
} from '@/lib/expenses/receipt-invoice-match';
import { downloadFromR2 } from '@/lib/storage/r2';
import {
  extractedInvoiceSchema,
  type ExtractedInvoice,
} from '@/lib/ocr/schema';
import { poprawOdliczeniePoPliku } from '@/lib/expenses/odliczenie-vat-ksef';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';
import { nbpRateForCost } from '@/lib/nbp/client';
import { costInPln, documentCurrency, HOME_CURRENCY } from '@/lib/ocr/currency';
import { createAdminClient } from '@/lib/supabase/admin';
import { archiveInboxInvoiceXml } from '@/lib/ksef/inbox-xml';
import { polaczKopieFakturyKsef } from '@/lib/expenses/kopia-faktury-ksef';
import { kolumnyPlatnosci } from '@/lib/expenses/platnosc-kosztu';
import { wczytajWarunkiPlatnosciKsef, zapiszWarunkiNaKoszcie } from '@/lib/expenses/platnosc-kosztu-ksef';
import {
  fa3Record,
  INBOX_BACKFILL_ATTEMPTS_FIELD,
  INBOX_PENDING_FLAG,
  inboxBackfillAttempts,
  markInboxInvoiceProcessed,
} from '@/lib/ksef/inbox-pending';
import { closeFoundDocsAfterSave } from '@/lib/flo/functions/expense-missing-close';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import type { KsefEnvironment } from '@/types/ksef';
import { emitWebhookEvent } from '@/lib/webhooks/emit';
import { publishAppNotification } from '@/lib/app-notifications/publish';
import { inboxNewNotification } from '@/lib/app-notifications/texts';
import type { Database, Json } from '@/types/database';

import { inboxInvoiceReceivedAutoCategorize } from '../events';

type InvoiceRow = Database['public']['Tables']['invoices']['Row'];
type LineItemRow = Database['public']['Tables']['invoice_line_items']['Row'];

type InvoiceWithLines = InvoiceRow & {
  invoice_line_items: LineItemRow[] | null;
};

function readSellerFromFa3(fa3: Json): { name?: string; nip?: string } {
  if (!fa3 || typeof fa3 !== 'object' || Array.isArray(fa3)) {
    return {};
  }
  const seller = (fa3 as Record<string, unknown>).seller;
  if (!seller || typeof seller !== 'object' || Array.isArray(seller)) {
    return {};
  }
  const s = seller as Record<string, unknown>;
  const name = typeof s.name === 'string' ? s.name : undefined;
  const nip = typeof s.nip === 'string' ? s.nip : undefined;
  return { name, nip };
}

function readSellerFromSellerData(data: Json | null): { name?: string; nip?: string } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {};
  }
  const o = data as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name : undefined;
  const nip = typeof o.nip === 'string' ? o.nip : undefined;
  return { name, nip };
}

function normalizeNip10(raw: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  return digits.length === 10 ? digits : null;
}

function resolveSellerName(invoice: InvoiceWithLines): string {
  const fromRow = readSellerFromSellerData(invoice.seller_data);
  if (fromRow.name) return fromRow.name;
  const fromFa3 = readSellerFromFa3(invoice.fa3_data);
  if (fromFa3.name) return fromFa3.name;
  return 'Nieznany';
}

function resolveSellerNip(invoice: InvoiceWithLines): string | null {
  const fromColumn = normalizeNip10(invoice.seller_nip);
  if (fromColumn) return fromColumn;
  const fromRow = normalizeNip10(readSellerFromSellerData(invoice.seller_data).nip ?? null);
  if (fromRow) return fromRow;
  return normalizeNip10(readSellerFromFa3(invoice.fa3_data).nip ?? null);
}

function inferVatRate(invoice: InvoiceWithLines): ExtractedInvoice['vat_rate'] {
  const lines = invoice.invoice_line_items ?? [];
  const rates = [
    ...new Set(
      lines
        .map((l) => l.vat_rate)
        .filter((r): r is string => typeof r === 'string' && r.length > 0),
    ),
  ];

  if (rates.length > 1) return 'mixed';
  if (rates.length === 1) {
    const r = rates[0];
    if (
      r === '23' ||
      r === '8' ||
      r === '5' ||
      r === '0' ||
      r === 'zw' ||
      r === 'oo' ||
      r === 'np' ||
      r === 'mixed'
    ) {
      return r;
    }
  }

  // Bez znaku: korekta „in minus” ma ujemne netto i VAT, a stawka ta sama.
  const net = Math.abs(Number(invoice.net_total ?? 0));
  // Kontrakt KSeF: vatAmount w metadanych jest ZAWSZE w PLN, ale netto/brutto
  // w walucie faktury. Stawkę z metadanych bez pozycji wolno szacować tylko
  // z kwot w tej samej jednostce.
  const vat = invoice.currency?.trim().toUpperCase() === HOME_CURRENCY
    ? Math.abs(Number(invoice.vat_total ?? 0))
    : Math.abs(Number(invoice.gross_total ?? 0) - Number(invoice.net_total ?? 0));
  if (net <= 0 && vat <= 0) return '0';
  if (vat <= 0) return '0';
  const ratio = vat / net;
  if (ratio >= 0.22 && ratio <= 0.24) return '23';
  if (ratio >= 0.07 && ratio <= 0.09) return '8';
  if (ratio >= 0.04 && ratio <= 0.06) return '5';
  return 'mixed';
}

function buildLineItems(
  lines: LineItemRow[] | null,
): ExtractedInvoice['line_items'] {
  if (!lines?.length) return null;
  return lines.map((l) => ({
    name: l.name?.trim() ? l.name : 'Pozycja',
    quantity: l.quantity != null ? Number(l.quantity) : null,
    unit_price: l.unit_price_net != null ? Number(l.unit_price_net) : null,
    gross: l.gross_amount != null ? Number(l.gross_amount) : null,
  }));
}

function invoiceToExtracted(invoice: InvoiceWithLines): ExtractedInvoice {
  const gross = Number(invoice.gross_total ?? 0);
  const net = Number(invoice.net_total ?? 0);
  const vatAmountPln = Number(invoice.vat_total);
  // Metadane skrzynki KSeF zawierają walutę. Brak/niepoprawna wartość nie
  // może oznaczać PLN — to zamieniłoby np. 100 EUR w 100 zł w KPiR.
  const currency = invoice.currency?.trim().toUpperCase();
  if (!currency || !/^[A-Z]{3}$/.test(currency)) {
    throw new NonRetriableError('Brak poprawnej waluty faktury KSeF — nie tworzę kosztu');
  }
  if (invoice.vat_total === null || !Number.isFinite(vatAmountPln)) {
    throw new NonRetriableError('Brak poprawnej kwoty VAT w metadanych KSeF');
  }
  const vatInDocumentCurrency = currency === HOME_CURRENCY
    ? vatAmountPln
    : gross - net;
  if (vatInDocumentCurrency !== 0 && Math.sign(vatInDocumentCurrency) !== Math.sign(gross)) {
    throw new NonRetriableError('Niespójne kwoty netto i brutto faktury KSeF');
  }

  // Korekta „in minus” (dostawca obniża cenę) ma ujemne kwoty. Zwykła faktura
  // ich mieć nie może, więc sam znak wystarcza — bez zgadywania typu z KSeF.
  // Do 27.09 taka korekta była pomijana: koszt w KPiR i VAT do odliczenia
  // zostawały zawyżone.
  if (!Number.isFinite(gross) || gross === 0) {
    throw new NonRetriableError('Brak kwoty brutto — pomijam expense');
  }

  const docNo =
    invoice.internal_number?.trim() ||
    invoice.ksef_number?.trim() ||
    'brak';

  const draft = {
    seller_name: resolveSellerName(invoice),
    seller_nip: resolveSellerNip(invoice),
    seller_address: null,
    document_number: docNo,
    document_type: 'invoice' as const,
    issue_date: invoice.issue_date,
    currency,
    // Schemat OCR przyjmuje kwoty nieujemne — walidujemy bez znaku, znak
    // wraca niżej.
    net_amount: Math.abs(net),
    vat_amount: Math.abs(vatInDocumentCurrency),
    gross_amount: Math.abs(gross),
    vat_rate: inferVatRate(invoice),
    line_items: buildLineItems(invoice.invoice_line_items),
    ocr_confidence: 1,
    notes: null,
  };

  const parsed = extractedInvoiceSchema.parse(draft);
  return gross < 0
    ? { ...parsed, net_amount: net, vat_amount: vatInDocumentCurrency, gross_amount: gross }
    : parsed;
}

/**
 * Kwoty bez znaku do kategoryzacji: reguły mają progi kwotowe, a korekta ma
 * trafić do tej samej kategorii co faktura, którą poprawia.
 */
export function unsignedForCategorization(extracted: ExtractedInvoice): ExtractedInvoice {
  return {
    ...extracted,
    net_amount: Math.abs(extracted.net_amount),
    vat_amount: Math.abs(extracted.vat_amount),
    gross_amount: Math.abs(extracted.gross_amount),
  };
}

/** Odpowiedź bez wiersza i bez błędu (np. pusta odpowiedź bramki przed PostgREST). */
const NO_ROW = 'odpowiedź bazy bez wiersza i bez błędu';
/** Odpowiedź bez listy wierszy i bez błędu. */
const NO_ROWS = 'odpowiedź bazy bez listy wierszy i bez błędu';

/**
 * Powód nieudanego odczytu do komunikatu błędu: kod i treść z PostgREST
 * („bez kodu”, gdy klient sam przerwał żądanie) albo opis odpowiedzi bez danych.
 */
function readFailure(error: { code?: string | null; message: string } | null, empty: string): string {
  return error ? `${error.code || 'bez kodu'}: ${error.message}` : empty;
}

/**
 * Runner joba (worker pg-boss).
 * Rejestracja pg-boss: lib/jobs/handlers/package-c.ts
 */
export async function runAutoCategorizeInbox(data: Parameters<typeof inboxInvoiceReceivedAutoCategorize.create>[0], { step, logger }: JobContext) {
    const { invoiceId, tenantId, environment } = inboxInvoiceReceivedAutoCategorize.parse(
      data,
    );
    if (environment !== requireConfiguredKsefEnvironment()) {
      throw new NonRetriableError('KSeF expense event environment requires reconciliation');
    }
    const supabase = createAdminClient();

    // Sesja 17 planu skalowania: to samo zadanie może przyjść drugi raz (skrzynka
    // i cron uzupełniający; `singletonKey` na tej kolejce nie deduplikuje).
    // Jeden odczyt rozstrzyga, zanim pójdzie pobranie XML albo zapytanie do AI.
    const current = await step.run('check-already-processed', async () => {
      const { data: row, error } = await supabase
        .from('invoices')
        .select('fa3_data, expenses!expenses_ksef_invoice_id_fkey(id)')
        .eq('id', invoiceId)
        .eq('tenant_id', tenantId)
        .maybeSingle();
      // Błąd odczytu nie jest powodem do pominięcia ani do przerwania: pełna
      // droga sama sprawdza koszt przed zapisem (`create-expense`) i zastanemu
      // kosztowi dopisuje warunki płatności jak gałąź niżej (ustalenie z #802).
      // Kosztuje to najwyżej drugie liczenie kategorii.
      if (error) {
        logger.warn('Skrzynka: nie można odczytać stanu faktury na starcie, job idzie pełną drogą', {
          invoiceId,
          error: readFailure(error, NO_ROW),
        });
      }
      if (error || !row) return { processed: false, hasExpense: false, expenseId: null };
      const fa3 = fa3Record(row.fa3_data);
      const expenses = (row as unknown as { expenses: unknown }).expenses;
      const first = Array.isArray(expenses) ? expenses[0] : expenses;
      const expenseId = first && typeof first === 'object' && typeof (first as { id?: unknown }).id === 'string'
        ? (first as { id: string }).id
        : null;
      return {
        processed: fa3[INBOX_PENDING_FLAG] === false,
        hasExpense: Array.isArray(expenses) ? expenses.length > 0 : Boolean(expenses),
        expenseId,
      };
    });
    if (current.processed) {
      logger.info('Skrzynka: faktura już domknięta, zadanie zbędne', { invoiceId });
      return { success: true as const, skipped: 'already-processed' as const };
    }

    // #122 część B: oryginał XML faktury otrzymanej (KOD I, „Pobierz XML”).
    // Przed kategoryzacją, więc działa także, gdy koszt zostanie pominięty;
    // błąd nie przerywa joba — PDF zostaje podglądem (B14).
    const xml = await step.run('archive-ksef-xml', () =>
      archiveInboxInvoiceXml({ tenantId, invoiceId, environment }));

    // L1a: XML odłożony przez pauzę firmy po 429 to nie nieudana próba.
    // Znacznik zostaje (niżej), a próbę doliczoną przy emisji z crona oddajemy.
    if (!xml.archived && xml.reason === 'rate_limited') {
      logger.info('Skrzynka: XML odłożony — firma w pauzie po 429 z KSeF, cron uzupełniający dobierze po pauzie', {
        invoiceId,
      });
      await releaseRateLimitedBackfillAttempt({ supabase, tenantId, invoiceId, step, logger });
    }

    // Krok 3.4 (koszty do zapłaty): termin, rachunek sprzedawcy i MPP z pliku
    // w archiwum. Metadane skrzynki ich nie mają. Chwilowy błąd odczytu nie
    // blokuje kosztu, ale zostawia znacznik: cron uzupełniający ponowi.
    const platnosc = xml.archived || xml.reason === 'has-xml'
      ? await step.run('read-payment-terms', () => wczytajWarunkiPlatnosciKsef(supabase, { tenantId, invoiceId }))
      : null;
    const xmlSettled = xml.archived || xml.reason === 'has-xml' || xml.reason === 'not-applicable';
    const settled = xmlSettled && platnosc?.stan !== 'blad';

    // Koszt już jest, brakowało tylko XML albo warunków płatności: bez drugiego
    // liczenia kategorii i bez AI. Warunki dochodzą raz (`payment_terms IS NULL`).
    if (current.hasExpense) {
      // Webhook (krok 7.1, część 3): ponowienie po awarii między zapisem kosztu
      // a zleceniem przechodzi tędy. Druga emisja tego samego zdarzenia nie
      // wysyła drugi raz (stały identyfikator, UNIQUE dostawy w 00187).
      await emitWebhookEvent({ tenantId, type: 'expense.ksef_received', entityId: invoiceId });
      if (platnosc?.stan === 'odczytano') {
        const { warunki, pozycje } = platnosc;
        // Z-156: przed warunkami płatności, bo ich zapis zamyka tę poprawkę. Jej błąd idzie do Sentry i nie blokuje terminu ani rachunku.
        await step.run('correct-vat-deduction', () => poprawOdliczeniePoPliku(supabase, { tenantId, invoiceId, pozycje }));
        await step.run('apply-payment-terms', () =>
          zapiszWarunkiNaKoszcie(supabase, { tenantId, invoiceId, warunki }));
      }
      // Ponowienie po awarii między zapisem kosztu a dopasowaniem paragonu:
      // RPC 00175 zapisuje dopasowanie faktury raz, więc to jest bezpieczne.
      if (current.expenseId) {
        await matchReceiptForFpInvoice({ supabase, tenantId, invoiceId, expenseId: current.expenseId, step, logger });
        // FZ-022, D29: ponowienie po błędzie łączenia kopii (znacznik został) łączy teraz; drugie wywołanie nic nie zmienia.
        await linkKsefCopy({ supabase, tenantId, invoiceId, expenseId: current.expenseId, environment, step, logger });
        await step.run('close-missing-docs', () => closeFoundDocsAfterSave(tenantId, String(current.expenseId)));
      }
      if (settled) {
        await closeInboxInvoice({ supabase, tenantId, invoiceId, step, logger });
      }
      return { success: true as const, skipped: 'expense-exists' as const };
    }

    // Nowa nazwa kroku wymusza ponowny odczyt waluty także przy wznowieniu
    // starszego przebiegu Inngest z zapamiętanym wynikiem `fetch-invoice`.
    const { extracted, vatAmountPln } = await step.run('fetch-invoice-with-currency', async () => {
      const { data, error } = await supabase
        .from('invoices')
        .select(
          `
          id,
          tenant_id,
          direction,
          ksef_number,
          internal_number,
          issue_date,
          seller_data,
          seller_nip,
          gross_total,
          net_total,
          vat_total,
          currency,
          fa3_data,
          invoice_line_items (*)
        `,
        )
        .eq('id', invoiceId)
        .single();

      // `.single()`: PGRST116 to udany odczyt bez wiersza, faktury nie ma.
      // Inny błąd albo odpowiedź bez wiersza i bez błędu (pusta odpowiedź
      // bramki) to awaria odczytu: zwykły błąd, pg-boss ponawia (ustalenie z #802).
      if (error?.code === 'PGRST116') {
        throw new NonRetriableError('Faktura nie istnieje');
      }
      if (error || !data) {
        throw new Error(`Skrzynka: nie można odczytać faktury ${invoiceId} do kosztu (${readFailure(error, NO_ROW)})`);
      }

      const row = data as InvoiceWithLines;

      if (row.tenant_id !== tenantId) {
        throw new NonRetriableError('Niezgodność tenanta');
      }
      if (row.direction !== 'incoming') {
        throw new NonRetriableError('Tylko faktury incoming z inbox');
      }

      return {
        extracted: invoiceToExtracted(row),
        vatAmountPln: Number(row.vat_total),
      };
    });

    const currency = documentCurrency(extracted);
    const fxLookup = currency === HOME_CURRENCY
      ? null
      : await step.run('nbp-rate', () => nbpRateForCost(currency, extracted.issue_date));
    const cost = costInPln(extracted, extracted.issue_date, fxLookup);
    const needsCurrencyReview = currency !== HOME_CURRENCY;
    const note = needsCurrencyReview
      ? `${cost.note ?? ''} VAT z metadanych KSeF: ${vatAmountPln.toFixed(2)} PLN. Sprawdź oryginalny XML i kwoty przed włączeniem kosztu do KPiR.`.trim()
      : cost.note;
    const categorization = await step.run('categorize-pln', async () => {
      // Klasyfikator (także prompt AI) zakłada PLN. Bez kursu nie przekazujemy
      // mu liczby EUR opisanej jako złotówki ani nie wysyłamy danych dostawcy.
      if (cost.kind === 'missing_rate') {
        return {
          kpir_column: 'col_13' as const,
          category_label: 'Do weryfikacji waluty',
          confidence: 0,
          method: 'manual' as const,
        };
      }
      const amountsForCategory = {
        ...extracted,
        net_amount: cost.net,
        vat_amount: cost.vat,
        gross_amount: cost.gross,
      };
      return categorizeExpense(tenantId, unsignedForCategorization(amountsForCategory));
    });

    const created = await step.run('create-expense', async () => {
      // fetch-invoice may have been memoized before a deployment switched the
      // KSeF environment. Recheck the actual invoice before the financial write.
      if (environment !== requireConfiguredKsefEnvironment()) {
        throw new NonRetriableError('KSeF expense event environment requires reconciliation');
      }
      const { data: current, error: currentError } = await supabase
        .from('invoices')
        .select('id')
        .eq('id', invoiceId)
        .eq('tenant_id', tenantId)
        .eq('direction', 'incoming')
        .eq('origin', 'ksef_inbox')
        .eq('ksef_status', 'accepted')
        .eq('ksef_environment', environment)
        .single();
      // PGRST116: udany odczyt, faktura nie spełnia już warunków kosztu (firma,
      // kierunek, źródło, status KSeF, środowisko). Inny błąd albo odpowiedź
      // bez wiersza i bez błędu to awaria odczytu do ponowienia (ustalenie z #802).
      if (currentError?.code === 'PGRST116') {
        throw new NonRetriableError('KSeF expense invoice identity requires reconciliation');
      }
      if (currentError || !current) {
        throw new Error(
          `Skrzynka: nie można sprawdzić faktury ${invoiceId} przed zapisem kosztu (${readFailure(currentError, NO_ROW)})`,
        );
      }

      // Odczyt oszczędza ponownego insertu, ale nie rozstrzyga wyścigu.
      // Indeks 00121 gwarantuje jeden koszt na fakturę, a 23505 wymaga
      // ponownego odczytu dokładnie w tym tenancie.
      const { data: existing, error: existingErr } = await supabase
        .from('expenses')
        .select('id')
        .eq('tenant_id', tenantId)
        .eq('ksef_invoice_id', invoiceId)
        .maybeSingle();

      if (existingErr) {
        throw new Error(`Nie można sprawdzić, czy wydatek już istnieje: ${existingErr.message}`);
      }
      if (existing) {
        return { skipped: true as const, expenseId: existing.id };
      }

      // Autor kosztu: aktywny właściciel, a gdy go nie ma, aktywny członek.
      // Błąd odczytu przerywa krok do ponowienia i nie spada na drugi odczyt,
      // więc nie daje kosztu z innym autorem ani „braku użytkownika” (#802).
      const createdById =
        (await readActiveMemberUserId(supabase, { tenantId, invoiceId, ownerOnly: true }))
        ?? (await readActiveMemberUserId(supabase, { tenantId, invoiceId, ownerOnly: false }));

      // Prawdziwy brak (udane odczyty, zero aktywnych członków). Zgłoszenie ma
      // numer faktury, bo NonRetriableError nie idzie do Sentry.
      if (!createdById) {
        throw new NonRetriableError(`Brak użytkownika w tenancie — nie tworzę expense (faktura ${invoiceId})`);
      }

      // Firma zwolniona z VAT (#60) nie odlicza VAT-u: koszt w KPiR wychodzi
      // wtedy brutto (#65), a JPK nic nie odlicza. Nieudany odczyt rzuca (ponowienie).
      // Tylko zwolnienie podmiotowe (art. 113) odbiera odliczenie — I2, AUD-68.
      const vatExempt = isSubjectiveVatExemption(await readTenantVatExemption(supabase, tenantId));
      // Z-156: od noclegu i gastronomii VAT się nie odlicza. Pozycje są w pliku z archiwum, metadane skrzynki ich nie mają.
      // Gdy pliku chwilowo nie da się odczytać, rozstrzyga nazwa sprzedawcy, a koszt zostaje do opisania, choćby kategoria była pewna:
      // ponowienie z plikiem poprawia kwotę kosztu, którego nikt nie dotknął (`poprawOdliczeniePoPliku`), a przy innym zdanie w formularzu
      // mówi, gdy pozycje zera nie uzasadniają (`czyZeroDoSprawdzenia`). `settled` jest
      // prawdą także wtedy, gdy faktura nie ma pliku w archiwum i nie będzie go miała, więc takiej to nie dotyczy.
      const pozycje = platnosc?.stan === 'odczytano' ? platnosc.pozycje : [];
      const bezPozycji = !settled && platnosc?.stan !== 'odczytano';
      // Jedyna reguła kwoty od nowego kosztu; tę samą woła poprawka po odczycie pliku. Pojazdu i części odliczenia program nie zgaduje.
      const odliczenie = vatExempt ? 0 : odliczenieNowegoKosztu(extracted.vat_amount, {
        sprzedawca: extracted.seller_name,
        pozycje: pozycje.length > 0 ? pozycje : extracted.line_items?.map((l) => l.name),
      });

      const { data: expense, error } = await supabase
        .from('expenses')
        .insert({
          tenant_id: tenantId,
          created_by: createdById,
          source: 'ksef_inbox',
          ksef_invoice_id: invoiceId,
          seller_name: extracted.seller_name,
          seller_nip: extracted.seller_nip,
          document_number: extracted.document_number,
          document_type: 'invoice',
          issue_date: extracted.issue_date,
          net_amount: cost.kind === 'pln' ? cost.net : extracted.net_amount,
          // KSeF vatAmount to PLN. Bez kursu nie mieszamy PLN z kwotami
          // źródłowymi w jednej kolumnie: VAT zostaje w śladzie metadanych.
          vat_amount: needsCurrencyReview
            ? (cost.kind === 'pln' ? vatAmountPln : 0)
            : extracted.vat_amount,
          gross_amount: cost.kind === 'pln' ? cost.gross : extracted.gross_amount,
          vat_rate: extracted.vat_rate,
          vat_deductible_amount: cost.kind === 'missing_rate'
            ? 0
            : (odliczenie === 0 ? 0 : cost.vatDeductible ?? odliczenie),
          // Sam kurs NBP nie potwierdza kwot VAT z XML. Faktura walutowa
          // czeka poza KPiR na ręczny przegląd także wtedy, gdy kurs znaleziono.
          ...(needsCurrencyReview ? { is_deductible: false } : {}),
          notes: note,
          // Oryginał z KSeF i identyfikowalny kurs zostają przy koszcie.
          ...(currency !== HOME_CURRENCY ? {
            ocr_extracted_data: {
              source: 'ksef_inbox',
              currency,
              net_amount: extracted.net_amount,
              vat_amount_pln_metadata: vatAmountPln,
              gross_amount: extracted.gross_amount,
              fx: cost.kind === 'pln' ? cost.fx : null,
            } as Json,
          } : {}),
          kpir_column: categorization.kpir_column,
          category_label: categorization.category_label,
          categorization_method: categorization.method,
          categorization_confidence: categorization.confidence,
          is_reviewed: !needsCurrencyReview && !bezPozycji && categorization.confidence > 0.9,
          // Kolumny 00177 (typy bazy dojdą po wgraniu migracji, AGENTS.md).
          ...(platnosc?.stan === 'odczytano' ? kolumnyPlatnosci(platnosc.warunki, new Date().toISOString()) : {}),
        })
        .select('id')
        .single();

      if (error?.code === '23505') {
        const { data: concurrent, error: concurrentError } = await supabase
          .from('expenses')
          .select('id')
          .eq('tenant_id', tenantId)
          .eq('ksef_invoice_id', invoiceId)
          .maybeSingle();
        if (concurrentError || !concurrent) {
          throw new Error('Konflikt UNIQUE nie dotyczy tego kosztu KSeF');
        }
        return { skipped: true as const, expenseId: concurrent.id };
      }
      if (error || !expense) {
        throw new Error(error?.message ?? 'Insert expense failed');
      }

      return { skipped: false as const, expenseId: expense.id };
    });

    // Pytanie o brakujący dokument znika z tym dokumentem (Z-151). Błąd idzie do Sentry i nie ponawia joba.
    await step.run('close-missing-docs', () => closeFoundDocsAfterSave(tenantId, String(created.expenseId)));

    // Webhook „nowa faktura kosztowa ze skrzynki” (krok 7.1, część 3). Fail-open:
    // awaria kolejki nie cofa kosztu i nie ponawia joba; przy wyłączonej fladze
    // `publicApiEnabled` nic się nie zleca.
    await emitWebhookEvent({ tenantId, type: 'expense.ksef_received', entityId: invoiceId });
    // Dzwonek (plan kompletnej aplikacji, krok 8.1, część 2, 00188): „Nowa
    // faktura zakupu” z linkiem do kosztu, tylko gdy ten przebieg go utworzył.
    // Fail-open: błąd zapisu idzie do logu i Sentry, koszt i domknięcie
    // skrzynki bez zmian. Ponowienie od zera widzi koszt (`hasExpense`) i tu nie
    // dochodzi; ten sam klucz (faktura) i tak nie doda drugiego wpisu (UNIQUE).
    if (!created.skipped) {
      await publishAppNotification(
        inboxNewNotification({
          tenantId,
          invoiceId,
          expenseId: String(created.expenseId),
          documentNumber: extracted.document_number,
          sellerName: extracted.seller_name,
          grossAmount: extracted.gross_amount,
          currency,
        }),
        { db: supabase, logger },
      );
    }
    // Koszt był już przed tym przebiegiem (błąd odczytu stanu na starcie albo
    // przegrany wyścig 23505): warunki z pliku dochodzą jak w gałęzi
    // `hasExpense`, raz (`payment_terms IS NULL`), zanim znacznik zgaśnie.
    // Bez tego koszt utworzony bez pliku zostawał bez terminu i rachunku (#802).
    if (created.skipped && platnosc?.stan === 'odczytano') {
      const { warunki, pozycje } = platnosc;
      // Z-156: przed warunkami płatności, bo ich zapis zamyka tę poprawkę. Jej błąd idzie do Sentry i nie blokuje terminu ani rachunku.
      await step.run('correct-vat-deduction', () => poprawOdliczeniePoPliku(supabase, { tenantId, invoiceId, pozycje }));
      await step.run('apply-payment-terms', () =>
        zapiszWarunkiNaKoszcie(supabase, { tenantId, invoiceId, warunki }));
    }
    // Krok 1.3: faktura do paragonu łączy się z wgranym paragonem z NIP przed
    // domknięciem, więc awaria tutaj zostawia znacznik i ponowienie wraca.
    await matchReceiptForFpInvoice({ supabase, tenantId, invoiceId, expenseId: created.expenseId, step, logger });
    // FZ-022, D29 (00215): kopia tej faktury spoza KSeF (zdjęcie, wpis ręczny, import) łączy się z kosztem z KSeF
    // przed domknięciem, więc awaria zostawia znacznik, a ponowienie (gałąź `hasExpense` wyżej) woła to samo.
    await linkKsefCopy({ supabase, tenantId, invoiceId, expenseId: String(created.expenseId), environment, step, logger });

    // K2 (rewizja 03.10.2026): domknięcie przebiegu. Odbiór skrzynki zapala
    // `fa3_data._pendingFullFetch`; cron `inbox-backfill` emituje zdarzenie
    // ponownie dla faktur, które tu nie doszły. Znacznik gaśnie dopiero, gdy
    // koszt istnieje (utworzony albo zastany wyżej) i XML jest w archiwum albo
    // nie jest potrzebny. Błąd pobrania XML zostawia znacznik — cron spróbuje
    // ponownie, a koszt już jest. Tak samo chwilowy błąd odczytu warunków płatności.
    if (settled) {
      await closeInboxInvoice({ supabase, tenantId, invoiceId, step, logger });
    }

    return { success: true as const };
}

/**
 * Pierwszy aktywny członek firmy (`ownerOnly`: tylko właściciel) jako autor
 * kosztu ze skrzynki. `null` tylko po udanym odczycie pustej listy. Błąd
 * odczytu, odpowiedź bez listy wierszy (pusta odpowiedź bramki) i wiersz bez
 * `user_id` rzucają zwykły błąd z kodem: pg-boss ponawia krok, a po
 * wyczerpaniu prób fakturę wznawia cron `inbox-backfill` (ustalenie z #802).
 */
async function readActiveMemberUserId(
  supabase: ReturnType<typeof createAdminClient>,
  input: { tenantId: string; invoiceId: string; ownerOnly: boolean },
): Promise<string | null> {
  const { tenantId, invoiceId, ownerOnly } = input;
  const fail = (why: string) => new Error(
    `Skrzynka: nie można odczytać ${ownerOnly ? 'właściciela' : 'aktywnych członków'} firmy do kosztu faktury ${invoiceId} (${why}); koszt nie powstaje bez autora`,
  );
  let query = supabase
    .from('memberships')
    .select('user_id')
    .eq('organization_id', tenantId)
    .eq('status', 'active');
  if (ownerOnly) query = query.eq('role', 'owner');
  const { data: rows, error } = await query.limit(1);
  if (error || !Array.isArray(rows)) throw fail(readFailure(error, NO_ROWS));
  const row: unknown = rows[0];
  if (row === undefined) return null;
  const userId = row && typeof row === 'object' ? (row as { user_id?: unknown }).user_id : undefined;
  if (typeof userId !== 'string' || userId === '') throw fail('wiersz członkostwa bez user_id');
  return userId;
}

/** Przy próbie crona: chwila emisji, za którą próbę już oddano (`_backfillAt` z `bumpInboxBackfillAttempt`). */
const INBOX_BACKFILL_RELEASED_FIELD = '_backfillReleasedAt';

/**
 * L1a: oddaje próbę crona `inbox-backfill`, gdy XML nie przyszedł przez pauzę
 * firmy po 429 (`rate_limited`). Cron pomija firmy w pauzie, ale pauza mogła
 * zacząć się po emisji. Bez tego seria pauz wyczerpałaby
 * `INBOX_BACKFILL_MAX_ATTEMPTS` i faktura zostałaby bez XML na stałe.
 *
 * Ponowienie od zera i dubel zadania: kluczem jest `_backfillAt` (chwila
 * emisji zapisana przy próbie). Za jedną emisję próba wraca najwyżej raz
 * (`_backfillReleasedAt` = `_backfillAt`), a UPDATE przechodzi tylko, gdy od
 * odczytu nie doszła nowa próba ani domknięcie faktury (warunki na
 * `_backfillAt` i `_pendingFullFetch`). Pierwsze zdarzenie ze skrzynki (bez
 * próby crona) nie ma czego oddać. Błąd zapisu nie wywraca joba: kosztuje
 * najwyżej jedną zużytą próbę.
 */
async function releaseRateLimitedBackfillAttempt(input: {
  supabase: ReturnType<typeof createAdminClient>;
  tenantId: string;
  invoiceId: string;
  step: JobContext['step'];
  logger: JobContext['logger'];
}): Promise<void> {
  const { supabase, tenantId, invoiceId, step, logger } = input;
  try {
    await step.run('release-backfill-attempt', async () => {
      const { data: row, error } = await supabase
        .from('invoices')
        .select('fa3_data')
        .eq('id', invoiceId)
        .eq('tenant_id', tenantId)
        .maybeSingle();
      if (error || !row) {
        throw new Error(error?.message ?? 'Nie można odczytać faktury skrzynki do oddania próby');
      }
      const fa3 = fa3Record(row.fa3_data);
      const attempts = inboxBackfillAttempts(fa3);
      const emittedAt = typeof fa3._backfillAt === 'string' ? fa3._backfillAt : null;
      if (
        attempts === 0
        || !emittedAt
        || fa3[INBOX_BACKFILL_RELEASED_FIELD] === emittedAt
        || fa3[INBOX_PENDING_FLAG] !== true
      ) {
        return { released: false };
      }
      const { error: updateError } = await supabase
        .from('invoices')
        .update({
          fa3_data: {
            ...fa3,
            [INBOX_BACKFILL_ATTEMPTS_FIELD]: attempts - 1,
            [INBOX_BACKFILL_RELEASED_FIELD]: emittedAt,
          },
        })
        .eq('id', invoiceId)
        .eq('tenant_id', tenantId)
        .eq('fa3_data->>_backfillAt', emittedAt)
        .eq(`fa3_data->>${INBOX_PENDING_FLAG}`, 'true');
      if (updateError) throw new Error(updateError.message);
      return { released: true };
    });
  } catch (e) {
    logger.warn('Skrzynka: nie udało się oddać próby uzupełnienia po pauzie 429', {
      invoiceId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * Krok 1.3 (część 2): faktura do paragonu (FP) ze skrzynki a paragon z NIP
 * wgrany wcześniej (`lib/expenses/receipt-invoice-match.ts`). Bez kandydata
 * nic się nie zmienia i XML nie jest pobierany. Z kandydatami odczyt `Fa/FP`
 * z archiwum XML rozstrzyga: zwykła faktura jak dziś, FP z jednym pewnym
 * kandydatem łączy się, reszta (kilku kandydatów, niepewna data, brak XML)
 * to ostrzeżenie na obu dokumentach do decyzji klienta.
 *
 * Ponowienie od zera: odczyty bez efektów; RPC 00175 w jednej transakcji
 * zapisuje dopasowanie faktury raz (blokada wiersza kosztu i warunek „brak
 * zapisu dla tej faktury”), więc drugie wykonanie zwraca `already_recorded`.
 */
async function matchReceiptForFpInvoice(input: {
  supabase: ReturnType<typeof createAdminClient>;
  tenantId: string;
  invoiceId: string;
  expenseId: string;
  step: JobContext['step'];
  logger: JobContext['logger'];
}): Promise<void> {
  const { supabase, tenantId, invoiceId, expenseId, step, logger } = input;

  const found = await step.run('find-receipt-for-fp', async () => {
    const { data: invoice, error } = await supabase
      .from('invoices')
      .select('id, issue_date, currency, gross_total, seller_nip, seller_data, fa3_data, xml_storage_path')
      .eq('id', invoiceId)
      .eq('tenant_id', tenantId)
      .single();
    // PGRST116: udany odczyt, faktury już nie ma, więc nie ma czego dopasować.
    // Inny błąd albo odpowiedź bez wiersza i bez błędu to awaria odczytu: krok
    // pada do ponowienia przed domknięciem zamiast „bez paragonu” (#802).
    if (error?.code === 'PGRST116') return null;
    if (error || !invoice) {
      throw new Error(
        `Skrzynka: nie można odczytać faktury ${invoiceId} do dopasowania paragonu (${readFailure(error, NO_ROW)})`,
      );
    }
    const facts = fpInvoiceFacts(invoice, resolveSellerNip(invoice as unknown as InvoiceWithLines));
    if (!facts) return null;

    const window = receiptMatchWindow(facts.issueDay);
    const { data: rows, error: rowsError } = await supabase
      .from('expenses')
      .select('id, issue_date, gross_amount, seller_nip, document_type, source, ksef_invoice_id, ocr_extracted_data')
      .eq('tenant_id', tenantId)
      .is('ksef_invoice_id', null)
      .neq('source', 'ksef_inbox')
      .eq('gross_amount', facts.grossGr / 100)
      .gte('issue_date', window.from)
      .lte('issue_date', window.to)
      .order('id', { ascending: true })
      .limit(RECEIPT_MATCH_LIMIT);
    // Pusta lista to udany odczyt bez paragonów; brak listy to awaria odczytu.
    if (rowsError || !Array.isArray(rows)) {
      throw new Error(
        `Skrzynka: nie można odczytać paragonów z NIP do faktury ${invoiceId} (${readFailure(rowsError, NO_ROWS)})`,
      );
    }
    const candidates = receiptCandidates(facts, rows as ReceiptCandidateRow[]);
    if (candidates.length === 0) return null;
    return {
      issueDay: facts.issueDay,
      candidates,
      xmlStoragePath: typeof invoice.xml_storage_path === 'string' ? invoice.xml_storage_path : null,
    };
  });
  if (!found) return;

  const fp = await step.run('read-fp-marker', () => readFpMarker(tenantId, invoiceId, found.xmlStoragePath, logger));
  if (fp === false) return;

  const autoLink = isSureReceiptMatch(fp, found.issueDay, found.candidates);
  const result = await step.run('record-receipt-match', async () => {
    const { data, error } = await supabase.rpc('match_receipt_to_ksef_invoice', {
      p_tenant_id: tenantId,
      p_invoice_expense_id: expenseId,
      p_receipt_expense_ids: found.candidates.map((c) => c.id),
      p_auto_link: autoLink,
    });
    if (error) throw new Error(`Nie udało się zapisać dopasowania paragonu: ${error.message}`);
    return data;
  });
  logger.info('Skrzynka: faktura do paragonu a paragon z NIP', {
    invoiceId, expenseId, fp, candidates: found.candidates.length, autoLink, result,
  });
}

/**
 * FZ-022, D29 (00215, `lib/expenses/kopia-faktury-ksef.ts`): kopia tej faktury
 * spoza KSeF łączy się z kosztem z KSeF albo dostaje zadanie dla klienta. Bez
 * przełącznika `KOSZTY_LACZ_KOPIE_KSEF` nic się nie dzieje i zostaje odmowa
 * odczytu z #839. Błąd rzuca: przebieg nie gasi znacznika, więc ponowienie
 * (gałąź `hasExpense`) woła to samo, a funkcja w bazie drugi raz nic nie zmienia.
 */
async function linkKsefCopy(input: {
  supabase: ReturnType<typeof createAdminClient>;
  tenantId: string;
  invoiceId: string;
  expenseId: string;
  environment: KsefEnvironment;
  step: JobContext['step'];
  logger: JobContext['logger'];
}): Promise<void> {
  const { supabase, tenantId, invoiceId, expenseId, environment, step, logger } = input;
  const wynik = await step.run('link-ksef-copy', () => polaczKopieFakturyKsef(supabase, { tenantId, expenseId, environment, logger }));
  if (wynik !== 'wylaczone') logger.info('Skrzynka: kopia faktury z KSeF', { invoiceId, expenseId, wynik });
}

/**
 * `Fa/FP` z archiwum XML. Brak pliku albo błąd odczytu to „nie wiadomo”:
 * wtedy nic nie łączy się samo, a kandydaci dostają ostrzeżenie.
 */
async function readFpMarker(
  tenantId: string,
  invoiceId: string,
  storagePath: string | null,
  logger: JobContext['logger'],
): Promise<FpMarker> {
  if (!storagePath) return null;
  try {
    const bytes = await downloadFromR2(storagePath, tenantId);
    return fpMarkerFromXml(bytes.toString('utf8'));
  } catch (e) {
    logger.warn('Skrzynka: nie udało się odczytać XML faktury do sprawdzenia FP', {
      invoiceId,
      error: e instanceof Error ? e.message : String(e),
    });
    Sentry.captureException(e, {
      tags: { job: 'auto-categorize-inbox', step: 'read-fp-marker' },
      extra: { tenantId, invoiceId },
    });
    return null;
  }
}

/**
 * Praca jest zrobiona; nieudane zgaszenie znacznika kosztuje najwyżej jedną zbędną
 * emisję z crona (idempotentną), więc nie wywraca joba.
 */
async function closeInboxInvoice(input: {
  supabase: ReturnType<typeof createAdminClient>;
  tenantId: string;
  invoiceId: string;
  step: JobContext['step'];
  logger: JobContext['logger'];
}): Promise<void> {
  const { supabase, tenantId, invoiceId, step, logger } = input;
  try {
    await step.run('mark-inbox-processed', () =>
      markInboxInvoiceProcessed(supabase, { tenantId, invoiceId }));
  } catch (e) {
    logger.warn('Skrzynka: nie udało się zgasić znacznika _pendingFullFetch — cron uzupełniający ponowi', {
      invoiceId,
      error: e instanceof Error ? e.message : String(e),
    });
    Sentry.captureException(e, {
      tags: { job: 'auto-categorize-inbox', step: 'mark-inbox-processed' },
      extra: { tenantId, invoiceId },
    });
  }
}

