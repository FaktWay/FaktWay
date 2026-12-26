/**
 * Treść z oryginału KSeF przy fakturze ze skrzynki i lista poprawianych faktur przy korekcie z importu (Z-090).
 *
 * Skrzynka zapisuje same metadane. Tu ten sam parser co w imporcie (`parseFa3Xml`, `fa3ImportContent`) czyta
 * zapisany plik i dopisuje pod jednym, osobnym kluczem `fa3_data.inboxContent`: rodzaj z pliku, stawki i kwoty pozycji, kraj
 * obu stron, poprawiane faktury oraz adnotacje, dni dostawy i oznaczenia w kształcie importu (`contentFa3Fields`).
 * Klucz czytają porównanie z JPK_V7M (`lib/biuro/kontrola-jpk-dane.ts`), ocena odliczenia i próg środka trwałego
 * (`lib/expenses/srodek-trwaly-dane.ts`). Nie jest to `fa3_data.parsed` z importu:
 * tam leży cały wynik parsera, z kwotami i stronami, i tak ma to rozumieć reszta programu.
 *
 * Kwoty, koszt, kategoria, daty w kolumnach, `invoice_type`, `parent_invoice_id` i status się nie zmieniają.
 *
 * `_ksefContent` mówi, czy plik był już czytany: `ok`, `unreadable` (nie da się odczytać) albo `gave-up` (nie dało
 * się go pobrać z magazynu albo zapisać jego treści przez tydzień prób). W dwóch ostatnich przypadkach faktura nie ma treści: „nie wiemy”, a nie „nie ma”.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { fa3ImportContent, type ImportSaleDates } from '@/lib/import/fa3-content';
import { parseFa3Xml, type ParsedInvoice } from '@/lib/import/fa3-parser';
import { contentFa3Fields } from '@/lib/import/imported-invoice-row';
import { decodeKsefXml } from '@/lib/import/ksef-xml-archive';
import { fa3Record } from '@/lib/ksef/inbox-pending';
import { downloadFromR2 } from '@/lib/storage/r2';
import type { KsefEnvironment } from '@/types/ksef';

export const CONTENT_FIELD = '_ksefContent';
/** Nieudane pobrania pliku i zapisy treści: od kiedy, ostatnie i ile razy. */
const TRY_FIELD = '_ksefContentTry';
type Tries = { since: string; last: string; count: number };
type ContentState = 'ok' | 'unreadable' | 'gave-up';

/** Faktur każdego rodzaju na przebieg: pobrania z magazynu idą po kolei. */
export const CONTENT_BACKFILL_LIMIT = 100;
/**
 * Program rezygnuje z pliku po tylu próbach, ale nie wcześniej niż po tygodniu od pierwszej: awaria magazynu trwa
 * krócej, więc nie skreśla faktur, które plik mają. Dotyczy każdego błędu, także stałej odmowy dostępu do jednego pliku.
 */
export const CONTENT_BACKFILL_MAX_ATTEMPTS = 6;
export const CONTENT_BACKFILL_GIVE_UP_MS = 7 * 24 * 60 * 60 * 1000;
/** Tyle błędów z rzędu (pobrania albo zapisu) kończy listę (osobno skrzynka, osobno korekty z importu). Następny przebieg zaczyna od innych faktur, bo nieudana próba przesuwa fakturę na koniec kolejki. */
const STORAGE_FAILURES_IN_ROW = 3;

/**
 * Dni dostawy do zapisu przy fakturze ze skrzynki. Okres jest tu niejasny tak samo jak kilka dni: nie ma jednego
 * dnia, od którego zależy miesiąc. Zaliczka i korekta nie mają `day` (P_6 znaczy tam co innego, `fa3ImportContent`).
 */
function inboxSaleDates(saleDate: string | null, dates: ImportSaleDates | undefined, zaliczkaAlboKorekta: boolean): (ImportSaleDates & { day?: string; headerDay?: string | null }) | undefined {
  // Kolumna `sale_date` zostaje bez zmian, więc bez tego pola nie byłoby widać, że dzień z nagłówka jest z innego miesiąca niż dni pozycji.
  // Przy zaliczce i korekcie `saleDate` jest zawsze puste, więc nie mówi, czy faktura ma dzień w nagłówku.
  if (dates?.onlySeveralDays && !zaliczkaAlboKorekta) return { ...dates, headerDay: saleDate };
  if (dates?.unclear || dates?.period) return { ...dates, unclear: true };
  return saleDate ? { ...dates, day: saleDate } : dates;
}

