'use server';

import * as Sentry from '@sentry/nextjs';
import { revalidatePath } from 'next/cache';

import type { createClient } from '@/lib/supabase/server';
import { requireUserAndActiveOrg, type FormTenantCheck } from '@/lib/supabase/auth-context';
import { lookupBuyer, type LookupBuyerResult } from '@/lib/invoices/lookup-buyer';
import { formatJobSendError } from '@/lib/jobs/error-message';
import type { TenantSnapshot } from '@/lib/invoices/build-from-form';
import {
  parseRegularInvoiceForm,
  readTenantSnapshot,
  saveAndSendRegularInvoice,
  saveRegularDraft,
  type RegularIssueResult,
} from '@/lib/invoices/issue-regular';
import {
  CENY_BRUTTO_PODKLAD,
  cenyBruttoDostepne,
  czyFakturaWCenachBrutto,
  PODKLAD_BEZ_CENY_NETTO,
} from '@/lib/invoices/ceny-brutto-wylacznik';
import { documentGrossPrices } from '@/lib/invoices/document-lines';
import { isGtuCode, isPkwiuCode } from '@/lib/invoices/line-codes';
import { addressCountryForKodUE, parseVatUe } from '@/lib/invoices/vat-ue';
import { RECURRING_DRAFT_REFUSED_MESSAGE } from '@/lib/invoices/recurring/issue';
import { suggestNextInvoiceNumberForTenant } from '@/lib/invoices/next-number';
import { addDaysToIsoDate, dueDateFrom, todayInWarsaw } from '@/lib/format/warsaw-date';
import { EU_BUYER_COUNTRIES, type InvoiceFormValues } from '@/lib/schemas/invoice-form';
import type { Invoice } from '@/types/invoice';
import { kursDoFaktury } from '@/lib/invoices/waluta-faktury';
import { odmowaWaluty, walutyDostepne } from '@/lib/invoices/waluty-wylacznik';
import { podkladBezWaluty, podkladZWaluta, walutaDokumentu, WALUTY_FORMULARZA } from '@/lib/invoices/waluty-wylacznik-wspolne';

// ═══════════════════════════════════════════════════════════════
// Helpery tenant / snapshot faktury
// ═══════════════════════════════════════════════════════════════

/** Pobiera kontekst zalogowanego usera + jego tenanta.
 *  Rzuca wyjątek jeśli user niezalogowany lub bez tenanta - powinien
 *  wtedy być na `/onboarding`, wejście na formularz z `null` to bug.
 *  `formTenant` — zapis dokumentu z formularza: firma formularza musi być
 *  firmą aktywną teraz (UX-01). */
async function getTenantContext(formTenant?: FormTenantCheck): Promise<{
  supabase: Awaited<ReturnType<typeof createClient>>;
  userId: string;
  tenant: TenantSnapshot;
}> {
  // This action boundary enforces MFA and current membership independently of routing.
  const { supabase, user, tenantId } = await requireUserAndActiveOrg(formTenant);
  return { supabase, userId: user.id, tenant: await readTenantSnapshot(supabase, tenantId) };
}

// ═══════════════════════════════════════════════════════════════
// lookupBuyerAction - cache kontrahentów + GUS fallback
// (logika od M8b w lib/invoices/lookup-buyer.ts, ta sama dla telefonu)
// ═══════════════════════════════════════════════════════════════

export type { LookupBuyerResult };

/** Podgląd kursu NBP w formularzu (krok 2.1, część 3); zapis i tak pobiera kurs sam. */
export type InvoiceRatePreview =
  | { ok: true; rate: number; tableNo: string; tableDate: string }
  | { ok: false; error: string };

export async function previewInvoiceRateAction(input: {
  currency: string;
  issueDate: string;
  saleDate?: string;
}): Promise<InvoiceRatePreview> {
  // Tylko zalogowany z aktywną firmą; wyłącznik ten sam co przy zapisie.
  await requireUserAndActiveOrg();
  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(currency) || currency === 'PLN') return { ok: false, error: 'Wybierz walutę obcą.' };
  const issueDate = typeof input.issueDate === 'string' ? input.issueDate : '';
  const saleDate = typeof input.saleDate === 'string' ? input.saleDate : undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(issueDate) || (saleDate !== undefined && saleDate !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(saleDate))) {
    return { ok: false, error: 'Wpisz poprawną datę wystawienia i sprzedaży, żeby pobrać kurs.' };
  }
  const refusal = await odmowaWaluty('zapis', { currency });
  if (refusal) return { ok: false, error: refusal.tekst };
  const found = await kursDoFaktury({ currency, issueDate, ...(saleDate ? { saleDate } : {}) });
  if (!found.ok) return { ok: false, error: found.error };
  if (!found.rate) return { ok: false, error: 'Wybierz walutę obcą.' };
  return { ok: true, rate: found.rate.rate, tableNo: found.rate.tableNo, tableDate: found.rate.tableDate };
}

