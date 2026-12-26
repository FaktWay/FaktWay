// lib/validators/invoice-validators.ts
// Walidatory Zod dla wszystkich typów faktur

import { isSaleDateWithinLimit } from '@/lib/invoices/sale-date';
import { z } from 'zod';
import { numberingFormFields } from '@/lib/numeracja/pola';
import { validateNipChecksum, validatePeselChecksum } from '@/lib/xml/invoice-calculator';
import { resolveAmountChangeVatRate } from '@/lib/invoices/correction-amount-change';
import { isForeignEuVat, isNpIiBuyerVat, parseVatUe } from '@/lib/invoices/vat-ue';
import {
  gtuCodeSchema,
  NP_II_CORRECTION_BUYER_MESSAGE,
  NP_II_NOT_FOR_XI_MESSAGE,
  pkwiuCodeSchema,
  SALES_QUOTE_LINK_MESSAGE,
} from '@/lib/schemas/invoice-form';
import {
  ADVANCE_DESCRIPTION_MAX,
  DB_TEXT_LIMITS,
  FA3_TEXT_LIMITS,
  fa3PartyChecks,
  fa3TextProblems,
  isXmlSafe,
  liczbaZnakow,
  NO_CONTROL_CHARS_MESSAGE,
  notXsdBlank as notBlank,
} from '@/lib/xml/fa3-limits';

// ============================================================================
// Helpers walidacyjne
// ============================================================================

/*
 * Tekst, który trafia do XML FA(3), ma granice z `lib/xml/fa3-limits.ts` (C1):
 * te same co odmowa generatora, więc faktura z formularza nie padnie przy
 * wysyłce. `.max()` liczy jednostki UTF-16 i nie zwija spacji, więc jest
 * najwyżej surowszy od generatora.
 */

/** „Maksymalnie 256 znaków”. */
const maxMessage = (max: number) => `Maksymalnie ${liczbaZnakow(max)}`;

/**
 * Nazwa, adres i numer dokumentu nabywcy z granicami XSD, tymi samymi
 * komunikatami co odmowa generatora. Błąd idzie pod klucz `buyer`, bo
 * formularze ZAL i ROZ pokazują tylko `errors.buyer.message`.
 */
function buyerXsdProblems(buyer: {
  name: string;
  address: { addressLine1: string; addressLine2?: string };
  idType?: string;
  idNumber?: string;
}): string[] {
  // Numer dokumentu idzie do NrID tylko przy dowodzie i paszporcie (PESEL ma swój wzorzec).
  const nrId = buyer.idType === 'id_card' || buyer.idType === 'passport' ? buyer.idNumber : undefined;
  return fa3TextProblems([
    ...fa3PartyChecks('Nabywca', buyer),
    { label: 'Nabywca, numer dokumentu', value: nrId, limit: FA3_TEXT_LIMITS.nrId },
  ]);
}

/** NIP po polsku - 10 cyfr + checksum mod11 */
const nipSchema = z
  .string()
  .regex(/^\d{10}$/, 'NIP musi mieć 10 cyfr')
  .refine(validateNipChecksum, 'Niepoprawny NIP - błędna suma kontrolna');

/** PESEL - 11 cyfr + checksum */
const peselSchema = z
  .string()
  .regex(/^\d{11}$/, 'PESEL musi mieć 11 cyfr')
  .refine(validatePeselChecksum, 'Niepoprawny PESEL');

export { validatePeselChecksum } from '@/lib/xml/invoice-calculator';

/** Numer faktury - dozwolone znaki alfanumeryczne + / - . */
const invoiceNumberSchema = z
  .string()
  .min(1, 'Numer faktury jest wymagany')
  .max(50, 'Numer max 50 znaków')
  .regex(/^[A-Za-z0-9/.-]+$/, 'Dozwolone tylko: litery, cyfry, /, -, .');

/** Data ISO YYYY-MM-DD */
const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Format daty: YYYY-MM-DD')
  .refine((d) => !Number.isNaN(Date.parse(d)), 'Niepoprawna data');

// ============================================================================
// Pozycja faktury
// ============================================================================

