import 'server-only';

import { revalidatePath } from 'next/cache';
import type { SupabaseClient } from '@supabase/supabase-js';

import { logAudit } from '@/lib/audit/log';
import { enqueueKsefSubmitAfterDraft, type TokenSessionSendActor } from '@/lib/invoices/ksef-submit-enqueue';
import type { AfterDraftSaved } from '@/lib/invoices/issue-regular';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
// Komunikat i typ K4 żyją w czystym module (czyta je też formularz strony).
import {
  correctionNotAllowedMessage,
  openCorrectionMessage,
  type CorrectionBaselineOf,
  type OpenCorrectionRef,
} from '@/lib/invoices/correction-parents';
import { formatJobSendError } from '@/lib/jobs/error-message';
import {
  correctionInvoiceSchema,
  correctionLineSchema,
  correctionNpIiBuyerError,
  type CorrectionInvoiceSchemaIn,
  type CorrectionLineSchema,
} from '@/lib/validators/invoice-validators';
import { calculateCorrectionTotals, correctionStateAmounts, lineAmounts, negatedAmounts } from '@/lib/invoices/calculator';
import { issueDateNotTodayError } from '@/lib/invoices/issue-date';
import { isReceiptInvoiceColumns, receiptCorrectionRefusal } from '@/lib/invoices/receipt-invoice';
import { czyFakturaWWalucie, walutaDokumentu } from '@/lib/invoices/waluty-wylacznik-wspolne';
import {
  resolveAmountChangeVatRate,
  zeroVatRateFromParentLines,
} from '@/lib/invoices/correction-amount-change';
import { isNpIiBuyerVat, parseVatUe } from '@/lib/invoices/vat-ue';
import {
  numberConflictOf,
  numberRefusalText,
  numberRequestOf,
  saveWithInvoiceNumber,
  type NumberColumns,
  type NumberedResult,
} from '@/lib/numeracja/nadanie';
import { formatPlMoney } from '@/lib/format/pl';
import { czyCenyBruttoWlaczone } from '@/lib/invoices/ceny-brutto-wylacznik';
import {
  amountsFollowNetPrice,
  calculateLineItem,
  calculateInvoiceTotals,
  GROSS_PRICES_UNTAXED_RATES,
  roundToCents,
  roundToDecimals,
  toGrosze,
  vatFromGrossGrosze,
  vatFromNetCents,
} from '@/lib/xml/invoice-calculator';
import type { Invoice, InvoiceLineItem, BuyerParty, PaymentMethod, SellerParty } from '@/types/invoice';
import type {
  BuyerB2B,
  BuyerEU,
  CorrectionBuyer,
  CorrectionInvoiceData,
  InvoiceLine,
  SellerData,
  ZeroVatAmountChangeRate,
} from '@/types/invoice-types';
import { loadParentAnnotations } from '@/lib/invoices/correction-annotations';
import { documentGrossPrices } from '@/lib/invoices/document-lines';
import { outsideKsefCorrectionRefusal } from '@/lib/import/outside-ksef-schema';
import { lineCodesOf } from '@/lib/invoices/line-codes';
import { CORRECTION_ZW_WITHOUT_BASIS_MESSAGE, withCodesFromBefore } from '@/lib/ksef/fa3-correction-generator';
import { matchesTenantSeller, sellerFromTenantProfile } from '@/lib/invoices/tenant-seller';
import { correctionSpecialData, specialDataInsertError } from '@/lib/invoices/special-data';

// ══════════════════════════════════════════════════════════════════════════════
// Tenant
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Faktura korygująca z wartości formularza (plan aplikacji mobilnej, etap M8b;
 * wzór `lib/invoices/issue-regular.ts`). Do M8b ta logika siedziała w
 * `components/invoices/correction-actions.ts`; teraz akcje strony i trasa
 * telefonu wołają te same funkcje (faktura pierwotna i łańcuch korekt zawsze
 * z bazy, nigdy z formularza), a wołający podaje sesję i firmę
 * (`CorrectionContextSource`). Kolejność kroków i komunikaty bez zmian.
 */

interface TenantSnap {
  id: string;
  nip: string;
  name: string;
  address: {
    countryCode?: string;
    addressLine1?: string;
    addressLine2?: string;
  } | null;
}

/**
 * Sesja i firma: akcja strony (`requireUserAndActiveOrg`; zapis z
 * `expectedTenantId`, UX-01) albo trasa telefonu (`authenticateMobileRequest`).
 * Wołane leniwie wewnątrz `try`, więc kolejność kroków (np. wstrzymanie korekt
 * w PROD przed sesją) i komunikaty są takie jak przed wydzieleniem.
 */
export interface CorrectionIssueContext {
  supabase: SupabaseClient;
  userId: string;
  tenant: TenantSnap;
  /** Telefon: 2FA i znacznik KSeF z tokenu zamiast z ciasteczek (`ksef-submit-enqueue.ts`). */
  tokenSession?: TokenSessionSendActor;
}

export type CorrectionContextSource = () => Promise<CorrectionIssueContext>;

/** Odmowa „Wystaw i wyślij” korekty w PROD (strona i telefon; telefon pokazuje ją od razu przy formularzu). */
export const CORRECTION_PROD_SEND_HOLD_MESSAGE =
  'Wysyłka korekt w PROD jest wstrzymana do uzgodnienia oryginału i wcześniejszych korekt. Możesz zapisać szkic.';

export type CorrectionActionResult =
  | { success: true; invoiceId: string; offline?: boolean }
  | { success: false; error: string; invoiceId?: string };

function zodIssuesMessage(err: { issues: readonly { path: PropertyKey[]; message: string }[] }): string {
  return err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(' · ');
}

function mapPaymentMethodToFa(m: CorrectionInvoiceSchemaIn['paymentMethod']): PaymentMethod {
  if (m === 'compensation') return 'other';
  return m as PaymentMethod;
}

function normalizeBankAccount(raw: string | undefined): string | undefined {
  if (!raw || raw.trim() === '') return undefined;
  return raw.replace(/\s+/g, '');
}

/**
 * Pozycje z faktury pierwotnej (DB) mogą mieć stare stawki (np. zw) — forma korekt dopuszcza wyłącznie pełny zestaw do FA.
 * Zwykła faktura zapisuje kody aplikacji (`np`, `np_ii` — AUD-70); import z KSeF od W9 też (`lib/xml/fa3-p12.ts`),
 * a wcześniejsze wiersze importu mogą mieć surowe P_12 z XML (`np I`, `np II`).
 */
function vatRateFromDbForCorrectionLine(raw: unknown, label: string): CorrectionLineSchema['vatRate'] {
  const s = typeof raw === 'string' ? raw.trim() : '';
  switch (s) {
    case '23':
    case '8':
    case '5':
    case '0':
    case 'oo':
    case 'np':
    case 'np_ii':
    case 'zw':
      return s;
    case 'np I':
      return 'np';
    case 'np II':
      return 'np_ii';
    default:
      throw new Error(`Faktura ${label} ma stawkę VAT, której korekta w aplikacji nie obsługuje. ${CORRECTION_HELP_STEP}`);
  }
}

/**
 * Plan zero C3: korekta z pozycją „zw” (stan przed albo po) wymaga podstawy
 * zwolnienia z faktury korygowanej (`loadParentAnnotations`), bo plik KOR ma blok
 * Zwolnienie z P_19A/B/C. Bez niej odmowa przed zapisem, a nie przy wysyłce.
 */
function correctionZwBasisError(envelope: CorrectionInvoiceData): string | null {
  const lines = [...(envelope.linesBefore ?? []), ...(envelope.linesAfter ?? [])];
  if (!lines.some((line) => line.vatRate === 'zw')) return null;
  return envelope.annotations?.vatExemptionBasis?.trim() ? null : CORRECTION_ZW_WITHOUT_BASIS_MESSAGE;
}

/** Następny krok, gdy klient nie ma jak sam rozwiązać odmowy korekty (F12-D6). */
const CORRECTION_HELP_STEP = 'Napisz do nas, a przygotujemy korektę z Tobą.';

/**
 * KOR-05: korekta faktury w walucie obcej czeka na złoty przypadek G29 (kurs przy
 * korekcie, D56; `currencyErrors` w `lib/xml/invoice-calculator.ts`). Zapis korekty
 * i jej plik FA(3) są w złotych, więc bez tej odmowy korekta faktury w EUR wyszłaby
 * jako dokument w PLN z kwotami w euro, bez kursu i bez P_14_xW (art. 106e ust. 11,
 * art. 31a ustawy o VAT).
 */
function currencyCorrectionRefusal(internalNumber: string | null, currency: string): string {
  return `Faktura ${internalNumber ?? '(bez numeru)'} jest w walucie ${currency}. Korekty faktury w walucie obcej FaktWay jeszcze nie wystawia, więc korekty nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}`;
}

/** Numer faktury do komunikatów: numer wewnętrzny, a gdy go brak, 8 znaków id. */
function parentLabelOf(parent: { id: string; internal_number: string | null }): string {
  return parent.internal_number?.trim() || parent.id.slice(0, 8);
}

/** Stawki bez VAT, których z samych kwot (VAT 0) nie da się odróżnić od „0 KR”. */
const ZERO_VAT_RATES: ReadonlySet<string> = new Set<ZeroVatAmountChangeRate>(['np', 'np_ii', 'oo', 'zw']);

