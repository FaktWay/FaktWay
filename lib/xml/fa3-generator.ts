import { create } from 'xmlbuilder2';
import type { XMLBuilder } from 'xmlbuilder2/lib/interfaces';

import type { Invoice, InvoiceLineItem, VatRate, BuyerParty } from '@/types/invoice';
import {
  calculateInvoiceTotals,
  formatExchangeRate,
  normalizeIban,
  summarizeVatPerRate,
  validateInvoice,
  vatInPln,
  ZW_WITHOUT_BASIS_MESSAGE,
} from './invoice-calculator';
import { RECEIPT_ONLY_REGULAR_MESSAGE, RECEIPT_XML_KEYS } from '@/lib/invoices/receipt-invoice';
import { parseVatUe, SELLER_VAT_UE_PREFIX, sellerNeedsVatUePrefix } from '@/lib/invoices/vat-ue';
import {
  assertFa3TextLimits,
  FA3_TEXT_LIMITS,
  fa3LineChecks,
  fa3PartyChecks,
  type Fa3TextCheck,
} from '@/lib/xml/fa3-limits';

// ═══════════════════════════════════════════════════════════════
// STAŁE SCHEMATU FA(3)
// ═══════════════════════════════════════════════════════════════

/**
 * Namespace FA(3) – publikacja 2025-06-25, obowiązuje od 2026-02-01.
 * Źródło: https://crd.gov.pl/wzor/2025/06/25/13775/
 */
const FA3_NAMESPACE = 'http://crd.gov.pl/wzor/2025/06/25/13775/';
const ETD_NAMESPACE =
  'http://crd.gov.pl/xml/schematy/dziedzinowe/mf/2022/01/05/eD/DefinicjeTypy/';

const FORM_SYSTEM_CODE = 'FA (3)';
const FORM_VERSION = '1-0E';
const FORM_VALUE = 'FA';

// Domyślny System Info wstawiany do <Naglowek>.
const DEFAULT_SYSTEM_INFO = 'KSeF SaaS v1.0';

// ═══════════════════════════════════════════════════════════════
// Formatery
// ═══════════════════════════════════════════════════════════════

function formatDecimal(value: number, decimals = 2): string {
  return value.toFixed(decimals);
}

function formatDate(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    throw new Error(`Invalid date format: "${isoDate}". Expected YYYY-MM-DD.`);
  }
  return isoDate;
}

