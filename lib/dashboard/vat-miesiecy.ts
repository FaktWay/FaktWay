import * as Sentry from '@sentry/nextjs';

import { readCompletePages } from '@/lib/accounting/read-complete-pages';
import { monthLabel, monthRange } from '@/lib/expenses/month';
import { czytajPojazdyZUe, miesiaceBezVatPojazdow, zamykaBiuro } from '@/lib/expenses/pojazd-z-ue';
import { czytajZakupyZZagranicy, miesiaceZakupu } from '@/lib/expenses/zakup-z-zagranicy';
import { fakturaDoParagonuWiersza, okresVatWiersza, wierszWOkresieVat, type WierszOkresuVat } from '@/lib/exports/data-fetcher';
import { filtryOkresuVat } from '@/lib/exports/okres-vat';
import { plural } from '@/lib/i18n/plural';
import type { PageContext } from '@/lib/supabase/page-context';
import type { Json } from '@/types/database';
import type { KsefEnvironment } from '@/types/ksef';

/**
 * „VAT należny” Pulpitu w miesiącu sprzedaży (Z-089, R-0019-v3, R-0101-v1), jak strona
 * VAT. Miesiąc faktury wybiera jedno miejsce, `lib/exports/okres-vat.ts`; faktura, której
 * miesiąca program nie ustala, zabiera kwotę miesiącom z „brakiem” na stronie VAT.
 */

/** Pola `fa3_data`, z których wynika miesiąc VAT (aliasy PostgREST, bez całego dokumentu). */
export const VAT_FA3_COLUMNS =
  'vat_annotations:fa3_data->annotations, vat_saleDates:fa3_data->saleDates, vat_ksefMarkers:fa3_data->ksefMarkers, vat_receipt:fa3_data->receipt';

export const VAT_ROW_COLUMNS = `id, issue_date, sale_date, invoice_kind, invoice_type, origin, internal_number, ${VAT_FA3_COLUMNS}`;

/** Wiersz faktury sprzedaży z polami potrzebnymi do miesiąca VAT. */
export interface VatMonthRow {
  id: string;
  issue_date: string;
  sale_date?: string | null;
  invoice_kind: string | null;
  invoice_type?: string | null;
  origin?: string | null;
  internal_number?: string | null;
  vat_annotations?: Json;
  vat_saleDates?: Json;
  vat_ksefMarkers?: Json;
  vat_receipt?: Json;
}

export interface VatMonthAmounts {
  net: number;
  vat: number;
  gross: number;
}

/** Faktura, przez którą miesiąc nie ma kwoty: numer, gdy nie wiadomo, z którego miesiąca jest jej VAT, albo faktura do paragonu (Z-142). */
export type FakturaBezVat = string | { paragon: string };

export interface VatMonth extends VatMonthAmounts {
  /** Faktury, przez które miesiąc nie ma kwoty; puste: kwoty są pełne. */
  bezMiesiaca: FakturaBezVat[];
  /** VAT faktur wystawionych w tym miesiącu, którego nie ma w `vat`: zabierają mu kwotę (`bezMiesiaca`) albo są do paragonu. Tylko dla firmy zwolnionej. */
  vatPozaKwota: number;
}

function wierszOkresu(row: VatMonthRow): WierszOkresuVat {
  return {
    invoice_kind: row.invoice_kind,
    invoice_type: row.invoice_type ?? null,
    origin: row.origin ?? null,
    issue_date: row.issue_date,
    sale_date: row.sale_date ?? null,
    fa3_data: { annotations: row.vat_annotations, saleDates: row.vat_saleDates, ksefMarkers: row.vat_ksefMarkers, receipt: row.vat_receipt },
  };
}

/**
 * Netto, VAT i brutto faktur w miesiącach VAT `months` („RRRR-MM”). `earlier` to faktury
 * wystawione przed oknem, bez kwot: każda, która należy do miesiąca okna, zabiera mu kwotę.
 * Faktura do paragonu nie zwiększa żadnej z trzech kwot albo zabiera je miesiącowi (`fakturaDoParagonu`).
 */