/** D35: przyczyny korekty (kolumna `invoices.correction_cause`); dwie ostatnie z Z-076 (00293). */
export const CORRECTION_CAUSES = ['blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc', 'bledny_nip', 'cofniecie_korekty'] as const;
export type CorrectionCause = (typeof CORRECTION_CAUSES)[number];
/** Z-076: przy innych kwotach księgi dają brak, a korekty przyjętej w KSeF nie da się zmienić, więc odmowa jest przed zapisem. */
export const WRONG_NIP_NEEDS_CANCELLATION =
  'Przy błędnym NIP nabywcy korekta zeruje całą fakturę, więc jako typ korekty wybierz „Anulowanie faktury”. Na poprawny NIP wystawia się nową fakturę.';

export const invoiceLineSchema = z.object({
  name: z
    .string()
    .min(1, 'Nazwa wymagana')
    .max(FA3_TEXT_LIMITS.p7.max, maxMessage(FA3_TEXT_LIMITS.p7.max))
    .refine(notBlank, 'Nazwa wymagana')
    .refine(isXmlSafe, NO_CONTROL_CHARS_MESSAGE),
  // W6: granica kolumny `invoice_line_items.unit`, a nie dawne 20 (XSD, P_8A, przyjmuje 256).
  unit: z
    .string()
    .min(1, 'Jednostka wymagana')
    .max(DB_TEXT_LIMITS.lineUnit, maxMessage(DB_TEXT_LIMITS.lineUnit))
    .refine(notBlank, 'Jednostka wymagana')
    .refine(isXmlSafe, NO_CONTROL_CHARS_MESSAGE),
  quantity: z.number().positive('Ilość musi być dodatnia'),
  unitPriceNet: z.number().min(0, 'Cena nieujemna'),
  /** Bez `zw` — brak pól P_19 (podstawa zwolnienia) w generatorze. */
  vatRate: z.enum(['23', '8', '5', '0', 'oo', 'np']),
  // Krok 2.6, część 2b-3: PKWiU jak w pozycji zwykłej faktury (ten sam schemat),
  // a nie dowolny tekst do 50 znaków; generatory ROZ i KOR piszą je jako PKWiU.
  pkwiuCode: pkwiuCodeSchema,
  gtuCode: z.string().optional(),
});

export type InvoiceLineSchema = z.infer<typeof invoiceLineSchema>;

// ============================================================================
// Sprzedawca
// ============================================================================

export const sellerSchema = z.object({
  nip: nipSchema,
  name: z.string().min(1).max(FA3_TEXT_LIMITS.nazwa.max),
  address: z.object({
    addressLine1: z.string().min(1),
    addressLine2: z.string().min(1),
    countryCode: z.string().length(2).default('PL'),
  }),
  email: z.string().email('Niepoprawny email').optional(),
});

// ============================================================================
// Nabywca - B2B
// ============================================================================

export const buyerB2BSchema = z
  .object({
    type: z.literal('b2b'),
    idType: z.literal('nip'),
    nip: nipSchema,
    // Granicę nazwy i adresu sprawdza `buyerXsdProblems` niżej, pod kluczem `buyer`.
    name: z.string().min(1),
    address: z.object({
      addressLine1: z.string().min(1),
      addressLine2: z.string().min(1),
      countryCode: z.string().length(2),
    }),
    email: z.string().email().optional(),
  })
  .superRefine((buyer, ctx) => {
    for (const message of buyerXsdProblems(buyer)) ctx.addIssue({ code: 'custom', message, path: [] });
  });

// ============================================================================
// Nabywca - B2C
// ============================================================================

export const buyerB2CSchema = z
  .object({
    type: z.literal('b2c'),
    idType: z.enum(['pesel', 'id_card', 'passport', 'no_id']),
    pesel: peselSchema.optional(),
    idNumber: z.string().min(3).max(20).optional(),
    // Granicę nazwy i adresu sprawdza `buyerXsdProblems` niżej, pod kluczem `buyer`.
    name: z.string().min(1),
    address: z.object({
      addressLine1: z.string().min(1),
      addressLine2: z.string().min(1),
      countryCode: z.string().length(2),
    }),
    email: z.string().email().optional(),
  })
  .refine(
    (data) => {
      if (data.idType === 'pesel') return !!data.pesel;
      if (data.idType === 'id_card' || data.idType === 'passport') {
        return !!data.idNumber;
      }
      return true;
    },
    {
      message: 'Wymagany identyfikator dla wybranego typu',
      path: ['pesel'],
    }
  )
  .superRefine((buyer, ctx) => {
    for (const message of buyerXsdProblems(buyer)) ctx.addIssue({ code: 'custom', message, path: [] });
  });

export const buyerSchema = z.discriminatedUnion('type', [buyerB2BSchema, buyerB2CSchema]);