export async function lookupBuyerAction(
  nip: string
): Promise<LookupBuyerResult> {
  const result = await lookupBuyer(async () => {
    const ctx = await getTenantContext();
    return { supabase: ctx.supabase, tenantId: ctx.tenant.id };
  }, nip);
  // `reason` jest dla telefonu (M8b); formularz strony dostaje to samo co przed wydzieleniem.
  return result.success ? result : { success: false, error: result.error };
}

// ═══════════════════════════════════════════════════════════════
// Budowanie pełnego obiektu Invoice z InvoiceFormValues: `buildInvoiceFromForm`
// i kolumny szkicu w `lib/invoices/build-from-form.ts` (ta sama droga dla
// publicznego API, krok 7.1). Zapis szkicu, faktury cyklicznej i z proformy
// oraz kolejka KSeF: `lib/invoices/issue-regular.ts` (ta sama droga dla
// aplikacji na telefon, M8).
// ═══════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════
// saveDraftAction / saveAndSendInvoiceAction
// ═══════════════════════════════════════════════════════════════

/** `invoiceId` przy odmowie — zapisany szkic (np. brak certyfikatu KSeF; user może do niego wrócić). */
export type InvoiceActionResult = RegularIssueResult;

/**
 * `expectedTenantId` — firma, dla której strona wyrenderowała formularz
 * (UX-01). Tylko do porównania z firmą z ciasteczka; firmą dokumentu jest
 * firma z sesji. Dotyczy też `saveAndSendInvoiceAction`.
 */
export async function saveDraftAction(
  values: InvoiceFormValues,
  expectedTenantId: string,
): Promise<InvoiceActionResult> {
  // C2 (E9): z pozycji cyklicznej nie ma szkicu. Szkic zajmowałby okres
  // i przesuwał harmonogram, a nazajutrz nie dałby się wysłać (data
  // wystawienia ≠ dziś) — formularz chowa „Zapisz szkic”, a tu odmowa dla
  // wywołania wprost. Bez zapisu i bez odczytu bazy.
  if (values?.recurringInvoiceId) return { success: false, error: RECURRING_DRAFT_REFUSED_MESSAGE };
  // Ten sam schemat co formularz i „Wystaw i wyślij” — szkic da się później
  // wysłać do KSeF (F-042), więc nie może omijać walidacji wywołaniem wprost.
  const parsed = parseRegularInvoiceForm(values);
  if (!parsed.ok) return { success: false, error: parsed.error };
  try {
    // Logika szkicu: `saveRegularDraft` (lib/invoices/issue-regular.ts), ta sama dla telefonu (M8).
    const result = await saveRegularDraft(await getTenantContext({ expectedTenantId }), values);
    if (result.success && result.invoiceId) revalidatePath('/invoices');
    return result;
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Nieznany błąd',
    };
  }
}

export async function saveAndSendInvoiceAction(
  values: InvoiceFormValues,
  expectedTenantId: string,
): Promise<InvoiceActionResult> {
  // Ten sam schemat co formularz (AGENTS.md: walidacja klient + serwer). Bez
  // tego wszystko, co pilnuje formularz — NIP z sumą kontrolną, pozycje, MPP
  // z rachunkiem — dało się ominąć wywołaniem akcji wprost.
  const parsed = parseRegularInvoiceForm(values);
  if (!parsed.ok) return { success: false, error: parsed.error };
  try {
    // Logika wystawienia i kolejki: `saveAndSendRegularInvoice`
    // (lib/invoices/issue-regular.ts), ta sama dla telefonu (M8).
    return await saveAndSendRegularInvoice(await getTenantContext({ expectedTenantId }), values);
  } catch (err) {
    return {
      success: false,
      error:
        err instanceof Error
          ? formatJobSendError(err)
          : 'Nieznany błąd wysyłki',
    };
  }
}