/**
 * Nabywca faktury pierwotnej jako nabywca korekty: firma z NIP albo firma z UE
 * (AUD-70 — `buyer_data` z `vatUeNumber`, bez NIP). Numer VAT-UE w postaci
 * kanonicznej, jak zapisuje go zwykła faktura. Niespójne dane — błąd, nie zgadujemy.
 */
function buyerDataFromParty(bp: BuyerParty, label: string): BuyerB2B | BuyerEU {
  if (bp.nip) {
    const b: BuyerB2B = {
      type: 'b2b',
      idType: 'nip',
      nip: bp.nip.replace(/\s+/g, ''),
      name: bp.name,
      address: {
        countryCode: (bp.address.countryCode as string) || 'PL',
        addressLine1: bp.address.addressLine1 || ' ',
        addressLine2: bp.address.addressLine2 || ' ',
      },
      email: bp.email,
    };
    return b;
  }
  if (bp.vatUeNumber?.trim()) {
    const vat = parseVatUe(bp.vatUeNumber);
    if (!vat) {
      throw new Error(`Na fakturze ${label} numer VAT-UE nabywcy jest nieprawidłowy, więc korekty nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}`);
    }
    if (vat.kodUE === 'PL') {
      throw new Error(`Na fakturze ${label} nabywca ma polski numer VAT-UE (PL) zamiast NIP, więc korekty nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}`);
    }
    const countryCode = bp.address?.countryCode?.trim() ?? '';
    if (!/^[A-Z]{2}$/.test(countryCode) || countryCode === 'PL') {
      throw new Error(`Na fakturze ${label} nabywca z UE nie ma w adresie kraju spoza Polski, więc korekty nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}`);
    }
    const addressLine2 = bp.address.addressLine2?.trim() ? bp.address.addressLine2 : undefined;
    return {
      type: 'eu',
      vatUeNumber: vat.normalized,
      name: bp.name,
      address: {
        countryCode,
        addressLine1: bp.address.addressLine1 || ' ',
        ...(addressLine2 ? { addressLine2 } : {}),
      },
      email: bp.email,
    };
  }
  throw new Error(`Na fakturze ${label} nabywca nie ma NIP ani numeru VAT-UE, a korekta w aplikacji obsługuje firmy z Polski i z UE. ${CORRECTION_HELP_STEP}`);
}

/** Nabywca korekty z formularza = nabywca faktury pierwotnej, bez zmiany typu (NIP ↔ VAT-UE). */
function sameBuyerAsParent(
  supplied: CorrectionInvoiceSchemaIn['buyer'],
  original: BuyerB2B | BuyerEU,
): boolean {
  if (supplied.name !== original.name ||
      supplied.address.countryCode !== original.address.countryCode ||
      supplied.address.addressLine1 !== original.address.addressLine1) {
    return false;
  }
  if (original.type === 'b2b') {
    return supplied.type === 'b2b' &&
      supplied.nip.replace(/\s+/g, '') === original.nip &&
      supplied.address.addressLine2 === original.address.addressLine2;
  }
  // Firma z UE: numer porównany w postaci kanonicznej (wielkość liter, spacje, kropki).
  return supplied.type === 'eu' &&
    parseVatUe(supplied.vatUeNumber)?.normalized === original.vatUeNumber &&
    (supplied.address.addressLine2 ?? '') === (original.address.addressLine2 ?? '');
}

/**
 * Plan zero, karta C2, punkt S6: sprzedawca korekty z danych firmy, jak w zaliczce
 * i fakturze rozliczającej (`requireTenantSeller` w `issue-advance.ts`, `issue-final.ts`).
 * Nazwa i adres w `Podmiot1` to dzisiejsze dane firmy, a nie dane z przeglądarki ani
 * z faktury pierwotnej (stary adres po przeprowadzce). NIP faktury pierwotnej sprawdza
 * `normalizePayload` osobno.
 */
const CORRECTION_SELLER_MISSING = 'Uzupełnij poprawne dane sprzedawcy w ustawieniach firmy przed wystawieniem korekty.';
const CORRECTION_SELLER_CHANGED = 'Dane sprzedawcy zmieniły się lub nie należą do tej firmy. Odśwież formularz.';

function tenantSellerOf(tenant: TenantSnap): SellerData | null {
  return sellerFromTenantProfile({ nip: tenant.nip, name: tenant.name, address_json: tenant.address });
}

/**
 * PKWiU i GTU pozycji z dokumentu faktury (`fa3_data.lines`, po numerze
 * pozycji): `invoice_line_items` nie ma kolumn kodów (krok 2.6, część 2b-3).
 * Dokument korekty „przed/po” trzyma stan po korekcie z kodami
 * (`linesToStoredItems`), więc łańcuch korekt też je ma. Faktura z importu nie
 * ma `fa3_data.lines`: pozycje bez kodów, jak dotąd.
 *
 * Do tego ceny brutto pozycji z dokumentu (`documentGrossPrices`: faktura
 * FaktWay w cenach brutto albo plik importu z `P_9B`), po których korekta
 * rozpoznaje fakturę w cenach brutto (plan cen brutto, PR (e), część 1).
 */
async function fetchDocumentLineCodes(
  supabase: SupabaseClient,
  invoiceId: string,
  label: string,
): Promise<{ codes: Map<number, ReturnType<typeof lineCodesOf>>; grossPrices: Map<number, number> }> {
  const { data, error } = await supabase
    .from('invoices')
    .select('id, document_lines:fa3_data->lines, prices_gross:fa3_data->pricesGross, ksef_line_fields:fa3_data->ksefLineFields')
    .eq('id', invoiceId)
    .maybeSingle();
  if (error) {
    throw new Error(`Nie odczytaliśmy kodów pozycji faktury ${label} (PKWiU, GTU), więc korekty nie przygotujemy w aplikacji. Spróbuj ponownie za chwilę. ${CORRECTION_HELP_STEP}`);
  }
  const doc = data as { document_lines?: unknown; prices_gross?: unknown; ksef_line_fields?: unknown } | null;
  const lines = doc?.document_lines;
  const codes = new Map<number, ReturnType<typeof lineCodesOf>>();
  const grossPrices = documentGrossPrices({ pricesGross: doc?.prices_gross, lines, ksefLineFields: doc?.ksef_line_fields });
  if (!Array.isArray(lines)) return { codes, grossPrices };
  for (const line of lines) {
    if (!line || typeof line !== 'object' || Array.isArray(line)) continue;
    const ordinal = (line as { ordinal?: unknown }).ordinal;
    if (typeof ordinal === 'number' && !codes.has(ordinal)) codes.set(ordinal, lineCodesOf(line as Record<string, unknown>));
  }
  return { codes, grossPrices };
}

/** Kwoty zapisanej pozycji (`invoice_line_items`) albo `undefined`, gdy którejś brak. */
function recordedAmountsOfRow(
  row: { net_amount: unknown; vat_amount: unknown; gross_amount: unknown },
): NonNullable<CorrectionLineSchema['recordedAmounts']> | undefined {
  if (row.net_amount == null || row.vat_amount == null || row.gross_amount == null) return undefined;
  const [netAmount, vatAmount, grossAmount] = [Number(row.net_amount), Number(row.vat_amount), Number(row.gross_amount)].map(roundToCents);
  if (![netAmount, vatAmount, grossAmount].every((v) => Number.isFinite(v))) return undefined;
  return { netAmount: netAmount!, vatAmount: vatAmount!, grossAmount: grossAmount! };
}

/**
 * Cena brutto pozycji zapisanej z VAT od brutto (faktura za abonament,
 * `lib/billing/self-invoice.ts`; art. 106e ust. 7, 9 i 11 ustawy o VAT): gdy
 * jej kwot nie odtwarza wzór od netto, a odtwarza je wzór od brutto z ceną
 * brutto = brutto / ilość. Pozycja, której kwoty odtwarza wzór od netto (także
 * z połówką grosza w dół z dawnego liczenia, `amountsFollowNetPrice`), zostaje
 * od netto. Kwoty stanu przed i tak są z zapisu (`recordedAmounts`); cena
 * brutto to tylko znak metody (odmowa korekty „przed/po”, VAT korekty kwotowej).
 */
function grossPriceOfStoredLine(
  row: { quantity: unknown; unit_price_net: unknown },
  vatRate: CorrectionLineSchema['vatRate'],
  stored: NonNullable<CorrectionLineSchema['recordedAmounts']> | undefined,
): number | undefined {
  const quantity = Number(row.quantity);
  if (!stored || !(quantity > 0)) return undefined;
  const line = { quantity, unitPriceNet: Number(row.unit_price_net), vatRate };
  if (amountsFollowNetPrice(line, stored)) return undefined;
  const same = (c: { netAmount: number; vatAmount: number; grossAmount: number }) =>
    c.netAmount === stored.netAmount && c.vatAmount === stored.vatAmount && c.grossAmount === stored.grossAmount;
  const unitPriceGross = roundToCents(stored.grossAmount / quantity);
  return unitPriceGross > 0 && same(calculateLineItem(line, { unitPriceGross })) ? unitPriceGross : undefined;
}

/**
 * Odmowa korekty pozycji faktury z pozycją, której kwot nie odtwarza ilość × cena
 * netto (faktura za abonament liczona od brutto albo zaokrąglenia z innego
 * programu): stan po liczyłby od netto. Wyjście: anulowanie albo korekta kwotowa.
 */
function grossLinesBeforeAfterError(label: string): string {
  return `Faktura ${label} ma pozycje, których kwoty nie wynikają z ilości i ceny netto (np. faktura za abonament liczona od brutto albo zaokrąglenia z innego programu), a korekta pozycji („przed / po”) liczy od ceny netto. Anuluj fakturę albo wystaw korektę kwotową.`;
}