// ============================================================================
// Nabywca z UE (VAT-UE) — tylko korekta zwykłej faktury (AUD-70)
// ============================================================================

export const buyerEUSchema = z
  .object({
    type: z.literal('eu'),
    vatUeNumber: z
      .string()
      .refine((v) => isForeignEuVat(v), 'Numer VAT-UE firmy z innego kraju UE, np. DE123456789 (Grecja: EL)'),
    // Granicę nazwy i adresu sprawdza `buyerXsdProblems` niżej, pod kluczem `buyer`.
    name: z.string().min(1),
    address: z.object({
      addressLine1: z.string().min(1),
      addressLine2: z.string().optional(),
      countryCode: z
        .string()
        .length(2)
        .refine((c) => c !== 'PL', 'Kraj adresu firmy z UE nie może być Polską'),
    }),
    email: z.string().email().optional(),
  })
  .superRefine((buyer, ctx) => {
    for (const message of buyerXsdProblems(buyer)) ctx.addIssue({ code: 'custom', message, path: [] });
  });

/** Nabywca korekty: jak na fakturze pierwotnej — z NIP, osoba prywatna albo firma z UE. */
export const correctionBuyerSchema = z.discriminatedUnion('type', [
  buyerB2BSchema,
  buyerB2CSchema,
  buyerEUSchema,
]);

/**
 * Pozycja korekty — jak `invoiceLineSchema`, plus `np_ii` (korekta faktury dla
 * firmy z UE) i `zw` (plan zero C3: korekta faktury zwolnionej z VAT; podstawę
 * zwolnienia korekta bierze z faktury korygowanej). GTU tylko z listy (krok 2.6, część 2b-3): kody pozycji korekty
 * pochodzą z dokumentu faktury korygowanej i nadaje je serwer.
 */
export const correctionLineSchema = invoiceLineSchema.extend({
  vatRate: z.enum(['23', '8', '5', '0', 'oo', 'np', 'np_ii', 'zw']),
  gtuCode: gtuCodeSchema,
  // Faktura liczona od brutto (faktura za abonament): cenę brutto pozycji nadaje
  // serwer z jej zapisanych kwot (`fetchParentInvoiceLines`); z żądania się nie liczy.
  unitPriceGross: z.number().positive().optional(),
  // Kwoty stanu przed z zapisu faktury korygowanej (`fetchParentInvoiceLines`);
  // nadaje je serwer, z żądania się nie liczą.
  recordedAmounts: z.object({ netAmount: z.number(), vatAmount: z.number(), grossAmount: z.number() }).optional(),
});
export type CorrectionLineSchema = z.infer<typeof correctionLineSchema>;

/** Dane korekty, od których zależy „np. II” — pasuje też `CorrectionInvoiceData` (generator KOR). */
export interface CorrectionNpIiInput {
  buyer: { type: string; vatUeNumber?: string };
  /** Bez typu stawka `amountChange` liczy się zawsze; z typem — tylko w korekcie kwotowej. */
  correctionType?: string;
  linesBefore?: ReadonlyArray<{ vatRate: string }>;
  linesAfter?: ReadonlyArray<{ vatRate: string }>;
  amountChange?: { vatRate?: string };
}

/**
 * Reguła „np. II” w korekcie (AUD-70): stawka z art. 100 ust. 1 pkt 4 tylko dla
 * nabywcy — podatnika z INNEGO państwa UE (`isNpIiBuyerVat`: bez PL i bez XI).
 * Obejmuje pozycje przed i po korekcie oraz stawkę korekty kwotowej. Komunikat
 * albo `null` — wspólne dla schematu (formularz, akcja) i generatora KOR.
 */
export function correctionNpIiBuyerError(data: CorrectionNpIiInput): string | null {
  const hasNpIi =
    [...(data.linesBefore ?? []), ...(data.linesAfter ?? [])].some((l) => l.vatRate === 'np_ii') ||
    ((data.correctionType === undefined || data.correctionType === 'amount_change') &&
      data.amountChange?.vatRate === 'np_ii');
  if (!hasNpIi) return null;
  const vatUe = data.buyer.type === 'eu' ? data.buyer.vatUeNumber : undefined;
  if (isNpIiBuyerVat(vatUe)) return null;
  return parseVatUe(vatUe)?.kodUE === 'XI' ? NP_II_NOT_FOR_XI_MESSAGE : NP_II_CORRECTION_BUYER_MESSAGE;
}

// ============================================================================
// Faktura ZWYKŁA
// ============================================================================