export function vatMonths<T extends VatMonthRow>(
  months: readonly string[],
  rows: readonly T[],
  earlier: readonly VatMonthRow[],
  amounts: (row: T) => VatMonthAmounts,
): Map<string, VatMonth> {
  const out = new Map<string, VatMonth>(months.map((key) => [key, { net: 0, vat: 0, gross: 0, bezMiesiaca: [], vatPozaKwota: 0 }]));
  const block = (row: VatMonthRow, wiersz: WierszOkresuVat) => {
    const numer = row.internal_number?.trim() || 'bez numeru';
    const paragon = fakturaDoParagonuWiersza(wiersz) !== null;
    const jest = (f: FakturaBezVat) => (paragon ? typeof f !== 'string' && f.paragon === numer : f === numer);
    for (const [key, month] of out) {
      const { from, to } = monthRange(key);
      if (wierszWOkresieVat(wiersz, from, to) && !month.bezMiesiaca.some(jest)) month.bezMiesiaca.push(paragon ? { paragon: numer } : numer);
    }
  };
  for (const row of rows) {
    const wiersz = wierszOkresu(row);
    const wynik = okresVatWiersza(wiersz);
    const paragon = fakturaDoParagonuWiersza(wiersz);
    if ('odmowa' in wynik || paragon !== null) {
      if (paragon !== 'bez_podatku') block(row, wiersz);
      const wystawienie = out.get(row.issue_date.slice(0, 7));
      if (wystawienie) wystawienie.vatPozaKwota += amounts(row).vat;
      continue;
    }
    const month = out.get(wynik.okres);
    if (!month) continue;
    const kwoty = amounts(row);
    month.net += kwoty.net;
    month.vat += kwoty.vat;
    month.gross += kwoty.gross;
  }
  for (const row of earlier) block(row, wierszOkresu(row));
  return out;
}

/**
 * Faktury wystawione przed `before`, które mogą zabrać kwotę miesiącowi od
 * `before`: sprzedaż od tego dnia albo niejasna data sprzedaży. Tylko dla
 * osobnych odczytów kart; wspólny odczyt Pulpitu ma te wiersze u siebie.
 * Faktura bez środowiska KSeF też się liczy, bo strona VAT zatrzymuje przez nią miesiąc;
 * faktur z innego środowiska Pulpit nie liczy, jak dotąd (`dashboard-ksef-environment`).
 */
export async function fetchEarlierVatRows(
  supabase: PageContext['supabase'],
  tenantId: string,
  environment: KsefEnvironment,
  before: string,
  errorMessage: string,
): Promise<VatMonthRow[]> {
  const [odPoczatku] = filtryOkresuVat(before, before);
  return readCompletePages<VatMonthRow>(errorMessage, (from, to) => supabase
    .from('invoices')
    .select(VAT_ROW_COLUMNS, { count: 'exact' })
    .eq('tenant_id', tenantId)
    .eq('direction', 'outgoing')
    .eq('ksef_status', 'accepted')
    .or(`ksef_environment.eq.${environment},ksef_environment.is.null`)
    .or(odPoczatku)
    .lt('issue_date', before)
    .order('id', { ascending: true })
    .range(from, to));
}

/** Miesiące bez kwoty VAT i faktury, przez które jej nie ma: „RRRR-MM” → faktury. */
export type VatBezMiesiaca = Readonly<Record<string, readonly FakturaBezVat[]>>;

/** Miesiące bez kwoty z wyniku `vatMonths`; `undefined`, gdy wszystkie mają kwotę. */
export function miesiaceBezVat(months: ReadonlyMap<string, VatMonth>): VatBezMiesiaca | undefined {
  const bez = [...months].filter(([, m]) => m.bezMiesiaca.length > 0).map(([key, m]) => [key, m.bezMiesiaca] as const);
  return bez.length > 0 ? Object.fromEntries(bez) : undefined;
}

// ─── Zakupy, od których VAT nalicza kupujący (Z-122) ──────────────────────

interface ZakupBezVat {
  id: string;
  dokument: string;
  /** Nie widać, czy sprzedawca jest spoza Polski (`rozpoznajZakupZZagranicy`). */
  pytanie: boolean;
}

