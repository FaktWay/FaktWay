import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { isCalendarDate } from '@/lib/api/v1/pagination';
import { oznaczOpisanyKoszt } from '@/lib/biuro/opisany-koszt';
import {
  categorizeExpense,
  DEFAULT_CATEGORIZATION,
  learnFromCorrection,
  type CategorizationResult,
} from '@/lib/categorization';
import { logAuditWithResult } from '@/lib/audit/log';
import { hasKsefCurrencyRate } from '@/lib/expenses/ksef-currency-review';
import {
  ocrAmountsAwaitingPln,
  ocrForeignCurrency,
  ocrPlnConfirmed,
  withPlnConfirmation,
  type PlnConfirmationCategoryBefore,
} from '@/lib/expenses/ocr-currency-review';
import { odliczeniePoZmianieVat } from '@/lib/expenses/odliczenie-vat';
import { AKCJA_ODLICZENIA, czyDecyzjaCzlowieka, odmowaOdliczenia, pozycjeKosztu } from '@/lib/expenses/odliczenie-vat-dane';
import { odmowaZmianyKosztu } from '@/lib/expenses/srodek-trwaly-dane';
import { bladSumyKwot } from '@/lib/expenses/suma-kwot';
import { closeFoundDocsAfterSave } from '@/lib/flo/functions/expense-missing-close';
import { closeReviewCard } from '@/lib/flo/functions/expense-review-close';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';
import { extractedInvoiceSchema } from '@/lib/ocr/schema';
import { createAdminClient } from '@/lib/supabase/admin';
import { Constants, type Database, type Json } from '@/types/database';

/**
 * Zatwierdzenie albo poprawka kosztu (opis, kwoty, kolumna KPiR, kategoria,
 * KPiR tak albo nie). Do M9 planu aplikacji mobilnej to było ciało
 * `reviewExpenseAction` (`app/actions/expenses.ts`); teraz woła je akcja
 * strony i trasa `POST /api/mobile/v1/wydatki/{id}/zatwierdzenie`, obie po
 * swojej bramce (sesja, 2FA, członkostwo w firmie `tenantId`). Zmiana
 * kategorii uczy regułę dla sprzedawcy (`learnFromCorrection`). Potwierdzenie
 * kwot w złotych przy koszcie OCR w walucie bez kursu NBP liczy od nowa
 * kategorię od automatu (`categoryInPln`). Złote potwierdza się raz: żądanie
 * z polem potwierdzenia przy koszcie, który je już ma, to ekran sprzed zapisu
 * (odmowa `conflict`).
 *
 * NIE eksportuj tego z pliku `'use server'`: `tenantId` i `userId` przychodzą
 * z argumentu, a koszt KSeF zapisuje się kluczem serwisowym (RPC).
 *
 * Wynik odmowy ma `reason` dla tras telefonu (kod HTTP i kod błędu); akcja
 * strony oddaje samo `error`, jak przed wydzieleniem (test zgodności
 * `tests/unit/wydatki-lib-zgodnosc.test.ts`).
 */

export type ExpenseReviewUpdates = {
  kpir_column?: string;
  category_label?: string;
  is_deductible?: boolean;
  notes?: string;
  seller_name?: string;
  seller_nip?: string | null;
  document_number?: string;
  issue_date?: string;
  net_amount?: number;
  vat_amount?: number;
  gross_amount?: number;
  /** VAT do odliczenia wpisany albo zaproponowany w formularzu (Z-156); bez pola kwota zostaje w dotychczasowej proporcji. */
  vat_deductible_amount?: number;
  /** Potwierdzenie porównania walutowej faktury KSeF z XML i kwotami PLN. */
  confirmForeignCurrencyReview?: boolean;
  /**
   * Koszt OCR w walucie bez kursu NBP: klient potwierdza, że wpisane kwoty
   * są już w złotych (`lib/expenses/ocr-currency-review.ts`). Nie dla KSeF:
   * ścisły schemat KSeF odrzuca to pole.
   */
  confirmPlnAmounts?: boolean;
};

