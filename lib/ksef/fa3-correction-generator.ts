/**
 * Generator XML FA(3) dla faktur korygujących.
 * Struktura i kolejność sekcji dostosowane do `lib/xml/schemas/fa3/schemat.xsd`
 * (m.in. `DaneFaKorygowanej` z numerem lub znacznikiem KSeF).
 */

import { create } from 'xmlbuilder2';
import type { XMLBuilder } from 'xmlbuilder2/lib/interfaces';

import type { InvoiceLineItem, VatRate } from '@/types/invoice';
import {
  calculateInvoiceTotals,
  differenceSummaries,
  roundToCents,
  summarizeVatPerRate,
} from '@/lib/xml/invoice-calculator';
import type { BuyerEU, CorrectionInvoiceData, InvoiceLine } from '@/types/invoice-types';
import { correctionStateAmounts, lineAmounts, negatedAmounts } from '@/lib/invoices/calculator';
import { resolveAmountChangeVatRate } from '@/lib/invoices/correction-amount-change';
import { isGtuCode, lineCodesOf } from '@/lib/invoices/line-codes';
import {
  addressCountryForKodUE,
  parseVatUe,
  SELLER_VAT_UE_PREFIX,
  sellerNeedsVatUePrefix,
  type ParsedVatUe,
} from '@/lib/invoices/vat-ue';
import { correctionNpIiBuyerError } from '@/lib/validators/invoice-validators';
import {
  assertFa3TextLimits,
  FA3_TEXT_LIMITS,
  fa3LineChecks,
  fa3PartyChecks,
  type Fa3TextCheck,
} from '@/lib/xml/fa3-limits';

const FA3_NAMESPACE = 'http://crd.gov.pl/wzor/2025/06/25/13775/';
const ETD_NAMESPACE =
  'http://crd.gov.pl/xml/schematy/dziedzinowe/mf/2022/01/05/eD/DefinicjeTypy/';

const FORM_SYSTEM_CODE = 'FA (3)';
const FORM_VERSION = '1-0E';
const FORM_VALUE = 'FA';
const DEFAULT_SYSTEM_INFO = 'KSeF SaaS v1.0';

interface VatRateMapping {
  netElement: string;
  vatElement?: string;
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

const P_13_ORDER: readonly string[] = [
  'P_13_1',
  'P_13_2',
  'P_13_3',
  'P_13_4',
  'P_13_5',
  'P_13_6_1',
  'P_13_6_2',
  'P_13_6_3',
  'P_13_7',
  'P_13_8',
  'P_13_9',
  'P_13_10',
  'P_13_11',
];

const PAYMENT_METHOD_MAP: Record<'transfer' | 'cash' | 'card', string> = {
  cash: '1',
  card: '2',
  transfer: '6',
};

export interface GenerateCorrectionXmlOptions {
  generatedAt?: Date;
  /** Domyślnie `true` (spójnie z pierwszym szkicem integracyjnym). */
  prettyPrint?: boolean;
  systemInfo?: string;
}

function formatDecimal(value: number, decimals = 2): string {
  return value.toFixed(decimals);
}

function formatDate(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    throw new Error(`FA(3) KOR: nieprawidłowy format daty "${isoDate}" (oczekiwano YYYY-MM-DD).`);
  }
  return isoDate;
}

function formatTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function requireText(value: string | undefined | null, field: string): string {
  if (value === undefined || value === null || value === '') {
    throw new Error(`FA(3) KOR: wymagane pole "${field}" jest puste.`);
  }
  return value;
}

function domainLinesForCorrection(data: CorrectionInvoiceData): InvoiceLine[] {
  if (data.correctionType === 'cancellation') {
    return (data.linesBefore ?? []).map((l) => ({
      ...l,
      quantity: -l.quantity,
    }));
  }
  return [];
}

/** Wiersz FaWiersz; `stanPrzed` = wiersz wg stanu przed korektą (XSD `StanPrzed`). */
type CorrectionRow = InvoiceLineItem & { stanPrzed?: true };

/**
 * Pola pozycji, po których paruje się stany korekty: bez kodów i kwot. Pozycja
 * koperty (`InvoiceLine`) i pozycja stanu korekty w JPK (`JpkInvoiceLine`).
 */
export interface CorrectionPairLine {
  name: string;
  unit: string;
  quantity: number;
  unitPriceNet: number;
  /** Cena brutto pozycji faktury w cenach brutto: zmiana ceny brutto to korekta pozycji (D6). */
  unitPriceGross?: number;
  vatRate: string;
}