/**
 * Odmowa korekty faktury w cenach brutto (plan cen brutto, PR (e), część 1):
 * pozycja bez ceny netto w bazie, z ceną brutto w dokumencie (faktura FaktWay
 * z `fa3_data.pricesGross` albo plik importu z `P_9B`, `documentGrossPrices`).
 * Kształtu pliku korekty z `P_9B` rejestr jeszcze nie rozstrzygnął
 * (RP-FA-BRUTTO-01, pytanie do księgowej), więc aplikacja takiej korekty nie
 * przygotowuje: żadnego rodzaju, bo stan przed liczy się z pozycji. Dotąd
 * odmowa mówiła o „pozycji bez pełnej ilości lub ceny”, choć faktura ma pełne
 * ceny brutto. Wyjście jak przy innych odmowach korekty: pomoc FaktWay.
 */
function grossPricedInvoiceCorrectionError(label: string): string {
  return `Faktura ${label} jest w cenach brutto (pozycje mają cenę brutto zamiast ceny netto), a korekty takiej faktury aplikacja jeszcze nie przygotowuje. ${CORRECTION_HELP_STEP}`;
}

const UNTAXED_RATES: ReadonlySet<string> = GROSS_PRICES_UNTAXED_RATES;

/**
 * Korekta faktury w cenach brutto z pozycją bez podatku (np, oo, zw): wzór od sumy
 * brutto stawki ma sens tylko przy stawce z podatkiem (jak sama faktura, `validateInvoice`).
 */
function grossUntaxedRateCorrectionError(label: string, rate: string): string {
  return `Faktura ${label} jest w cenach brutto, a pozycja ze stawką „${rate}” nie ma podatku, więc takiej korekty aplikacja nie przygotowuje. ${CORRECTION_HELP_STEP}`;
}

/**
 * Faktura w cenach brutto za wyłącznikiem `grossPricesEnabled` (D6): odczyt
 * rozstrzygający; błąd odczytu to „nie wiem”, czyli odmowa jak przy wyłączonym.
 */
async function grossPricesOn(): Promise<boolean> {
  try {
    return await czyCenyBruttoWlaczone();
  } catch {
    return false;
  }
}

async function fetchParentInvoiceLines(
  supabase: SupabaseClient,
  invoiceId: string,
  label: string,
): Promise<{ lines: CorrectionLineSchema[]; pricesGross: boolean }> {
  const [{ data, error }, documentFacts] = await Promise.all([
    supabase
      .from('invoice_line_items')
      .select('ordinal, name, unit, quantity, unit_price_net, vat_rate, net_amount, vat_amount, gross_amount')
      .eq('invoice_id', invoiceId)
      .order('ordinal', { ascending: true }),
    fetchDocumentLineCodes(supabase, invoiceId, label),
  ]);

  if (error || !data?.length) {
    throw new Error(`Faktura ${label} nie ma odczytanych pozycji, więc korekty nie przygotujemy w aplikacji. Spróbuj ponownie za chwilę. ${CORRECTION_HELP_STEP}`);
  }

  // Faktura w cenach brutto (pozycje bez ceny netto, cena brutto w dokumencie): korekta
  // tylko przy włączonym wyłączniku, gdy KAŻDA pozycja ma cenę brutto i stawkę z podatkiem
  // (D6: wzór od sumy brutto stawki); inaczej odmowa z #888.
  const isGrossRow = (row: { unit_price_net: unknown; ordinal: unknown }) =>
    row.unit_price_net == null && typeof row.ordinal === 'number' && documentFacts.grossPrices.has(row.ordinal);
  const pricesGross = data.some(isGrossRow);
  if (pricesGross && !(data.every(isGrossRow) && await grossPricesOn())) {
    throw new Error(grossPricedInvoiceCorrectionError(label));
  }

  const lines = data.map((row) => {
    if (pricesGross) {
      const vatRate = vatRateFromDbForCorrectionLine(row.vat_rate, label);
      if (UNTAXED_RATES.has(vatRate)) {
        throw new Error(grossUntaxedRateCorrectionError(label, vatRate));
      }
      const recordedAmounts = recordedAmountsOfRow(row);
      const parsedGross = correctionLineSchema.safeParse({
        name: row.name,
        unit: row.unit,
        quantity: Number(row.quantity),
        // Faktura w cenach brutto nie ma ceny netto; cenę brutto daje dokument (`documentGrossPrices`).
        unitPriceNet: 0,
        unitPriceGross: documentFacts.grossPrices.get(row.ordinal as number),
        vatRate,
        ...(recordedAmounts ? { recordedAmounts } : {}),
        ...(typeof row.ordinal === 'number' ? documentFacts.codes.get(row.ordinal) : undefined),
      });
      if (!parsedGross.success || !recordedAmounts) {
        throw new Error(`Faktura ${label} ma pozycję, której korekta w aplikacji nie przyjmie (np. pusta nazwa, jednostka albo cena brutto). ${CORRECTION_HELP_STEP}`);
      }
      return parsedGross.data;
    }
    if (row.quantity == null || row.unit_price_net == null ||
        !Number.isFinite(Number(row.quantity)) ||
        !Number.isFinite(Number(row.unit_price_net))) {
      throw new Error(`Faktura ${label} ma pozycję bez pełnej ilości lub ceny, więc korekty nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}`);
    }
    const vatRate = vatRateFromDbForCorrectionLine(row.vat_rate, label);
    const recordedAmounts = recordedAmountsOfRow(row);
    const unitPriceGross = grossPriceOfStoredLine(row, vatRate, recordedAmounts);
    // Schemat korekty — dopuszcza pozycje np. II faktury dla firmy z UE (AUD-70).
    const parsed = correctionLineSchema.safeParse({
      name: row.name,
      unit: row.unit,
      quantity: Number(row.quantity),
      unitPriceNet: Number(row.unit_price_net),
      vatRate,
      // Faktura liczona od brutto: znak metody dla odmowy „przed/po” i VAT korekty kwotowej.
      ...(unitPriceGross !== undefined ? { unitPriceGross } : {}),
      // Stan przed z zapisu: kwoty pozycji, jak ją wystawiono, nie liczone od nowa.
      ...(recordedAmounts ? { recordedAmounts } : {}),
      // Krok 2.6, część 2b-3: kody tej pozycji z dokumentu faktury.
      ...(typeof row.ordinal === 'number' ? documentFacts.codes.get(row.ordinal) : undefined),
    });
    if (!parsed.success) {
      throw new Error(`Faktura ${label} ma pozycję, której korekta w aplikacji nie przyjmie (np. pusta nazwa lub jednostka). ${CORRECTION_HELP_STEP}`);
    }
    return parsed.data;
  });
  return { lines, pricesGross };
}

function buildCorrectionEnvelope(parsed: CorrectionInvoiceSchemaIn): CorrectionInvoiceData {
  const bankNorm = normalizeBankAccount(parsed.bankAccount ?? undefined);
  const buyer = parsed.buyer as CorrectionBuyer;
  const seller = parsed.seller as SellerData;

  return {
    invoiceType: 'correction',
    internalNumber: parsed.internalNumber,
    issueDate: parsed.issueDate,
    paymentMethod: parsed.paymentMethod,
    paymentDueDate: parsed.paymentDueDate,
    bankAccount: bankNorm,
    notes: parsed.notes,
    seller,
    buyer,
    parentInvoiceId: parsed.parentInvoiceId,
    parentInvoiceNumber: parsed.parentInvoiceNumber,
    parentKsefNumber: parsed.parentKsefNumber ?? undefined,
    parentInvoiceIssueDate: parsed.parentInvoiceIssueDate,
    correctionType: parsed.correctionType,
    correctionReason: parsed.correctionReason,
    correctionCause: parsed.correctionCause ?? null,
    typKorekty: parsed.typKorekty,
    linesBefore: parsed.linesBefore,
    linesAfter: parsed.linesAfter,
    amountChange: parsed.amountChange,
    ...(parsed.pricesGross === true ? { pricesGross: true as const } : {}),
  };
}