/** Miesiące, za które strona VAT odmawia kwot przez zakup z zagranicy; `'blad'`: nie wiadomo które, więc nie ma żadnej kwoty. */
export type ZakupyBezVat = 'blad' | { zBiurem: boolean; miesiace: Readonly<Record<string, readonly ZakupBezVat[]>> };

/**
 * Samochód z innego kraju UE (Z-093, Z-095) i zakup od firmy z zagranicy (Z-101): miesiące wybierają te same funkcje, przez
 * które odmawia strona VAT. `months` od najstarszego, bez przerw. Nie rzuca, bo przychód i koszty karty od tej listy nie zależą.
 */
export async function czytajZakupyBezVat(supabase: unknown, tenantId: string, months: readonly string[]): Promise<ZakupyBezVat | null> {
  try {
    const samochody = czytajPojazdyZUe(supabase, tenantId, '0001-01-01', '9999-12-31');
    const [auta, pojazdy, zakupy] = await Promise.all([
      samochody.then((lista) => new Set(lista.map((p) => p.expenseId))),
      samochody.then((lista) => miesiaceBezVatPojazdow(supabase, tenantId, months, lista)),
      czytajZakupyZZagranicy(supabase, tenantId, monthRange(months[0]!).from, monthRange(months.at(-1)!).to),
    ]);
    const miesiace: Record<string, ZakupBezVat[]> = {};
    for (const key of months) {
      const zSamochodem = (pojazdy.get(key) ?? []).map((p) => ({ id: p.expenseId, dokument: p.dokument, pytanie: false }));
      // Samochód bywa na obu listach (dzień odbioru z odczytu) i nigdy nie jest pytaniem: pola o sprzedawcy przy nim nie ma.
      const inne = zakupy
        .filter((z) => miesiaceZakupu(z).includes(key))
        .map((z) => ({ id: z.id, dokument: z.dokument, pytanie: z.rozpoznanie === 'pytanie' && !auta.has(z.id) }));
      if (zSamochodem.length + inne.length > 0) miesiace[key] = [...zSamochodem, ...inne];
    }
    return Object.keys(miesiace).length > 0 ? { zBiurem: await zamykaBiuro(supabase, tenantId), miesiace } : null;
  } catch (error) {
    console.error('[pulpit] zakupy z zagranicy:', error);
    Sentry.captureException(error, { tags: { area: 'pulpit.vat' }, extra: { tenantId, krok: 'zakupy-z-zagranicy' } });
    return 'blad';
  }
}

/** Seria karty bez kwot VAT w miesiącach z `zakupy`; pozostałe serie bez zmian. */
export function bezVatOdZakupow<S extends { months: readonly { key: string }[]; vatSeries: (number | null)[] }>(
  series: S,
  zakupy: ZakupyBezVat | null,
): S & { zakupyBezVat?: ZakupyBezVat } {
  if (zakupy === null) return series;
  const vatSeries = series.vatSeries.map((vat, i) => (zakupy === 'blad' || zakupy.miesiace[series.months[i]!.key] ? null : vat));
  return { ...series, vatSeries, zakupyBezVat: zakupy };
}

/** „listopad 2026 i grudzień 2026” albo „3 miesiące (od: …, do: …)”. */
function okresSlownie(months: readonly string[]): string {
  return months.length <= 2
    ? months.map(monthLabel).join(' i ')
    : `${months.length} ${plural(months.length, ['miesiąc', 'miesiące', 'miesięcy'])} (od: ${monthLabel(months[0]!)}, do: ${monthLabel(months.at(-1)!)})`;
}