export interface ExpenseReviewContext {
  /** Klient z sesji użytkownika (RLS): z ciasteczek na stronie, z tokenu w telefonie. */
  supabase: SupabaseClient<Database>;
  userId: string;
  /** Firma po sprawdzeniu członkostwa przez bramkę wołającego. */
  tenantId: string;
}

export interface ExpenseReviewOptions {
  /**
   * Telefon (M9) opisuje tylko koszty spoza KSeF: koszt z KSeF wymaga
   * porównania z XML i kursem, które ma tylko strona. Odmowa przed zapisem.
   */
  refuseKsef?: boolean;
}

/**
 * - `not_found`: wydatku nie ma w tej firmie (albo zniknął przed zapisem);
 * - `read_failed`: odczyt wydatku nieudany (strona mówi wtedy „nie istnieje”, jak dotąd);
 * - `invalid`: dane spoza schematu kosztu KSeF;
 * - `refused`: zasada zapisu (waluta, kurs, niespójne powiązanie z KSeF), `error` mówi co zrobić;
 * - `conflict`: koszt KSeF zmienił się w międzyczasie albo koszt OCR ma już
 *   potwierdzone złote, a żądanie przyszło z ekranu sprzed tamtego zapisu;
 * - `write_failed`: zapis nieudany albo wstrzymany, bo nie dało się odczytać zwolnienia z VAT (telefon: 503 i ponowna próba);
 * - `ksef`: koszt z KSeF przy `refuseKsef`.
 */
export type ExpenseReviewRefusal = 'not_found' | 'read_failed' | 'invalid' | 'refused' | 'conflict' | 'write_failed' | 'ksef';

export type ExpenseReviewResult = { success: true } | { success: false; error: string; reason: ExpenseReviewRefusal };

// Argumenty akcji i treść żądania telefonu są niezaufane. Ten schemat działa
// przed każdym zapisem kosztu KSeF kluczem serwisowym; zwykła ścieżka RLS bez zmian.
const moneySchema = z.number().finite().min(-999_999_999_999.99).max(999_999_999_999.99);
const dateSchema = z.string().refine(isCalendarDate);
const ksefReviewSchema = z.strictObject({
  kpir_column: z.enum(['col_7', 'col_8', 'col_10', 'col_11', 'col_12', 'col_13', 'col_15', 'col_16']).optional(),
  category_label: z.string().max(200).optional(),
  is_deductible: z.boolean().optional(),
  notes: z.string().max(10_000).optional(),
  seller_name: z.string().trim().min(1).max(500).optional(),
  seller_nip: z.string().max(32).nullable().optional(),
  document_number: z.string().max(200).optional(),
  issue_date: dateSchema.optional(),
  net_amount: moneySchema.optional(),
  vat_amount: moneySchema.optional(),
  gross_amount: moneySchema.optional(),
  vat_deductible_amount: moneySchema.optional(),
  confirmForeignCurrencyReview: z.boolean().optional(),
});

function buildExpenseUpdatePatch(
  updates: ExpenseReviewUpdates,
  categoryChanged: boolean,
): Database['public']['Tables']['expenses']['Update'] {
  const patch: Database['public']['Tables']['expenses']['Update'] = {
    is_reviewed: true,
  };

  if (updates.kpir_column !== undefined) {
    patch.kpir_column = updates.kpir_column as Database['public']['Enums']['kpir_column'];
  }
  if (updates.category_label !== undefined) {
    patch.category_label = updates.category_label;
  }
  if (updates.is_deductible !== undefined) {
    patch.is_deductible = updates.is_deductible;
  }
  if (updates.notes !== undefined) {
    patch.notes = updates.notes;
  }
  if (updates.seller_name !== undefined) {
    patch.seller_name = updates.seller_name;
  }
  if (updates.seller_nip !== undefined) {
    patch.seller_nip = updates.seller_nip;
  }
  if (updates.document_number !== undefined) {
    patch.document_number = updates.document_number;
  }
  if (updates.issue_date !== undefined) {
    patch.issue_date = updates.issue_date;
  }
  if (updates.net_amount !== undefined) {
    patch.net_amount = updates.net_amount;
  }
  if (updates.vat_amount !== undefined) {
    patch.vat_amount = updates.vat_amount;
  }
  if (updates.gross_amount !== undefined) {
    patch.gross_amount = updates.gross_amount;
  }
  if (categoryChanged) {
    patch.categorization_method = 'manual';
  }

  return patch;
}