/** Dzień dostawy jest w `saleDates.day`, bo kolumna `sale_date` zostaje bez zmian. */
function inboxContent(inv: ParsedInvoice): Record<string, unknown> {
  const content = fa3ImportContent(inv);
  return {
    inboxContent: {
      ...contentFa3Fields({ ...content, saleDates: inboxSaleDates(content.saleDate, content.saleDates, inv.invoiceType === 'advance' || inv.invoiceType === 'correction') }),
      ...(inv.invoiceTypeCode ? { invoiceTypeCode: inv.invoiceTypeCode } : {}),
      // Wartość pozycji netto (P_11) albo brutto (P_11A), tekst z pliku: próg 10 000 zł dotyczy jednej rzeczy (Z-106).
      lines: inv.lines.map(({ position, vatRate, ksef }) => ({ position, vatRate, ...(ksef?.P_11 ? { net: ksef.P_11 } : {}), ...(ksef?.P_11A ? { gross: ksef.P_11A } : {}) })),
      seller: { countryCode: inv.seller.countryCode },
      buyer: { countryCode: inv.buyer.countryCode },
      ...correctionFacts(inv),
    },
  };
}

/** Poprawiane faktury (Z-090) i pozycje przed korektą i po niej (Z-092). */
const correctionFacts = ({ correctedInvoices, correctionLines, correctedPeriod }: ParsedInvoice) => ({
  ...(correctedInvoices ? { correctedInvoices } : {}),
  ...(correctionLines ? { correctionLines } : {}),
  ...(correctedPeriod ? { correctedPeriod } : {}),
});

/** Import zapisał już treść, a z niej powstaje JPK: dochodzą same pola korekty, których JPK nie czyta. */
function importedCorrection(inv: ParsedInvoice, fa3: Record<string, unknown>): Record<string, unknown> {
  return inv.correctedInvoices ? { parsed: { ...fa3Record(fa3.parsed), ...correctionFacts(inv) } } : {};
}

function readOriginal(bytes: Buffer): ParsedInvoice | null {
  try {
    return parseFa3Xml(decodeKsefXml(bytes), { allowForeignCurrency: true, requireWellFormed: true });
  } catch {
    return null;
  }
}

type InvoiceKey = { tenantId: string; invoiceId: string };

/**
 * Jeden zapis `fa3_data` na podstawie świeżego odczytu. Znaczniki kosztu leżą w tym samym polu, a piszą je inne
 * zadania, więc zapis przechodzi tylko, gdy od odczytu nikt faktury nie zmienił (`updated_at` ustawia wyzwalacz
 * bazy). `false`: ktoś był szybszy albo treść już jest; fakturę dobierze następny przebieg.
 */
async function patchFa3(
  client: SupabaseClient,
  { tenantId, invoiceId }: InvoiceKey,
  patch: (row: { origin: string; fa3: Record<string, unknown> }) => Record<string, unknown>,
): Promise<boolean> {
  const { data: row, error } = await client
    .from('invoices').select('id, origin, fa3_data, updated_at').eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
  if (error || !row) throw new Error(`Treść z KSeF: nie można odczytać faktury: ${error?.message ?? 'brak wiersza'}`);
  const fa3 = fa3Record(row.fa3_data);
  if (fa3[CONTENT_FIELD]) return false;
  const { data: saved, error: saveError } = await client
    .from('invoices')
    .update({ fa3_data: { ...fa3, ...patch({ origin: row.origin as string, fa3 }) } })
    .eq('id', invoiceId).eq('tenant_id', tenantId).eq('updated_at', row.updated_at)
    .select('id').maybeSingle();
  if (saveError) throw new Error(`Treść z KSeF: nie można zapisać faktury: ${saveError.message}`);
  return Boolean(saved);
}

function reportMissing(state: ContentState, invoiceIds: string[]) {
  if (invoiceIds.length === 0) return;
  Sentry.captureMessage(
    state === 'gave-up' ? 'Treść z KSeF: nie udało się pobrać pliku faktury albo zapisać treści' : 'Treść z KSeF: pliku faktury nie da się odczytać',
    { level: 'warning', tags: { area: 'ksef.inbox-content' }, extra: { invoiceIds } },
  );
}

async function saveContent(client: SupabaseClient, key: InvoiceKey, bytes: Buffer): Promise<'saved' | 'unreadable' | 'skipped'> {
  const inv = readOriginal(bytes);
  const state: ContentState = inv ? 'ok' : 'unreadable';
  const saved = await patchFa3(client, key, ({ origin, fa3 }) => ({
    ...(inv ? (origin === 'ksef_inbox' ? inboxContent(inv) : importedCorrection(inv, fa3)) : {}),
    [CONTENT_FIELD]: state,
  }));
  return !saved ? 'skipped' : inv ? 'saved' : 'unreadable';
}

/** Treść z bajtów świeżo zapisanego oryginału. Ponowienie niczego nie zmienia: treść zapisuje się raz. */
export async function saveContentFromOriginal(client: SupabaseClient, { bytes, ...key }: InvoiceKey & { bytes: Buffer }): Promise<void> {
  if ((await saveContent(client, key, bytes)) === 'unreadable') reportMissing('unreadable', [key.invoiceId]);
}