/**
 * Ta sama pozycja w obu stanach. Bez kodów (PKWiU, GTU): kody pozycji „po”
 * nadaje serwer z pary „przed” (`withCodesFromBefore`), więc różnica kodu nie
 * jest korektą pozycji (krok 2.6, część 2b-3).
 */
function sameLine(a: CorrectionPairLine, b: CorrectionPairLine): boolean {
  return (
    a.name === b.name &&
    a.unit === b.unit &&
    a.quantity === b.quantity &&
    a.unitPriceNet === b.unitPriceNet &&
    a.unitPriceGross === b.unitPriceGross &&
    a.vatRate === b.vatRate
  );
}

/** Pary pozycji korekty „przed/po”: indeks „przed” → indeks „po” albo `null` (usunięta). */
export interface CorrectionLinePairs {
  pairOf: Map<number, number | null>;
  /** Indeksy „po” z parą „przed”; reszta „po” to pozycje dopisane. */
  usedAfter: Set<number>;
  /** Indeksy „przed” bez zmian (do pliku nie trafiają). */
  unchanged: Set<number>;
}

/**
 * Parowanie (F-019): najpierw pozycje identyczne w obu stanach (niezależnie
 * od kolejności — przesunięcie to nie korekta), potem zmienione po nazwie,
 * a reszta po kolejności (np. zmieniona nazwa). Samo parowanie po indeksie
 * po usunięciu środkowej pozycji opisywało inną zmianę („B przed → C po”).
 * Jedno parowanie dla pliku (`beforeAfterRows`), kodów pozycji „po”
 * (`withCodesFromBefore`) i oznaczeń GTU korekty w JPK_V7M (`gtuOfCorrection`).
 */
export function correctionLinePairs(
  before: readonly CorrectionPairLine[],
  after: readonly CorrectionPairLine[],
): CorrectionLinePairs {
  const pairOf = new Map<number, number | null>();
  const usedAfter = new Set<number>();
  const unchanged = new Set<number>();

  const claim = (bi: number, match: (a: CorrectionPairLine) => boolean): boolean => {
    const ai = after.findIndex((a, i) => !usedAfter.has(i) && match(a));
    if (ai === -1) return false;
    usedAfter.add(ai);
    pairOf.set(bi, ai);
    return true;
  };

  before.forEach((b, bi) => {
    if (claim(bi, (a) => sameLine(b, a))) unchanged.add(bi);
  });
  before.forEach((b, bi) => {
    if (!pairOf.has(bi)) claim(bi, (a) => a.name === b.name);
  });
  before.forEach((_b, bi) => {
    if (!pairOf.has(bi) && !claim(bi, () => true)) pairOf.set(bi, null);
  });
  return { pairOf, usedAfter, unchanged };
}

/**
 * Indeksy „po” sparowane po kolejności z pozycją „przed” o innej nazwie
 * (krok 2.6, część 2b-3). Plik opisuje je jak zmianę tej pozycji (F-019), ale
 * kodów pozycji FaktWay im nie przypisuje: to może być inna pozycja.
 */
export function renamedAfter(
  before: readonly CorrectionPairLine[],
  after: readonly CorrectionPairLine[],
  pairOf: CorrectionLinePairs['pairOf'],
): Set<number> {
  const renamed = new Set<number>();
  pairOf.forEach((ai, bi) => {
    if (ai != null && before[bi]!.name !== after[ai]!.name) renamed.add(ai);
  });
  return renamed;
}

/**
 * Kody pozycji „po” korekty (krok 2.6, część 2b-3): pozycja z parą „przed”
 * o tej samej nazwie dostaje kody tej pary (PKWiU i GTU z dokumentu faktury
 * korygowanej). Pozycja dopisana i pozycja sparowana po kolejności ze zmienioną
 * nazwą żadnych: FaktWay nie wie, czy to ta sama pozycja (`renamedAfter`).
 * Kody przysłane w „po” się nie liczą: formularz strony i telefon kodów nie
 * edytują (telefon ich nie wysyła), a plik i JPK mają mieć kody z dokumentu,
 * nie z żądania.
 */
export function withCodesFromBefore(before: readonly InvoiceLine[], after: readonly InvoiceLine[]): InvoiceLine[] {
  const { pairOf } = correctionLinePairs(before, after);
  const renamed = renamedAfter(before, after, pairOf);
  const pairBefore = new Map<number, InvoiceLine>();
  pairOf.forEach((ai, bi) => {
    if (ai != null && !renamed.has(ai)) pairBefore.set(ai, before[bi]!);
  });
  return after.map((line, ai) => {
    const { pkwiuCode: _pkwiu, gtuCode: _gtu, ...bezKodow } = line;
    return { ...bezKodow, ...lineCodesOf(pairBefore.get(ai)) };
  });
}