// ═══════════════════════════════════════════════════════════════
// Wypełnienie z ostatniej faktury (podpowiedź Flo na `/invoices/new`)
// ═══════════════════════════════════════════════════════════════

/** Wartości do wstrzyknięcia w formularz — bez numeru i bez dat. */
export interface PrefillFromLastInvoice {
  contractorName: string;
  /**
   * Wyłącznik cen brutto (N6, RP-FA-BRUTTO-01): faktura-wzór ma ceny brutto
   * (faktura FaktWay w cenach brutto albo import z `P_9B`), więc pozycje bez
   * ceny netto w dokumencie wracają z pustą ceną. Tekst do komunikatu nad
   * formularzem; brak klucza = ceny jak we wzorze. Tak samo wzór w walucie
   * obcej przy wyłączonym wyłączniku walut (Z-083).
   */
  priceNotice?: string;
  /** Z-083: wzór w walucie obcej, a podkład w tej samej walucie, z nowym kursem. */
  currencyNotice?: string;
  values: Pick<
    InvoiceFormValues,
    | 'buyerNip'
    | 'buyerIsEu'
    | 'buyerVatUe'
    | 'buyerCountryCode'
    | 'buyerName'
    | 'buyerAddressLine1'
    | 'buyerAddressLine2'
    | 'buyerEmail'
    | 'lines'
    | 'pricesGross'
    | 'currency'
    | 'paymentMethod'
    | 'bankAccount'
  >;
}

/**
 * Ostatnia wystawiona faktura tego tenanta jako podkład pod nową.
 *
 * CZEGO TU CELOWO NIE MA: numeru faktury, daty wystawienia, daty sprzedaży
 * i terminu płatności. Numer musi być nowy, a przepisanie starych dat to
 * najprostszy sposób na wystawienie faktury z datą sprzed miesiąca — błąd,
 * którego klient nie zauważy, dopóki nie zrobi tego księgowa.
 *
 * `direction = 'outgoing'`. Kolumna `invoices.direction` przyjmuje WYŁĄCZNIE
 * `'outgoing' | 'incoming'`; wpisanie tam `'issued'` cicho zwraca zero wierszy
 * i nie rzuca błędem — dokładnie tak przez wiele miesięcy wszystkie karty KPI
 * dashboardu pokazywały zera (`docs/flo/UKLAD-DASHBOARDU.md`).
 *
 * Odczyt idzie klientem z sesji, więc RLS pilnuje tenanta; `eq('tenant_id')`
 * jest drugą warstwą, nie jedyną.
 */