function linesToStoredItems(correctionData: CorrectionInvoiceData): InvoiceLineItem[] {
  const { correctionType } = correctionData;

  if (correctionType === 'cancellation' && correctionData.linesBefore?.length) {
    return correctionData.linesBefore.map((line, idx) => {
      const neg = { ...line, quantity: -line.quantity };
      // Kwoty pozycji faktury z zapisu z minusem (stan przed, także pozycja od brutto).
      const calc = negatedAmounts(lineAmounts(line));
      return {
        ordinal: idx + 1,
        name: neg.name,
        unit: neg.unit,
        quantity: neg.quantity,
        unitPriceNet: neg.unitPriceNet,
        // Faktura w cenach brutto (D6): pozycja bez ceny netto, z ceną brutto, jak faktura.
        ...(correctionData.pricesGross && line.unitPriceGross !== undefined
          ? { unitPriceNetMissing: true as const, unitPriceGross: line.unitPriceGross }
          : {}),
        vatRate: neg.vatRate,
        netAmount: calc.netAmount,
        vatAmount: calc.vatAmount,
        grossAmount: calc.grossAmount,
        // Krok 2.6, część 2b-3: kody pozycji faktury w dokumencie korekty.
        ...lineCodesOf(line),
      };
    });
  }

  if (correctionType === 'amount_change' && correctionData.amountChange) {
    const ac = correctionData.amountChange;
    const rate = resolveAmountChangeVatRate(ac);
    const line = {
      name: ac.description,
      unit: 'szt.',
      quantity: 1,
      unitPriceNet: ac.netDelta,
      vatRate: rate,
    } satisfies InvoiceLine;
    return [
      {
        ordinal: 1,
        ...line,
        // Korekta kwotowa faktury w cenach brutto (D6): wiersz z różnicą brutto, bez ceny netto.
        ...(correctionData.pricesGross ? { unitPriceNet: 0, unitPriceNetMissing: true as const, unitPriceGross: ac.grossDelta } : {}),
        netAmount: ac.netDelta,
        vatAmount: ac.vatDelta,
        grossAmount: ac.grossDelta,
      },
    ];
  }

  const after = correctionData.linesAfter ?? [];
  // Pozycja bez zmian ma kwoty stanu przed z zapisu; kolejna korekta bierze z tych pozycji swój stan przed.
  const afterAmounts = correctionStateAmounts(correctionData.linesBefore ?? [], after).after;
  return after.map((line, idx) => {
    const calc = afterAmounts[idx]!;
    return {
      ordinal: idx + 1,
      name: line.name,
      unit: line.unit,
      quantity: line.quantity,
      unitPriceNet: line.unitPriceNet,
      // Stan po korekty faktury w cenach brutto (D6): cena brutto zamiast netto; kolejna korekta
      // bierze stąd swój stan przed (`documentGrossPrices` czyta `pricesGross` i `unitPriceGross`).
      ...(correctionData.pricesGross && line.unitPriceGross !== undefined
        ? { unitPriceNetMissing: true as const, unitPriceGross: line.unitPriceGross }
        : {}),
      vatRate: line.vatRate,
      ...calc,
      // Krok 2.6, część 2b-3: stan po z kodami pary „przed” (`withCodesFromBefore`);
      // kolejna korekta bierze z tego dokumentu swój „stan przed”.
      ...lineCodesOf(line),
    };
  });
}

function ghostInvoice(correctionEnvelope: CorrectionInvoiceData, lines: InvoiceLineItem[]): Invoice {
  const totals = calculateCorrectionTotals(correctionEnvelope);
  const totalsFromLines =
    lines.length > 0
      ? calculateInvoiceTotals(lines)
      : {
          netTotal: totals.netAfter,
          vatTotal: totals.vatAfter,
          grossTotal: totals.grossAfter,
        };

  const seller: SellerParty = {
    nip: correctionEnvelope.seller.nip,
    name: correctionEnvelope.seller.name,
    address: {
      countryCode: correctionEnvelope.seller.address.countryCode,
      addressLine1: correctionEnvelope.seller.address.addressLine1,
      addressLine2: correctionEnvelope.seller.address.addressLine2,
    },
    email: correctionEnvelope.seller.email,
  };

  let buyerParty: BuyerParty;
  const b = correctionEnvelope.buyer;
  if (b.type === 'eu') {
    // AUD-70: firma z UE jak nabywca zwykłej faktury (`components/invoices/actions.ts`):
    // numer VAT-UE zamiast NIP, adres z krajem nabywcy.
    buyerParty = {
      vatUeNumber: b.vatUeNumber,
      name: b.name,
      address: {
        countryCode: b.address.countryCode,
        addressLine1: b.address.addressLine1,
        addressLine2: b.address.addressLine2 ?? '',
      },
      email: b.email,
      jst: 2,
      gv: 2,
    };
  } else if (b.type === 'b2b') {
    buyerParty = {
      nip: b.nip,
      name: b.name,
      address: {
        countryCode: b.address.countryCode,
        addressLine1: b.address.addressLine1,
        addressLine2: b.address.addressLine2,
      },
      email: b.email,
      jst: 2,
      gv: 2,
    };
  } else {
    buyerParty = {
      name: b.name,
      address: {
        countryCode: b.address.countryCode,
        addressLine1: b.address.addressLine1,
        addressLine2: b.address.addressLine2,
      },
      email: b.email,
      jst: 2,
      gv: 2,
    };
    if (b.idType === 'no_id') buyerParty.noIdMarker = true;
    else if (b.idType === 'pesel' && b.pesel) {
      buyerParty.nip = undefined;
      // PESEL konsument MVP: jako brak nip w FA - uproszczony marker
      buyerParty.noIdMarker = true;
    }
  }

  const method = mapPaymentMethodToFa(correctionEnvelope.paymentMethod);

  return {
    internalNumber: correctionEnvelope.internalNumber,
    type: 'KOR',
    issueDate: correctionEnvelope.issueDate,
    seller,
    buyer: buyerParty,
    lines,
    ...(correctionEnvelope.pricesGross ? { pricesGross: true as const } : {}),
    netTotal: totalsFromLines.netTotal,
    vatTotal: totalsFromLines.vatTotal,
    grossTotal: totalsFromLines.grossTotal,
    payment: {
      amountDue: totalsFromLines.grossTotal,
      currency: 'PLN',
      dueDate: correctionEnvelope.paymentDueDate,
      method,
      bankAccount: normalizeBankAccount(correctionEnvelope.bankAccount),
    },
    notes:
      correctionEnvelope.notes?.trim()?.length ?
        correctionEnvelope.notes.trim()
      : undefined,
  };
}

/**
 * Kolumny nabywcy w `invoices` — jak zwykła faktura (`buyerColumnsFromInvoiceForm`,
 * AUD-70): firma z UE to B2B typu `nip` z pustym `buyer_nip` (VARCHAR(10) na
 * polski NIP), a numer VAT-UE leży tylko w `buyer_data` / `fa3_data`.
 */
function buyerColumnsForCorrection(buyer: CorrectionBuyer): {
  is_b2c: boolean;
  buyer_id_type: 'nip' | 'pesel' | 'id_card' | 'passport' | 'no_id';
  buyer_nip: string | null;
} {
  if (buyer.type === 'eu') return { is_b2c: false, buyer_id_type: 'nip', buyer_nip: null };
  if (buyer.type === 'b2b') return { is_b2c: false, buyer_id_type: 'nip', buyer_nip: buyer.nip };
  return { is_b2c: true, buyer_id_type: buyer.idType, buyer_nip: null };
}

/**
 * `numberColumns` (krok 2.5, 00199): seria, okres, licznik i klucz zapisu;
 * bez serii pusty obiekt (wiersz jak dotąd). Odmowę numeru przez bazę wynik
 * niesie w `numberConflict` dla `saveWithInvoiceNumber`.
 */
async function insertCorrection(
  supabase: SupabaseClient,
  tenantId: string,
  correctionEnvelope: CorrectionInvoiceData,
  lines: InvoiceLineItem[],
  numberColumns: NumberColumns = {},
): Promise<NumberedResult<CorrectionActionResult>> {
  const ghost = ghostInvoice(correctionEnvelope, lines);
  const totals = calculateCorrectionTotals(correctionEnvelope);

  const { data: inserted, error } = await supabase
    .from('invoices')
    .insert({
      ...numberColumns,
      tenant_id: tenantId,
      direction: 'outgoing',
      ksef_status: 'draft',
      internal_number: ghost.internalNumber,
      invoice_kind: 'correction',
      invoice_type: 'KOR',
      issue_date: ghost.issueDate,
      parent_invoice_id: correctionEnvelope.parentInvoiceId,
      correction_reason: correctionEnvelope.correctionReason,
      correction_cause: correctionEnvelope.correctionCause ?? null,
      correction_type: correctionEnvelope.correctionType,
      seller_nip: ghost.seller.nip,
      ...buyerColumnsForCorrection(correctionEnvelope.buyer),
      seller_data: correctionEnvelope.seller,
      buyer_data: ghost.buyer,
      payment_data: ghost.payment,
      payment_due_date: ghost.payment.dueDate,
      currency: 'PLN',
      // Sumy korekty = RÓŻNICA dla każdego typu (AUD-21, decyzja z 02.10.2026),
      // spójnie z P_13/P_15 w FA(3) KOR. KPiR, CSV i pulpit sumują `net_total`
      // faktur sprzedaży — z różnicą liczą przychód poprawnie bez wyjątków.
      net_total: roundToCents(totals.netDelta),
      vat_total: roundToCents(totals.vatDelta),
      gross_total: roundToCents(totals.grossDelta),
      notes: correctionEnvelope.notes ?? null,
      fa3_data: ghost,
      // A4b (00137): koperta zdarzenia wysyłki — ponowienie odtworzy z niej korektę.
      special_data: correctionSpecialData(correctionEnvelope),
    })
    .select('id')
    .single();

  if (error || !inserted) {
    const numberConflict = numberConflictOf(error);
    return {
      success: false,
      error: specialDataInsertError(error, `korekty ${ghost.internalNumber}`)
        ?? numberRefusalText(error) ?? error?.message ?? 'Nie udało się zapisać korekty',
      ...(numberConflict ? { numberConflict } : {}),
    };
  }

  const invoiceId = inserted.id as string;

  const insLines = lines.map((line) => ({
    invoice_id: invoiceId,
    ordinal: line.ordinal,
    name: line.name,
    unit: line.unit,
    quantity: line.quantity,
    unit_price_net: line.unitPriceNetMissing ? null : line.unitPriceNet,
    net_amount: line.netAmount,
    vat_rate: line.vatRate,
    vat_amount: line.vatAmount,
    gross_amount: line.grossAmount,
  }));

  const { error: linesErr } = await supabase.from('invoice_line_items').insert(insLines);
  if (linesErr) {
    await supabase.from('invoices').delete().eq('id', invoiceId);
    return { success: false, error: `Błąd zapisu pozycji korekty: ${linesErr.message}` };
  }

  return { success: true, invoiceId };
}

