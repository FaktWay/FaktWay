/**
 * Okres VAT sprzedaży w JPK_V7M (C6, decyzja D71-agent z 28.11.2026).
 *
 * Do tej pory plik brał sprzedaż po dacie wystawienia, więc sprzedaż z 30.10
 * z fakturą z 3.11 szła do pliku za listopad. Obowiązek podatkowy powstaje
 * w dniu dostawy (art. 19a ust. 1 ustawy o VAT), a ewidencję prowadzi się za
 * okres, w którym powstał (numery przepisów wyjątków: z pamięci, do
 * potwierdzenia przez księgową przed odwieszeniem eksportu).
 *
 * Reguła (jedno źródło dla wyboru faktur w `data-fetcher` i dla generatora):
 * - zwykła faktura: miesiąc daty sprzedaży (P_6), a bez niej miesiąc
 *   wystawienia (sprzedaż w dniu wystawienia);
 * - sprzedaż wcześniejsza niż wystawienie: miesiąc sprzedaży;
 * - kilka dni sprzedaży w pozycjach (P_6A), wszystkie w miesiącu wystawienia:
 *   ten miesiąc (Z-131). Kwota jest na ekranie, a plik dalej odmawia, bo ma
 *   jedno pole na datę sprzedaży (`amountsOf`);
 * - sprzedaż późniejsza niż wystawienie (faktura przed dostawą), metoda
 *   kasowa (P_16) i data sprzedaży niejasna: ODMOWA, bo okres zależy od
 *   zapłaty albo wyjątków, których FaktWay tu nie zna;
 * - faktura do paragonu (art. 109 ust. 3d), zaliczka, rozliczenie, korekta
 *   i dokumenty z importu bez pełnych danych: miesiąc wystawienia (korekta
 *   ma własną regułę D35 w generatorze).
 *
 * Okres VAT nie zastępuje dat w KPiR (PIT: art. 14 ust. 1c, inna reguła).
 * Czysta funkcja, bez bazy.
 */

import { formatIsoDatePl } from '@/lib/format/iso-date';

import { JPK_DOCUMENT_REFUSAL_PREFIX, JpkDocumentNotSupportedError, isPlainReceiptInvoice, type JpkInvoice } from './jpk-fa-generator';

export type PowodOdmowyOkresuVat = 'przed_dostawa' | 'metoda_kasowa' | 'data_niejasna';

export type OkresVatSprzedazy = { okres: string } | { odmowa: PowodOdmowyOkresuVat };

export type OkresVatWejscie = Pick<
  JpkInvoice,
  'invoiceType' | 'issueDate' | 'saleDate' | 'annotations' | 'importedSaleDateUnclear' | 'importedSaleDays' | 'ksefMarkers' | 'importedDocumentType'
>;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Rodzaje dokumentów, które idą po swoich regułach (FP, zaliczka, ROZ, korekta), a nie po dacie sprzedaży. */
const poDacieWystawienia = (inv: OkresVatWejscie) => inv.invoiceType !== 'regular' || Boolean(inv.importedDocumentType) || isPlainReceiptInvoice(inv);

/**
 * Z-131: niejasna data to tylko kilka dni sprzedaży w jednym miesiącu, tym samym co wystawienie, więc miesiąc jest pewny.
 * Pozycja bez P_6A ma datę z nagłówka albo wystawienia (`fa3ImportContent`), a obie są tu sprawdzone.
 */
export function kilkaDniWMiesiacu(inv: OkresVatWejscie): boolean {
  if (poDacieWystawienia(inv) || inv.importedSaleDateUnclear !== true || !inv.importedSaleDays?.length) return false;
  const naglowek = inv.saleDate?.trim();
  return [...inv.importedSaleDays, ...(naglowek ? [naglowek] : [])].every((d) => d.slice(0, 7) === inv.issueDate.slice(0, 7));
}

/** Miesiąc `YYYY-MM` okresu VAT faktury albo powód odmowy. */
export function okresVatSprzedazy(inv: OkresVatWejscie): OkresVatSprzedazy {
  const wystawienie = inv.issueDate.slice(0, 7);
  if (poDacieWystawienia(inv)) return { okres: wystawienie };
  if (inv.annotations?.cashMethod === true) return { odmowa: 'metoda_kasowa' };
  if (inv.importedSaleDateUnclear === true) return kilkaDniWMiesiacu(inv) ? { okres: wystawienie } : { odmowa: 'data_niejasna' };
  const data = inv.saleDate?.trim() ?? '';
  const sprzedaz = ISO_DAY.test(data) ? data.slice(0, 7) : wystawienie;
  if (sprzedaz > wystawienie) return { odmowa: 'przed_dostawa' };
  return { okres: sprzedaz };
}