/**
 * Korekta „przed/po” (AUD-03). XSD FaWiersz: „dane pozycji korygowanych wg
 * stanu przed korektą i po korekcie jako osobne wiersze”, wiersz „przed”
 * ze znacznikiem `StanPrzed`, odrębna numeracja. Pozycja bez zmian nie jest
 * korygowana, więc do XML nie trafia; pozycja dopisana ma tylko wiersz „po”,
 * usunięta — tylko „przed”. Parowanie: `correctionLinePairs`.
 */
function beforeAfterRows(
  before: InvoiceLine[],
  after: InvoiceLine[],
  prepared: { before: InvoiceLineItem[]; after: InvoiceLineItem[] },
): CorrectionRow[] {
  const { pairOf, usedAfter, unchanged } = correctionLinePairs(before, after);

  const rows: CorrectionRow[] = [];
  before.forEach((_b, bi) => {
    if (unchanged.has(bi)) return;
    rows.push({ ...prepared.before[bi]!, stanPrzed: true });
    const ai = pairOf.get(bi);
    if (ai != null) rows.push(prepared.after[ai]!);
  });
  after.forEach((_a, ai) => {
    if (!usedAfter.has(ai)) rows.push(prepared.after[ai]!);
  });
  return rows.map((row, idx) => ({ ...row, ordinal: idx + 1 }));
}

/**
 * Wiersze pozycji z kwotami podanymi z zewnątrz: stan przed z zapisu faktury
 * korygowanej, stan po z `correctionStateAmounts` (`lib/invoices/calculator.ts`),
 * anulowanie z kwotami stanu przed z minusem. Bez kwot: `lineAmounts`.
 */
function toPreparedLineItems(
  lines: InvoiceLine[],
  amounts: ReadonlyArray<Pick<InvoiceLineItem, 'netAmount' | 'vatAmount' | 'grossAmount'>> = lines.map(lineAmounts),
): InvoiceLineItem[] {
  return lines.map((line, idx) => {
    const { netAmount, vatAmount, grossAmount } = amounts[idx]!;
    return {
      ordinal: idx + 1,
      name: line.name,
      unit: line.unit,
      quantity: line.quantity,
      unitPriceNet: line.unitPriceNet,
      // Cena brutto pozycji (D6): wiersz korekty faktury w cenach brutto ma P_9B i P_11A.
      ...(line.unitPriceGross !== undefined ? { unitPriceGross: line.unitPriceGross } : {}),
      vatRate: line.vatRate as VatRate,
      // Krok 2.6, część 2b-3: PKWiU bez spacji na brzegach, sprawdzone schematem
      // pozycji (`pkwiuCodeSchema`); dotąd filtr gubił kody z kropkami. GTU
      // pozycji z dokumentu faktury korygowanej (tylko kod z listy).
      ...(line.pkwiuCode?.trim() ? { pkwiuCode: line.pkwiuCode.trim() } : {}),
      ...(isGtuCode(line.gtuCode) ? { gtuCode: line.gtuCode } : {}),
      netAmount,
      vatAmount,
      grossAmount,
    };
  });
}

/**
 * MF `TTypKorekty`: 1 pierwotny okres VAT / 2 data korekty / 3 inna.
 * Wartość podawana z formularza (`CorrectionInvoiceData.typKorekty`).
 */
function typKorektyFromData(data: CorrectionInvoiceData): '1' | '2' | '3' {
  const t = data.typKorekty;
  return t === '1' || t === '2' || t === '3' ? t : '2';
}

function emitVatSummaries(fa: XMLBuilder, summaries: ReturnType<typeof summarizeVatPerRate>): void {
  const emissions = new Map<
    string,
    { netElement: string; vatElement?: string; netSum: number; vatSum: number }
  >();

  for (const s of summaries) {
    const mapping = VAT_RATE_MAP[s.rate];
    if (!mapping) {
      throw new Error(`FA(3) KOR: brak mapowania XSD dla stawki VAT "${String(s.rate)}".`);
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
    }
  }
}

/**
 * Stawki wszystkich pozycji, których dotyczy korekta: stan przed (pozycje
 * faktury pierwotnej) ∪ stan po (tylko korekta „przed / po” — w innych typach
 * `linesAfter` nic nie znaczy) ∪ wiersze XML (m.in. stawka korekty kwotowej
 * i wiersze anulowania).
 */