function zdaniaZakupow(z: ZakupyBezVat, keys?: readonly string[]): string[] {
  if (z === 'blad') return ['Nie pokazujemy VAT należnego, bo nie udało się sprawdzić zakupów z zagranicy. Ponowne otwarcie strony powtarza próbę.'];
  const pokazane = Object.keys(z.miesiace).filter((key) => !keys || keys.includes(key)).sort();
  const grupa = (pytanie: boolean) => {
    const months = pokazane.filter((key) => z.miesiace[key]!.some((k) => k.pytanie === pytanie));
    const dokumenty = new Map(months.flatMap((key) => z.miesiace[key]!).filter((k) => k.pytanie === pytanie).map((k) => [k.id, k.dokument]));
    return { okres: okresSlownie(months), numer: [...dokumenty.values()][0], inne: dokumenty.size - 1 };
  };
  const zdania: string[] = [];
  const pewne = grupa(false);
  if (pewne.numer !== undefined) {
    const koszty = `koszt ${pewne.numer}${pewne.inne > 0 ? ` i ${pewne.inne} ${plural(pewne.inne, ['inny', 'inne', 'innych'])}` : ''}`;
    zdania.push(
      `Nie pokazujemy VAT należnego za ${pewne.okres}, bo VAT od zakupu z zagranicy (${koszty}) nalicza kupujący, a FaktWay go nie liczy. ` +
      `Rozlicza go ${z.zBiurem ? 'biuro rachunkowe' : 'księgowa'}.`,
    );
  }
  const pytania = grupa(true);
  if (pytania.numer !== undefined) {
    const koszty = `przy koszcie ${pytania.numer}${pytania.inne > 0 ? ` i ${pytania.inne} ${plural(pytania.inne, ['innym', 'innych', 'innych'])}` : ''}`;
    zdania.push(
      `Nie pokazujemy VAT należnego za ${pytania.okres}, bo ${koszty} nie widać, czy sprzedawca jest spoza Polski, a wtedy VAT nalicza kupujący. ` +
      (z.zBiurem ? 'Wyjaśnia to biuro rachunkowe.' : 'Odpowiedź wybiera się przy tym koszcie, w polu „Sprzedawca spoza Polski”.'),
    );
  }
  return zdania;
}

/** Zdania pod kartą: miesiące bez kwoty przez faktury i przez zakupy z zagranicy. */
export function zdaniaBezVat(w: { vatBezMiesiaca?: VatBezMiesiaca; zakupyBezVat?: ZakupyBezVat }, keys?: readonly string[]): string | undefined {
  const faktury = zdanieBezVat(w.vatBezMiesiaca, keys);
  const zdania = [...(faktury ? [faktury] : []), ...(w.zakupyBezVat ? zdaniaZakupow(w.zakupyBezVat, keys) : [])];
  return zdania.length > 0 ? zdania.join(' ') : undefined;
}

/**
 * Zdania karty: za które miesiące nie ma VAT należnego, przez którą fakturę
 * i co zrobić; faktury do paragonu mają swoje. `keys` zawęża do miesięcy pokazanych na karcie.
 */
export function zdanieBezVat(bez: VatBezMiesiaca | undefined, keys?: readonly string[]): string | undefined {
  const pokazane = Object.entries(bez ?? {}).filter(([key]) => !keys || keys.includes(key)).sort(([a], [b]) => a.localeCompare(b));
  const grupa = (numer: (f: FakturaBezVat) => string | null) => {
    const faktury = pokazane.flatMap(([key, lista]) => lista.flatMap((f) => numer(f) ?? []).map((nr) => ({ key, nr })));
    const numery = [...new Set(faktury.map((f) => f.nr))];
    const inne = numery.length - 1;
    return numery.length === 0 ? null : {
      okres: okresSlownie([...new Set(faktury.map((f) => f.key))]),
      numery: `${numery[0]}${inne > 0 ? ` i ${inne} ${plural(inne, ['innej', 'innych', 'innych'])}` : ''}`,
    };
  };
  const bezMiesiaca = grupa((f) => (typeof f === 'string' ? f : null));
  const paragony = grupa((f) => (typeof f === 'string' ? null : f.paragon));
  const zdania = [
    ...(bezMiesiaca ? [`Nie pokazujemy VAT należnego za ${bezMiesiaca.okres}, bo miesiąc VAT faktury ${bezMiesiaca.numery} trzeba ustalić z księgową.`] : []),
    ...(paragony ? [`Nie pokazujemy VAT należnego za ${paragony.okres}, bo sprzedaż z faktury do paragonu ${paragony.numery} wykazują raporty z kasy, a FaktWay nie liczy z nich VAT. Kwotę ustala księgowa.`] : []),
  ];
  return zdania.length > 0 ? zdania.join(' ') : undefined;
}
