import { requireTenantMember } from './tenant-boundary';
/**
 * Job OCR zdjęcia wydatku (R2 → Claude Vision → kategoria KPiR → `expenses`).
 */

import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';

import { NonRetriableError } from '../errors';
import type { JobContext } from '@/lib/jobs/registry';

import { categorizeExpense } from '@/lib/categorization';
import { uslugaBezOdliczenia } from '@/lib/categorization/bez-odliczenia-vat';
import { createProposal } from '@/lib/flo/proposals';
import { polaczKopieFakturyKsef } from '@/lib/expenses/kopia-faktury-ksef';
import { configuredKsefEnvironment } from '@/lib/ksef/claim-environment';
import {
  assessBeforeSave,
  buildExpenseReviewProposal,
  buildOcrFailedProposal,
  ocrFailedTopicKey,
  readSellerHistory,
  savedIssues,
  type ExpenseIssue,
  type OcrFacts,
} from '@/lib/flo/functions/expense-review';
import { closeFoundDocsAfterSave } from '@/lib/flo/functions/expense-missing-close';
import { closeReviewCard } from '@/lib/flo/functions/expense-review-close';
import { extractInvoiceFromImage } from '@/lib/ocr/engine';
import { komunikatBleduOdczytu, OCR_NIEUDANY_PO_PROBACH, trescPowiadomienia } from '@/lib/ocr/komunikat-dla-klienta';
import { checkTenantAiBudget, recordTenantAiUsage } from '@/lib/ai/tenant-ai-budget';
import {
  extractedInvoiceSchema,
  type ExtractedInvoice,
} from '@/lib/ocr/schema';
import type { RateStamp } from '@/lib/flo/nbp';
import { nbpRateForCost } from '@/lib/nbp/client';
import { costInPln, documentCurrency, HOME_CURRENCY } from '@/lib/ocr/currency';
import { sendPushToUser } from '@/lib/push/sender';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';
import { czyPojazdZUe, ZNAK_POJAZDU } from '@/lib/expenses/pojazd-z-ue';
import { KLUCZ_UWAG, uwagiKosztu } from '@/lib/expenses/uwagi-odczytu';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { createAdminClient } from '@/lib/supabase/admin';
import { downloadExpensePhoto } from '@/lib/storage/expenses';
import type { Database, Json } from '@/types/database';

import { ocrProcessPhotoRequested } from '../events';

type OcrJobRow = Database['public']['Tables']['ocr_jobs']['Row'];
type OcrJobUpdate = Database['public']['Tables']['ocr_jobs']['Update'];

function extractedInvoiceToJson(data: ExtractedInvoice, fx: RateStamp | null = null, uwagi: ExpenseIssue[] | null = null): Json {
  // Znak dla bazy (00258): sprawa samochodu z UE powstaje w tej samej transakcji co koszt, bez osobnego kroku do ponowienia.
  const pojazd = czyPojazdZUe(data) ? { [ZNAK_POJAZDU]: true } : {};
  return JSON.parse(JSON.stringify({ ...data, ...(fx ? { fx } : {}), ...pojazd, ...(uwagi ? { [KLUCZ_UWAG]: uwagi } : {}) })) as Json;
}

/** Kolumny zapisanego wydatku, z których job kończy zadanie bez ponownego OCR. */
const SAVED_EXPENSE_COLUMNS =
  'id, seller_name, seller_nip, net_amount, vat_amount, gross_amount, issue_date, kpir_column, category_label, is_reviewed, is_deductible, ocr_extracted_data' as const;

type SavedExpense = Pick<
  Database['public']['Tables']['expenses']['Row'],
  | 'id'
  | 'seller_name'
  | 'seller_nip'
  | 'net_amount'
  | 'vat_amount'
  | 'gross_amount'
  | 'issue_date'
  | 'kpir_column'
  | 'category_label'
  | 'is_reviewed'
  | 'is_deductible'
  | 'ocr_extracted_data'
>;

/**
 * Wydatek zapisany już z tego zadania OCR w tej firmie (albo `null`).
 * Błąd odczytu rzuca — job nie może wtedy zapisać ani ogłosić porażki
 * „w ciemno”. `limit(1)`: dawne duble (sprzed B4) nie mogą zablokować joba.
 */
async function findOcrJobExpense(
  supabase: ReturnType<typeof createAdminClient>,
  tenantId: string,
  ocrJobId: string,
): Promise<SavedExpense | null> {
  const { data, error } = await supabase
    .from('expenses')
    .select(SAVED_EXPENSE_COLUMNS)
    .eq('tenant_id', tenantId)
    .eq('ocr_job_id', ocrJobId)
    .limit(1)
    .maybeSingle();
  if (error) {
    throw new Error(`Nie można sprawdzić, czy wydatek już istnieje: ${error.message}`);
  }
  return data;
}

/** Karta z gotową oceną historii nie używa. */
const NO_HISTORY = { count: 0, medianGross: 0 } as const;