type Candidate = { id: string; tenant_id: string; xml_storage_path: string };

/** Przesuwa fakturę na koniec kolejki. `true`: to była ostatnia próba i program z niej rezygnuje. */
async function recordFailure(client: SupabaseClient, key: InvoiceKey): Promise<boolean> {
  let giveUp = false;
  const saved = await patchFa3(client, key, ({ fa3 }) => {
    const before = fa3[TRY_FIELD] as Tries | undefined;
    const last = new Date().toISOString();
    const tries: Tries = { since: before?.since ?? last, last, count: (before?.count ?? 0) + 1 };
    giveUp = tries.count >= CONTENT_BACKFILL_MAX_ATTEMPTS && Date.parse(last) - Date.parse(tries.since) >= CONTENT_BACKFILL_GIVE_UP_MS;
    return { [TRY_FIELD]: tries, ...(giveUp ? { [CONTENT_FIELD]: 'gave-up' satisfies ContentState } : {}) };
  });
  return saved && giveUp;
}

/** Dwie listy: skrzynka i korekty z importu. W każdej najpierw faktury bez nieudanej próby, od najdawniejszych, potem te, których plik próbowano pobrać najdawniej. */
async function candidates(client: SupabaseClient, environment: KsefEnvironment): Promise<Candidate[][]> {
  const withFile = () => client
    .from('invoices').select('id, tenant_id, xml_storage_path')
    .eq('ksef_status', 'accepted').eq('ksef_environment', environment)
    .not('xml_storage_path', 'is', null).is(`fa3_data->>${CONTENT_FIELD}`, null);
  const batches = await Promise.all([
    withFile().eq('origin', 'ksef_inbox').eq('direction', 'incoming')
      .order(`fa3_data->${TRY_FIELD}->>last`, { ascending: true, nullsFirst: true }).order('created_at', { ascending: true }).limit(CONTENT_BACKFILL_LIMIT),
    // Import zapisuje KOR, KOR_ZAL i KOR_ROZ tak samo, jako `KOR` (`mapParsedKindToFaVatType`).
    withFile().eq('origin', 'ksef_import').eq('invoice_type', 'KOR').is('fa3_data->parsed->correctedInvoices', null)
      .order(`fa3_data->${TRY_FIELD}->>last`, { ascending: true, nullsFirst: true }).order('created_at', { ascending: true }).limit(CONTENT_BACKFILL_LIMIT),
  ]);
  return batches.map(({ data, error }) => {
    if (error) throw new Error(`Treść z KSeF: nie można odczytać faktur do uzupełnienia: ${error.message}`);
    return (data ?? []) as Candidate[];
  });
}

/**
 * Wcześniejsze faktury ze skrzynki i korekty z importu: treść z plików w magazynie, bez żądań do KSeF.
 * Ponowienie po każdym kroku zaczyna od zapytania o faktury bez treści, więc nie powtarza zapisanych.
 * Faktura, której nie da się odczytać, pobrać albo zapisać, nie zatrzymuje pozostałych.
 */
export async function backfillContent(client: SupabaseClient, environment: KsefEnvironment): Promise<{ scanned: number; saved: number; unreadable: number; gaveUp: number }> {
  const batches = await candidates(client, environment);
  const unreadable: string[] = [];
  const gaveUp: string[] = [];
  const errors: unknown[] = [];
  let saved = 0;
  for (const rows of batches) {
    let failuresInRow = 0;
    for (const row of rows) {
      if (failuresInRow >= STORAGE_FAILURES_IN_ROW) break;
      const key = { tenantId: row.tenant_id, invoiceId: row.id };
      const bytes = await downloadFromR2(row.xml_storage_path, row.tenant_id).catch((e: unknown) => {
        errors.push(e);
        return null;
      });
      let done = false;
      try {
        if (bytes) {
          const result = await saveContent(client, key, bytes);
          if (result === 'saved') saved += 1;
          if (result === 'unreadable') unreadable.push(row.id);
          done = true;
        }
      } catch (e) {
        errors.push(e);
      }
      failuresInRow = done ? 0 : failuresInRow + 1;
      // Gdy nie przeszedł zapis treści, sama próba to mały zapis, więc zwykle przejdzie i zwolni początek kolejki.
      if (!done && (await recordFailure(client, key).catch((e: unknown) => { errors.push(e); return false; }))) gaveUp.push(row.id);
    }
  }
  reportMissing('unreadable', unreadable);
  reportMissing('gave-up', gaveUp);
  if (errors.length > 0) {
    Sentry.captureException(errors[0], { tags: { area: 'ksef.inbox-content' }, extra: { failed: errors.length } });
  }
  return { scanned: batches.flat().length, saved, unreadable: unreadable.length, gaveUp: gaveUp.length };
}