function correctionRates(data: CorrectionInvoiceData, rows: readonly InvoiceLineItem[]): Set<string> {
  const after = data.correctionType === 'before_after' ? (data.linesAfter ?? []) : [];
  return new Set<string>([
    ...(data.linesBefore ?? []).map((l) => l.vatRate),
    ...after.map((l) => l.vatRate),
    ...rows.map((l) => l.vatRate),
  ]);
}

/**
 * Plan zero C3: korekta pozycji „zw” bez podstawy zwolnienia w fakturze korygowanej
 * (stara faktura albo plik bez P_19A/B/C). Bez podstawy plik nie powstaje.
 */
export const CORRECTION_ZW_WITHOUT_BASIS_MESSAGE =
  'Korekta ma pozycję zwolnioną z VAT („zw”), a faktura korygowana nie ma zapisanej podstawy zwolnienia, więc korekty nie przygotujemy w aplikacji. Napisz do nas, a przygotujemy korektę z Tobą.';

function buildAdnotacjeMinimal(
  fa: XMLBuilder,
  lines: InvoiceLineItem[],
  reverseCharge: boolean,
  annotations: CorrectionInvoiceData['annotations'] = {},
): void {
  const adn = fa.ele('Adnotacje');
  // P_18=1 dla „oo” i „np II” (VAT rozlicza nabywca; AUD-70) — jak w zwykłej
  // fakturze, liczone z pozycji przed i po korekcie (`correctionRates`).
  const p18 = reverseCharge ? 1 : 2;
  // Plan zero C3: pozycja „zw” (stan przed, po albo wiersz korekty) ma blok Zwolnienie
  // z podstawą zwolnienia faktury korygowanej (P_19A, z pliku KSeF też P_19B albo
  // P_19C), jak zwykła faktura (`fa3-generator.ts`). Bez podstawy: odmowa, bez pliku.
  const hasZwLine = lines.some((l) => l.vatRate === 'zw');
  const exemptionBasis = annotations.vatExemptionBasis?.trim();
  if (hasZwLine && !exemptionBasis) {
    throw new Error(CORRECTION_ZW_WITHOUT_BASIS_MESSAGE);
  }

  // P_16 i P_18A z faktury pierwotnej (AUD-23) — do 02.10 zawsze 2.
  adn.ele('P_16').txt(String(annotations.cashMethod === 1 ? 1 : 2));
  adn.ele('P_17').txt('2');
  adn.ele('P_18').txt(String(p18));
  adn.ele('P_18A').txt(String(annotations.splitPayment === 1 ? 1 : 2));
  const zwolnienie = adn.ele('Zwolnienie');
  if (hasZwLine && exemptionBasis) {
    zwolnienie.ele('P_19').txt('1');
    zwolnienie.ele(annotations.vatExemptionBasisKind ?? 'P_19A').txt(exemptionBasis);
  } else {
    zwolnienie.ele('P_19N').txt('1');
  }
  adn.ele('NoweSrodkiTransportu').ele('P_22N').txt('1');
  adn.ele('P_23').txt('2');
  adn.ele('PMarzy').ele('P_PMarzyN').txt('1');
}

/**
 * „np II” (usługi z art. 100 ust. 1 pkt 4 — art. 28b, AUD-70) wymaga nabywcy —
 * podatnika z INNEGO państwa UE z numerem VAT-UE (KodUE + NrVatUE). Nabywca
 * z NIP, osoba prywatna, polski VAT-UE i Irlandia Płn. (XI — numer tylko dla
 * towarów) przerywają wystawienie przed budową XML. Ta sama reguła co
 * w schemacie korekty (`correctionNpIiBuyerError`); tu ostatnia linia obrony.
 */
function assertNpIiBuyer(data: CorrectionInvoiceData): void {
  const message = correctionNpIiBuyerError(data);
  if (message) throw new Error(`FA(3) KOR: ${message}`);
}

/**
 * Numer VAT-UE nabywcy z UE rozbity na `KodUE` + `NrVatUE` (XSD `TPodmiot2`).
 * Prefiks spoza `TKodyKrajowUE` (np. „GR” zamiast „EL”), numer niezgodny
 * z `TNrVatUE` albo polski VAT-UE (`BuyerEU` to firma z innego państwa)
 * przerywa generowanie — jak `splitVatUe` w generatorze zwykłej faktury.
 */