export const regularInvoiceSchema = z
  .object({
    invoiceType: z.literal('regular'),
    internalNumber: invoiceNumberSchema,
    issueDate: dateSchema,
    paymentMethod: z.enum(['transfer', 'card', 'cash', 'compensation', 'other']),
    paymentDueDate: dateSchema,
    bankAccount: z.string().regex(/^\d{26}$/, 'Numer konta = 26 cyfr').optional(),
    notes: z.string().max(2000).refine(isXmlSafe, NO_CONTROL_CHARS_MESSAGE).optional(),

    seller: sellerSchema,
    buyer: buyerSchema,
    lines: z.array(invoiceLineSchema).min(1, 'Min. 1 pozycja').max(100, 'Max 100 pozycji'),
  })
  .refine((data) => new Date(data.paymentDueDate) >= new Date(data.issueDate), {
    message: 'Termin płatności nie może być przed datą wystawienia',
    path: ['paymentDueDate'],
  });

// ============================================================================
// Faktura KORYGUJĄCA
// ============================================================================

export const correctionInvoiceSchema = z
  .object({
    invoiceType: z.literal('correction'),
    internalNumber: invoiceNumberSchema,
    /** Seria numeracji, podpowiedź z licznika i klucz zapisu (krok 2.5). */
    ...numberingFormFields,
    issueDate: dateSchema,
    paymentMethod: z.enum(['transfer', 'card', 'cash', 'compensation', 'other']),
    paymentDueDate: dateSchema,
    bankAccount: z
      .union([z.literal(''), z.string().regex(/^[0-9]{26}$/)])
      .optional(),
    notes: z.string().max(2000).refine(isXmlSafe, NO_CONTROL_CHARS_MESSAGE).optional(),

    parentInvoiceId: z.string().uuid('Wybierz fakturę pierwotną'),
    parentInvoiceNumber: z
      .string()
      .min(1)
      .max(FA3_TEXT_LIMITS.nrFaKorygowanej.max, maxMessage(FA3_TEXT_LIMITS.nrFaKorygowanej.max))
      .refine(notBlank, 'Wybierz fakturę pierwotną')
      .refine(isXmlSafe, NO_CONTROL_CHARS_MESSAGE),
    parentInvoiceIssueDate: dateSchema,
    parentKsefNumber: z.string().optional(),

    correctionType: z.enum(['before_after', 'amount_change', 'cancellation']),
    correctionReason: z
      .string()
      .min(5, 'Wymagane uzasadnienie min. 5 znaków')
      .max(FA3_TEXT_LIMITS.przyczynaKorekty.max, maxMessage(FA3_TEXT_LIMITS.przyczynaKorekty.max))
      .refine(notBlank, 'Wymagane uzasadnienie min. 5 znaków')
      .refine(isXmlSafe, NO_CONTROL_CHARS_MESSAGE),

    /**
     * D35 (00222): przyczyna korekty ustala okres w VAT, PIT i ryczałcie.
     * Formularz wymaga wyboru; brak (starsi klienci, aplikacja mobilna) zapisuje null
     * a moduł księgowości pyta o przyczynę po wystawieniu (`lib/ksiegowosc/korekty.ts`).
     */
    correctionCause: z.enum(CORRECTION_CAUSES).nullish(),

    /** MF `TTypKorekty`: 1 skutek okres pierwotny / 2 skutek data korekty / 3 inna. */
    typKorekty: z.enum(['1', '2', '3']).default('2'),

    seller: sellerSchema,
    buyer: correctionBuyerSchema,

    linesBefore: z.array(correctionLineSchema).optional(),
    linesAfter: z.array(correctionLineSchema).optional(),

    /** Faktura korygowana w cenach brutto (D6): nadaje ją serwer, z żądania się nie liczy. */
    pricesGross: z.literal(true).optional(),

    amountChange: z
      .object({
        netDelta: z.number(),
        vatDelta: z.number(),
        grossDelta: z.number(),
        // Opis to nazwa jedynej pozycji korekty kwotowej (P_7).
        description: z
          .string()
          .min(1)
          .max(FA3_TEXT_LIMITS.p7.max, maxMessage(FA3_TEXT_LIMITS.p7.max))
          .refine(notBlank, 'Opisz zmianę kwoty')
          .refine(isXmlSafe, NO_CONTROL_CHARS_MESSAGE),
        /** Stawka bez VAT z faktury pierwotnej (np I / np II / oo) — nie wynika z kwot. */
        vatRate: z.enum(['np', 'np_ii', 'oo', 'zw']).optional(),
        /** Stawka faktury w cenach brutto (D6): nadaje ją serwer, z żądania się nie liczy. */
        grossRate: z.enum(['23', '8', '5', '0']).optional(),
      })
      .optional(),
  })
  .refine(
    (data) => {
      if (data.correctionType === 'before_after') {
        return !!(data.linesBefore?.length && data.linesAfter?.length);
      }
      if (data.correctionType === 'amount_change') {
        return !!data.amountChange;
      }
      return true;
    },
    {
      message: 'Wypełnij dane korekty zgodnie z wybranym typem',
    }
  )
  .refine((data) => {
    if (data.correctionType !== 'amount_change' || !data.amountChange) return true;
    // Faktura w cenach brutto (D6): VAT korekty to wzór od sumy brutto stawki, nie od samej zmiany, więc
    // stawki nie wyznaczają tu same kwoty. Znacznik z formularza tylko odracza tę kontrolę: serwer
    // (`normalizePayload`) sam sprawdza fakturę i kwoty, a bez faktury w cenach brutto liczy jak dotąd.
    if (data.pricesGross === true) return true;
    try {
      resolveAmountChangeVatRate(data.amountChange);
      return true;
    } catch {
      return false;
    }
  }, {
    message: 'Kwoty korekty muszą mieć jedną obsługiwaną stawkę VAT i brutto równe netto plus VAT',
    path: ['amountChange'],
  })
  // AUD-70: np. II tylko dla firmy z innego kraju UE (bez XI) — błąd przy polu
  // ze stawką np. II, żeby formularz pokazał go przy właściwej sekcji.
  .superRefine((data, ctx) => {
    const message = correctionNpIiBuyerError(data);
    if (!message) return;
    const fields: Array<'linesBefore' | 'linesAfter' | 'amountChange'> = [];
    if (data.linesBefore?.some((l) => l.vatRate === 'np_ii')) fields.push('linesBefore');
    if (data.linesAfter?.some((l) => l.vatRate === 'np_ii')) fields.push('linesAfter');
    if (data.correctionType === 'amount_change' && data.amountChange?.vatRate === 'np_ii') fields.push('amountChange');
    for (const field of fields) ctx.addIssue({ code: 'custom', message, path: [field] });
  })
  .refine((data) => data.correctionCause !== 'bledny_nip' || data.correctionType === 'cancellation', {
    message: WRONG_NIP_NEEDS_CANCELLATION,
    path: ['correctionCause'],
  })
  .refine((data) => new Date(data.paymentDueDate) >= new Date(data.issueDate), {
    message: 'Termin płatności nie może być przed datą wystawienia',
    path: ['paymentDueDate'],
  });