type DbCategorizationMethod = Database['public']['Enums']['categorization_method'];

/** Metoda, którą przyjmuje kolumna enum `expenses.categorization_method`. */
function isDbCategorizationMethod(method: string): method is DbCategorizationMethod {
  return (Constants.public.Enums.categorization_method as readonly string[]).includes(method);
}

/**
 * Kategoria kosztu przyszła z klasyfikatora, a nie od klienta. Zmiana klienta
 * ustawia metodę `manual` (`buildExpenseUpdatePatch`) i nie rusza pewności.
 * Kategoria domyślna klasyfikatora też ma `manual`, ale z pewnością 0,3,
 * której nie daje żadna inna warstwa, więc rozpoznaje ją pełny podpis. Koszt
 * bez metody (sprzed kategoryzacji) nie ma kategorii z klasyfikatora.
 */
function categoryFromClassifier(row: {
  kpir_column: string | null;
  category_label: string | null;
  categorization_method: string | null;
  categorization_confidence: number | null;
}): boolean {
  const method = row.categorization_method;
  if (method == null) return false;
  if (method !== 'manual') return true;
  return (
    method === DEFAULT_CATEGORIZATION.method &&
    row.categorization_confidence != null &&
    Number(row.categorization_confidence) === DEFAULT_CATEGORIZATION.confidence &&
    row.kpir_column === DEFAULT_CATEGORIZATION.kpir_column &&
    row.category_label === DEFAULT_CATEGORIZATION.category_label
  );
}

/**
 * Klasyfikator nic nie rozstrzygnął i oddał kategorię domyślną (ostatnia
 * warstwa `categorizeExpense`): żadna reguła ani heurystyka nie pasuje, a
 * model odmówił w budżecie AI firmy, nie odpowiedział albo odpowiedział
 * spoza listy. Pełny podpis jak w `categoryFromClassifier`.
 */
function isDefaultCategorization(result: CategorizationResult): boolean {
  return (
    result.method === DEFAULT_CATEGORIZATION.method &&
    result.confidence === DEFAULT_CATEGORIZATION.confidence &&
    result.kpir_column === DEFAULT_CATEGORIZATION.kpir_column &&
    result.category_label === DEFAULT_CATEGORIZATION.category_label
  );
}

/** NIP dla klasyfikatora: 10 cyfr albo brak (jak w `lib/categorization`). */
function nipDigits(raw: string | null | undefined): string | null {
  const digits = raw?.replace(/\D/g, '') ?? '';
  return digits.length === 10 ? digits : null;
}

/**
 * Kategoria od nowa dla kosztu OCR w walucie bez kursu NBP, którego kwoty
 * klient właśnie potwierdził w złotych. Job OCR kategoryzował go bez kwoty
 * w złotych (#816, `plnAmountUnknown`): reguła firmy z widełkami (w złotych)
 * i model wtedy nie rozstrzygają. Klasyfikator dostaje wiersz po tym zapisie
 * (kwoty w złotych, sprzedawca i numer z formularza) i pozycje z odczytu
 * dokumentu, jak w jobie OCR przy koszcie przeliczonym kursem NBP.
 *
 * `null` = kategoria bez zmian:
 * - odczyt dokumentu nie pasuje do schematu;
 * - klasyfikator padł albo nic nie rozstrzygnął (`isDefaultCategorization`).
 *   Kategoria domyślna to wtedy „nie wiadomo”, nie kategoria od złotych, więc
 *   zostaje ta, którą klient widział i zatwierdził;
 * - metoda, której nie zna enum w bazie: zapis kosztu by padł. Od 00242 enum
 *   zna wszystkie (`rule_global_*` też), to zabezpieczenie na nową wartość.
 */