function euBuyerVat(buyer: BuyerEU): ParsedVatUe {
  const parsed = parseVatUe(buyer.vatUeNumber);
  if (!parsed) {
    throw new Error(
      `FA(3) KOR: numer VAT-UE nabywcy "${buyer.vatUeNumber}" jest nieprawidłowy — oczekiwano prefiksu kraju UE ` +
        '(Grecja: „EL”, nie „GR”) i 1–12 znaków [0-9A-Z+*], np. „DE123456789”.',
    );
  }
  if (parsed.kodUE === 'PL') {
    throw new Error(
      'FA(3) KOR: nabywca „firma z UE” musi mieć numer VAT-UE z innego państwa UE niż Polska — ' +
        'polskiego nabywcę identyfikuje NIP.',
    );
  }
  return parsed;
}

/**
 * Kraj adresu nabywcy z UE (`Adres/KodKraju`, `TKodKraju` — kod ISO). Grecja
 * ma w numerze VAT prefiks „EL”, którego nie ma na liście ISO, więc „EL”
 * w adresie zamieniamy na „GR”. Pusty kraj — z prefiksu VAT-UE (jak przy
 * zwykłej fakturze). Polska odpada: firma z UE ma adres za granicą.
 */
function euBuyerAddressCountry(buyer: BuyerEU, vat: ParsedVatUe): string {
  const raw = (buyer.address.countryCode ?? '').trim().toUpperCase();
  const country = raw === '' ? addressCountryForKodUE(vat.kodUE) : raw === 'EL' ? 'GR' : raw;
  if (country === 'PL') {
    throw new Error(
      `FA(3) KOR: nabywca z numerem VAT-UE ${vat.kodUE} musi mieć kraj adresu inny niż Polska ` +
        `(np. „${addressCountryForKodUE(vat.kodUE)}”).`,
    );
  }
  return country;
}

function appendFaWiersze(fa: XMLBuilder, lines: CorrectionRow[], pricesGross = false): void {
  for (const line of lines) {
    const wiersz = fa.ele('FaWiersz');

    wiersz.ele('NrWierszaFa').txt(String(line.ordinal));
    // Kolejność z XSD (FaWiersz): P_7, potem klasyfikacja (GTIN, PKWiU, CN), potem P_8A.
    wiersz.ele('P_7').txt(requireText(line.name, `line[${line.ordinal}].name`));
    // Krok 2.6, część 2b-3: PKWiU pozycji z jawnym typem, jak w zwykłej fakturze
    // (bez zgadywania GTIN i CN po długości kodu).
    if (line.pkwiuCode) {
      wiersz.ele('PKWiU').txt(line.pkwiuCode);
    }

    wiersz.ele('P_8A').txt(requireText(line.unit, `line[${line.ordinal}].unit`));
    wiersz.ele('P_8B').txt(formatDecimal(line.quantity, 4));
    if (pricesGross) {
      // Art. 106e ust. 8 (D6): korekta faktury w cenach brutto, jak ta faktura: cena
      // jednostkowa brutto i wartość sprzedaży brutto zamiast netto (XSD: P_9B, P_11A).
      if (line.unitPriceGross === undefined || !Number.isFinite(line.unitPriceGross)) {
        throw new Error(`FA(3) KOR: pozycja ${line.ordinal} korekty faktury w cenach brutto nie ma ceny brutto.`);
      }
      wiersz.ele('P_9B').txt(formatDecimal(line.unitPriceGross, 4));
      wiersz.ele('P_11A').txt(formatDecimal(line.grossAmount));
    } else {
      wiersz.ele('P_9A').txt(formatDecimal(line.unitPriceNet, 4));
      wiersz.ele('P_11').txt(formatDecimal(line.netAmount));
    }

    const mapping = VAT_RATE_MAP[line.vatRate];
    if (!mapping) {
      throw new Error(`FA(3) KOR: brak mapowania P_12 dla vatRate "${line.vatRate}".`);
    }
    wiersz.ele('P_12').txt(mapping.p12Value);
    // GTU po stawce, przed StanPrzed (XSD FaWiersz: P_12, P_12_XII, P_12_Zal_15,
    // KwotaAkcyzy, GTU, Procedura, KursWaluty, StanPrzed); krok 2.6, część 2b-3.
    if (line.gtuCode) wiersz.ele('GTU').txt(line.gtuCode);
    if (line.stanPrzed) wiersz.ele('StanPrzed').txt('1');
  }
}