function formatTimestamp(date: Date = new Date()): string {
  // TDataCzas wymaga sekundowej precyzji bez milisekund, z literałem Z.
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ═══════════════════════════════════════════════════════════════
// Mapy enum-ów: VatRate → element P_13_x (sumy)
// ═══════════════════════════════════════════════════════════════

/**
 * Mapa VatRate domenowej → triplet (elementy XSD dla netSum/vatSum, etykieta P_12).
 *
 * MVP krajowe B2B: zawsze interpretujemy:
 *  - '0'     → 0% krajowa (P_13_6_1, P_12='0 KR')
 *  - 'np'    → 'np I' (dostawy poza krajem, P_13_8)
 *  - 'np_ii' → 'np II' (usługi z art. 100 ust. 1 pkt 4, P_13_9; AUD-70)
 *
 * Obsługa WDT ('0 WDT' → P_13_6_2), eksportu ('0 EX' → P_13_6_3) itd.
 * będzie wymagała rozszerzenia VatRate o rozróżnianie wariantów.
 */
interface VatRateMapping {
  /** Element XSD dla sumy netto tej stawki (np. 'P_13_1', 'P_13_6_1'). */
  netElement: string;
  /** Element XSD dla sumy VAT, jeśli stawka ma VAT > 0 (np. 'P_14_1'). */
  vatElement?: string;
  /** Wartość enum TStawkaPodatku wstawiana w <P_12>. */
  p12Value: string;
}

const VAT_RATE_MAP: Record<VatRate, VatRateMapping> = {
  '23': { netElement: 'P_13_1', vatElement: 'P_14_1', p12Value: '23' },
  '8': { netElement: 'P_13_2', vatElement: 'P_14_2', p12Value: '8' },
  '5': { netElement: 'P_13_3', vatElement: 'P_14_3', p12Value: '5' },
  '0': { netElement: 'P_13_6_1', p12Value: '0 KR' },
  zw: { netElement: 'P_13_7', p12Value: 'zw' },
  oo: { netElement: 'P_13_10', p12Value: 'oo' },
  np: { netElement: 'P_13_8', p12Value: 'np I' },
  // AUD-70: usługi z art. 100 ust. 1 pkt 4 (nabywca z UE rozlicza VAT).
  np_ii: { netElement: 'P_13_9', p12Value: 'np II' },
  // Krok 2.3: dostawa wewnątrzwspólnotowa (0 WDT) i eksport towarów (0 EX), bez VAT.
  wdt: { netElement: 'P_13_6_2', p12Value: '0 WDT' },
  ex: { netElement: 'P_13_6_3', p12Value: '0 EX' },
};

/**
 * Kolejność elementów P_13_* w sekwencji XSD (patrz schemat.xsd linie 2500-2630).
 * Używana do emitowania sum w poprawnym porządku.
 */
const P_13_ORDER: readonly string[] = [
  'P_13_1',
  'P_13_2',
  'P_13_3',
  'P_13_4', // ryczałt taksówkowy – nieużywane w MVP
  'P_13_5', // procedura szczególna OSS – nieużywane w MVP
  'P_13_6_1',
  'P_13_6_2',
  'P_13_6_3',
  'P_13_7',
  'P_13_8',
  'P_13_9',
  'P_13_10',
  'P_13_11',
];

// Mapa FormaPlatnosci → enum TFormaPlatnosci (xsd linie 1324-1365).
// UWAGA: XSD wartości to 1..7, nie 1..10. 'other' nie ma reprezentacji
// w enum-ie – emitujemy alternatywnie <PlatnoscInna>1</PlatnoscInna>.
const PAYMENT_METHOD_MAP: Record<'transfer' | 'cash' | 'card' | 'mobile', string> = {
  cash: '1', // gotówka
  card: '2', // karta
  transfer: '6', // przelew
  mobile: '7', // mobilna (BLIK)
};

// ═══════════════════════════════════════════════════════════════
// Interfejsy i błędy eksportowane
// ═══════════════════════════════════════════════════════════════

export interface GenerateXmlOptions {
  /** Data wytworzenia faktury – default: now() */
  generatedAt?: Date;
  /** Czy uruchomić validateInvoice() przed generowaniem – default: true */
  validate?: boolean;
  /** Czy sformatować XML z wcięciami – default: false */
  prettyPrint?: boolean;
  /** Nadpisywane <SystemInfo> – default: 'KSeF SaaS v1.0' */
  systemInfo?: string;
}

export class InvoiceValidationError extends Error {
  /**
   * `true`: komunikat sam podaje przyczynę i wyjście („usuń szkic”, „wystaw w
   * cenach netto”, „napisz do nas”), a w danych faktury nie ma pola do poprawy.
   * Tekst dla klienta nie dokleja wtedy „Popraw wskazane dane.”
   * (`komunikat-klienta.ts`).
   */
  public readonly ownExit: boolean;

  constructor(
    public readonly errors: string[],
    options?: { ownExit?: boolean },
  ) {
    super(
      `Faktura zawiera ${errors.length} ${
        errors.length === 1 ? 'błąd' : 'błędów'
      } walidacji:\n${errors.join('\n')}`,
    );
    this.name = 'InvoiceValidationError';
    this.ownExit = options?.ownExit === true;
  }
}

// ═══════════════════════════════════════════════════════════════
// Helpery buildera
// ═══════════════════════════════════════════════════════════════

/**
 * xmlbuilder2 wymaga niepustego stringa – rzucamy wcześniej
 * komunikatem diagnostycznym niż generować pustą treść elementu.
 */
function requireText(value: string | undefined | null, field: string): string {
  if (value === undefined || value === null || value === '') {
    throw new Error(`FA(3): wymagane pole "${field}" jest puste.`);
  }
  return value;
}

/**
 * Rozbija numer VAT UE w formacie "DE123456789" na parę (KodUE, NrVatUE).
 * XSD TPodmiot2/choice wymaga rozdzielenia prefiksu od numeru.
 *
 * Bezpiecznik (AUD-70): prefiks spoza `TKodyKrajowUE` (np. „GR” zamiast „EL”)
 * albo numer niezgodny z `TNrVatUE` przerywa generowanie — wcześniej taki XML
 * powstawał i odpadał dopiero w KSeF. Komunikat dla człowieka daje
 * `validateInvoice`; tu tylko ostatnia linia obrony przy `validate: false`.
 */
function splitVatUe(vatUeNumber: string): { kodUE: string; numer: string } {
  const parsed = parseVatUe(vatUeNumber);
  if (!parsed) {
    throw new Error(
      `FA(3): numer VAT-UE nabywcy "${vatUeNumber}" jest nieprawidłowy — oczekiwano prefiksu kraju UE ` +
        '(Grecja: „EL”, nie „GR”) i 1–12 znaków [0-9A-Z+*], np. „DE123456789”.',
    );
  }
  return { kodUE: parsed.kodUE, numer: parsed.numer };
}

/**
 * Tekst, który generator wstawi do XML, z granicami XSD (C1). Wartości są
 * dokładnie takie, jakie wstawiają funkcje `build*` niżej, żeby nie odrzucić
 * niczego, co XSD przyjmuje.
 */
function regularTextChecks(invoice: Invoice): Fa3TextCheck[] {
  const { buyer } = invoice;
  // NrID jak w `buildBuyerChoice`: tylko bez NIP i bez numeru VAT-UE.
  const nrId = buyer.nip || buyer.vatUeNumber ? undefined : buyer.pesel?.trim() || buyer.nrInny?.trim();
  // P_19A/B/C jak w `buildAdnotacje`: tylko przy pozycji ze stawką „zw”.
  const zwBasis = invoice.lines.some((l) => l.vatRate === 'zw')
    ? invoice.annotations?.vatExemptionBasis?.trim()
    : undefined;
  return [
    ...fa3PartyChecks('Sprzedawca', invoice.seller),
    ...fa3PartyChecks('Nabywca', buyer),
    { label: 'Nabywca, numer dokumentu', value: nrId, limit: FA3_TEXT_LIMITS.nrId },
    { label: 'Numer faktury', value: invoice.internalNumber, limit: FA3_TEXT_LIMITS.p2 },
    { label: 'Podstawa zwolnienia z VAT', value: zwBasis, limit: FA3_TEXT_LIMITS.p19, fromSettings: true },
    ...fa3LineChecks(invoice.lines),
    {
      label: 'Nazwa banku',
      value: invoice.payment.bankAccount ? invoice.payment.bankName : undefined,
      limit: FA3_TEXT_LIMITS.nazwaBanku,
    },
    { label: 'Uwagi', value: invoice.notes, limit: FA3_TEXT_LIMITS.stopkaFaktury },
    { label: 'Numer zamówienia', value: invoice.order?.number, limit: FA3_TEXT_LIMITS.nrZamowienia },
  ];
}

// ═══════════════════════════════════════════════════════════════
// Główna funkcja
// ═══════════════════════════════════════════════════════════════

export function generateFA3Xml(
  invoice: Invoice,
  options: GenerateXmlOptions = {},
): string {
  const {
    generatedAt = new Date(),
    validate = true,
    prettyPrint = false,
    systemInfo = DEFAULT_SYSTEM_INFO,
  } = options;

  if (validate) {
    const errors = validateInvoice(invoice);
    if (errors.length > 0) {
      throw new InvoiceValidationError(errors);
    }
  }

  // C1: tekst, którego XSD nie przyjmie (za długi, z samych spacji, ze znakiem
  // sterującym), odrzucamy przed budową pliku, z nazwą pola. Dotąd padał
  // dopiero w walidatorze XSD, surowym komunikatem xmllint.
  assertFa3TextLimits(regularTextChecks(invoice));

  const root = create({ version: '1.0', encoding: 'UTF-8' }).ele('Faktura', {
    xmlns: FA3_NAMESPACE,
    'xmlns:etd': ETD_NAMESPACE,
  });

  buildNaglowek(root, generatedAt, systemInfo);
  buildPodmiot1(root, invoice);
  buildPodmiot2(root, invoice);
  buildFa(root, invoice);
  buildStopka(root, invoice);

  return root.end({ prettyPrint, headless: false });
}

// ═══════════════════════════════════════════════════════════════
// <Naglowek>
// ═══════════════════════════════════════════════════════════════

function buildNaglowek(
  root: XMLBuilder,
  generatedAt: Date,
  systemInfo: string,
): void {
  const naglowek = root.ele('Naglowek');
  naglowek
    .ele('KodFormularza', {
      kodSystemowy: FORM_SYSTEM_CODE,
      wersjaSchemy: FORM_VERSION,
    })
    .txt(FORM_VALUE);
  naglowek.ele('WariantFormularza').txt('3');
  naglowek.ele('DataWytworzeniaFa').txt(formatTimestamp(generatedAt));
  if (systemInfo) {
    naglowek.ele('SystemInfo').txt(systemInfo);
  }
}

// ═══════════════════════════════════════════════════════════════
// <Podmiot1> – sprzedawca
// ═══════════════════════════════════════════════════════════════

function buildPodmiot1(
  root: XMLBuilder,
  invoice: Invoice,
): void {
  const podmiot1 = root.ele('Podmiot1');
  // W8 (plan zero C2): usługa z art. 28b dla podatnika z innego państwa UE („np II”)
  // wymaga NIP-u sprzedawcy z prefiksem PL (art. 97 ust. 10 pkt 3, RP-FA-VATUE-01);
  // w XSD pierwszy element `Podmiot1`.
  if (sellerNeedsVatUePrefix(invoice.lines.map((line) => line.vatRate))) {
    podmiot1.ele('PrefiksPodatnika').txt(SELLER_VAT_UE_PREFIX);
  }

  const daneId = podmiot1.ele('DaneIdentyfikacyjne');
  daneId.ele('NIP').txt(requireText(invoice.seller.nip, 'seller.nip'));
  daneId.ele('Nazwa').txt(requireText(invoice.seller.name, 'seller.name'));

  const adres = podmiot1.ele('Adres');
  adres.ele('KodKraju').txt(requireText(invoice.seller.address.countryCode, 'seller.address.countryCode'));
  adres.ele('AdresL1').txt(requireText(invoice.seller.address.addressLine1, 'seller.address.addressLine1'));
  if (invoice.seller.address.addressLine2) {
    adres.ele('AdresL2').txt(invoice.seller.address.addressLine2);
  }
  if (invoice.seller.address.gln) {
    adres.ele('GLN').txt(invoice.seller.address.gln);
  }

  if (invoice.seller.email || invoice.seller.phone) {
    const kontakt = podmiot1.ele('DaneKontaktowe');
    if (invoice.seller.email) kontakt.ele('Email').txt(invoice.seller.email);
    if (invoice.seller.phone) kontakt.ele('Telefon').txt(invoice.seller.phone);
  }
}

// ═══════════════════════════════════════════════════════════════
// <Podmiot2> – nabywca
// ═══════════════════════════════════════════════════════════════

function buildPodmiot2(
  root: XMLBuilder,
  invoice: Invoice,
): void {
  const podmiot2 = root.ele('Podmiot2');

  const daneId = podmiot2.ele('DaneIdentyfikacyjne');
  buildBuyerChoice(daneId, invoice.buyer);
  // Nazwa jest obowiązkowa dla B2B; dla faktur "uproszczonych" (art. 106e ust. 5 pkt 3)
  // można ją pominąć, ale MVP wymaga jej zawsze – validateInvoice to egzekwuje.
  daneId.ele('Nazwa').txt(requireText(invoice.buyer.name, 'buyer.name'));

  const adres = podmiot2.ele('Adres');
  adres.ele('KodKraju').txt(requireText(invoice.buyer.address.countryCode, 'buyer.address.countryCode'));
  adres.ele('AdresL1').txt(requireText(invoice.buyer.address.addressLine1, 'buyer.address.addressLine1'));
  if (invoice.buyer.address.addressLine2) {
    adres.ele('AdresL2').txt(invoice.buyer.address.addressLine2);
  }
  if (invoice.buyer.address.gln) {
    adres.ele('GLN').txt(invoice.buyer.address.gln);
  }

  if (invoice.buyer.email) {
    podmiot2.ele('DaneKontaktowe').ele('Email').txt(invoice.buyer.email);
  }

  // JST i GV są OBLIGATORYJNE w XSD Podmiot2 (brak minOccurs=0) – domyślnie 2.
  podmiot2.ele('JST').txt(String(invoice.buyer.jst ?? 2));
  podmiot2.ele('GV').txt(String(invoice.buyer.gv ?? 2));
}

function buildBuyerChoice(daneId: XMLBuilder, buyer: BuyerParty): void {
  if (buyer.nip) {
    daneId.ele('NIP').txt(buyer.nip);
  } else if (buyer.vatUeNumber) {
    const { kodUE, numer } = splitVatUe(buyer.vatUeNumber);
    daneId.ele('KodUE').txt(kodUE);
    daneId.ele('NrVatUE').txt(numer);
  } else if (buyer.pesel?.trim()) {
    // FA(3) Podmiot2 NIE ma elementu NrPESEL (bug naprawiony w audycie
    // przedlaunchowym). Schemat dopuszcza tylko: NIP / KodUE+NrVatUE /
    // KodKraju+NrID / BrakID. PESEL jest poprawnym identyfikatorem podatkowym,
    // który wstawiamy do <NrID> z <KodKraju>PL.
    daneId.ele('KodKraju').txt(buyer.address?.countryCode || 'PL');
    daneId.ele('NrID').txt(buyer.pesel.trim());
  } else if (buyer.nrInny?.trim()) {
    // „Inny" identyfikator (nr dokumentu / zagraniczny ID) → KodKraju + NrID.
    daneId.ele('KodKraju').txt(buyer.address?.countryCode || 'PL');
    daneId.ele('NrID').txt(buyer.nrInny.trim());
  } else if (buyer.noIdMarker) {
    daneId.ele('BrakID').txt('1');
  } else {
    // validateInvoice powinno to złapać wcześniej, ale to safety-net.
    throw new Error(
      'FA(3): nabywca musi mieć dokładnie jeden identyfikator (nip / vatUeNumber / PESEL / NrInny / noIdMarker).',
    );
  }
}

// ═══════════════════════════════════════════════════════════════
// <Fa> – właściwa treść faktury
// ═══════════════════════════════════════════════════════════════

function buildFa(
  root: XMLBuilder,
  invoice: Invoice,
): void {
  const fa = root.ele('Fa');

  // Waluta obca (krok 2.1, decyzja D56): P_13_x i P_14_x w walucie, podatek
  // stawek także w złotych (P_14_xW) i kurs w każdej pozycji (FaWiersz/KursWaluty).
  const rate = foreignCurrencyRate(invoice);

  fa.ele('KodWaluty').txt(invoice.payment.currency);
  fa.ele('P_1').txt(formatDate(invoice.issueDate));
  // P_1M (miejsce wystawienia) – pomijamy w MVP.
  fa.ele('P_2').txt(requireText(invoice.internalNumber, 'internalNumber'));

  // P_6 jest w XSD <choice> z OkresFa – wrzucamy P_6 tylko jeśli podane.
  if (invoice.saleDate) {
    fa.ele('P_6').txt(formatDate(invoice.saleDate));
  }

  // Sumy per stawka w kolejności XSD-sequence.
  buildVatSummaries(fa, invoice.lines, rate);

  // Suma brutto faktury (P_15 jest obowiązkowe).
  const totals = calculateInvoiceTotals(invoice.lines);
  fa.ele('P_15').txt(formatDecimal(totals.grossTotal));

  // Adnotacje są obowiązkowe w XSD <Fa> (brak minOccurs=0).
  buildAdnotacje(fa, invoice);

  fa.ele('RodzajFaktury').txt(invoice.type);

  buildFakturaDoParagonu(fa, invoice);

  for (const line of invoice.lines) {
    buildFaWiersz(fa, line, invoice.pricesGross === true, rate);
  }

  buildPlatnosc(fa, invoice);

  buildWarunkiTransakcji(fa, invoice);
}

/**
 * Kurs faktury w walucie obcej; `undefined` przy złotych. Bez kursu nie ma pliku:
 * `validateInvoice` odmawia wcześniej z przyczyną i wyjściem, tu ostatnia linia
 * obrony przy `validate: false` (zamiast pliku bez P_14_xW).
 */
function foreignCurrencyRate(invoice: Invoice): number | undefined {
  if (invoice.payment.currency === 'PLN') return undefined;
  const rate = invoice.exchangeRate?.rate;
  if (rate === undefined || !Number.isFinite(rate) || rate <= 0) {
    throw new Error(`FA(3): faktura w ${invoice.payment.currency} bez kursu waluty (FaWiersz/KursWaluty, P_14_xW).`);
  }
  return rate;
}

/**
 * Sumy stawek: P_13_x i P_14_x w walucie faktury; przy walucie obcej zaraz po
 * P_14_x jego kwota w złotych P_14_xW (XSD: P_14_1W, P_14_2W, P_14_3W), podatek
 * w walucie razy kurs do grosza (art. 106e ust. 11, `vatInPln`). P_15 dalej
 * sumuje tylko P_13_x i P_14_x.
 */
function buildVatSummaries(fa: XMLBuilder, lines: InvoiceLineItem[], rate?: number): void {
  const summaries = summarizeVatPerRate(lines);

  // Zbieramy wszystkie emisje, a potem iterujemy w kolejności XSD.
  const emissions = new Map<string, { netElement: string; vatElement?: string; netSum: number; vatSum: number }>();

  for (const s of summaries) {
    const mapping = VAT_RATE_MAP[s.rate];
    if (!mapping) {
      throw new Error(`FA(3): brak mapowania XSD dla stawki VAT "${s.rate}".`);
    }
    emissions.set(mapping.netElement, {
      netElement: mapping.netElement,
      vatElement: mapping.vatElement,
      netSum: s.netSum,
      vatSum: s.vatSum,
    });
  }

  for (const elementName of P_13_ORDER) {
    const em = emissions.get(elementName);
    if (!em) continue;
    fa.ele(em.netElement).txt(formatDecimal(em.netSum));
    if (em.vatElement) {
      fa.ele(em.vatElement).txt(formatDecimal(em.vatSum));
      if (rate !== undefined) {
        fa.ele(`${em.vatElement}W`).txt(formatDecimal(vatInPln(em.vatSum, rate)));
      }
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// <Adnotacje>
// ═══════════════════════════════════════════════════════════════

function buildAdnotacje(
  fa: XMLBuilder,
  invoice: Invoice,
): void {
  const adn = fa.ele('Adnotacje');
  const a = invoice.annotations ?? {};

  // P_16 - metoda kasowa
  adn.ele('P_16').txt(String(a.cashMethod ?? 2));
  // P_17 - samofakturowanie
  adn.ele('P_17').txt(String(a.selfInvoicing ?? 2));

  // P_18 - odwrotne obciążenie. Jeśli którakolwiek pozycja ma vatRate='oo'
  // albo 'np_ii' (usługa z art. 28b — VAT rozlicza nabywca z UE; XSD P_18:
  // „obowiązanym do rozliczenia podatku … jest nabywca”, AUD-70), wymuszamy 1
  // niezależnie od tego co user podał (spójność z liniami faktury).
  const hasReverseChargeLine = invoice.lines.some(
    (l) => l.vatRate === 'oo' || l.vatRate === 'np_ii',
  );
  const p18 = hasReverseChargeLine ? 1 : (a.reverseCharge ?? 2);
  adn.ele('P_18').txt(String(p18));

  // P_18A - MPP
  adn.ele('P_18A').txt(String(a.splitPayment ?? 2));

  // Zwolnienie – choice (XSD): (P_19=1 + jedno z P_19A|B|C) LUB P_19N=1.
  // Stawka 'zw' → P_19 + P_19A (przepis ustawy) z ustawień firmy.
  // Brak podstawy odrzuca validateInvoice wcześniej, z komunikatem dla
  // człowieka; tu tylko bezpiecznik.
  const hasZwLine = invoice.lines.some((l) => l.vatRate === 'zw');
  const zwolnienie = adn.ele('Zwolnienie');
  if (hasZwLine) {
    const basis = a.vatExemptionBasis?.trim();
    if (!basis) {
      throw new InvoiceValidationError([ZW_WITHOUT_BASIS_MESSAGE], { ownExit: true });
    }
    zwolnienie.ele('P_19').txt('1');
    // C5b: rodzaj podstawy z importu KSeF (P_19B dyrektywa, P_19C inna); brak = P_19A.
    zwolnienie.ele(a.vatExemptionBasisKind ?? 'P_19A').txt(basis);
  } else {
    zwolnienie.ele('P_19N').txt('1');
  }

  // NoweSrodkiTransportu – choice: (P_22 + P_42_5 + NowySrodekTransportu) LUB P_22N
  // MVP zawsze P_22N=1. Faktura z importu KSeF z P_22 (C5b) nie może wyjść
  // jako „nie dotyczy” — FaktWay nie wystawia dostaw nowych środków transportu.
  if (a.newMeansOfTransport === 1) {
    throw new InvoiceValidationError([
      'FaktWay nie wystawia faktur dostawy nowych środków transportu (P_22) — tej faktury nie da się utworzyć w FaktWay z oryginału KSeF.',
    ], { ownExit: true });
  }
  adn.ele('NoweSrodkiTransportu').ele('P_22N').txt('1');

  // P_23 - procedura uproszczona
  adn.ele('P_23').txt(String(a.simplifiedProcedure ?? 2));

  // PMarzy – choice: (P_PMarzy + P_PMarzy_*) LUB P_PMarzyN. Procedura marży
  // z importu KSeF (C5b) — FaktWay jej nie wystawia, więc odmowa, nie P_PMarzyN.
  if (a.marginScheme) {
    throw new InvoiceValidationError([
      `FaktWay nie wystawia faktur w procedurze marży (${a.marginScheme}) — tej faktury nie da się utworzyć w FaktWay z oryginału KSeF.`,
    ], { ownExit: true });
  }
  adn.ele('PMarzy').ele('P_PMarzyN').txt('1');
}

// ═══════════════════════════════════════════════════════════════
// <FP> i <DodatkowyOpis>: faktura do paragonu (krok 1.2)
// ═══════════════════════════════════════════════════════════════

/**
 * Faktura do paragonu. XSD `Fa`: po `RodzajFaktury` (i danych korekty, których
 * zwykła faktura nie ma) idą kolejno `FP`, `TP`, `DodatkowyOpis`, potem
 * `FaWiersz`. `FP` (etd:TWybor1) = „Faktura, o której mowa w art. 109 ust. 3d
 * ustawy”, wartość „1”. Dane paragonu z art. 106h ust. 1 (numer dokumentu
 * i numer unikatowy kasy) oraz data paragonu w `DodatkowyOpis` (klucz-wartość,
 * po 256 znaków), żeby zostały w KSeF razem z fakturą.
 *
 * Reguły FP sprawdza `validateInvoice` (`lib/invoices/receipt-invoice.ts`);
 * tu tylko bezpiecznik przy `validate: false`: paragon wyłącznie przy VAT.
 */
function buildFakturaDoParagonu(fa: XMLBuilder, invoice: Invoice): void {
  const receipt = invoice.receipt;
  if (!receipt) return;
  if (invoice.type !== 'VAT') {
    throw new InvoiceValidationError([RECEIPT_ONLY_REGULAR_MESSAGE], { ownExit: true });
  }
  fa.ele('FP').txt('1');
  const entries: Array<[string, string]> = [
    [RECEIPT_XML_KEYS.receiptNumber, requireText(receipt.receiptNumber?.trim(), 'receipt.receiptNumber')],
    [RECEIPT_XML_KEYS.receiptDate, formatDate(receipt.receiptDate)],
    [RECEIPT_XML_KEYS.cashRegisterNumber, requireText(receipt.cashRegisterNumber, 'receipt.cashRegisterNumber')],
  ];
  for (const [klucz, wartosc] of entries) {
    const opis = fa.ele('DodatkowyOpis');
    opis.ele('Klucz').txt(klucz);
    opis.ele('Wartosc').txt(wartosc);
  }
}

// ═══════════════════════════════════════════════════════════════
// <FaWiersz>
// ═══════════════════════════════════════════════════════════════

function buildFaWiersz(
  fa: XMLBuilder,
  line: InvoiceLineItem,
  pricesGross = false,
  rate?: number,
): void {
  const wiersz = fa.ele('FaWiersz');

  wiersz.ele('NrWierszaFa').txt(String(line.ordinal));

  // Kolejność z XSD (typ FaWiersz): NrWierszaFa, UU_ID, P_6A, P_7, Indeks,
  // GTIN, PKWiU, CN, PKOB, P_8A… Klasyfikacja stoi więc po nazwie (P_7),
  // a przed jednostką (P_8A); przed P_7 plik nie przechodził XSD.
  wiersz.ele('P_7').txt(requireText(line.name, `line[${line.ordinal}].name`));

  // Klasyfikacja z jawnym typem (krok 2.6, część 2b-1): PKWiU z formularza
  // albo katalogu idzie jako PKWiU, bez zgadywania po długości. Dawne
  // zgadywanie GTIN i CN (`classificationCode`) usunięte w części 2b-3, razem
  // z fakturą rozliczającą i korektą.
  if (line.pkwiuCode) {
    wiersz.ele('PKWiU').txt(line.pkwiuCode);
  }

  // P_8A (jednostka) i P_8B (ilość) muszą być po klasyfikacji.
  wiersz.ele('P_8A').txt(requireText(line.unit, `line[${line.ordinal}].unit`));
  wiersz.ele('P_8B').txt(formatDecimal(line.quantity, 4));

  if (pricesGross) {
    // Art. 106e ust. 8: zamiast ceny i wartości netto cena jednostkowa brutto
    // i wartość sprzedaży brutto (XSD: P_9B i P_11A „w przypadku zastosowania
    // art. 106e ust. 7 i 8”). Sumy stawek (P_13_x, P_14_x) z podziału VAT stawki.
    // Bez ceny brutto nie ma pliku (bramka `validateInvoice` odmawia wcześniej z numerem
    // pozycji); tu ostatnia linia obrony przy `validate: false`, zamiast ceny 0 zł.
    if (line.unitPriceGross === undefined || !Number.isFinite(line.unitPriceGross)) {
      throw new Error(`FA(3): pozycja ${line.ordinal} faktury w cenach brutto nie ma ceny brutto.`);
    }
    wiersz.ele('P_9B').txt(formatDecimal(line.unitPriceGross, 4));
    wiersz.ele('P_11A').txt(formatDecimal(line.grossAmount));
  } else {
    wiersz.ele('P_9A').txt(formatDecimal(line.unitPriceNet, 4));
    wiersz.ele('P_11').txt(formatDecimal(line.netAmount));
  }

  const mapping = VAT_RATE_MAP[line.vatRate];
  if (!mapping) {
    throw new Error(
      `FA(3): brak mapowania P_12 dla vatRate "${line.vatRate}" w linii ${line.ordinal}.`,
    );
  }
  wiersz.ele('P_12').txt(mapping.p12Value);

  // GTU po stawce (XSD FaWiersz: P_12, P_12_XII, P_12_Zal_15, KwotaAkcyzy,
  // GTU, Procedura); oznaczenie wybiera klient (krok 2.6, część 2b-2). To samo
  // oznaczenie trafia do wiersza tej faktury w JPK_V7M (`gtuOfRow`).
  if (line.gtuCode) {
    wiersz.ele('GTU').txt(line.gtuCode);
  }

  // Kurs przy każdej pozycji, także gdy jest jeden (D56, jak przykłady MF 20 i 21);
  // XSD FaWiersz: …, GTU, Procedura, KursWaluty, StanPrzed.
  if (rate !== undefined) {
    wiersz.ele('KursWaluty').txt(formatExchangeRate(rate));
  }
}

// ═══════════════════════════════════════════════════════════════
// <Platnosc>
// ═══════════════════════════════════════════════════════════════

function buildPlatnosc(
  fa: XMLBuilder,
  invoice: Invoice,
): void {
  const platnosc = fa.ele('Platnosc');

  // XSD sequence: (Zaplacono|ZaplataCzesciowa)? → TerminPlatnosci* → FormaPlatnosci? → RachunekBankowy*
  // MVP: TerminPlatnosci zawsze, FormaPlatnosci według payment.method, RachunekBankowy dla transfer.

  platnosc.ele('TerminPlatnosci').ele('Termin').txt(formatDate(invoice.payment.dueDate));

  if (invoice.payment.method === 'other') {
    platnosc.ele('PlatnoscInna').txt('1');
    platnosc.ele('OpisPlatnosci').txt('inna');
  } else {
    const code = PAYMENT_METHOD_MAP[invoice.payment.method];
    platnosc.ele('FormaPlatnosci').txt(code);
  }

  if (invoice.payment.bankAccount) {
    // XSD TRachunekBankowy zawiera m.in. NrRB (wymagane) i opcjonalne inne pola;
    // MVP emituje tylko NrRB i NazwaBanku.
    // NrRB jest typu tns:TNrRB – KSeF oczekuje 26 cyfr (IBAN bez prefiksu PL),
    // ale akceptuje też format IBAN. Normalizujemy spacje.
    const iban = normalizeIban(invoice.payment.bankAccount);
    const nrRb = iban.startsWith('PL') ? iban.slice(2) : iban;
    const rachunek = platnosc.ele('RachunekBankowy');
    rachunek.ele('NrRB').txt(nrRb);
    if (invoice.payment.bankName) {
      rachunek.ele('NazwaBanku').txt(invoice.payment.bankName);
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// <WarunkiTransakcji> (krok 2.8: numer zamówienia)
// ═══════════════════════════════════════════════════════════════

/**
 * `Fa/WarunkiTransakcji/Zamowienia` w XSD: po `Platnosc`, przed `Zamowienie`
 * (zamówienie faktury zaliczkowej, tu nieużywane). W `Zamowienia` najpierw
 * `DataZamowienia` (TDataU), potem `NrZamowienia`. Tylko gdy faktura ma numer
 * zamówienia; bez niego nie powstaje nic, więc plik jest taki jak dotąd.
 */
function buildWarunkiTransakcji(fa: XMLBuilder, invoice: Invoice): void {
  const order = invoice.order;
  if (!order || order.number.trim() === '') return;
  const zamowienia = fa.ele('WarunkiTransakcji').ele('Zamowienia');
  if (order.date) zamowienia.ele('DataZamowienia').txt(formatDate(order.date));
  zamowienia.ele('NrZamowienia').txt(order.number);
}

// ═══════════════════════════════════════════════════════════════
// <Stopka>
// ═══════════════════════════════════════════════════════════════

function buildStopka(
  root: XMLBuilder,
  invoice: Invoice,
): void {
  if (!invoice.notes) return;
  const stopka = root.ele('Stopka');
  stopka.ele('Informacje').ele('StopkaFaktury').txt(invoice.notes);
}
