import { readCompletePages } from '@/lib/accounting/read-complete-pages';
import { monthLabel, monthRange } from '@/lib/expenses/month';
import { okresVatWiersza, wierszWOkresieVat, type WierszOkresuVat } from '@/lib/exports/data-fetcher';
import { plural } from '@/lib/i18n/plural';
import type { PageContext } from '@/lib/supabase/page-context';
import type { KsefEnvironment } from '@/types/ksef';

/**
 * „VAT należny” Pulpitu i Przepływów w miesiącu sprzedaży (Z-089, reguły
 * R-0019-v3 i R-0101-v1), tak samo jak strona VAT, „Ten miesiąc” i plik
 * JPK_V7M. Miesiąc faktury wybiera jedno miejsce, `lib/exports/okres-vat.ts`,
 * z tych samych pól wiersza co odczyt eksportu (`lib/exports/data-fetcher.ts`).
 *
 * Faktura, której miesiąca program nie ustala (przed dostawą, metoda kasowa,
 * niejasna data), zabiera kwotę każdemu miesiącowi, który ma przez nią „brak”
 * na stronie VAT. Karta mówi o tym zdaniem (`zdanieBezVat`).
 */

/** Pola `fa3_data`, z których wynika miesiąc VAT (aliasy PostgREST, bez całego dokumentu). */
export const VAT_FA3_COLUMNS =
  'vat_annotations:fa3_data->annotations, vat_sale_dates:fa3_data->saleDates, vat_ksef_markers:fa3_data->ksefMarkers, vat_receipt:fa3_data->receipt';

const VAT_ROW_COLUMNS = `id, issue_date, sale_date, invoice_kind, invoice_type, origin, internal_number, ${VAT_FA3_COLUMNS}`;

/** Wiersz faktury sprzedaży z polami potrzebnymi do miesiąca VAT. */
export interface VatMonthRow {
  id: string;
  issue_date: string;
  sale_date?: string | null;
  invoice_kind: string | null;
  invoice_type?: string | null;
  origin?: string | null;
  internal_number?: string | null;
  vat_annotations?: unknown;
  vat_sale_dates?: unknown;
  vat_ksef_markers?: unknown;
  vat_receipt?: unknown;
}

export interface VatMonthAmounts {
  net: number;
  vat: number;
  gross: number;
}

export interface VatMonth extends VatMonthAmounts {
  /** Numery faktur, przez które miesiąc nie ma kwoty; puste: kwoty są pełne. */
  bezMiesiaca: string[];
  /** VAT faktur wystawionych w tym miesiącu, których miesiąca VAT program nie ustala. */
  nieustalonyVat: number;
}

function wierszOkresu(row: VatMonthRow): WierszOkresuVat {
  return {
    invoice_kind: row.invoice_kind,
    invoice_type: row.invoice_type ?? null,
    origin: row.origin ?? null,
    issue_date: row.issue_date,
    sale_date: row.sale_date ?? null,
    fa3_data: {
      annotations: row.vat_annotations ?? null,
      saleDates: row.vat_sale_dates ?? null,
      ksefMarkers: row.vat_ksef_markers ?? null,
      receipt: row.vat_receipt ?? null,
    },
  } as WierszOkresuVat;
}

/**
 * Kwoty faktur w miesiącach VAT `months` („RRRR-MM”). `earlier` to faktury
 * wystawione przed oknem: kwoty nie dodają (ich sprzedaż też jest sprzed okna),
 * ale faktura przed dostawą albo z niejasną datą może zabrać kwotę miesiącowi okna.
 */