function buildPlatnosc(
  fa: XMLBuilder,
  data: CorrectionInvoiceData,
): void {
  const platnosc = fa.ele('Platnosc');
  platnosc.ele('TerminPlatnosci').ele('Termin').txt(formatDate(data.paymentDueDate));

  if (
    data.paymentMethod === 'other' ||
    data.paymentMethod === 'compensation' ||
    !(data.paymentMethod in PAYMENT_METHOD_MAP)
  ) {
    platnosc.ele('PlatnoscInna').txt('1');
    platnosc
      .ele('OpisPlatnosci')
      .txt(
        data.paymentMethod === 'compensation'
          ? 'kompensata'
          : data.paymentMethod === 'other'
            ? 'inna'
            : data.paymentMethod,
      );
  } else {
    const code = PAYMENT_METHOD_MAP[data.paymentMethod as keyof typeof PAYMENT_METHOD_MAP];
    platnosc.ele('FormaPlatnosci').txt(code);
  }

  if (data.bankAccount?.trim()) {
    const iban = data.bankAccount.replace(/\s+/g, '').toUpperCase();
    const nrRb = iban.startsWith('PL') ? iban.slice(2) : iban;
    const rachunek = platnosc.ele('RachunekBankowy');
    rachunek.ele('NrRB').txt(nrRb);
  }
}

/** Wiersze FaWiersz i kwoty różnicy (P_13_x/P_14_x, P_15) wg typu korekty. */
function correctionAmounts(
  data: CorrectionInvoiceData,
  domainLines: InvoiceLine[],
): { preparedLines: CorrectionRow[]; summaries: ReturnType<typeof summarizeVatPerRate>; grossTotal: number } {
  if (data.correctionType === 'before_after') {
    // Stan przed z zapisu faktury korygowanej, pozycja bez zmian z tymi samymi kwotami w stanie po.
    const states = correctionStateAmounts(data.linesBefore ?? [], data.linesAfter ?? []);
    const before = toPreparedLineItems(data.linesBefore ?? [], states.before);
    const after = toPreparedLineItems(data.linesAfter ?? [], states.after);
    if (before.length === 0 && after.length === 0) {
      throw new Error('FA(3) KOR: brak pozycji — uzupełnij linie wg typu korekty.');
    }
    const preparedLines = beforeAfterRows(data.linesBefore ?? [], data.linesAfter ?? [], { before, after });
    if (preparedLines.length === 0) {
      throw new Error('FA(3) KOR: korekta przed/po nie zmienia żadnej pozycji — nie ma czego korygować.');
    }
    return {
      preparedLines,
      summaries: differenceSummaries(before, after),
      grossTotal: roundToCents(
        calculateInvoiceTotals(after).grossTotal - calculateInvoiceTotals(before).grossTotal,
      ),
    };
  }

  let preparedLines: CorrectionRow[];
  if (data.correctionType === 'amount_change' && data.amountChange) {
    const ac = data.amountChange;
    // Stawka z kwot, bez zgadywania — niejednoznaczne albo niespójne kwoty
    // przerywają wystawienie (C-15, AUD-04; #63 Codexa).
    const rate = resolveAmountChangeVatRate(ac);
    preparedLines = [
      {
        ordinal: 1,
        name: ac.description,
        unit: 'szt.',
        quantity: 1,
        unitPriceNet: roundToCents(ac.netDelta),
        // Korekta kwotowa faktury w cenach brutto: wiersz z różnicą brutto (P_9B, P_11A).
        ...(data.pricesGross === true ? { unitPriceGross: roundToCents(ac.grossDelta) } : {}),
        vatRate: rate,
        netAmount: roundToCents(ac.netDelta),
        vatAmount: roundToCents(ac.vatDelta),
        grossAmount: roundToCents(ac.grossDelta),
      },
    ];
  } else {
    // Anulowanie: kwoty stanu przed z zapisu faktury z minusem (`domainLinesForCorrection`).
    preparedLines = toPreparedLineItems(domainLines, (data.linesBefore ?? []).map((l) => negatedAmounts(lineAmounts(l))));
  }
  return {
    preparedLines,
    summaries: summarizeVatPerRate(preparedLines),
    grossTotal: calculateInvoiceTotals(preparedLines).grossTotal,
  };
}

/**
 * Tekst, który generator wstawi do XML, z granicami XSD (C1). Wartości są
 * dokładnie takie, jakie wstawia `generateCorrectionInvoiceXml`, żeby nie
 * odrzucić niczego, co XSD przyjmuje.
 */
