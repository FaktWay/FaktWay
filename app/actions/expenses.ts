'use server';

import * as Sentry from '@sentry/nextjs';
import { revalidatePath } from 'next/cache';

import { readOcrJobStatus, OCR_JOB_MISSING } from '@/lib/expenses/ocr-status';
import { logAudit, logAuditWithResult } from '@/lib/audit/log';
import { czyPytacOSprzedawce } from '@/lib/expenses/zakup-z-zagranicy';
import { createManualExpense } from '@/lib/expenses/manual-expense';
import { AKCJA_ODLICZENIA } from '@/lib/expenses/odliczenie-vat-dane';
import { closeFoundDocsAfterSave } from '@/lib/flo/functions/expense-missing-close';
import { reviewExpense, type ExpenseReviewUpdates } from '@/lib/expenses/review';
import { isUuid } from '@/lib/supabase/active-org';
import { createClient } from '@/lib/supabase/server';
import { requireUserAndActiveOrg } from '@/lib/supabase/auth-context';
import { komunikatWejsciaAkcji } from '@/lib/supabase/komunikat-wejscia';

/**
 * Sprawdź status OCR joba (do pollowania z UI). Logika i trzy wyniki
 * (zadanie jest, zadania nie ma, „nie wiem”): `lib/expenses/ocr-status.ts`,
 * wspólne z trasą telefonu `GET /api/mobile/v1/wydatki/odczyt/{id}` (M9).
 */
export async function getOcrJobStatusAction(ocrJobId: string) {
  // Argument akcji przychodzi z przeglądarki. Nie-UUID to nie chwilowy błąd,
  // tylko zadanie, którego nie ma: odpowiadamy bez zapytania do bazy.
  if (!isUuid(ocrJobId)) return OCR_JOB_MISSING;
  return readOcrJobStatus(await createClient(), ocrJobId);
}

/**
 * Zaakceptuj/popraw expense; jeśli user zmienił kategorię, ucz się. Logika:
 * `lib/expenses/review.ts`, wspólna z trasą telefonu (M9). Strona dostaje
 * samo `error`, jak przed wydzieleniem.
 */
export async function reviewExpenseAction(
  expenseId: string,
  updates: ExpenseReviewUpdates,
) {
  let auth;
  try {
    auth = await requireUserAndActiveOrg();
  } catch (e) {
    // Komunikat z wejścia akcji (np. tryb tylko do odczytu po końcu abonamentu z wyjściem
    // Ustawienia > Abonament) trafia do klienta; inne błędy dostają ogólny tekst.
    return {
      success: false as const,
      error: komunikatWejsciaAkcji(e),
    };
  }
  const { supabase, user, tenantId } = auth;

  const result = await reviewExpense({ supabase, userId: user.id, tenantId }, expenseId, updates);
  if (!result.success) return { success: false as const, error: result.error };
  return { success: true as const };
}

export async function deleteExpenseAction(expenseId: string) {
  // Sesja po drugim kroku MFA i potwierdzone członkostwo, nie sam `getUser()`
  // z firmą z ciasteczka (AUD-58).
  let auth;
  try {
    auth = await requireUserAndActiveOrg();
  } catch (e) {
    // Komunikat z wejścia akcji (np. tryb tylko do odczytu po końcu abonamentu z wyjściem
    // Ustawienia > Abonament) trafia do klienta; inne błędy dostają ogólny tekst.
    return {
      success: false as const,
      error: komunikatWejsciaAkcji(e),
    };
  }
  const { supabase, tenantId } = auth;

  // Jedyny zapis tej akcji. Przed nim nic nie znika (ani zdjęcie z magazynu, ani wpisy), więc po odmowie
  // bazy koszt zostaje cały. Bez drugiego kroku nie ma też czego cofać.
  const { error, count } = await supabase
    .from('expenses')
    .delete({ count: 'exact' })
    .eq('id', expenseId)
    .eq('tenant_id', tenantId);

  if (error) {
    return {
      success: false as const,
      error: error.code === '42501'
        ? 'Koszt powiązany z KSeF pozostaje jako ślad faktury. Możesz wyłączyć go z KPiR.'
        // M.in. odmowa z 00282 (samochód z UE czeka na biuro): baza daje gotowe zdanie dla klienta.
        : error.message,
    };
  }
  if (count === 0) {
    return { success: false as const, error: 'Wydatek nie istnieje' };
  }
  // Usunięty koszt mógł być dokumentem, który zamknął pytanie o brak: wtedy pytanie wraca (Z-151).
  await closeFoundDocsAfterSave(tenantId, expenseId);

  revalidatePath('/expenses');
  return { success: true as const };
}