export async function prefillFromLastInvoiceAction(): Promise<PrefillFromLastInvoice | null> {
  let supabase: Awaited<ReturnType<typeof createClient>>;
  let tenantId: string;
  try {
    const ctx = await getTenantContext();
    supabase = ctx.supabase;
    tenantId = ctx.tenant.id;
  } catch {
    return null;
  }

  const { data: ostatnia, error } = await supabase
    .from('invoices')
    .select('id, fa3_data, currency')
    .eq('tenant_id', tenantId)
    .eq('direction', 'outgoing')
    .order('issue_date', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  // REC-03: podpowiedź to tylko skrót, więc przy błędzie odczytu znika jak
  // dotąd, ale ze zgłoszeniem w Sentry. Strona czeka na nią w `Promise.all`
  // bez `.catch`, więc ta funkcja nie rzuca; inny wyjątek też idzie do Sentry.
  if (error) {
    zglosBladPodkladu(error, null, 'invoices');
    return null;
  }
  if (!ostatnia) return null;
  let core: PrefillFromLastInvoice | null;
  try {
    core = await prefillCore(supabase, ostatnia);
  } catch (blad) {
    if (!(blad instanceof BladOdczytuPodkladu)) Sentry.captureException(blad, { tags: { area: 'invoices.prefill' } });
    return null;
  }
  // N6: baner niczego nie mówi o cenach, więc nie podsuwa podkładu z pustymi
  // cenami (faktura w cenach brutto albo, przy wyłączonym wyłączniku walut,
  // w walucie obcej); taki podkład daje tylko „Duplikuj”
  // i „Wystaw teraz”, z komunikatem nad formularzem.
  return core?.priceNotice ? null : core;
}

/** Błąd odczytu faktury-wzoru albo jej pozycji, już zgłoszony w Sentry (REC-03). */
class BladOdczytuPodkladu extends Error {}

/**
 * Błąd odczytu faktury-wzoru albo jej pozycji (REC-03): zgłoszenie dla
 * operatora i wyjątek do rzucenia. Wcześniej taki błąd po cichu dawał `null`,
 * czyli „nie ma takiej faktury” (błąd odczytu pozycji przez pustą listę
 * pozycji), a „Duplikuj” mówił „nie znaleziono, mogła zostać usunięta”.
 */
function zglosBladPodkladu(error: { code?: string; message?: string }, invoiceId: string | null, tabela: string): Error {
  // postgrest-js przy błędzie sieci daje pusty `code`, stąd `||`, nie `??`.
  const blad = new BladOdczytuPodkladu(`Nie udało się wczytać faktury-wzoru (${tabela}, ${error.code || 'bez kodu'})`);
  Sentry.captureException(blad, { tags: { area: 'invoices.prefill' }, extra: { invoiceId, tabela, code: error.code || null } });
  return blad;
}

/**
 * Wspólny rdzeń podkładu (ostatnia faktura i wskazana faktura): nabywca,
 * pozycje i sposób zapłaty z faktury `row` tej firmy. Bez numeru i bez dat —
 * zasady w opisie `prefillFromLastInvoiceAction`. `null`, gdy faktura nie ma
 * nabywcy albo czytelnych pozycji. Błąd odczytu pozycji rzuca (ze zgłoszeniem
 * w Sentry): „nie wiem” to nie pusta lista pozycji (REC-03).
 */
async function prefillCore(
  supabase: Awaited<ReturnType<typeof createClient>>,
  row: { id: string; fa3_data: unknown; currency: string | null },
): Promise<PrefillFromLastInvoice | null> {
  if (!row.fa3_data) return null;

  const faktura = row.fa3_data as Invoice;
  const buyer = faktura.buyer;
  if (!buyer?.name) return null;

  const { data: pozycje, error: bladPozycji } = await supabase
    .from('invoice_line_items')
    .select('ordinal, name, unit, quantity, unit_price_net, vat_rate')
    .eq('invoice_id', row.id)
    .order('ordinal', { ascending: true });
  if (bladPozycji) throw zglosBladPodkladu(bladPozycji, row.id, 'invoice_line_items');

  // Krok 2.6, część 2b: PKWiU i GTU pozycji są w dokumencie faktury (`fa3_data`),
  // nie w `invoice_line_items`; tylko poprawne kody wracają do formularza.
  const kodyPozycji = new Map(
    (Array.isArray(faktura.lines) ? faktura.lines : []).map((l) => [l.ordinal, l] as const),
  );
  // Plan cen brutto: pozycja w cenach brutto ma w bazie pustą cenę netto (NULL),
  // a cenę brutto w dokumencie (`documentGrossPrices`: faktura FaktWay z
  // `pricesGross` albo plik importu z `P_9B`, F12-E4). Brak ceny nigdy nie staje
  // się ceną 0 zł:
  //  - dokument w cenach brutto (faktura z `pricesGross` albo każda pozycja bez
  //    ceny netto z ceną brutto w pliku) przy włączonym wyłączniku wraca w cenach
  //    brutto z ceną brutto pozycji (PR (b), uwaga N1 czytelnika (c));
  //  - w każdym innym przypadku podkład jest w cenach netto, a pozycja bez ceny
  //    netto wraca z pustym polem ceny i komunikatem (wyłącznik cen brutto, N6).
  // Wyłącznik czytamy tylko dla dokumentu z cenami brutto; błąd odczytu = wyłączony.
  const wiersze = pozycje ?? [];
  const cenyBruttoWDokumencie = documentGrossPrices(row.fa3_data as Parameters<typeof documentGrossPrices>[0]);
  const fakturaWCenachBrutto = czyFakturaWCenachBrutto(faktura);
  const bezCenyNettoMaCenyBrutto =
    wiersze.some((poz) => poz.unit_price_net == null) &&
    wiersze.every((poz) => poz.unit_price_net != null || cenyBruttoWDokumencie.has(Number(poz.ordinal)));
  const zCenBrutto = fakturaWCenachBrutto || bezCenyNettoMaCenyBrutto;
  // Z-083: waluta wzoru; wystarczy, że obcą podaje dokument albo kolumna faktury. Przy włączonym
  // wyłączniku walut podkład zostaje w tej walucie, w cenach netto (cen brutto w walucie
  // obcej nie ma, D56) i bez kursu wzoru: nowy pobiera zapis (`kursDoFaktury`). Przy
  // wyłączonym, przy błędzie odczytu i przy walucie spoza listy formularza formularz jest
  // w złotych, więc każda cena jest pusta: 1 000 EUR nigdy nie staje się 1 000 zł.
  // Wzór w złotych flagi nie czyta.
  const walutaWzoru = [walutaDokumentu(faktura), walutaDokumentu(row)].find((w) => w !== 'PLN') ?? 'PLN';
  const obca = walutaWzoru !== 'PLN';
  const zWaluta = obca && WALUTY_FORMULARZA.some((w) => w === walutaWzoru) && (await walutyDostepne());
  const bezWaluty = obca && !zWaluta;
  const wlaczone = zCenBrutto && !obca ? await cenyBruttoDostepne() : false;
  const brutto =
    wlaczone &&
    (fakturaWCenachBrutto ||
      (wiersze.length > 0 && wiersze.every((poz) => poz.unit_price_net == null && cenyBruttoWDokumencie.has(Number(poz.ordinal)))));
  const lines = wiersze
    .map((poz) => {
      const kody = kodyPozycji.get(Number(poz.ordinal));
      const pkwiuCode = typeof kody?.pkwiuCode === 'string' ? kody.pkwiuCode.trim() : '';
      const cenaBrutto = cenyBruttoWDokumencie.get(Number(poz.ordinal));
      const bezCenyNetto = bezWaluty || fakturaWCenachBrutto || poz.unit_price_net == null;
      return {
        name: String(poz.name ?? ''),
        unit: String(poz.unit ?? 'szt'),
        quantity: Number(poz.quantity) || 0,
        // Ceny brutto: cena netto nie wchodzi do faktury, a pozycja bez ceny brutto w dokumencie
        // wraca z pustym polem ceny („Podaj cenę brutto pozycji”). Ceny netto: pozycja bez ceny
        // netto w dokumencie wraca bez ceny (puste pole), nie z 0 zł.
        ...(brutto
          ? { unitPriceNet: 0, ...(cenaBrutto !== undefined ? { unitPriceGross: cenaBrutto } : {}) }
          : bezCenyNetto
            ? {}
            : { unitPriceNet: Number(poz.unit_price_net) || 0 }),
        vatRate: String(poz.vat_rate ?? '23'),
        ...(isPkwiuCode(pkwiuCode) ? { pkwiuCode } : {}),
        ...(isGtuCode(kody?.gtuCode) ? { gtuCode: kody.gtuCode } : {}),
      };
    })
    .filter((poz) => poz.name.length > 0 && poz.quantity > 0);

  // Faktura bez czytelnych pozycji nie jest podkładem, tylko pułapką:
  // klient kliknąłby „Wypełnij" i dostał pusty formularz z samym nabywcą.
  if (lines.length === 0) return null;
  // Komunikat podkładu w cenach netto, gdy została pozycja z pustą ceną. Zdanie
  // o cenach brutto („FaktWay jeszcze ich nie wystawia”) tylko przy wyłączonym
  // wyłączniku i dokumencie z cenami brutto; inaczej zdanie o braku ceny netto
  // (np. przy włączonym dokument z pozycjami w cenach netto i w cenach brutto).
  const bezCen = !brutto && lines.some((l) => !('unitPriceNet' in l));
  const komunikatCen = bezWaluty
    ? podkladBezWaluty(walutaWzoru)
    : zCenBrutto && !obca && !wlaczone
      ? CENY_BRUTTO_PODKLAD
      : PODKLAD_BEZ_CENY_NETTO;

  // AUD-70: nabywca z UE wraca jako firma z UE — sam pusty NIP zostawiłby
  // formularz z błędem „NIP firmy”, a numer VAT-UE przepadłby po drodze.
  // Kraj adresu ze starej faktury tylko z listy formularza; inaczej z prefiksu.
  const vatUe = parseVatUe(buyer.vatUeNumber);
  const krajAdresu = buyer.address?.countryCode ?? '';
  const nabywcaUe =
    vatUe && vatUe.kodUE !== 'PL'
      ? {
          buyerIsEu: true,
          buyerVatUe: vatUe.normalized,
          buyerCountryCode: EU_BUYER_COUNTRIES.some((k) => k.code === krajAdresu)
            ? krajAdresu
            : addressCountryForKodUE(vatUe.kodUE),
        }
      : null;

  return {
    contractorName: buyer.name,
    ...(bezCen ? { priceNotice: komunikatCen } : {}),
    ...(zWaluta ? { currencyNotice: podkladZWaluta(walutaWzoru) } : {}),
    values: {
      buyerNip: !nabywcaUe && 'nip' in buyer && buyer.nip ? buyer.nip : '',
      ...nabywcaUe,
      buyerName: buyer.name,
      buyerAddressLine1: buyer.address?.addressLine1 ?? '',
      buyerAddressLine2: buyer.address?.addressLine2 ?? '',
      buyerEmail: buyer.email ?? '',
      lines: lines as InvoiceFormValues['lines'],
      // Klucz tylko przy cenach brutto: podkład z faktury w cenach netto jak dotąd.
      ...(brutto ? { pricesGross: true } : {}),
      ...(zWaluta ? { currency: walutaWzoru } : {}),
      // „mobile” ma tylko faktura za abonament opłacony BLIK-iem; formularz tej formy nie zna.
      paymentMethod: faktura.payment?.method === 'mobile' ? 'other' : faktura.payment?.method ?? 'transfer',
      bankAccount: faktura.payment?.bankAccount ?? '',
    },
  };
}

// ═══════════════════════════════════════════════════════════════
// Wypełnienie ze wskazanej faktury („Duplikuj”, „Wystaw teraz” z faktury
// cyklicznej — plan Finora N1)
// ═══════════════════════════════════════════════════════════════

/** Gdy terminu płatności wzoru nie da się odczytać — 14 dni, jak w pustym formularzu. */
const DEFAULT_PAYMENT_DAYS = 14;
/** Termin dłuższy niż rok z dawnej faktury traktujemy jak brak (błędna data), nie przepisujemy. */
const MAX_PAYMENT_DAYS = 365;

/** Podkład ze wskazanej faktury: wartości gotowe do `defaultValues` formularza. */
export interface PrefillFromInvoice {
  invoiceId: string;
  contractorName: string;
  /** Jak w `PrefillFromLastInvoice`: faktura-wzór w cenach brutto, pozycje bez ceny netto mają puste pole ceny. */
  priceNotice?: string;
  /** Jak w `PrefillFromLastInvoice`: ta sama waluta obca, nowy kurs. */
  currencyNotice?: string;
  /** Numer faktury, z której wypełniamy — do podpisu „na podstawie FV …”. */
  sourceNumber: string | null;
  values: PrefillFromLastInvoice['values'] &
    Pick<
      InvoiceFormValues,
      | 'internalNumber'
      | 'issueDate'
      | 'saleDate'
      | 'paymentDueDate'
      | 'buyerIsConsumer'
      | 'buyerConsumerIdType'
      | 'buyerPesel'
      | 'buyerIdDocument'
      | 'splitPayment'
    >;
}

/** Dni terminu płatności wzoru: `days_to_payment`, a bez niego różnica termin − data wystawienia. */
function paymentDaysOf(row: {
  days_to_payment: number | null;
  issue_date: string | null;
  payment_due_date: string | null;
}): number | null {
  const ok = (d: number) => Number.isInteger(d) && d >= 0 && d <= MAX_PAYMENT_DAYS;
  if (typeof row.days_to_payment === 'number' && ok(row.days_to_payment)) return row.days_to_payment;
  if (!row.issue_date || !row.payment_due_date) return null;
  if (!addDaysToIsoDate(row.issue_date, 0) || !addDaysToIsoDate(row.payment_due_date, 0)) return null;
  const dni = Math.round(
    (Date.parse(`${row.payment_due_date}T00:00:00Z`) - Date.parse(`${row.issue_date}T00:00:00Z`)) / 86_400_000,
  );
  return ok(dni) ? dni : null;
}

const CONSUMER_ID_TYPES = ['pesel', 'id_card', 'passport', 'no_id'] as const;
type ConsumerIdType = (typeof CONSUMER_ID_TYPES)[number];

/**
 * Wskazana faktura sprzedaży tej firmy jako podkład pod nową — uogólnienie
 * `prefillFromLastInvoiceAction` na konkretną fakturę (plan Finora N1).
 *
 * Te same zasady: treść (nabywca, pozycje, sposób zapłaty) ze wzoru, ale
 * NIGDY jego numer ani daty. Numer podpowiada `suggestNextInvoiceNumberForTenant`,
 * data wystawienia i sprzedaży to dziś (Europe/Warsaw), termin płatności to
 * dziś + tyle dni, ile miał wzór. Klient może wszystko poprawić przed „Wystaw
 * i wyślij do KSeF” — akcja niczego nie zapisuje.
 *
 * Osoba prywatna wraca jako osoba prywatna (rodzaj i numer dokumentu z kolumn
 * faktury), żeby faktura cykliczna dla konsumenta nie otwierała się z błędem
 * „NIP firmy”. MPP (P_18A) przechodzi ze wzoru.
 *
 * Odczyt klientem sesji (RLS) i z `eq('tenant_id')`; faktura obca, kosztowa
 * albo nieistniejąca daje `null` — strona pokazuje wtedy pusty formularz
 * z komunikatem. Błąd odczytu faktury albo jej pozycji rzuca, ze zgłoszeniem
 * w Sentry (REC-03): strona mówi wtedy „nie udało się wczytać”, a nie „nie
 * znaleziono”. Wyjątek z sesji albo z odczytu firmy (`getTenantContext`) daje
 * dalej `null` (REC-04, osobne ustalenie: odróżnienie braku dostępu od błędu
 * odczytu to zmiana w strażniku sesji).
 */
export async function prefillFromInvoiceAction(invoiceId: string): Promise<PrefillFromInvoice | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(invoiceId)) return null;

  let supabase: Awaited<ReturnType<typeof createClient>>;
  let tenantId: string;
  try {
    const ctx = await getTenantContext();
    supabase = ctx.supabase;
    tenantId = ctx.tenant.id;
  } catch {
    return null;
  }

  const { data: wzor, error } = await supabase
    .from('invoices')
    .select(
      'id, fa3_data, currency, internal_number, issue_date, payment_due_date, days_to_payment, is_b2c, buyer_id_type, buyer_pesel, buyer_id_number',
    )
    .eq('id', invoiceId)
    .eq('tenant_id', tenantId)
    .eq('direction', 'outgoing')
    .maybeSingle();
  // REC-03: błąd odczytu faktury rzuca (wołający mówi „nie udało się wczytać”), a jej brak daje `null`.
  if (error) throw zglosBladPodkladu(error, invoiceId, 'invoices');
  if (!wzor) return null;

  const core = await prefillCore(supabase, wzor);
  if (!core) return null;

  const dzis = todayInWarsaw();
  const numer = await suggestNextInvoiceNumberForTenant(supabase, tenantId, dzis);
  const dni = paymentDaysOf(wzor) ?? DEFAULT_PAYMENT_DAYS;
  const faktura = wzor.fa3_data as unknown as Invoice;

  const idType = wzor.buyer_id_type as string | null;
  const konsument: ConsumerIdType | null =
    wzor.is_b2c && !core.values.buyerIsEu
      ? CONSUMER_ID_TYPES.find((t) => t === idType) ?? 'no_id'
      : null;

  return {
    invoiceId: wzor.id,
    contractorName: core.contractorName,
    ...(core.priceNotice ? { priceNotice: core.priceNotice } : {}),
    ...(core.currencyNotice ? { currencyNotice: core.currencyNotice } : {}),
    sourceNumber: wzor.internal_number ?? null,
    values: {
      ...core.values,
      ...(konsument ? { buyerNip: '' } : {}),
      internalNumber: numer ?? '',
      issueDate: dzis,
      saleDate: dzis,
      paymentDueDate: dueDateFrom(dzis, dni),
      buyerIsConsumer: konsument !== null,
      buyerConsumerIdType: konsument ?? undefined,
      buyerPesel: konsument === 'pesel' ? wzor.buyer_pesel ?? '' : '',
      buyerIdDocument:
        konsument === 'id_card' || konsument === 'passport' ? wzor.buyer_id_number ?? '' : '',
      splitPayment: faktura.annotations?.splitPayment === 1,
    },
  };
}