function correctionTextChecks(data: CorrectionInvoiceData, preparedLines: CorrectionRow[]): Fa3TextCheck[] {
  const { buyer } = data;
  // NrID jak przy Podmiot2: firma (UE, NIP) i BrakID go nie mają.
  const nrId =
    buyer.type === 'eu' || buyer.type === 'b2b'
      ? undefined
      : buyer.idType === 'pesel' && buyer.pesel
        ? buyer.pesel
        : buyer.idType === 'no_id'
          ? undefined
          : buyer.idNumber;
  // Korekta kwotowa ma jedną pozycję, której nazwą jest opis zmiany.
  const lineChecks: Fa3TextCheck[] =
    data.correctionType === 'amount_change'
      ? [{ label: 'Opis korekty kwotowej', value: data.amountChange?.description, limit: FA3_TEXT_LIMITS.p7 }]
      : fa3LineChecks(preparedLines);
  return [
    ...fa3PartyChecks('Sprzedawca', data.seller),
    ...fa3PartyChecks('Nabywca', buyer),
    { label: 'Nabywca, numer dokumentu', value: nrId, limit: FA3_TEXT_LIMITS.nrId },
    { label: 'Numer faktury', value: data.internalNumber, limit: FA3_TEXT_LIMITS.p2 },
    { label: 'Przyczyna korekty', value: data.correctionReason, limit: FA3_TEXT_LIMITS.przyczynaKorekty },
    { label: 'Numer faktury korygowanej', value: data.parentInvoiceNumber, limit: FA3_TEXT_LIMITS.nrFaKorygowanej },
    ...lineChecks,
    { label: 'Uwagi', value: data.notes?.trim(), limit: FA3_TEXT_LIMITS.stopkaFaktury },
  ];
}