async function categoryInPln(
  tenantId: string,
  existing: {
    seller_name: string;
    seller_nip: string | null;
    document_number: string | null;
    issue_date: string;
    net_amount: number;
    vat_amount: number;
    gross_amount: number;
    ocr_extracted_data: Json | null;
  },
  updates: ExpenseReviewUpdates,
): Promise<(CategorizationResult & { method: DbCategorizationMethod }) | null> {
  const trace = existing.ocr_extracted_data;
  const documentNumber = updates.document_number ?? existing.document_number;
  const input = extractedInvoiceSchema.safeParse({
    ...(trace !== null && typeof trace === 'object' && !Array.isArray(trace) ? trace : {}),
    seller_name: updates.seller_name ?? existing.seller_name,
    seller_nip: nipDigits(updates.seller_nip !== undefined ? updates.seller_nip : existing.seller_nip),
    ...(documentNumber != null ? { document_number: documentNumber } : {}),
    issue_date: updates.issue_date ?? existing.issue_date,
    currency: 'PLN',
    net_amount: updates.net_amount ?? existing.net_amount,
    vat_amount: updates.vat_amount ?? existing.vat_amount,
    gross_amount: updates.gross_amount ?? existing.gross_amount,
  });
  if (!input.success) {
    console.warn('[expenses] kategoria po potwierdzeniu złotych bez zmian: odczyt dokumentu nie pasuje do schematu');
    return null;
  }

  let result: CategorizationResult;
  try {
    // W żądaniu klienta: model z krótszym limitem (telefon przerywa po 15 s).
    result = await categorizeExpense(tenantId, input.data, { interactive: true });
  } catch {
    // Wyjątek może zawierać dane dokumentu albo odpowiedź bazy.
    console.error('[expenses] kategoria po potwierdzeniu złotych bez zmian: klasyfikator niedostępny');
    return null;
  }
  if (isDefaultCategorization(result)) return null;
  const { method } = result;
  return isDbCategorizationMethod(method) ? { ...result, method } : null;
}

const refuse = (reason: ExpenseReviewRefusal, error: string): ExpenseReviewResult => ({ success: false, error, reason });

const MISSING = 'Wydatek nie istnieje';

const VAT_READ_FAILED =
  'Nie udało się odczytać ustawień VAT firmy, więc zmiany nie zapisaliśmy. Spróbuj ponownie za chwilę, ' +
  'a jeśli to się powtórzy, napisz na pomoc@faktway.pl.';