/** Dzień wysłania zdjęcia: z zadania, a nie z zegara, więc ponowienie po miesiącu ocenia datę dokumentu tak samo. */
function sentOn(createdAt: string | null | undefined): string | undefined {
  const chwila = new Date(createdAt ?? '');
  return Number.isNaN(chwila.getTime()) ? undefined : todayInWarsaw(chwila);
}

/** Treść karty przeglądu i powiadomienia o rozpoznanym wydatku. */
interface ExpenseReviewSource {
  facts: OcrFacts;
  /** Ocena zapisana przy koszcie (Z-162); `null`: nie ma jej, więc karta ocenia koszt sama. */
  issues: ExpenseIssue[] | null;
  applied: { kpirColumn: string | null; categoryLabel: string | null };
  /** `expenses.is_deductible` wiersza — odcisk karty musi się z nim zgadzać. */
  deductible: boolean;
  /** Kwota do powiadomienia: „123.00 PLN” albo „100.00 EUR (bez kursu)”. */
  amountLabel: string;
}

// Wąski odczyt śladu OCR zapisanego przy wydatku — pełny schemat odczytu
// mógł się zmienić od zapisu (ponowienie po wdrożeniu).
const savedOcrTraceSchema = z.object({
  currency: z.string().nullish(),
  ocr_confidence: z.number().nullish(),
  fx: z.unknown().optional(),
  [ZNAK_POJAZDU]: z.unknown().optional(),
});

/**
 * Karta i powiadomienie z ZAPISANEGO wydatku (E15): ponowienie i przegrany
 * wyścig nie mogą pokazać klientowi innego odczytu modelu niż ten, który
 * trafił do KPiR — ani `undo` cofać do wartości, których wiersz nie miał.
 * Zgodne z pierwszym przebiegiem: kwoty w złotych albo w walucie dokumentu
 * (bez kursu NBP), pewność odczytu ze śladu OCR, kategoria z wiersza.
 */
function reviewSourceFromSaved(expense: SavedExpense, job: Pick<OcrJobRow, 'created_at'>): ExpenseReviewSource {
  const trace = savedOcrTraceSchema.safeParse(expense.ocr_extracted_data);
  const currency = documentCurrency({ currency: trace.success ? trace.data.currency : null });
  const withoutRate = currency !== HOME_CURRENCY && !(trace.success && trace.data.fx);
  return {
    facts: {
      sellerName: expense.seller_name,
      sellerNip: expense.seller_nip,
      netAmount: expense.net_amount,
      vatAmount: expense.vat_amount,
      grossAmount: expense.gross_amount,
      issueDate: expense.issue_date,
      sentOn: sentOn(job.created_at),
      // Nieczytelny ślad (nie powinien się zdarzyć): pewność 0 daje kartę-pytanie,
      // nie meldunek „zaksięgowałem”.
      confidence: trace.success ? (trace.data.ocr_confidence ?? null) : 0,
      categoryLabel: expense.category_label,
      amountCurrency: withoutRate ? currency : HOME_CURRENCY,
      pojazdZUe: trace.success && trace.data[ZNAK_POJAZDU] === true,
    },
    issues: savedIssues(uwagiKosztu(expense.ocr_extracted_data)),
    applied: { kpirColumn: expense.kpir_column, categoryLabel: expense.category_label },
    deductible: expense.is_deductible,
    amountLabel: withoutRate
      ? `${expense.gross_amount.toFixed(2)} ${currency} (bez kursu)`
      : `${expense.gross_amount.toFixed(2)} PLN`,
  };
}

/** Czy koszt jest opisany teraz, a nie wtedy, gdy zapisało go to zadanie. Błąd odczytu rzuca, a ponowienie nie płaci za odczyt zdjęcia. */
async function isExpenseReviewed(
  supabase: ReturnType<typeof createAdminClient>,
  tenantId: string,
  expenseId: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('expenses')
    .select('is_reviewed')
    .eq('tenant_id', tenantId)
    .eq('id', expenseId)
    .maybeSingle();
  if (error) throw new Error(`Nie można sprawdzić, czy koszt jest opisany: ${error.message}`);
  return data?.is_reviewed === true;
}

/**
 * Karta „nie odczytałem” tego zadania — najwyżej jedna, także gdy klient już ją
 * zamknął. `createProposal` widzi tylko karty otwarte i zatwierdzone, a pg-boss
 * potrafi doręczyć ten sam job jeszcze raz (paczkę rozlicza dopiero po całości,
 * więc śmierć workera w jej trakcie wraca job, który już skończył). Bez tego
 * odczytu karta zamknięta przez klienta wróciłaby jako nowa. Błąd odczytu rzuca.
 */