// ============================================================================
// Faktura ZALICZKOWA
// ============================================================================

export const advanceInvoiceSchema = z
  .object({
    invoiceType: z.literal('advance'),
    internalNumber: invoiceNumberSchema,
    /** Seria numeracji, podpowiedź z licznika i klucz zapisu (krok 2.5). */
    ...numberingFormFields,
    issueDate: dateSchema,
    paymentMethod: z.enum(['transfer', 'card', 'cash', 'compensation', 'other']),
    paymentDueDate: dateSchema,
    bankAccount: z
      .union([z.literal(''), z.string().regex(/^\d{26}$/, 'Numer konta = 26 cyfr')])
      .optional(),
    /** The user must answer explicitly; no default to "MPP does not apply". */
    splitPayment: z.boolean({ message: 'Wybierz, czy do zaliczki stosuje się MPP' }),
    notes: z.string().max(2000).refine(isXmlSafe, NO_CONTROL_CHARS_MESSAGE).optional(),

    seller: sellerSchema,
    buyer: buyerSchema,

    advanceAmount: z.number().positive('Zaliczka > 0'),
    totalContractAmount: z.number().positive('Wartość umowy > 0'),
    expectedDeliveryDate: dateSchema.optional(),
    /** P_6: data otrzymania zaliczki, gdy inna niż data wystawienia (F12-D1). */
    advanceReceivedDate: dateSchema.optional(),
    vatRate: z.enum(['23', '8', '5', '0']),
    // Opis idzie do P_7Z i, po „Zaliczka: ”, do P_7 (512), stąd 502, a nie dawne 1000.
    description: z
      .string()
      .min(5)
      .max(ADVANCE_DESCRIPTION_MAX, maxMessage(ADVANCE_DESCRIPTION_MAX))
      .refine(notBlank, 'Opisz, za co jest zaliczka')
      .refine(isXmlSafe, NO_CONTROL_CHARS_MESSAGE),
    /**
     * Proforma albo oferta (krok 2.4, 00198), z której otwarto formularz
     * (`?proforma=<id>`): ukryte pola, oba razem albo żadne. Brak = zwykła zaliczka.
     */
    salesQuoteId: z.string().uuid(SALES_QUOTE_LINK_MESSAGE).optional(),
    salesQuoteSeq: z.string().regex(/^[1-9]\d{0,3}$/, SALES_QUOTE_LINK_MESSAGE).optional(),
  })
  .refine((data) => !data.salesQuoteId === !data.salesQuoteSeq, {
    message: SALES_QUOTE_LINK_MESSAGE,
    path: ['salesQuoteId'],
  })
  .refine((data) => data.advanceAmount <= data.totalContractAmount, {
    message: 'Zaliczka nie może być większa niż wartość umowy',
    path: ['advanceAmount'],
  })
  // Art. 106i ust. 7: fakturę wystawia się najwcześniej 60. dnia przed otrzymaniem zapłaty.
  .refine((data) => !data.advanceReceivedDate || isSaleDateWithinLimit(data.issueDate, data.advanceReceivedDate), {
    message: 'Data otrzymania zaliczki może być najwyżej 60 dni po dacie wystawienia (art. 106i ust. 7 ustawy o VAT).',
    path: ['advanceReceivedDate'],
  })
  .refine((data) => !data.splitPayment ||
    (data.paymentMethod === 'transfer' && !!data.bankAccount?.trim()), {
    message: 'MPP wymaga przelewu i numeru rachunku',
    path: ['splitPayment'],
  })
  .refine((data) => new Date(data.paymentDueDate) >= new Date(data.issueDate), {
    message: 'Termin płatności nie może być przed datą wystawienia',
    path: ['paymentDueDate'],
  });