/** Dni sprzedaży z pliku KSeF faktury z niejasną datą: pozycje (P_6A) i okres (OkresFa). */
export type ZakresSprzedazy = { od: string; doDnia: string };

/**
 * Czy faktura należy do okresu (miesiące `YYYY-MM` z granic pliku); odmowa też
 * „należy”, bo generator ma ją pokazać. `zakresy`: przy niejasnej dacie faktura
 * zatrzymuje każdy miesiąc, z którego może być jej sprzedaż, a nie tylko miesiąc
 * wystawienia; inaczej wcześniejszy miesiąc miałby kwotę bez niej i bez słowa.
 */
export function nalezyDoOkresuVat(
  inv: OkresVatWejscie,
  periodStart: string,
  periodEnd: string,
  zakresy: readonly ZakresSprzedazy[] = [],
): boolean {
  const wynik = okresVatSprzedazy(inv);
  if ('odmowa' in wynik) {
    // Odmowa wyłącznie wtedy, gdy faktura wpada do pliku choćby datą wystawienia albo sprzedaży.
    const dni = [inv.issueDate, inv.saleDate ?? inv.issueDate].map((d) => d.slice(0, 7));
    if (dni.some((m) => m >= periodStart.slice(0, 7) && m <= periodEnd.slice(0, 7))) return true;
    return (
      wynik.odmowa === 'data_niejasna' &&
      zakresy.some((z) => z.od.slice(0, 7) <= periodEnd.slice(0, 7) && z.doDnia.slice(0, 7) >= periodStart.slice(0, 7))
    );
  }
  return wynik.okres >= periodStart.slice(0, 7) && wynik.okres <= periodEnd.slice(0, 7);
}

/**
 * Warunki `or(...)` zapytania o faktury z wystawieniem albo sprzedażą w okresie.
 * To nadzbiór: dokładny wybór robi `nalezyDoOkresuVat`. Faktura przed dostawą ma
 * wystawienie przed okresem, a sprzedaż w nim, więc granice sprawdzamy na obu datach.
 * Faktura z niejasną datą sprzedaży wchodzi zawsze: jej dni sprzedaży są w `fa3_data`.
 */
export function filtryOkresuVat(periodStart: string, periodEnd: string): [string, string] {
  const niejasna = 'fa3_data->saleDates->>unclear.eq.true';
  return [
    `issue_date.gte.${periodStart},sale_date.gte.${periodStart},${niejasna}`,
    `issue_date.lte.${periodEnd},sale_date.lte.${periodEnd},${niejasna}`,
  ];
}

const WYJSCIE = 'JPK_V7M za ten miesiąc przygotuj z księgową albo, jeśli data sprzedaży na fakturze jest błędna, popraw ją.';

export class JpkV7mOkresVatError extends JpkDocumentNotSupportedError {
  constructor(inv: Pick<JpkInvoice, 'invoiceNumber' | 'ksefNumber' | 'issueDate' | 'saleDate'>, readonly powod: PowodOdmowyOkresuVat) {
    super(inv.invoiceNumber, inv.ksefNumber, 'ma okres VAT, którego FaktWay nie rozstrzyga.');
    const numer = `${inv.invoiceNumber}${inv.ksefNumber ? ` (KSeF ${inv.ksefNumber})` : ''}`;
    const sprzedaz = inv.saleDate ? formatIsoDatePl(inv.saleDate) : formatIsoDatePl(inv.issueDate);
    const opis: Record<PowodOdmowyOkresuVat, string> = {
      przed_dostawa:
        `faktura ${numer} jest z ${formatIsoDatePl(inv.issueDate)}, a sprzedaż z ${sprzedaz}, czyli faktura wystawiona przed dostawą. ` +
        'Okres zależy wtedy od zapłaty przed dostawą (zaliczka) i od wyjątków, których FaktWay nie zna.',
      metoda_kasowa:
        `faktura ${numer} jest rozliczana metodą kasową (P_16). Okres zależy wtedy od daty zapłaty, której FaktWay w tym pliku nie rozstrzyga.`,
      data_niejasna:
        `faktura ${numer} ma w KSeF pozycje z różnymi datami sprzedaży, okres zamiast jednej daty albo nieczytelną datę sprzedaży, ` +
        'więc FaktWay nie wie, do którego miesiąca należy.',
    };
    this.message = `${JPK_DOCUMENT_REFUSAL_PREFIX} ${opis[powod]} Plik nie powstał, żeby faktura nie trafiła do złego okresu. ${WYJSCIE} (KPiR i CSV z FaktWay działają).`;
    this.name = 'JpkV7mOkresVatError';
  }
}