/**
 * Koszt wpisany ręcznie (krok 3.8, część 1): opłata bez faktury, składka,
 * zakup bez zdjęcia. Logika i opis niezmienników: `lib/expenses/manual-expense.ts`.
 * Osoba i firma z sesji; `expectedTenantId` (firma, dla której strona
 * wyrenderowała formularz) tylko do porównania z firmą aktywną (UX-01).
 */
export type ManualExpenseActionResult =
  /** `uwaga`: koszt jest zapisany, ale o czymś człowiek musi wiedzieć. */
  | {
      success: true;
      expenseId: string;
      duplicate: boolean;
      uwaga?: string;
      /** Strona kosztu pyta o sprzedawcę spoza Polski (Z-101). Też wtedy, gdy koszt już był i nie wiemy, co w nim jest. */
      pytanieOSprzedawce?: true;
    }
  | { success: false; error: string };

export async function createManualExpenseAction(
  values: unknown,
  expectedTenantId: string,
): Promise<ManualExpenseActionResult> {
  let auth;
  try {
    auth = await requireUserAndActiveOrg({ expectedTenantId });
  } catch (e) {
    return { success: false, error: e instanceof Error && e.message ? e.message : 'Brak autoryzacji' };
  }
  const { supabase, user, tenantId } = auth;
  const result = await createManualExpense({ supabase, userId: user.id, tenantId }, values);
  if (!result.success) return result;
  let uwaga: string | undefined;
  // Tutaj, a nie w `createManualExpense`: tamten plik ładuje też formularz w przeglądarce.
  await closeFoundDocsAfterSave(tenantId, result.expenseId);
  if (!result.duplicate && result.row) {
    await logAudit({
      action: 'expense.created_manually',
      tenantId,
      userId: user.id,
      entityType: 'expense',
      entityId: result.expenseId,
      metadata: {
        documentType: result.row.document_type,
        documentNumber: result.row.document_number ?? null,
        grossAmount: result.row.gross_amount,
        kpirColumn: result.row.kpir_column,
        isDeductible: result.row.is_deductible,
        // Z-156: ta sama informacja co w osobnym wpisie niżej, żeby decyzja nie zależała od jednego zapisu (`czyUstalone`).
        ...(result.odliczenieWpisane ? { vatDeductibleSet: true } : {}),
      },
    });
    // Z-156: ślad, że kwotę odliczenia podał człowiek, a nie program. Koszt już jest i nie da się go stąd cofnąć, więc nieudany
    // wpis mówi o tym człowiekowi i operatorowi, zamiast zniknąć.
    if (result.odliczenieWpisane) {
      const zapisany = await logAuditWithResult({
        action: AKCJA_ODLICZENIA, tenantId, userId: user.id, entityType: 'expense', entityId: result.expenseId,
        metadata: { vatDeductibleAmount: result.row.vat_deductible_amount ?? 0 },
      });
      if (!zapisany) {
        Sentry.captureMessage('Brak wpisu o ręcznym VAT do odliczenia', { level: 'error', tags: { area: 'expenses.vat_deduction' }, extra: { tenantId, expenseId: result.expenseId } });
        uwaga = 'Koszt jest zapisany, ale wpis o kwocie VAT do odliczenia nie trafił do dziennika zmian. Napisz na pomoc@faktway.pl, dopiszemy go.';
      }
    }
    revalidatePath('/expenses');
  }
  // Z zapisanego wiersza, a nie z pól formularza: ta sama reguła co na stronie kosztu.
  const { row } = result;
  const pytanie = row === null || czyPytacOSprzedawce({
    source: row.source, ksef_invoice_id: null, seller_nip: row.seller_nip ?? null, vat_amount: row.vat_amount ?? 0, vat_rate: null, ocr_extracted_data: null,
  });
  return {
    success: true, expenseId: result.expenseId, duplicate: result.duplicate,
    ...(uwaga ? { uwaga } : {}), ...(pytanie ? { pytanieOSprzedawce: true as const } : {}),
  };
}