export function vatMonths<T extends VatMonthRow>(
  months: readonly string[],
  rows: readonly T[],
  earlier: readonly VatMonthRow[],
  amounts: (row: T) => VatMonthAmounts,
): Map<string, VatMonth> {
  const out = new Map<string, VatMonth>(months.map((key) => [key, { net: 0, vat: 0, gross: 0, bezMiesiaca: [], nieustalonyVat: 0 }]));
  const block = (row: VatMonthRow, wiersz: WierszOkresuVat) => {
    const numer = row.internal_number?.trim() || 'bez numeru';
    for (const [key, month] of out) {
      const { from, to } = monthRange(key);
      if (wierszWOkresieVat(wiersz, from, to) && !month.bezMiesiaca.includes(numer)) month.bezMiesiaca.push(numer);
    }
  };
  for (const row of rows) {
    const wiersz = wierszOkresu(row);
    const wynik = okresVatWiersza(wiersz);
    if ('odmowa' in wynik) {
      block(row, wiersz);
      const wystawienie = out.get(row.issue_date.slice(0, 7));
      if (wystawienie) wystawienie.nieustalonyVat += amounts(row).vat;
      continue;
    }
    const month = out.get(wynik.okres);
    if (!month) continue;
    const kwoty = amounts(row);
    month.net += kwoty.net;
    month.vat += kwoty.vat;
    month.gross += kwoty.gross;
  }
  for (const row of earlier) {
    const wiersz = wierszOkresu(row);
    if ('odmowa' in okresVatWiersza(wiersz)) block(row, wiersz);
  }
  return out;
}

/**
 * Faktury wystawione przed `before`, które mogą zabrać kwotę miesiącowi od
 * `before`: sprzedaż od tego dnia albo niejasna data sprzedaży. Tylko dla
 * osobnych odczytów kart; wspólny odczyt Pulpitu ma te wiersze u siebie.
 */
export async function fetchEarlierVatRows(
  supabase: PageContext['supabase'],
  tenantId: string,
  environment: KsefEnvironment,
  before: string,
  errorMessage: string,
): Promise<VatMonthRow[]> {
  const read = (column: 'sale_date' | 'unclear') => readCompletePages<VatMonthRow>(errorMessage, (from, to) => {
    const query = supabase
      .from('invoices')
      .select(VAT_ROW_COLUMNS, { count: 'exact' })
      .eq('tenant_id', tenantId)
      .eq('direction', 'outgoing')
      .eq('ksef_status', 'accepted')
      .eq('ksef_environment', environment)
      .lt('issue_date', before);
    return (column === 'sale_date'
      ? query.gte('sale_date', before)
      : query.eq('fa3_data->saleDates->>unclear', 'true'))
      .order('id', { ascending: true })
      .range(from, to);
  });
  const [later, unclear] = await Promise.all([read('sale_date'), read('unclear')]);
  return [...later, ...unclear];
}

/** Miesiące bez kwoty VAT i numery faktur, przez które jej nie ma: „RRRR-MM” → numery. */
export type VatBezMiesiaca = Readonly<Record<string, readonly string[]>>;

/** Miesiące bez kwoty z wyniku `vatMonths`; `undefined`, gdy wszystkie mają kwotę. */
export function miesiaceBezVat(months: ReadonlyMap<string, VatMonth>): VatBezMiesiaca | undefined {
  const bez = [...months].filter(([, m]) => m.bezMiesiaca.length > 0).map(([key, m]) => [key, m.bezMiesiaca] as const);
  return bez.length > 0 ? Object.fromEntries(bez) : undefined;
}

/**
 * Jedno zdanie karty: za które miesiące nie ma VAT należnego, przez którą
 * fakturę i co zrobić. `keys` zawęża do miesięcy pokazanych na karcie.
 */
export function zdanieBezVat(bez: VatBezMiesiaca | undefined, keys?: readonly string[]): string | undefined {
  const months = Object.keys(bez ?? {}).filter((key) => !keys || keys.includes(key)).sort();
  if (!bez || months.length === 0) return undefined;
  const numery = [...new Set(months.flatMap((key) => bez[key] ?? []))];
  const okres = months.length <= 2
    ? months.map(monthLabel).join(' i ')
    : `${months.length} ${plural(months.length, ['miesiąc', 'miesiące', 'miesięcy'])} (od: ${monthLabel(months[0]!)}, do: ${monthLabel(months.at(-1)!)})`;
  const inne = numery.length - 1;
  const faktury = `faktury ${numery[0]}${inne > 0 ? ` i ${inne} ${plural(inne, ['innej', 'innych', 'innych'])}` : ''}`;
  return `Nie pokazujemy VAT należnego za ${okres}, bo miesiąc VAT ${faktury} trzeba ustalić z księgową.`;
}