// ============================================================================
// Faktura FINALNA
// ============================================================================

export const finalInvoiceSchema = z
  .object({
    invoiceType: z.literal('final'),
    internalNumber: invoiceNumberSchema,
    /** Seria numeracji, podpowiedź z licznika i klucz zapisu (krok 2.5). */
    ...numberingFormFields,
    issueDate: dateSchema,
    paymentMethod: z.enum(['transfer', 'card', 'cash', 'compensation', 'other']),
    paymentDueDate: dateSchema,
    bankAccount: z
      .union([z.literal(''), z.string().regex(/^\d{26}$/, 'Numer konta = 26 cyfr')])
      .optional(),
    /** The user must answer explicitly; no default to "MPP does not apply". */
    splitPayment: z.boolean({ message: 'Wybierz, czy do faktury stosuje się MPP' }),
    notes: z.string().max(2000).refine(isXmlSafe, NO_CONTROL_CHARS_MESSAGE).optional(),

    seller: sellerSchema,
    buyer: buyerSchema,

    advanceInvoiceIds: z.array(z.string().uuid()).min(1, 'Wybierz min. 1 zaliczkę'),
    totalAdvances: z.number().nonnegative(),
    lines: z.array(invoiceLineSchema).min(1).max(100),
  })
  .refine((data) => !data.splitPayment ||
    (data.paymentMethod === 'transfer' && !!data.bankAccount?.trim()), {
    message: 'MPP wymaga przelewu i numeru rachunku',
    path: ['splitPayment'],
  })
  .refine((data) => new Date(data.paymentDueDate) >= new Date(data.issueDate), {
    message: 'Termin płatności nie może być przed datą wystawienia',
    path: ['paymentDueDate'],
  });

// ============================================================================
// DISCRIMINATED UNION - cały formularz
// ============================================================================

export const invoiceFormSchema = z.discriminatedUnion('invoiceType', [
  regularInvoiceSchema,
  correctionInvoiceSchema,
  advanceInvoiceSchema,
  finalInvoiceSchema,
]);

export type InvoiceFormSchemaType = z.infer<typeof invoiceFormSchema>;

export type CorrectionInvoiceSchemaIn = z.infer<typeof correctionInvoiceSchema>;
export type AdvanceInvoiceSchemaIn = z.infer<typeof advanceInvoiceSchema>;
export type FinalInvoiceSchemaIn = z.infer<typeof finalInvoiceSchema>;