/** XML FA(3) faktury korygującej (`RodzajFaktury` = `KOR`). */
export function generateCorrectionInvoiceXml(
  data: CorrectionInvoiceData,
  options: GenerateCorrectionXmlOptions = {},
): string {
  const {
    generatedAt = new Date(),
    prettyPrint = true,
    systemInfo = DEFAULT_SYSTEM_INFO,
  } = options;

  if (data.correctionType === 'amount_change' && !data.amountChange) {
    throw new Error('FA(3) KOR: typ amount_change wymaga pola amountChange.');
  }
  assertNpIiBuyer(data);

  const parentIssue =
    data.parentInvoiceIssueDate != null && data.parentInvoiceIssueDate !== ''
      ? formatDate(data.parentInvoiceIssueDate)
      : null;
  if (parentIssue == null) {
    throw new Error(
      'FA(3) KOR: ustaw CorrectionInvoiceData.parentInvoiceIssueDate (DataWystFaKorygowanej).',
    );
  }

  const domainLines = domainLinesForCorrection(data);
  if (
    domainLines.length === 0 &&
    data.correctionType !== 'amount_change' &&
    data.correctionType !== 'before_after'
  ) {
    throw new Error('FA(3) KOR: brak pozycji — uzupełnij linie wg typu korekty.');
  }

  const { preparedLines, summaries, grossTotal } = correctionAmounts(data, domainLines);

  // C1: tekst, którego XSD nie przyjmie, odrzucamy przed budową pliku, z nazwą pola.
  assertFa3TextLimits(correctionTextChecks(data, preparedLines));

  const root = create({ version: '1.0', encoding: 'UTF-8' }).ele('Faktura', {
    xmlns: FA3_NAMESPACE,
    'xmlns:etd': ETD_NAMESPACE,
  });

  const naglowek = root.ele('Naglowek');
  naglowek
    .ele('KodFormularza', {
      kodSystemowy: FORM_SYSTEM_CODE,
      wersjaSchemy: FORM_VERSION,
    })
    .txt(FORM_VALUE);
  naglowek.ele('WariantFormularza').txt('3');
  naglowek.ele('DataWytworzeniaFa').txt(formatTimestamp(generatedAt));
  naglowek.ele('SystemInfo').txt(systemInfo);

  const podmiot1 = root.ele('Podmiot1');
  // W8 (plan zero C2): korekta usługi „np II” ma NIP sprzedawcy z prefiksem PL, jak
  // faktura (art. 97 ust. 10 pkt 3, RP-FA-VATUE-01); stawki stanu przed, po i wierszy XML.
  if (sellerNeedsVatUePrefix(correctionRates(data, preparedLines))) {
    podmiot1.ele('PrefiksPodatnika').txt(SELLER_VAT_UE_PREFIX);
  }
  const dane1 = podmiot1.ele('DaneIdentyfikacyjne');
  dane1.ele('NIP').txt(requireText(data.seller.nip, 'seller.nip'));
  dane1.ele('Nazwa').txt(requireText(data.seller.name, 'seller.name'));

  const adres1 = podmiot1.ele('Adres');
  adres1
    .ele('KodKraju')
    .txt(requireText(data.seller.address.countryCode || 'PL', 'seller.address.countryCode'));
  adres1.ele('AdresL1').txt(requireText(data.seller.address.addressLine1, 'seller.address.addressLine1'));
  if (data.seller.address.addressLine2) {
    adres1.ele('AdresL2').txt(data.seller.address.addressLine2);
  }

  const podmiot2 = root.ele('Podmiot2');
  const dane2 = podmiot2.ele('DaneIdentyfikacyjne');

  // Kraj adresu nabywcy; dla firmy z UE kod ISO (Grecja „GR”), nigdy PL.
  let buyerAddressCountry = data.buyer.address.countryCode;

  if (data.buyer.type === 'eu') {
    // AUD-70: firma z innego państwa UE — XSD `TPodmiot2`: KodUE, NrVatUE
    // (bez prefiksu), potem Nazwa.
    const vat = euBuyerVat(data.buyer);
    dane2.ele('KodUE').txt(vat.kodUE);
    dane2.ele('NrVatUE').txt(vat.numer);
    buyerAddressCountry = euBuyerAddressCountry(data.buyer, vat);
  } else if (data.buyer.type === 'b2b') {
    dane2.ele('NIP').txt(requireText(data.buyer.nip, 'buyer.nip'));
  } else if (data.buyer.idType === 'pesel' && data.buyer.pesel) {
    // FA(3) Podmiot2 nie ma NrPESEL — PESEL idzie do KodKraju+NrID (bug fix).
    dane2.ele('KodKraju').txt(data.buyer.address.countryCode || 'PL');
    dane2.ele('NrID').txt(data.buyer.pesel);
  } else if (data.buyer.idType === 'no_id') {
    dane2.ele('BrakID').txt('1');
  } else if (data.buyer.idNumber) {
    // Nr dokumentu / zagraniczny ID → KodKraju+NrID (zamiast nieistniejącego NrInny).
    dane2.ele('KodKraju').txt(data.buyer.address.countryCode || 'PL');
    dane2.ele('NrID').txt(data.buyer.idNumber);
  } else {
    throw new Error('FA(3) KOR: nabywca B2C wymaga PESEL / BrakID / NrInny.');
  }

  dane2.ele('Nazwa').txt(requireText(data.buyer.name, 'buyer.name'));

  const adres2 = podmiot2.ele('Adres');
  adres2.ele('KodKraju').txt(requireText(buyerAddressCountry, 'buyer.address.countryCode'));
  adres2.ele('AdresL1').txt(requireText(data.buyer.address.addressLine1, 'buyer.address.addressLine1'));
  if (data.buyer.address.addressLine2) {
    adres2.ele('AdresL2').txt(data.buyer.address.addressLine2);
  }

  podmiot2.ele('JST').txt('2');
  podmiot2.ele('GV').txt('2');

  const fa = root.ele('Fa');

  fa.ele('KodWaluty').txt('PLN');
  fa.ele('P_1').txt(formatDate(data.issueDate));
  fa.ele('P_2').txt(requireText(data.internalNumber, 'internalNumber'));

  emitVatSummaries(fa, summaries);

  // P_15: „korekta kwoty wynikającej z faktury korygowanej” — różnica.
  fa.ele('P_15').txt(formatDecimal(grossTotal));
  const rates = correctionRates(data, preparedLines);
  buildAdnotacjeMinimal(fa, preparedLines, rates.has('oo') || rates.has('np_ii'), data.annotations);

  fa.ele('RodzajFaktury').txt('KOR');

  fa.ele('PrzyczynaKorekty').txt(requireText(data.correctionReason, 'correctionReason'));
  fa.ele('TypKorekty').txt(typKorektyFromData(data));

  const daneKor = fa.ele('DaneFaKorygowanej');
  daneKor.ele('DataWystFaKorygowanej').txt(parentIssue);
  daneKor.ele('NrFaKorygowanej').txt(requireText(data.parentInvoiceNumber, 'parentInvoiceNumber'));

  if (data.parentKsefNumber?.trim()) {
    daneKor.ele('NrKSeF').txt('1');
    // XSD FA(3): `NrKSeFFaKorygowanej` (nie „Numer…”) — inaczej każda korekta
    // faktury przyjętej w KSeF odpada na lokalnej walidacji (F-049).
    daneKor.ele('NrKSeFFaKorygowanej').txt(data.parentKsefNumber.trim());
  } else {
    daneKor.ele('NrKSeFN').txt('1');
  }

  appendFaWiersze(fa, preparedLines, data.pricesGross === true);

  buildPlatnosc(fa, data);

  if (data.notes?.trim()) {
    const stopka = root.ele('Stopka');
    stopka.ele('Informacje').ele('StopkaFaktury').txt(data.notes.trim());
  }

  return root.end({ prettyPrint, headless: false });
}