export async function reviewExpense(
  { supabase, userId, tenantId }: ExpenseReviewContext,
  expenseId: string,
  updates: ExpenseReviewUpdates,
  options: ExpenseReviewOptions = {},
): Promise<ExpenseReviewResult> {
  const { data: existing, error: readError } = await supabase
    .from('expenses')
    .select('is_reviewed, seller_nip, seller_name, document_number, kpir_column, category_label, categorization_method, categorization_confidence, net_amount, vat_amount, gross_amount, vat_deductible_amount, document_type, is_deductible, source, ksef_invoice_id, issue_date, ocr_extracted_data, updated_at')
    .eq('id', expenseId)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (!existing) {
    return refuse(readError ? 'read_failed' : 'not_found', MISSING);
  }

  const isKsefExpense = existing.source === 'ksef_inbox' || existing.ksef_invoice_id != null;
  if (isKsefExpense && options.refuseKsef) {
    return refuse('ksef', 'Wydatek z KSeF opiszesz na faktway.pl: tam porównasz go z fakturą z KSeF.');
  }
  if (isKsefExpense) {
    const parsed = ksefReviewSchema.safeParse(updates);
    if (!parsed.success) {
      return refuse('invalid', 'Nieprawidłowe dane wydatku KSeF');
    }
    updates = parsed.data;
    if (existing.source !== 'ksef_inbox') {
      return refuse('refused', 'Niespójne powiązanie kosztu KSeF. Wymagane uzgodnienie przez operatora.');
    }
  }

  // Dotyczy także historycznych kosztów bez nowego śladu FX: źródłem prawdy
  // jest waluta powiązanej faktury, a nie opcjonalny JSON przy wydatku.
  let excludedWithoutCurrencyReview = false;
  let missingKsefFxRate = false;
  let nieznanaWalutaKsef = false;
  if (existing.source === 'ksef_inbox') {
    const { data: invoice, error: invoiceError } = existing.ksef_invoice_id
      ? await supabase
        .from('invoices')
        .select('currency')
        .eq('id', existing.ksef_invoice_id)
        .eq('tenant_id', tenantId)
        .maybeSingle()
      : { data: null, error: null };
    const currency = invoice?.currency?.trim().toUpperCase();
    if (invoiceError || !currency || !/^[A-Z]{3}$/.test(currency)) {
      // Bez źródłowej waluty dopuszczamy wyłącznie bezpieczne wyłączenie
      // historycznego kosztu z KPiR; dalsze zatwierdzanie czeka na operatora.
      if (updates.is_deductible !== false) {
        return refuse('refused', 'Nie można potwierdzić waluty faktury KSeF');
      }
      excludedWithoutCurrencyReview = true;
      nieznanaWalutaKsef = true;
    } else if (currency !== 'PLN') {
      missingKsefFxRate = !hasKsefCurrencyRate(
        existing.ocr_extracted_data,
        currency,
        updates.issue_date ?? existing.issue_date,
      );
      excludedWithoutCurrencyReview = updates.is_deductible === false
        && (missingKsefFxRate || updates.confirmForeignCurrencyReview !== true);
      if (!excludedWithoutCurrencyReview && updates.confirmForeignCurrencyReview !== true) {
        return refuse(
          'refused',
          'Przed zatwierdzeniem wydatku walutowego sprawdź XML, kurs i kwoty PLN oraz potwierdź to w formularzu',
        );
      }
      if ((updates.is_deductible ?? existing.is_deductible) === true && missingKsefFxRate) {
        return refuse(
          'refused',
          'Brak potwierdzonego kursu przy tym koszcie KSeF. Nie można włączyć kwot w walucie obcej do KPiR.',
        );
      }
    }
  }

  // Złote potwierdza się raz. Formularz strony i telefonu wysyła pole
  // `confirmPlnAmounts` tylko przy kwotach w walucie, więc żądanie z nim (tak
  // albo nie) przy koszcie z potwierdzonymi już złotymi przyszło z ekranu
  // otwartego przed tamtym zapisem: odpowiedź nie doszła (telefon przerywa po
  // 15 s), druga karta, drugi telefon. Kwoty, KPiR i kategoria z takiego ekranu
  // są sprzed zapisu. Bez odmowy kwoty w walucie weszłyby do KPiR jako złote,
  // kategoria z przeliczenia by się cofnęła, a `learnFromCorrection` nadpisałby
  // nią regułę firmy. Telefon po tej odmowie (409) wczytuje listę od nowa.
  if (
    updates.confirmPlnAmounts !== undefined &&
    !isKsefExpense &&
    ocrPlnConfirmed(existing.ocr_extracted_data)
  ) {
    return refuse(
      'conflict',
      'Ten wydatek zapisał się już z kwotami w złotych. Otwórz go jeszcze raz: zobaczysz zapisane kwoty i kategorię.',
    );
  }

  // E17b: koszt OCR w walucie bez kursu NBP ma kwoty w walucie dokumentu.
  // Do KPiR wejdzie dopiero po jawnym potwierdzeniu, że klient wpisał złote;
  // bez niego KPiR liczyłaby np. 100 AED jako 100 zł. Ścieżka KSeF wyżej.
  const awaitingPlnCurrency = isKsefExpense ? null : ocrAmountsAwaitingPln(existing.ocr_extracted_data);
  const plnConfirmed = awaitingPlnCurrency !== null && updates.confirmPlnAmounts === true;
  if (
    awaitingPlnCurrency !== null &&
    !plnConfirmed &&
    (updates.is_deductible ?? existing.is_deductible) === true
  ) {
    return refuse(
      'refused',
      `Kwoty tego wydatku są w ${awaitingPlnCurrency}. Wpisz je w złotych i zaznacz w formularzu, że są w złotych. Dopiero wtedy wydatek wejdzie do KPiR.`,
    );
  }

  // Z-179: netto i VAT dają brutto. Liczone przed klasyfikatorem, żeby kwoty, których nie zapiszemy, do niego nie szły. Reguła nie
  // dotyczy faktury z KSeF w walucie bez kursu (VAT ma w złotych, a netto i brutto w walucie) ani zapisu poza KPiR bez potwierdzenia.
  // Z kursem wszystkie trzy kwoty są w złotych i zgodne co do grosza, bo kurs zapisuje tylko `costInPln`, razem z przeliczonymi kwotami.
  const zapisaneKwoty = { net: Number(existing.net_amount), vat: Number(existing.vat_amount ?? 0), gross: Number(existing.gross_amount) };
  const bladSumy = excludedWithoutCurrencyReview || missingKsefFxRate ? null : bladSumyKwot(zapisaneKwoty, {
    net: updates.net_amount ?? zapisaneKwoty.net,
    vat: updates.vat_amount ?? zapisaneKwoty.vat,
    gross: updates.gross_amount ?? zapisaneKwoty.gross,
  });

  const kpirChanged =
    updates.kpir_column !== undefined &&
    updates.kpir_column !== existing.kpir_column;
  const labelChanged =
    updates.category_label !== undefined &&
    updates.category_label !== existing.category_label;
  const categoryChanged = kpirChanged || labelChanged;

  const patch = buildExpenseUpdatePatch(updates, categoryChanged);
  if (excludedWithoutCurrencyReview || missingKsefFxRate) patch.is_reviewed = false;

  if (awaitingPlnCurrency !== null) {
    if (plnConfirmed) {
      // Potwierdzenie złotych sam włącza koszt do KPiR (karta FLO i notatka
      // OCR obiecują: „wejdzie z kwotą w złotych”), chyba że klient świadomie
      // odznaczył KPiR. Ślad potwierdzenia dochodzi obok oryginału z dokumentu.
      patch.is_deductible = updates.is_deductible ?? true;
      // FZ-042: wiersz sprzed obsługi walut mógł mieć do odliczenia VAT
      // z dokumentu w walucie; ten nie idzie do odliczenia automatycznie.
      patch.vat_deductible_amount = 0;
      const confirmedAt = new Date().toISOString();
      let categoryBefore: PlnConfirmationCategoryBefore | undefined;
      // Kategorię od automatu job liczył bez kwoty w złotych (#816), więc
      // liczymy ją od nowa od złotych, które idą do KPiR. Kategoria wybrana
      // przez klienta (w tym zapisie albo wcześniej) zostaje bez zmian, tak
      // samo gdy klasyfikator od złotych nic nie rozstrzyga.
      if (!bladSumy && !categoryChanged && categoryFromClassifier(existing)) {
        const inPln = await categoryInPln(tenantId, existing, updates);
        if (
          inPln &&
          (inPln.kpir_column !== existing.kpir_column || inPln.category_label !== existing.category_label)
        ) {
          patch.kpir_column = inPln.kpir_column;
          patch.category_label = inPln.category_label;
          patch.categorization_method = inPln.method;
          patch.categorization_confidence = inPln.confidence;
          // Klient zatwierdzał kategorię, której już nie ma: koszt wchodzi do
          // KPiR z nową kategorią i zostaje „do opisania”, jak każdy koszt
          // OCR z kategorią od automatu (decyzja z 20.11.2026).
          patch.is_reviewed = false;
          // Kolumna KPiR zmieniła się bez wyboru klienta: przy koszcie zostaje,
          // jaka była (ten sam zapis co kwoty, więc nie rozjedzie się z nimi).
          categoryBefore = {
            kpir_column: existing.kpir_column,
            category_label: existing.category_label,
            categorization_method: existing.categorization_method,
            categorization_confidence: existing.categorization_confidence,
          };
        }
      }
      patch.ocr_extracted_data = withPlnConfirmation(
        existing.ocr_extracted_data,
        userId,
        confirmedAt,
        categoryBefore,
      );
    } else {
      // Zapis poza KPiR bez potwierdzenia: kwoty dalej w walucie, koszt
      // zostaje „do opisania” (jak koszt KSeF bez potwierdzonego kursu).
      patch.is_reviewed = false;
    }
  }

  // Formularz wysyła VAT zawsze: odliczenie liczymy od nowa tylko przy
  // faktycznej zmianie, inaczej JPK_V7M odliczałby odczyt OCR.
  const vatBefore = Number(existing.vat_amount ?? 0);
  if (updates.vat_amount !== undefined && updates.vat_amount !== vatBefore) {
    // Dokument OCR w walucie obcej: VAT nie idzie do odliczenia automatycznie
    // (`lib/ocr/currency.ts`, `vatDeductible: 0`), także po ręcznej poprawce.
    // Bez tego poprawka z 0 dawała pełne odliczenie (`before.vat === 0`).
    const obcaWaluta = !isKsefExpense && ocrForeignCurrency(existing.ocr_extracted_data) !== null;
    // Z VAT 0,00 zł nie widać proporcji, więc koszt liczy się jak nowy: firma zwolniona podmiotowo nie odlicza nic (Z-175).
    // Nieudany odczyt zwolnienia to odmowa, bo pełne odliczenie zaniżyłoby koszt w KPiR. Kto widzi koszt, widzi też firmę (ta sama
    // reguła członkostwa, 00037), więc biuro przy koszcie klienta stałej odmowy nie dostanie.
    let zwolniona = false;
    if (vatBefore === 0 && !obcaWaluta) {
      try {
        zwolniona = isSubjectiveVatExemption(await readTenantVatExemption(supabase, tenantId));
      } catch {
        console.error('[expenses] poprawka VAT z 0,00 zł bez zapisu: nie można odczytać zwolnienia z VAT');
        return refuse('write_failed', VAT_READ_FAILED);
      }
    }
    // Pozycje dokumentu rozstrzygają o noclegu i gastronomii u czynnego podatnika; koszt z KSeF ma je w pliku.
    const pozycje = vatBefore === 0 && !zwolniona ? await pozycjeKosztu(supabase, tenantId, existing) : [];
    patch.vat_deductible_amount = odliczeniePoZmianieVat(
      { vat: vatBefore, deductible: Number(existing.vat_deductible_amount ?? 0) },
      updates.vat_amount,
      {
        obcaWaluta,
        zwolniona,
        dokument: { sprzedawca: updates.seller_name ?? existing.seller_name, pozycje },
      },
    );
  }

  // Z-156: kwota od człowieka zastępuje wyliczoną, także przy kosztach w walucie, gdy są już w złotych.
  const odliczenie = updates.vat_deductible_amount;
  const bezDecyzji = patch.vat_deductible_amount ?? Number(existing.vat_deductible_amount ?? 0);
  if (odliczenie !== undefined) {
    const odmowa = await odmowaOdliczenia(supabase, tenantId, { ...existing, id: expenseId }, {
      kwota: odliczenie,
      vat: updates.vat_amount ?? vatBefore,
      data: updates.issue_date ?? existing.issue_date,
      brutto: updates.gross_amount ?? existing.gross_amount,
      // Te same warunki co pole w formularzu: bez kursu albo potwierdzenia kwoty nie są w złotych.
      kwotyWWalucie: (awaitingPlnCurrency !== null && !plnConfirmed) || missingKsefFxRate || nieznanaWalutaKsef,
    });
    if (odmowa) return refuse('refused', odmowa);
    patch.vat_deductible_amount = odliczenie;
  }

  // Z-106: kategoria nie może zastąpić decyzji o zakupie powyżej 10 000 zł.
  const beforeSave = { ...existing, id: expenseId };
  const refusal = await odmowaZmianyKosztu(supabase, tenantId, beforeSave, { ...beforeSave, ...patch });
  if (refusal) return refuse('refused', refusal);

  // Z-179. Po odmowie wyżej: kto kwot nie może zmienić, nie ma ich też poprawiać.
  if (bladSumy) return refuse('refused', bladSumy);

  // Ślad decyzji przed zapisem kosztu, tylko gdy kwota nie wynika z samej zmiany VAT i różni się od tej, którą program wpisałby sam.
  // Nieudany wpis to odmowa. Kolejność celowa: wpis o zapisie, który się potem nie udał, niczego nie zmienia, a kwota od człowieka
  // bez wpisu wyglądałaby jak z programu. `review_ksef_expense` przyjmuje `vat_deductible_amount` od migracji 00127.
  const vat = updates.vat_amount ?? vatBefore;
  if (
    odliczenie !== undefined &&
    await czyDecyzjaCzlowieka(supabase, tenantId, existing, {
      kwota: odliczenie, vat, sprzedawca: updates.seller_name ?? existing.seller_name, zProporcji: vat === vatBefore ? null : bezDecyzji,
    })
  ) {
    const zapisany = await logAuditWithResult({
      action: AKCJA_ODLICZENIA, tenantId, userId, entityType: 'expense', entityId: expenseId,
      metadata: { vatDeductibleAmount: odliczenie, before: Number(existing.vat_deductible_amount ?? 0) },
    });
    if (!zapisany) return refuse('write_failed', 'Nie udało się zapisać kwoty VAT do odliczenia. Spróbuj ponownie za chwilę.');
  }

  if (isKsefExpense) {
    // The only privileged write path for a KSeF expense. The service-role-only
    // RPC repeats membership and tenant checks, compares updated_at, and writes
    // the audit row in the same database transaction as the expense update.
    const { data: updatedId, error } = await createAdminClient().rpc('review_ksef_expense', {
      p_tenant_id: tenantId,
      p_expense_id: expenseId,
      p_actor_user_id: userId,
      p_expected_updated_at: existing.updated_at,
      p_patch: patch,
    });
    if (error) {
      return refuse('write_failed', 'Nie udało się bezpiecznie zapisać kosztu KSeF');
    }
    if (updatedId !== expenseId) {
      return refuse('conflict', 'Wydatek zmienił się w międzyczasie. Odśwież stronę.');
    }
  } else {
    const { data: updated, error } = await supabase
      .from('expenses')
      .update(patch)
      .eq('id', expenseId)
      .eq('tenant_id', tenantId)
      .select('id')
      .maybeSingle();

    // Strona pokazuje treść błędu bazy jak dotąd; telefon dostaje z `reason` własne zdanie.
    if (error?.hint === 'koszt_powyzej_progu') return refuse('refused', error.message); // 00289, zdanie dla klienta
    if (error) return refuse('write_failed', error.message);
    if (!updated) {
      return refuse('not_found', MISSING);
    }
  }

  // Poprawiony sprzedawca albo data mogą być dokumentem, o który pyta karta (Z-151), także gdy koszt zostaje do opisania.
  await closeFoundDocsAfterSave(tenantId, expenseId);

  // `is_reviewed: false` w zapisie: koszt dalej jest do opisania, więc pytanie zostaje.
  if (patch.is_reviewed === true) {
    await closeReviewCard(tenantId, expenseId);
    // Tylko opis nieopisanego kosztu (Z-147): poprawka opisanego nie zastępuje kliknięcia „Sprawdzone” przy nietypowej kwocie.
    if (existing.is_reviewed === false) await oznaczOpisanyKoszt({ supabase, userId }, tenantId, {
      id: expenseId,
      dataWystawienia: updates.issue_date ?? existing.issue_date,
      brutto: updates.gross_amount ?? existing.gross_amount,
    });
  }

  const resolvedKpir = updates.kpir_column ?? existing.kpir_column;
  const resolvedLabel = updates.category_label ?? existing.category_label;

  if (
    categoryChanged &&
    resolvedKpir != null &&
    resolvedLabel != null &&
    resolvedLabel !== ''
  ) {
    try {
      await learnFromCorrection(tenantId, {
        // Skasowany NIP (`null`) to brak NIP, więc reguła idzie po nazwie. Pole, którego nie ma w zapisie: jak było.
        seller_nip: updates.seller_nip !== undefined ? updates.seller_nip : existing.seller_nip,
        seller_name: updates.seller_name ?? existing.seller_name,
        kpir_column: resolvedKpir,
        category_label: resolvedLabel,
      });
    } catch {
      // Wyjątek może zawierać dane formularza lub odpowiedź bazy.
      console.error('[expenses] learnFromCorrection failed');
    }
  }

  revalidatePath('/expenses');
  revalidatePath(`/expenses/${expenseId}`);
  revalidatePath('/reports/kpir');
  return { success: true };
}