async function readAcceptedCorrectionParent(
  supabase: SupabaseClient,
  tenantId: string,
  parentId: string,
) {
  const environment = requireConfiguredKsefEnvironment();
  const { data: row, error } = await supabase
    .from('invoices')
    // Krok 1.2: FP z FaktWay (`receipt`) i FP z importu KSeF (`ksefMarkers.fp`), tylko te dwie gałęzie fa3_data.
    .select('id, tenant_id, issue_date, internal_number, ksef_number, net_total, vat_total, gross_total, currency, seller_data, buyer_data, origin, fp_paragon:fa3_data->receipt, fp_ksef:fa3_data->ksefMarkers->>fp')
    .eq('id', parentId)
    .eq('tenant_id', tenantId)
    .eq('direction', 'outgoing')
    .eq('invoice_kind', 'regular')
    .eq('ksef_status', 'accepted')
    .eq('ksef_environment', environment)
    .maybeSingle();

  // Krok 1.6 (D22, D48): wpis spoza KSeF nie ma numeru KSeF, ale odmowa ma wyjście, nie ogólny komunikat o numerze.
  if (!error && row?.id && row.origin === 'outside_ksef') {
    throw new Error(outsideKsefCorrectionRefusal(row.internal_number as string | null));
  }
  if (error || !row?.id || !row.ksef_number?.trim()) {
    throw new Error('Faktura pierwotna nie ma potwierdzonego numeru KSeF w bieżącym środowisku tej firmy.');
  }
  // Generator korekty nie pisze FP, a korekty są na produkcji wstrzymane (KOR_HOLD):
  // korekta faktury do paragonu zostaje na później (krok 1.2, plan kompletnej aplikacji).
  if (isReceiptInvoiceColumns(row.fp_paragon, row.fp_ksef)) {
    throw new Error(receiptCorrectionRefusal(row.internal_number as string | null));
  }
  // KOR-05: pozycje i sumy faktury w walucie są w walucie, a korekta w złotych.
  if (czyFakturaWWalucie({ currency: row.currency })) {
    throw new Error(currencyCorrectionRefusal(row.internal_number as string | null, walutaDokumentu({ currency: row.currency })));
  }
  // K4 — łańcuch korekt: kolejna korekta liczy różnicę od stanu PO
  // poprzednich przyjętych korektach, a druga korekta w toku jest
  // niedozwolona (ta sama reguła w wyzwalaczu 00133/00135).
  const corrections = await listCorrectionsOf(supabase, tenantId, parentId);
  const open = corrections.find((c) => isInFlightCorrection(c.ksef_status));
  if (open) {
    throw new Error(openCorrectionMessage(row.internal_number as string | null, open));
  }
  const baseline = await correctionBaseline(supabase, row, corrections);
  return { parent: row, baseline };
}

interface CorrectionRow extends OpenCorrectionRef {
  id: string;
  correction_type: string | null;
  ksef_accepted_at: string | null;
  created_at: string | null;
  net_total: unknown;
  vat_total: unknown;
  gross_total: unknown;
}

/** Korekta w drodze do KSeF albo po nieudanej wysyłce — blokuje kolejną; przyjęta i odrzucona nie. */
function isInFlightCorrection(status: string | null): boolean {
  return status !== 'accepted' && status !== 'rejected';
}

async function listCorrectionsOf(
  supabase: SupabaseClient,
  tenantId: string,
  parentId: string,
): Promise<CorrectionRow[]> {
  const { data, error } = await supabase
    .from('invoices')
    .select('id, internal_number, ksef_status, correction_type, ksef_accepted_at, created_at, net_total, vat_total, gross_total')
    .eq('tenant_id', tenantId)
    .eq('parent_invoice_id', parentId)
    .eq('invoice_kind', 'correction');
  if (error) throw new Error('Nie można sprawdzić wcześniejszych korekt faktury pierwotnej.');
  return (Array.isArray(data) ? data : data ? [data] : []) as CorrectionRow[];
}

/**
 * Stan faktury PO przyjętych korektach (łańcuch korekt, K4):
 *   - sumy = sumy pierwotne + różnice przyjętych korekt (wiersz korekty
 *     przechowuje różnicę — AUD-21),
 *   - pozycje = pozycje ostatniej przyjętej korekty „przed/po” (jej wiersze
 *     to stan po), a bez takiej korekty — pozycje pierwotne,
 *   - po korekcie kwotowej stan pozycji nie jest jednoznaczny: wolno tylko
 *     kolejną korektę kwotową; po anulowaniu nie ma już czego korygować.
 * Każda niezgodność sum z pozycjami kończy się odmową — nie zgadujemy.
 */
type CorrectionBaseline = CorrectionBaselineOf<CorrectionLineSchema>;

function linesTotals(lines: CorrectionLineSchema[]) {
  // Tylko sumy: oznaczenie GTU z linii korekty (tekst) nie jest tu potrzebne.
  // Kwoty pozycji z zapisu (`recordedAmounts`), nie liczone od nowa: faktura sprzed naprawy
  // ilość × cena ma czasem grosz mniej niż kalkulator dziś (VAT 8,16 od 35,50 zł).
  return calculateInvoiceTotals(lines.map(lineAmounts));
}

async function correctionBaseline(
  supabase: SupabaseClient,
  parent: { id: string; internal_number: string | null; net_total: unknown; vat_total: unknown; gross_total: unknown },
  corrections: CorrectionRow[],
): Promise<CorrectionBaseline> {
  const label = parentLabelOf(parent);
  const { lines: original, pricesGross } = await fetchParentInvoiceLines(supabase, parent.id, label);
  const storedRaw = [parent.net_total, parent.vat_total, parent.gross_total];
  const stored = storedRaw.map(Number);
  const originalTotals = linesTotals(original);
  if (storedRaw.some((amount) => amount == null) ||
      stored.some((amount) => !Number.isFinite(amount)) ||
      roundToCents(stored[0]!) !== originalTotals.netTotal ||
      roundToCents(stored[1]!) !== originalTotals.vatTotal ||
      roundToCents(stored[2]!) !== originalTotals.grossTotal) {
    throw new Error(`Pozycje faktury ${label} nie zgadzają się z jej zaakceptowaną kwotą, więc korekty nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}`);
  }

  const accepted = corrections
    .filter((c) => c.ksef_status === 'accepted')
    .sort((a, b) => String(a.ksef_accepted_at ?? a.created_at ?? '').localeCompare(String(b.ksef_accepted_at ?? b.created_at ?? '')));
  let net = originalTotals.netTotal;
  let vat = originalTotals.vatTotal;
  let gross = originalTotals.grossTotal;
  // Ostatnia przyjęta „przed/po” i sumy łańcucha tuż po niej: jej wiersze są
  // stanem pozycji także po późniejszych korektach kwotowych (KOR-02), które
  // zmieniają tylko sumy.
  let lastBeforeAfter: { row: CorrectionRow; totals: CorrectionBaseline['totals'] } | null = null;
  for (const c of accepted) {
    const deltas = [c.net_total, c.vat_total, c.gross_total].map(Number);
    if (deltas.some((d) => !Number.isFinite(d))) {
      throw new Error(`Przyjęta korekta ${c.internal_number ?? c.id.slice(0, 8)} do faktury ${label} nie ma zapisanych kwot różnicy, więc kolejnej nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}`);
    }
    net = roundToCents(net + deltas[0]!);
    vat = roundToCents(vat + deltas[1]!);
    gross = roundToCents(gross + deltas[2]!);
    if (c.correction_type === 'before_after') lastBeforeAfter = { row: c, totals: { net, vat, gross } };
  }
  const totals = { net, vat, gross };
  const last = accepted.at(-1);
  const grossMark = pricesGross ? { pricesGross: true as const } : {};
  if (!last) return { lines: original, totals, latest: null, allowed: 'all', ...grossMark };
  const latest = { id: last.id, internalNumber: last.internal_number, correctionType: last.correction_type };
  if (last.correction_type === 'cancellation') return { lines: [], totals, latest, allowed: 'none' };
  const allowed: CorrectionBaseline['allowed'] = last.correction_type === 'before_after' ? 'all' : 'amount_change_only';
  if (!lastBeforeAfter) return { lines: original, totals, latest, allowed, ...grossMark };

  const baRow = lastBeforeAfter.row;
  const { lines: after, pricesGross: afterGross } = await fetchParentInvoiceLines(supabase, baRow.id, label);
  // Stan po korekcie faktury w cenach brutto jest w cenach brutto (zapisuje je `linesToStoredItems`).
  if (afterGross !== pricesGross) {
    throw new Error(`Stan po korekcie ${baRow.internal_number ?? baRow.id.slice(0, 8)} do faktury ${label} nie jest w tej samej metodzie co faktura, więc kolejnej nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}`);
  }
  const afterTotals = linesTotals(after);
  const totalsAfterBa = lastBeforeAfter.totals;
  if (afterTotals.netTotal !== totalsAfterBa.net || afterTotals.vatTotal !== totalsAfterBa.vat || afterTotals.grossTotal !== totalsAfterBa.gross) {
    throw new Error(`Stan po korekcie ${baRow.internal_number ?? baRow.id.slice(0, 8)} do faktury ${label} nie zgadza się z sumami faktury i jej korekt, więc kolejnej nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}`);
  }
  return { lines: after, totals, latest, allowed, ...grossMark };
}