async function createFailedCardOnce(
  supabase: ReturnType<typeof createAdminClient>,
  tenantId: string,
  ocrJobId: string,
): Promise<void> {
  const { data: existing, error } = await supabase
    .from('flo_proposals')
    .select('status')
    .eq('tenant_id', tenantId)
    .eq('topic_key', ocrFailedTopicKey(ocrJobId))
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Nie można sprawdzić karty porażki: ${error.message}`);
  if (!existing) await createProposal(buildOcrFailedProposal(tenantId, ocrJobId));
}

/**
 * Wydatek z tego zadania jest w bazie, więc otwarta karta „nie odczytałem”
 * (z wcześniejszego doręczenia tego joba) mówi nieprawdę, a jej „Wgraj je
 * jeszcze raz” prowadzi do drugiego kosztu w KPiR. Zamykamy ją tak, jak
 * producenci FLO zamykają pytanie, na które odpowiedział świat (`stale`), i
 * tylko otwartą, żeby nie nadpisać decyzji klienta. Błąd zapisu rzuca.
 */
async function closeFailedCard(
  supabase: ReturnType<typeof createAdminClient>,
  tenantId: string,
  ocrJobId: string,
): Promise<void> {
  const { error } = await supabase
    .from('flo_proposals')
    .update({ status: 'expired', dismissed_reason: 'stale' })
    .eq('tenant_id', tenantId)
    .eq('topic_key', ocrFailedTopicKey(ocrJobId))
    .eq('status', 'open');
  if (error) throw new Error(`Nie można zamknąć karty porażki: ${error.message}`);
}

/**
 * Karta po wyczerpaniu prób to dodatek do statusu zadania, który jest już
 * zapisany: jej awaria kończy się logiem i Sentry, nie wyjątkiem.
 */
async function bestEffortCard(
  step: string,
  ids: { ocrJobId: string; tenantId: string },
  logger: JobContext['logger'],
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn();
  } catch (e) {
    logger.warn('OCR: karta FLO po wyczerpaniu prób nieudana — status zadania zostaje', {
      ...ids,
      error: e instanceof Error ? e.message : String(e),
    });
    Sentry.captureException(e, { tags: { job: 'process-ocr', step }, extra: ids });
  }
}

/**
 * Obsługa po wyczerpaniu prób (pg-boss `onExhausted`, `lib/jobs/run-job.ts`):
 * zadanie OCR dostaje wynik, żeby UI przestało pokazywać „przetwarzanie”,
 * a gdy wydatek nie powstał — kartę z drogą wyjścia w `flo_proposals` (E17).
 * Wątku FLO nie montuje dziś żaden ekran (Pulpit bez FLO od 19.10), więc
 * klient widzi status zadania w Wydatkach, a kartę dopiero po powrocie wątku.
 *
 * Nie przy każdym wyczerpaniu: ponowienia samego pg-boss (utrata heartbeatu,
 * zamknięcie workera) tej funkcji nie wołają — zadanie zostaje wtedy
 * „processing” (strażnik `findStuckOcrJobs` nie jest podpięty, E15).
 */
export async function onProcessOcrExhausted(
  error: Error,
  data: { ocrJobId: string; tenantId: string },
  { logger }: Pick<JobContext, 'logger'>,
): Promise<void> {
  const { ocrJobId, tenantId } = data;
  const supabase = createAdminClient();

  // Wydatek mógł już powstać, a na stałe padł dopiero krok po zapisie (karta
  // agenta, powiadomienie — np. autor zdjęcia odszedł z firmy). „Nieudane”
  // kazałoby klientowi wgrać paragon jeszcze raz, czyli drugi raz do KPiR.
  // Wtedy zadanie kończy się wskazaniem na zapisany wydatek. Gdy nie da się
  // tego sprawdzić, odczyt rzuca: zadanie zostaje „pending” albo „processing”
  // (run-job zapisze błąd), zamiast ogłaszać porażkę w ciemno.
  const saved = await findOcrJobExpense(supabase, tenantId, ocrJobId);
  if (saved) {
    const { error: updateError } = await supabase
      .from('ocr_jobs')
      .update({ status: 'completed', expense_id: saved.id, completed_at: new Date().toISOString() })
      .eq('id', ocrJobId)
      .eq('tenant_id', tenantId);
    if (updateError) throw new Error(`Nie można oznaczyć zadania OCR: ${updateError.message}`);
    await bestEffortCard('exhausted-close-failed-card', data, logger, () =>
      closeFailedCard(supabase, tenantId, ocrJobId),
    );
    return;
  }

  const { data: marked, error: updateError } = await supabase
    .from('ocr_jobs')
    .update({
      status: 'failed',
      error_message: error.message?.slice(0, 500) || OCR_NIEUDANY_PO_PROBACH,
      completed_at: new Date().toISOString(),
    })
    .eq('id', ocrJobId)
    .eq('tenant_id', tenantId)
    .select('source_file_path')
    .maybeSingle();
  if (updateError) throw new Error(`Nie można oznaczyć zadania OCR: ${updateError.message}`);

  // Karta mówi „zdjęcie zostało w archiwum”. Bez zadania tej firmy (zły ładunek)
  // albo bez wgranego pliku byłaby nieprawdą, więc wtedy zostaje sam status.
  if (!marked?.source_file_path || marked.source_file_path === 'pending') return;

  await bestEffortCard('exhausted-failed-card', data, logger, () =>
    createFailedCardOnce(supabase, tenantId, ocrJobId),
  );
}

/**
 * Runner joba (worker pg-boss).
 * Rejestracja pg-boss: lib/jobs/handlers/package-c.ts
 */
export async function runProcessOcr(data: Parameters<typeof ocrProcessPhotoRequested.create>[0], { step, logger }: JobContext) {
    const { ocrJobId, tenantId } = ocrProcessPhotoRequested.parse(data);
    const supabase = createAdminClient();

    const job = await step.run('load-job', async () => {
      const { data: row, error } = await supabase
        .from('ocr_jobs')
        .select('*')
        .eq('id', ocrJobId)
        .eq('tenant_id', tenantId)
        .single();

      if (error || !row) {
        throw new NonRetriableError('Job nie istnieje lub niewłaściwy tenant');
      }

      const jobRow = row as OcrJobRow;
      // Autor usunął konto (AUD-41: created_by = NULL) — koszt nie ma autora.
      const createdBy = jobRow.created_by;
      if (!createdBy) throw new NonRetriableError('Autor zadania OCR usunął konto');
      await requireTenantMember(createdBy, tenantId);
      const sourceFilePath = jobRow.source_file_path;
      if (!sourceFilePath || sourceFilePath === 'pending') {
        throw new NonRetriableError('Brak pliku źródłowego dla joba OCR');
      }
      return { ...jobRow, created_by: createdBy, source_file_path: sourceFilePath };
    });

    /**
     * Wspólny koniec joba, gdy wydatek z tego zadania jest w bazie: oznaczenie
     * zadania, karta przeglądu i powiadomienie. `fresh` — wydatek zapisał ten
     * przebieg (jak dotąd, ze śladem odczytu i tokenami). `saved` — zapisał go
     * wcześniejszy albo równoległy przebieg: bez nadpisywania śladu odczytu,
     * a karty nie tworzymy ponownie, gdy klient już na nią zareagował
     * (`createProposal` widzi tylko karty otwarte i zatwierdzone, więc po
     * „Zgadza się” albo „Nie teraz” otworzyłby nową).
     */
    const finish = async (
      expenseId: string,
      source: ExpenseReviewSource,
      mode:
        | { kind: 'fresh'; trace: Database['public']['Tables']['ocr_jobs']['Update'] }
        | { kind: 'saved'; isReviewed: boolean },
    ) => {
      // FZ-022, D29 (00215): zdjęcie faktury, która jest już w Kosztach z KSeF, łączy się z kosztem z KSeF, także po
      // ponowieniu (drugie wywołanie nic nie zmienia). Fail-open: koszt ze zdjęcia jest zapisany, a odczyt okresu i tak
      // odmawia przy dublu (#839), więc błąd idzie do logu i Sentry bez porażki zadania OCR. Bez przełącznika
      // `KOSZTY_LACZ_KOPIE_KSEF` nic się nie dzieje.
      await step.run('link-ksef-copy', async () => {
        try {
          const wynik = await polaczKopieFakturyKsef(supabase, { tenantId, expenseId, environment: configuredKsefEnvironment(), logger });
          if (wynik !== 'wylaczone') logger.info('OCR: kopia faktury z KSeF', { ocrJobId, expenseId, wynik });
        } catch (e) {
          logger.warn('OCR: nie udało się połączyć kopii faktury z kosztem z KSeF', {
            ocrJobId,
            expenseId,
            error: e instanceof Error ? e.message : String(e),
          });
          Sentry.captureException(e, { tags: { job: 'process-ocr', step: 'link-ksef-copy' }, extra: { ocrJobId, tenantId, expenseId } });
        }
      });

      await step.run('mark-completed', async () => {
        const { error } = await supabase
          .from('ocr_jobs')
          .update({
            ...(mode.kind === 'fresh' ? mode.trace : {}),
            status: 'completed',
            expense_id: expenseId,
            completed_at: new Date().toISOString(),
          })
          .eq('id', ocrJobId)
          .eq('tenant_id', tenantId);

        if (error) throw new Error(error.message);
      });

      // Także przed wyjściem dla przejrzanego kosztu: koszt jest, więc „nie
      // odczytałem” nie może stać w wątku. Błąd ponawia job od zapisanego
      // wydatku, bez drugiego płatnego OCR (E15).
      await step.run('close-failed-card', () => closeFailedCard(supabase, tenantId, ocrJobId));

      // Pytanie o brakujący dokument znika z tym dokumentem (Z-151). Błąd idzie do Sentry i nie ponawia joba.
      await step.run('close-missing-docs', () => closeFoundDocsAfterSave(tenantId, expenseId));

      // Klient już przejrzał koszt (karta albo formularz) — karta i powiadomienie
      // byłyby szumem, a `undo` nowej karty cofnęłoby jego decyzję. Kartę mógł
      // zostawić przebieg przerwany zaraz po jej utworzeniu, więc ją gasimy.
      if (mode.kind === 'saved' && mode.isReviewed) {
        await step.run('close-review-card', () => closeReviewCard(tenantId, expenseId));
        return { success: true as const, expenseId };
      }

      // Karta agenta. Decyduje o tym, czy klient zobaczy meldunek („zaksięgowałem"),
      // czy pytanie („do sprawdzenia") — reguły w lib/flo/functions/expense-review.ts.
      const closedAsReviewed = async () => {
        if (!(await isExpenseReviewed(supabase, tenantId, expenseId))) return false;
        await closeReviewCard(tenantId, expenseId);
        return true;
      };
      const card = await step.run('flo-review-card', async () => {
        const history = source.issues ? NO_HISTORY : await readSellerHistory(tenantId, source.facts.sellerName);
        const proposal = buildExpenseReviewProposal({
          tenantId,
          expenseId,
          ocrJobId,
          facts: source.facts,
          history,
          issues: source.issues,
          applied: source.applied,
          deductible: source.deductible,
        });
        if (mode.kind === 'saved') {
          const { data: existing, error } = await supabase
            .from('flo_proposals')
            .select('status')
            .eq('tenant_id', tenantId)
            .eq('topic_key', proposal.topicKey)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (error) throw new Error(`Nie można sprawdzić karty przeglądu: ${error.message}`);
          if (existing && existing.status !== 'open') return existing.status;
          if (existing) return (await closedAsReviewed()) ? 'reviewed' : 'open';
        }
        // Koszt widać na liście od zapisu, więc klient mógł go już opisać (Z-151).
        if (await isExpenseReviewed(supabase, tenantId, expenseId)) return 'reviewed';
        await createProposal(proposal);
        // Opis zapisany w trakcie tworzenia karty nie miał jeszcze czego zgasić.
        return (await closedAsReviewed()) ? 'reviewed' : 'created';
      });
      // Karta otwarta: pierwszy przebieg doszedł do karty, a powiadomienie
      // (krok po niej) najpewniej nie wyszło. Inny status: klient zareagował.
      if (card !== 'created' && card !== 'open') return { success: true as const, expenseId };

      await step.run('notify-user', async () => {
        await requireTenantMember(job.created_by, tenantId);
        await sendPushToUser(job.created_by, 'invoice_accepted', {
          title: '📸 Wydatek rozpoznany',
          body: `${source.facts.sellerName?.trim() || 'Nieznany sprzedawca'} • ${source.amountLabel}`,
          url: `/expenses/${expenseId}`,
          tag: `ocr-${ocrJobId}`,
        }, tenantId);
      });

      return { success: true as const, expenseId };
    };

    const finishSaved = (expense: SavedExpense) =>
      finish(expense.id, reviewSourceFromSaved(expense, job), { kind: 'saved', isReviewed: expense.is_reviewed });

    // Ponowienie (pg-boss powtarza cały job) po zapisie wydatku: koniec od razu,
    // bez pobierania zdjęcia, budżetu AI, płatnego OCR i kategoryzacji (E15).
    // Przed `mark-processing`, żeby nie cofać zadania z „completed”.
    const saved = await step.run('find-saved-expense', () =>
      findOcrJobExpense(supabase, tenantId, ocrJobId),
    );
    if (saved) return finishSaved(saved);

    await step.run('mark-processing', async () => {
      const { error } = await supabase
        .from('ocr_jobs')
        .update({ status: 'processing' })
        .eq('id', ocrJobId)
        .eq('tenant_id', tenantId);

      if (error) throw new Error(error.message);
    });

    /**
     * Odczyt dokumentu modelem: zdjęcie, budżet AI firmy, płatne wywołanie,
     * zużycie. `stop` = zadanie skończone tutaj (nie rozpoznano albo koszt
     * zapisał równoległy przebieg). Udany odczyt trafia do `ocr_jobs` od razu
     * (`save-ocr-read`), zanim przyjdą kroki, które mogą paść (kurs NBP,
     * kategoryzacja, zapis kosztu).
     */
    const readWithModel = async (): Promise<
      | { kind: 'stop'; result: Awaited<ReturnType<typeof finish>> | { success: false } }
      | { kind: 'read'; data: ExtractedInvoice; trace: OcrJobUpdate }
    > => {
      const { imageBase64, mimeType } = await step.run('fetch-photo', async () => {
        const { buffer, mimeType: mt } = await downloadExpensePhoto(job.source_file_path, tenantId);
        return { imageBase64: buffer.toString('base64'), mimeType: mt };
      });

      // AUD-107: budżet AI firmy PRZED wywołaniem modelu — po fakcie limit
      // byłby tylko statystyką.
      const aiBudget = await step.run('ai-budget', () => checkTenantAiBudget(tenantId, 'ocr'));
      const ocrResult = aiBudget.allowed
        ? await step.run('claude-vision-ocr', async () => {
            return extractInvoiceFromImage(imageBase64, mimeType);
          })
        : { success: false as const, error: aiBudget.message, inputTokens: 0, outputTokens: 0, processingTimeMs: 0 };
      if (aiBudget.allowed) {
        await step.run('ai-usage', () =>
          recordTenantAiUsage(tenantId, { inputTokens: ocrResult.inputTokens, outputTokens: ocrResult.outputTokens }),
        );
      }

      if (!ocrResult.success || !ocrResult.data) {
        // Równoległy przebieg tego samego zadania (wyścig pg-boss) mógł zapisać
        // wydatek po wczesnym sprawdzeniu. „Nie rozpoznano” z kartą „wgraj je
        // jeszcze raz” skończyłoby się drugim kosztem w KPiR (B4).
        const concurrent = await step.run('find-saved-expense-after-ocr', () =>
          findOcrJobExpense(supabase, tenantId, ocrJobId),
        );
        if (concurrent) return { kind: 'stop' as const, result: await finishSaved(concurrent) };

        await step.run('mark-failed', async () => {
          const { error } = await supabase
            .from('ocr_jobs')
            .update({
              status: 'failed',
              error_message: ocrResult.error ?? 'OCR failed',
              ai_input_tokens: ocrResult.inputTokens,
              ai_output_tokens: ocrResult.outputTokens,
              processing_time_ms: ocrResult.processingTimeMs,
              completed_at: new Date().toISOString(),
            })
            .eq('id', ocrJobId)
            .eq('tenant_id', tenantId);

          if (error) throw new Error(error.message);
        });

        await requireTenantMember(job.created_by, tenantId);
        // „Nieudane” już zapisane, karta niżej zostaje — push jest dodatkiem.
        // Błąd (np. PushReadError: awaria bazy) nie może ponowić joba: ponowienie
        // od zera zapłaciłoby drugi raz za OCR i mogło nie dojść do karty.
        // Treść to zdanie dla klienta w pełnych zdaniach do 80 znaków, nie zapis
        // z zadania: ten zostaje techniczny dla operatora (LIM-05, punkt 9).
        try {
          await sendPushToUser(job.created_by, 'invoice_rejected', {
            title: '❌ Nie udało się rozpoznać paragonu',
            body: trescPowiadomienia(komunikatBleduOdczytu(ocrResult.error)),
            url: '/expenses',
            tag: `ocr-${ocrJobId}`,
          }, tenantId);
        } catch (e) {
          logger.warn('OCR: push „nie rozpoznano” nieudany — karta i status zadania zostają', {
            ocrJobId,
            tenantId,
            error: e instanceof Error ? e.message : String(e),
          });
          Sentry.captureException(e, { tags: { job: 'process-ocr', step: 'push-failed' }, extra: { ocrJobId, tenantId } });
        }

        // Karta agenta zamiast samego powiadomienia: powiadomienie znika,
        // a klient musi wiedzieć, że zdjęcie ZOSTAŁO w archiwum. Bez tego
        // wyrzuca paragon i po miesiącu nie ma czego odtwarzać.
        await step.run('flo-failed-card', () => createFailedCardOnce(supabase, tenantId, ocrJobId));

        return { kind: 'stop' as const, result: { success: false as const } };
      }

      const data = extractedInvoiceSchema.parse(ocrResult.data);
      const trace: OcrJobUpdate = {
        extracted_data: extractedInvoiceToJson(data),
        ai_model_used: ocrResult.modelUsed,
        ai_input_tokens: ocrResult.inputTokens,
        ai_output_tokens: ocrResult.outputTokens,
        processing_time_ms: ocrResult.processingTimeMs,
      };
      // Bez tego zapisu ponowienie po błędzie w dalszym kroku płaciło za odczyt
      // od nowa (do 3 razy za zdjęcie, 738u1-u2). Zapis jest dodatkiem: jego
      // błąd nie może ponowić joba, bo ponowienie zapłaciłoby właśnie teraz.
      await step.run('save-ocr-read', async () => {
        try {
          const { error } = await supabase
            .from('ocr_jobs')
            .update(trace)
            .eq('id', ocrJobId)
            .eq('tenant_id', tenantId);
          if (error) throw new Error(error.message);
        } catch (e) {
          logger.warn('OCR: zapis odczytu przed kosztem nieudany — ponowienie zapłaci za odczyt jeszcze raz', {
            ocrJobId,
            tenantId,
            error: e instanceof Error ? e.message : String(e),
          });
          Sentry.captureException(e, { tags: { job: 'process-ocr', step: 'save-ocr-read' }, extra: { ocrJobId, tenantId } });
        }
      });
      return { kind: 'read', data, trace };
    };

    // Ponowienie po udanym odczycie (pg-boss powtarza cały job): odczyt tego
    // zadania jest już w `ocr_jobs.extracted_data`, więc bez zdjęcia, budżetu AI
    // i drugiego płatnego wywołania modelu (738u1-u2). Ślad odczytu (tokeny,
    // model) zostaje z przebiegu, który zapłacił. Zapis, którego obecny schemat
    // nie przyjmuje (np. sprzed wdrożenia), znaczy nowy odczyt.
    const savedRead = extractedInvoiceSchema.safeParse(job.extracted_data);
    const read = savedRead.success
      ? { kind: 'read' as const, data: savedRead.data, trace: {} satisfies OcrJobUpdate }
      : await readWithModel();
    if (read.kind === 'stop') return read.result;
    if (savedRead.success) logger.info('OCR: ponowienie z zapisanego odczytu, bez wywołania modelu', { ocrJobId, tenantId });

    const extractedData = read.data;

    // Dokument w walucie obcej → kurs średni NBP z ostatniego dnia roboczego
    // PRZED datą dokumentu (art. 11a ust. 2 PIT). Błąd sieci rzuca (ponowienie);
    // brak tabeli albo nieznana waluta to wynik — koszt nie wejdzie do KPiR.
    const currency = documentCurrency(extractedData);
    const fxLookup =
      currency === HOME_CURRENCY
        ? null
        : await step.run('nbp-rate', () => nbpRateForCost(currency, extractedData.issue_date));
    const cost = costInPln(extractedData, extractedData.issue_date, fxLookup);
    const plnOrDocument =
      cost.kind === 'pln'
        ? { net: cost.net, vat: cost.vat, gross: cost.gross }
        : { net: extractedData.net_amount, vat: extractedData.vat_amount, gross: extractedData.gross_amount };

    // Klasyfikator liczy w złotych: widełki reguł firmy (`min_amount`,
    // `max_amount`) i prompt modelu (`kwota_brutto_pln`). Z kursem dostaje
    // więc kwoty po kursie NBP, te same, które idą do wydatku, jak w jobie
    // skrzynki (`auto-categorize-inbox.ts`). Bez kursu kwoty w złotych nie ma:
    // reguła z widełkami się nie stosuje, a modelu klasyfikator nie pyta
    // (dostałby euro opisane jako złote). Warstwy niezależne od kwoty (reguły
    // bez widełek, globalna reguła NIP, słowa kluczowe, heurystyki, w tym
    // „Reprezentacja”) działają jak dotąd. Koszt jest wtedy poza KPiR, dopóki
    // klient nie wpisze kwot w złotych w formularzu wydatku; tam, w karcie
    // „Kategoryzacja KPiR”, może też zmienić kategorię.
    const categorization = await step.run('categorize', () =>
      cost.kind === 'pln'
        ? categorizeExpense(tenantId, {
            ...extractedData,
            net_amount: cost.net,
            vat_amount: cost.vat,
            gross_amount: cost.gross,
          })
        : categorizeExpense(tenantId, extractedData, { plnAmountUnknown: true }),
    );

    const facts: OcrFacts = {
      sellerName: extractedData.seller_name,
      sellerNip: extractedData.seller_nip,
      netAmount: plnOrDocument.net,
      vatAmount: plnOrDocument.vat,
      grossAmount: plnOrDocument.gross,
      issueDate: extractedData.issue_date,
      sentOn: sentOn(job.created_at),
      confidence: extractedData.ocr_confidence,
      categoryLabel: categorization.category_label,
      // Waluta KWOT, nie dokumentu: po przeliczeniu kursem są już w złotych.
      amountCurrency: cost.kind === 'missing_rate' ? currency : HOME_CURRENCY,
      ...(czyPojazdZUe(extractedData) ? { pojazdZUe: true } : {}),
    };
    // `step.run` niczego nie zapamiętuje: ponowienie idzie od zera i kończy się wyżej, na zapisanym koszcie (`finishSaved`).
    // Ocena idzie do bazy razem z kosztem (Z-162), żeby biuro znało ją także bez karty. Koszt jest ważniejszy niż ona: po błędzie
    // zapisuje się bez oceny, a wtedy jest „Kosztem do opisania”, dopóki ktoś go nie obejrzy.
    const issues = await step.run('assess-read', async () => {
      try {
        return assessBeforeSave(facts, await readSellerHistory(tenantId, facts.sellerName));
      } catch (e) {
        logger.warn('OCR: koszt zapisany bez oceny odczytu', { ocrJobId, tenantId, error: e instanceof Error ? e.message : String(e) });
        Sentry.captureException(e, { tags: { job: 'process-ocr', step: 'assess-read' }, extra: { ocrJobId, tenantId } });
        return null;
      }
    });

    const created = await step.run(
      'create-expense',
      async (): Promise<{ fresh: true; id: string } | { fresh: false; expense: SavedExpense }> => {
        // Równoległy przebieg mógł zapisać wydatek po wczesnym sprawdzeniu
        // (wyścig pg-boss) — wtedy jego wydatek, nie drugi.
        const existing = await findOcrJobExpense(supabase, tenantId, ocrJobId);
        if (existing) return { fresh: false, expense: existing };

        const data = extractedData;
        // Rodzaj zgodny z rozpoznaniem; paragon z NIP zostaje `simplified_invoice`
        // (kolumna bez CHECK; `VAT_DEDUCTIBLE_DOCUMENTS` traktuje go jak fakturę).
        const docType = data.document_type;
        // Firma zwolniona z VAT (#60) nie odlicza VAT-u: koszt w KPiR wychodzi
        // wtedy brutto (#65), a JPK nic nie odlicza. Nieudany odczyt rzuca (ponowienie).
        // Tylko zwolnienie podmiotowe (art. 113) odbiera odliczenie — I2, AUD-68.
        const vatExempt = isSubjectiveVatExemption(await readTenantVatExemption(supabase, tenantId));
        // Z-156: od noclegu i gastronomii VAT się nie odlicza; inną kwotę wpisuje człowiek w formularzu kosztu.
        const bezOdliczenia = vatExempt || uslugaBezOdliczenia({ sprzedawca: data.seller_name, pozycje: data.line_items?.map((l) => l.name) }) !== null;

        const { data: expense, error } = await supabase
          .from('expenses')
          .insert({
            tenant_id: tenantId,
            created_by: job.created_by,
            source: 'ocr_photo',
            ocr_job_id: ocrJobId,
            seller_name: data.seller_name,
            seller_nip: data.seller_nip,
            seller_address: data.seller_address,
            document_number: data.document_number,
            document_type: docType,
            issue_date: data.issue_date,
            // Złote: z dokumentu albo przeliczone kursem NBP (`costInPln`).
            net_amount: plnOrDocument.net,
            vat_amount: plnOrDocument.vat,
            gross_amount: plnOrDocument.gross,
            vat_rate: data.vat_rate,
            // Waluta obca: VAT z dokumentu nie idzie do odliczenia automatycznie.
            vat_deductible_amount:
              cost.kind === 'missing_rate' ? 0 : (bezOdliczenia ? 0 : cost.vatDeductible ?? data.vat_amount),
            // Bez kursu kwoty są w walucie dokumentu — nie wolno ich liczyć do KPiR.
            ...(cost.kind === 'missing_rate' ? { is_deductible: false } : {}),
            notes: cost.note,
            kpir_column: categorization.kpir_column,
            category_label: categorization.category_label,
            categorization_method: categorization.method,
            categorization_confidence: categorization.confidence,
            source_file_path: job.source_file_path,
            source_file_mime: job.source_file_mime,
            // Oryginał z dokumentu + ślad kursu (tabela, data) — do obrony przy kontroli.
            ocr_extracted_data: extractedInvoiceToJson(data, cost.kind === 'pln' ? cost.fx : null, issues),
            is_reviewed: false,
          })
          .select('id')
          .single();

        // Odczyt wyżej nie rozstrzyga wyścigu dwóch równoczesnych przebiegów
        // (wygaśnięcie / utrata heartbeatu w pg-boss). Rozstrzyga go indeks
        // `uq_expenses_tenant_ocr_job` (B4, migracja do wgrania; bez niego 23505
        // nie występuje), a 23505 wymaga ponownego odczytu dokładnie tego
        // zadania w tej firmie.
        if (error?.code === '23505') {
          const concurrent = await findOcrJobExpense(supabase, tenantId, ocrJobId);
          if (!concurrent) {
            throw new Error(`Konflikt UNIQUE nie dotyczy wydatku z tego zadania OCR: ${error.message}`);
          }
          return { fresh: false, expense: concurrent };
        }
        if (error || !expense) {
          throw new Error(error?.message ?? 'Insert failed');
        }
        return { fresh: true, id: expense.id };
      },
    );

    if (!created.fresh) return finishSaved(created.expense);

    return finish(
      created.id,
      {
        facts,
        issues,
        applied: {
          kpirColumn: categorization.kpir_column,
          categoryLabel: categorization.category_label,
        },
        // Tak samo jak w zapisie wyżej: bez kursu `is_deductible: false`, inaczej
        // domyślne TRUE z bazy (00034).
        deductible: cost.kind !== 'missing_rate',
        amountLabel:
          cost.kind === 'pln'
            ? `${cost.gross.toFixed(2)} PLN`
            : `${extractedData.gross_amount.toFixed(2)} ${currency} (bez kursu)`,
      },
      {
        kind: 'fresh',
        // Ten sam ślad co w `save-ocr-read` (albo pusty przy zapisanym odczycie).
        trace: read.trace,
      },
    );
}