/**
 * Stan po korekty „przed/po” faktury w cenach brutto (D6): każda pozycja ma cenę brutto
 * (tylko z formularza, serwer jej nie zgaduje) w grosz-dokładności pliku (4 miejsca)
 * i stawkę z podatkiem. Zwraca powód odmowy z wyjściem albo `null`.
 */
function grossLinesAfterError(after: readonly CorrectionLineSchema[], label: string): string | null {
  for (const [i, line] of after.entries()) {
    const price = line.unitPriceGross;
    if (price === undefined || !Number.isFinite(price) || !(price > 0)) {
      return `Faktura ${label} jest w cenach brutto, więc pozycja ${i + 1} stanu po korekcie musi mieć cenę brutto (nie samą cenę netto). Podaj cenę brutto pozycji albo wystaw korektę kwotową. ${CORRECTION_HELP_STEP}`;
    }
    if (roundToDecimals(price, 4) !== price) {
      return `Cena brutto pozycji ${i + 1} ma więcej niż 4 miejsca po przecinku, a tyle przyjmuje plik faktury. Popraw cenę brutto.`;
    }
    if (UNTAXED_RATES.has(line.vatRate)) return grossUntaxedRateCorrectionError(label, line.vatRate);
  }
  return null;
}

/**
 * Korekta kwotowa faktury w cenach brutto (D6, art. 106e ust. 7 i 11, art. 106j ust. 2 pkt 5):
 * w stawce korekty nowa suma brutto = suma brutto stanu przed + zmiana brutto, podatek od niej
 * ze wzoru KP = WB × SP / (100 + SP), zmiana podatku = ten podatek minus podatek z zapisu stawki,
 * zmiana netto = zmiana brutto minus zmiana podatku. Kwoty z żądania muszą być tymi kwotami
 * (formularz ma trzy pola); odmowa podaje kwoty, które przejdą. Stawkę wyznaczają kwoty wśród
 * stawek faktury; niejednoznaczne albo żadna: odmowa z wyjściem.
 */
function grossAmountChange(
  lines: readonly CorrectionLineSchema[],
  change: { netDelta: number; vatDelta: number; grossDelta: number },
  label: string,
  latestType: string | null,
): { rate: '23' | '8' | '5' | '0' } | { error: string } {
  if (latestType === 'amount_change') {
    return { error: `Faktura ${label} ma już korektę kwotową, a stan stawek faktury w cenach brutto po niej nie jest jednoznaczny, więc kolejnej korekty kwotowej nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}` };
  }
  const grossGr = toGrosze(change.grossDelta);
  const options = [...new Set(lines.map((l) => l.vatRate))].flatMap((rate) => {
    if (rate !== '23' && rate !== '8' && rate !== '5' && rate !== '0') return [];
    const inRate = lines.filter((l) => l.vatRate === rate);
    const beforeGross = inRate.reduce((sum, l) => sum + toGrosze(l.recordedAmounts?.grossAmount ?? 0), 0);
    const beforeVat = inRate.reduce((sum, l) => sum + toGrosze(l.recordedAmounts?.vatAmount ?? 0), 0);
    const afterGross = beforeGross + grossGr;
    const vatDelta = vatFromGrossGrosze(Math.max(afterGross, 0), Number(rate)) - beforeVat;
    return [{ rate, afterGross, vatDelta, netDelta: grossGr - vatDelta }];
  });
  const fits = options.filter((o) => o.afterGross >= 0 &&
    o.vatDelta === toGrosze(change.vatDelta) && o.netDelta === toGrosze(change.netDelta));
  if (fits.length === 1) return { rate: fits[0]!.rate };
  const only = options.length === 1 ? options[0]! : undefined;
  if (only && only.afterGross < 0) {
    return { error: `Korekta obniżyłaby wartość faktury ${label} w stawce ${only.rate}% poniżej zera. Zwrot całej kwoty to anulowanie faktury.` };
  }
  if (only) {
    const zl = (gr: number) => formatPlMoney(gr / 100);
    return {
      error: `Faktura ${label} jest w cenach brutto: podatek korekty liczymy od nowej sumy brutto stawki ${only.rate}% (${zl(only.afterGross)} zł), a nie od samej zmiany. Przy zmianie brutto ${zl(grossGr)} zł zmiana VAT to ${zl(only.vatDelta)} zł, a zmiana netto ${zl(only.netDelta)} zł: wpisz te kwoty w polach „Zmiana netto” i „Zmiana VAT”.`,
    };
  }
  return {
    error: `Faktura ${label} jest w cenach brutto i ma kilka stawek, a z wpisanych kwot nie wynika jedna stawka korekty kwotowej. Skoryguj pozycje („przed / po”) albo anuluj fakturę. ${CORRECTION_HELP_STEP}`,
  };
}

async function normalizePayload(
  supabase: SupabaseClient,
  tenant: TenantSnap,
  raw: CorrectionInvoiceSchemaIn,
): Promise<CorrectionInvoiceSchemaIn | { error: string }> {
  const parsed = correctionInvoiceSchema.safeParse(raw);
  if (!parsed.success) return { error: zodIssuesMessage(parsed.error) };

  // Server Actions can be invoked without the form. Never trust parent identifiers
  // or invoice metadata supplied by the browser when building a legal KSeF XML.
  const { parent, baseline } = await readAcceptedCorrectionParent(supabase, tenant.id, parsed.data.parentInvoiceId);
  const parentNumber = parent.internal_number as string | null;
  const parentIssueDate = parent.issue_date as string | null;
  const parentKsefNumber = (parent.ksef_number as string | null) ?? null;
  const seller = parent.seller_data as SellerParty | null;
  const compactNip = (nip: string) => nip.replace(/\s+/g, '');
  if (!parentNumber || !parentIssueDate || !parentKsefNumber?.trim() ||
      parsed.data.parentInvoiceNumber !== parentNumber ||
      parsed.data.parentInvoiceIssueDate !== parentIssueDate ||
      (parsed.data.parentKsefNumber?.trim() || null) !== parentKsefNumber ||
      !seller?.nip ||
      compactNip(seller.nip) !== compactNip(tenant.nip) ||
      compactNip(parsed.data.seller.nip) !== compactNip(seller.nip)) {
    return { error: 'Dane faktury pierwotnej zmieniły się lub nie należą do tej firmy. Wybierz ją ponownie.' };
  }
  // C2 S6: przeglądarka tylko powtarza dane firmy; do korekty idą dane z bazy.
  const tenantSeller = tenantSellerOf(tenant);
  if (!tenantSeller) return { error: CORRECTION_SELLER_MISSING };
  if (!matchesTenantSeller(parsed.data.seller as SellerData, tenantSeller)) return { error: CORRECTION_SELLER_CHANGED };

  // MVP corrections change amounts or lines, never the legal buyer identity —
  // ani typu nabywcy (firma z NIP / firma z UE z numerem VAT-UE, AUD-70).
  const originalBuyer = parent.buyer_data as BuyerParty | null;
  if (!originalBuyer) {
    return { error: 'Korekta wymaga zweryfikowanego nabywcy faktury pierwotnej.' };
  }
  let authoritativeBuyer: BuyerB2B | BuyerEU;
  try {
    authoritativeBuyer = buyerDataFromParty(originalBuyer, parentLabelOf(parent));
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Korekta wymaga zweryfikowanego nabywcy faktury pierwotnej.' };
  }
  if (!sameBuyerAsParent(parsed.data.buyer, authoritativeBuyer)) {
    return { error: 'Korekta musi wskazywać nabywcę zaakceptowanej faktury pierwotnej.' };
  }

  // K4 — łańcuch korekt: po anulowaniu nic, po korekcie kwotowej tylko kwotowa.
  const notAllowed = correctionNotAllowedMessage(parentNumber, baseline, parsed.data.correctionType);
  if (notAllowed) return { error: notAllowed };
  // Z-076: cofnąć można tylko korektę, która jest. O dokładnych kwotach rozstrzyga reguła ksiąg (`cofaPoprzednia`).
  if (parsed.data.correctionCause === 'cofniecie_korekty' && !baseline.latest) {
    return { error: `Faktura ${parentNumber} nie ma wcześniejszej korekty przyjętej w KSeF, więc nie ma czego cofnąć. W polu „Czego dotyczy korekta” wybierz inną przyczynę.` };
  }

  let linesBefore = parsed.data.linesBefore;
  if (parsed.data.correctionType === 'cancellation' ||
      parsed.data.correctionType === 'before_after') {
    // Stan przed = stan PO poprzednich przyjętych korektach (K4), z bazy,
    // nie z formularza. Sumy pierwotne i łańcuch sprawdza `correctionBaseline`.
    const current = baseline.lines;
    const supplied = parsed.data.linesBefore;
    if (supplied?.length && (
      supplied.length !== current.length ||
      supplied.some((line, index) => {
        const source = current[index]!;
        return line.name !== source.name || line.unit !== source.unit ||
          line.quantity !== source.quantity || line.unitPriceNet !== source.unitPriceNet ||
          (baseline.pricesGross === true && line.unitPriceGross !== source.unitPriceGross) ||
          line.vatRate !== source.vatRate;
      })
    )) {
      return {
        error: baseline.latest
          ? `Korekta musi odzwierciedlać stan pozycji po korekcie ${baseline.latest.internalNumber ?? ''}. Wybierz fakturę ponownie.`
          : 'Korekta musi odzwierciedlać pozycje zaakceptowanej faktury pierwotnej.',
      };
    }
    linesBefore = current;
    // Faktura liczona od brutto (faktura za abonament): korekta pozycji liczy stan po
    // od ceny netto z formularza, więc wierny jest tylko zwrot całości albo kwoty.
    if (parsed.data.correctionType === 'before_after' && !baseline.pricesGross &&
        current.some((line) => line.unitPriceGross !== undefined)) {
      return { error: grossLinesBeforeAfterError(parentLabelOf(parent)) };
    }
  }

  let amountChange = parsed.data.amountChange;
  if (parsed.data.correctionType === 'amount_change' && amountChange) {
    // Stawka z żądania się nie liczy: stawkę faktury w cenach brutto ustala serwer (D6).
    amountChange = { ...amountChange, grossRate: undefined };
    const original = baseline.lines;
    // Stan przed = pozycje z bazy, nie z formularza — generator liczy z nich
    // adnotację P_18 (oo / np. II).
    linesBefore = original;
    if (baseline.pricesGross) {
      // D6: korekta kwotowa faktury w cenach brutto: nowa suma brutto stawki, podatek od niej
      // ze wzoru, różnica wobec zapisu; nie podatek od samej różnicy brutto.
      const grossChange = grossAmountChange(original, amountChange, parentLabelOf(parent), baseline.latest?.correctionType ?? null);
      if ('error' in grossChange) return { error: grossChange.error };
      amountChange = { ...amountChange, vatRate: undefined, grossRate: grossChange.rate };
    } else {
      // Stawka bez VAT (np I / np II / oo / zw) nie wynika z kwot, więc wyznacza ją serwer
      // z pozycji faktury (stan bieżący). Inna wartość od klienta = odrzucenie.
      const parentRate = zeroVatRateFromParentLines(original);
      const { vatRate: suppliedRate, ...amounts } = amountChange;
      if (suppliedRate !== undefined && suppliedRate !== parentRate) {
        return { error: 'Stawka korekty kwotowej różni się od stawki faktury pierwotnej. Wybierz fakturę ponownie.' };
      }
      amountChange = parentRate ? { ...amounts, vatRate: parentRate } : amounts;
      let rate: ReturnType<typeof resolveAmountChangeVatRate>;
      try {
        rate = resolveAmountChangeVatRate(amountChange);
      } catch (e) {
        return { error: e instanceof Error ? e.message : 'Korekta kwotowa: niespójne kwoty.' };
      }
      // VAT 0 przy fakturze z różnymi stawkami, w tym bez VAT: z kwot wyszłoby
      // „0 KR”, a korekta może dotyczyć pozycji np I / np II / oo / zw, więc nie zgadujemy.
      if (!parentRate && rate === '0' && original.some((line) => ZERO_VAT_RATES.has(line.vatRate))) {
        return {
          error: 'Korekta kwotowa bez VAT faktury z różnymi stawkami (w tym np., np. II, oo lub zw) jest niejednoznaczna, więc skoryguj pozycje („przed / po”).',
        };
      }
      // F12-D2: różnica według stawek faktury korygowanej (art. 106j ust. 2 pkt 5).
      if (!original.some((line) => line.vatRate === rate)) {
        const stawka = /^\d+$/.test(rate) ? `${rate}%` : `„${rate}”`;
        return {
          error: `Kwoty korekty wskazują stawkę ${stawka}, a faktura nie ma pozycji w tej stawce. Korekta wykazuje różnicę według stawek faktury korygowanej (art. 106j ust. 2 pkt 5 ustawy o VAT): sprawdź kwoty netto i VAT albo skoryguj pozycje („przed / po”).`,
        };
      }
      // VAT od brutto tylko dla faktury liczonej od brutto: pozycje w tej stawce mają cenę
      // brutto. Po F12-D2 (stawka jest w fakturze), żeby najpierw padła właściwa odmowa.
      // Odmowa podaje kwoty, które przejdą: VAT od zmiany netto do grosza (art. 106e ust. 11)
      // i brutto = netto + VAT, bo klient wpisuje wszystkie trzy pola sam.
      const ratePct = /^\d+$/.test(rate) ? Number(rate) : 0;
      const vatFromNet = vatFromNetCents(amounts.netDelta, ratePct);
      if (vatFromNet !== roundToCents(amounts.vatDelta) &&
          original.some((line) => line.vatRate === rate && line.unitPriceGross === undefined)) {
        return {
          error: `Zmiana VAT (${formatPlMoney(amounts.vatDelta)} zł) nie jest VAT od zmiany netto, a faktura ${parentLabelOf(parent)} liczy VAT od netto. Przy zmianie netto ${formatPlMoney(amounts.netDelta)} zł i stawce ${ratePct}% zmiana VAT to ${formatPlMoney(vatFromNet)} zł, a zmiana brutto ${formatPlMoney(roundToCents(amounts.netDelta + vatFromNet))} zł: wpisz te kwoty w polach „Zmiana VAT” i „Zmiana brutto”.`,
        };
      }
    }
    // F12-D2: korekta nie schodzi poniżej zera (stan bieżący: faktura i przyjęte korekty).
    if (roundToCents(baseline.totals.net + amountChange.netDelta) < 0 || roundToCents(baseline.totals.gross + amountChange.grossDelta) < 0) {
      return {
        error: `Korekta obniżyłaby wartość faktury poniżej zera: dziś to ${formatPlMoney(baseline.totals.net)} zł netto i ${formatPlMoney(baseline.totals.gross)} zł brutto. Zwrot całej kwoty to anulowanie faktury.`,
      };
    }
  }

  // Krok 2.6, część 2b-3: kody pozycji „po” nadaje serwer z pary „przed” (z dokumentu
  // faktury), a pozycja dopisana ich nie ma; kody z żądania się nie liczą.
  // Cenę brutto pozycji nadaje tylko serwer stanowi przed; z żądania się nie liczy.
  // Kwoty stanu po liczy serwer (`correctionStateAmounts`); kwoty z żądania się nie liczą.
  // Faktura w cenach brutto (D6): stan po ma ceny brutto z formularza (nowa cena pozycji), bez ceny netto.
  let suppliedAfter = parsed.data.linesAfter;
  if (baseline.pricesGross && parsed.data.correctionType === 'before_after' && suppliedAfter) {
    const problem = grossLinesAfterError(suppliedAfter, parentLabelOf(parent));
    if (problem) return { error: problem };
    suppliedAfter = suppliedAfter.map((line) => ({ ...line, unitPriceNet: 0 }));
  }
  const linesAfter = suppliedAfter
    ? withCodesFromBefore(linesBefore ?? [], suppliedAfter)
      .map(({ unitPriceGross, recordedAmounts: _kwoty, ...line }) => ({
        ...line,
        ...(baseline.pricesGross && unitPriceGross !== undefined ? { unitPriceGross } : {}),
      }))
    : suppliedAfter;

  const normalized: CorrectionInvoiceSchemaIn = {
    ...parsed.data,
    linesBefore,
    linesAfter: linesAfter as CorrectionInvoiceSchemaIn['linesAfter'],
    amountChange,
    // Faktura korygowana w cenach brutto (D6): znacznik nadaje tylko serwer, za wyłącznikiem.
    pricesGross: baseline.pricesGross ? true : undefined,
    seller: tenantSeller as CorrectionInvoiceSchemaIn['seller'],
    buyer: authoritativeBuyer,
    parentInvoiceNumber: parentNumber,
    parentInvoiceIssueDate: parentIssueDate,
    parentKsefNumber: parentKsefNumber ?? undefined,
  };
  // np. II tylko dla firmy z innego kraju UE (bez XI) — także dla pozycji z bazy
  // i stawki wyznaczonej przez serwer, nie tylko danych z formularza.
  const npIiError = correctionNpIiBuyerError(normalized);
  if (npIiError) return { error: npIiError };
  return normalized;
}

/** Kontekst faktury pierwotnej do formularza korekty (`getCorrectionParentContextAction` strony, telefon). */
export async function getCorrectionParentContext(context: CorrectionContextSource, parentId: string): Promise<
  | {
      success: true;
      issueDate: string;
      internalNumber: string | null;
      ksefNumber: string | null;
      grossTotal: number | null;
      seller: CorrectionInvoiceSchemaIn['seller'];
      buyer: CorrectionInvoiceSchemaIn['buyer'];
      /** Numer VAT-UE nabywcy z UE (postać kanoniczna, np. `DE123456789`); brak dla firmy z NIP. */
      buyerVatUe?: string;
      /** Czy w korekcie wolno użyć stawki „np. II” (nabywca z UE poza PL i XI — `isNpIiBuyerVat`). */
      npIiAllowed: boolean;
      /** Stawka bez VAT korekty kwotowej: wspólna stawka np / np_ii / oo / zw pozycji faktury pierwotnej. */
      amountChangeVatRate?: ZeroVatAmountChangeRate;
      /** Ostatnia przyjęta korekta tej faktury (K4): „stan przed” to stan po niej. */
      previousCorrection?: { internalNumber: string | null; correctionType: string | null };
      /** Po korekcie kwotowej tylko kwotowa; po anulowaniu kontekst kończy się błędem. */
      allowedCorrectionTypes: 'all' | 'amount_change_only' | 'none';
      linesBefore: NonNullable<CorrectionInvoiceSchemaIn['linesBefore']>;
      linesAfter: NonNullable<CorrectionInvoiceSchemaIn['linesAfter']>;
      /** Faktura z pozycją od brutto: korekty „przed/po” nie ma (powód dla formularza). */
      beforeAfterRefusal?: string;
      /** Faktura w cenach brutto (D6, za wyłącznikiem): kwoty korekty liczy serwer od sum brutto stawek. */
      pricesGross?: true;
    }
  | { success: false; error: string }
> {
  try {
    const { supabase, tenant } = await context();

    const { parent: row, baseline } = await readAcceptedCorrectionParent(supabase, tenant.id, parentId);
    if (baseline.allowed === 'none') {
      return { success: false, error: correctionNotAllowedMessage(row.internal_number as string | null, baseline, 'before_after')! };
    }

    const sellerRow = row.seller_data as SellerParty | null;
    const buyerRow = row.buyer_data as BuyerParty | null;
    if (!sellerRow || !buyerRow)
      return { success: false, error: `Faktura ${parentLabelOf(row)} nie ma pełnych danych sprzedawcy lub nabywcy, więc korekty nie przygotujemy w aplikacji. ${CORRECTION_HELP_STEP}` };
    // C2 S6: formularz pokazuje dzisiejsze dane firmy, te same, które zapis wpisze do korekty.
    const tenantSeller = tenantSellerOf(tenant);
    if (!tenantSeller) return { success: false, error: CORRECTION_SELLER_MISSING };

    const buyer = buyerDataFromParty(buyerRow, parentLabelOf(row));
    // K4: stan PO poprzednich przyjętych korektach — to od niego liczy się różnicę.
    const linesRaw = baseline.lines;
    // Pozycje np. II dla nabywcy, który ich mieć nie może (np. XI) — każda
    // korekta i tak zostałaby odrzucona; mówimy o tym od razu.
    const npIiError = correctionNpIiBuyerError({ buyer, linesBefore: linesRaw });
    if (npIiError) return { success: false, error: npIiError };
    const buyerVatUe = buyer.type === 'eu' ? buyer.vatUeNumber : undefined;
    const amountChangeVatRate = zeroVatRateFromParentLines(linesRaw);

    return {
      success: true,
      issueDate: row.issue_date as string,
      internalNumber: row.internal_number,
      ksefNumber: row.ksef_number,
      grossTotal: baseline.totals.gross,
      previousCorrection: baseline.latest ? { internalNumber: baseline.latest.internalNumber, correctionType: baseline.latest.correctionType } : undefined,
      allowedCorrectionTypes: baseline.allowed,
      seller: tenantSeller as CorrectionInvoiceSchemaIn['seller'],
      buyer: buyer as CorrectionInvoiceSchemaIn['buyer'],
      ...(buyerVatUe ? { buyerVatUe } : {}),
      npIiAllowed: isNpIiBuyerVat(buyerVatUe),
      ...(amountChangeVatRate ? { amountChangeVatRate } : {}),
      linesBefore: linesRaw,
      linesAfter: structuredClone(linesRaw),
      // Faktura z pozycją od brutto: formularz nie proponuje korekty pozycji (serwer i tak odmówi).
      // Faktura w cenach brutto (D6): formularz ma ceny brutto pozycji, więc korekta pozycji jest.
      ...(baseline.pricesGross
        ? { pricesGross: true as const }
        : linesRaw.some((line) => line.unitPriceGross !== undefined)
          ? { beforeAfterRefusal: grossLinesBeforeAfterError(parentLabelOf(row)) }
          : {}),
    };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Kwoty korekty bez zapisu (telefon pokazuje kwoty policzone przez serwer, M8b):
 * te same kroki co zapis (faktura pierwotna z bazy, łańcuch korekt, adnotacje)
 * aż do faktury z różnicą, bez numeru z serii.
 */
export async function previewCorrection(
  context: CorrectionContextSource,
  raw: CorrectionInvoiceSchemaIn,
): Promise<{ success: true; invoice: Invoice } | { success: false; error: string }> {
  try {
    const { supabase, tenant } = await context();
    const normalized = await normalizePayload(supabase, tenant, raw);
    if ('error' in normalized && typeof normalized.error === 'string') {
      return { success: false, error: normalized.error };
    }
    const envelope = buildCorrectionEnvelope(normalized as CorrectionInvoiceSchemaIn);
    envelope.annotations = await loadParentAnnotations(supabase, tenant.id, envelope.parentInvoiceId);
    const zwError = correctionZwBasisError(envelope);
    if (zwError) return { success: false, error: zwError };
    return { success: true, invoice: ghostInvoice(envelope, linesToStoredItems(envelope)) };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Nieznany błąd' };
  }
}

/** Szkic korekty (`saveCorrectionDraftAction` strony, telefon). */
export async function saveCorrectionDraft(
  context: CorrectionContextSource,
  raw: CorrectionInvoiceSchemaIn,
): Promise<CorrectionActionResult> {
  try {
    const { supabase, tenant, userId } = await context();
    const normalized = await normalizePayload(supabase, tenant, raw);
    if ('error' in normalized && typeof normalized.error === 'string') {
      return { success: false, error: normalized.error };
    }
    const envelope = buildCorrectionEnvelope(normalized as CorrectionInvoiceSchemaIn);
    // P_16/P_18A z faktury pierwotnej (AUD-23) — zapis i wysyłka mają te same.
    envelope.annotations = await loadParentAnnotations(supabase, tenant.id, envelope.parentInvoiceId);
    const zwError = correctionZwBasisError(envelope);
    if (zwError) return { success: false, error: zwError };
    const lines = linesToStoredItems(envelope);

    // Krok 2.5: numer z licznika serii albo z pola, ten sam w kolumnie, fa3_data i danych korekty.
    const saved = await saveWithInvoiceNumber(supabase, numberRequestOf(normalized as CorrectionInvoiceSchemaIn), envelope.issueDate, async (assigned) => {
      const numbered = { ...envelope, internalNumber: assigned.number };
      return { result: await insertCorrection(supabase, tenant.id, numbered, lines, assigned.columns), built: numbered };
    });
    const result = saved.result;
    if (result.success && saved.built) {
      await logAudit({
        action: 'invoice.draft_created',
        tenantId: tenant.id,
        userId,
        entityType: 'invoice',
        entityId: result.invoiceId,
        metadata: { kind: 'correction', internalNumber: saved.built.internalNumber },
      });
      revalidatePath('/invoices');
    }
    return result;
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Nieznany błąd' };
  }
}

/**
 * Szkic korekty i kolejka KSeF (`saveAndSendCorrectionAction` strony, telefon).
 * `afterDraftSaved` (telefon: klucz idempotencji żądania) biegnie po zapisie
 * szkicu, przed kolejką; odmowa zostawia szkic i nie zleca wysyłki.
 */
export async function saveAndSendCorrection(
  context: CorrectionContextSource,
  raw: CorrectionInvoiceSchemaIn,
  afterDraftSaved?: AfterDraftSaved,
): Promise<CorrectionActionResult> {
  try {
    // Original XML and the cumulative state after earlier KOR are not yet
    // independently proven. A draft is allowed; legal PROD submit is not.
    if (requireConfiguredKsefEnvironment() === 'production') {
      return { success: false, error: CORRECTION_PROD_SEND_HOLD_MESSAGE };
    }
    const { supabase, tenant, userId, tokenSession } = await context();
    const normalized = await normalizePayload(supabase, tenant, raw);
    if ('error' in normalized && typeof normalized.error === 'string') {
      return { success: false, error: normalized.error };
    }
    const envelope = buildCorrectionEnvelope(normalized as CorrectionInvoiceSchemaIn);
    // P_16/P_18A z faktury pierwotnej (AUD-23) — zapis i wysyłka mają te same.
    envelope.annotations = await loadParentAnnotations(supabase, tenant.id, envelope.parentInvoiceId);
    const zwError = correctionZwBasisError(envelope);
    if (zwError) return { success: false, error: zwError };
    const lines = linesToStoredItems(envelope);

    // Ta sama reguła co zwykła faktura (A1, W5): w KSeF tylko z dzisiejszą datą
    // wystawienia — odmowa przed zapisem i przed zleceniem wysyłki.
    const notToday = issueDateNotTodayError(envelope.issueDate, 'special');
    if (notToday) return { success: false, error: notToday };

    // Krok 2.5: numer z licznika serii albo z pola; kolejka KSeF dostaje
    // korektę z numerem, który się zapisał.
    const numbered = await saveWithInvoiceNumber(supabase, numberRequestOf(normalized as CorrectionInvoiceSchemaIn), envelope.issueDate, async (assigned) => {
      const env = { ...envelope, internalNumber: assigned.number };
      return { result: await insertCorrection(supabase, tenant.id, env, lines, assigned.columns), built: env };
    });
    const saved = numbered.result;
    if (!saved.success) return saved;
    const correctionData = numbered.built ?? envelope;
    const ghost = ghostInvoice(correctionData, lines);

    const invoiceId = saved.invoiceId;

    if (afterDraftSaved) {
      const after = await afterDraftSaved(invoiceId);
      if (!after.ok) return { success: false, error: after.error, invoiceId };
    }

    const enq = await enqueueKsefSubmitAfterDraft({
      supabase,
      tenantId: tenant.id,
      userId,
      invoiceId,
      nip: tenant.nip,
      invoice: ghost,
      correctionData,
      auditKind: 'correction',
      internalNumberForAudit: correctionData.internalNumber,
      ...(tokenSession ? { tokenSession } : {}),
    });

    if (!enq.ok) {
      return { success: false, error: enq.error, invoiceId };
    }

    return {
      success: true,
      invoiceId,
      offline: false,
    };
  } catch (e) {
    return {
      success: false,
      error: e instanceof Error ? formatJobSendError(e) : 'Nieznany błąd wysyłki',
    };
  }
}
