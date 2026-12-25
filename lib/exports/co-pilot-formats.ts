import { replacementForFormat } from '@/lib/exports/suspended-formats';
import type { Database } from '@/types/database';

/**
 * Formaty paczki Co-Pilota dla księgowej: wspólne dla wysyłki
 * (`lib/jobs/runners/co-pilot-monthly.ts`, przeniesione bez zmiany
 * zachowania) i karty „Księgowa” w aplikacji na telefon (M10e), która pokazuje,
 * co naprawdę wyjdzie, a nie surowy zapis ustawień.
 */

type ExportFormat = Database['public']['Enums']['export_format_enum'];

const VALID_FORMATS: readonly ExportFormat[] = [
  'jpk_fa',
  'kpir_excel',
  'comarch_optima',
  'insert_subiekt',
  'symfonia',
  'wapro',
  'csv_universal',
] as const;

function isExportFormat(v: string): v is ExportFormat {
  return (VALID_FORMATS as readonly string[]).includes(v);
}

/** Nazwy formatów w mailu do księgowej i na karcie „Księgowa” w telefonie, jak `FORMAT_OPTIONS` strony. */
const NAZWY_FORMATOW: Readonly<Record<string, string>> = {
  jpk_fa: 'JPK_FA(4)',
  kpir_excel: 'KPiR Excel',
  comarch_optima: 'Comarch Optima',
  insert_subiekt: 'Insert Subiekt',
  symfonia: 'Symfonia',
  wapro: 'Wapro Mag',
  csv_universal: 'CSV uniwersalny',
};

export function nazwaFormatuPaczki(format: string): string {
  return NAZWY_FORMATOW[format] ?? format;
}

const STATUSY_PACZKI: Readonly<Record<string, string>> = {
  failed: 'Błąd',
  generating: 'Generowanie',
  pending: 'Oczekuje',
  expired: 'Wygasłe',
};

/**
 * Napis statusu w historii paczek (strona i telefon). „Wysłane” tylko z datą
 * wysyłki: gotowy eksport bez niej mógł do nikogo nie dojść (Z-140). Data idzie
 * pierwsza, bo dawne wysyłki mają ją zapisaną także przy eksporcie bez pliku.
 */
export function etykietaPaczki(p: {
  status: string;
  emailed_at: string | null;
  export_files: readonly unknown[] | null;
}): string {
  if (p.status !== 'completed') return STATUSY_PACZKI[p.status] ?? p.status;
  if (p.emailed_at) return 'Wysłane';
  return p.export_files?.length === 0 ? 'Pusty' : 'Gotowe';
}

/**
 * Formaty z ustawień paczki. Wstrzymany format (`suspended-formats.ts`)
 * zamienia się w to, co program księgowej naprawdę importuje (Symfonia,
 * Wapro → JPK_FA; reszta → uniwersalny CSV) — ustawienia zapisane przed
 * wstrzymaniem nie mogą wysłać pliku, którego program nie przyjmie. JPK_FA
 * przechodzi dalej przez bramki gotowości i w razie odmowy staje się CSV.
 */
export function parseFormats(formats: string[] | null | undefined): ExportFormat[] {
  return [
    ...new Set(
      (formats ?? [])
        .filter(isExportFormat)
        // Symfonia/Wapro → JPK_FA (to importują), reszta wstrzymanych → CSV.
        .map((f) => replacementForFormat(f)),
    ),
  ];
}

/**
 * Bez urzędu skarbowego firmy JPK_FA odmawia (#67) — w paczce zastępuje go
 * uniwersalny CSV, więc księgowa ma faktury, a nie samą informację o braku pliku.
 */
export function formatsWithoutUnaddressedJpkFa<F extends string>(
  formats: readonly F[],
  taxOfficeCode: string | null,
): F[] {
  return taxOfficeCode ? [...formats] : formatsWithCsvInsteadOfJpkFa(formats);
}

/** JPK_FA → uniwersalny CSV (bez dubla, gdy CSV już jest w paczce). */
export function formatsWithCsvInsteadOfJpkFa<F extends string>(formats: readonly F[]): F[] {
  if (!formats.includes('jpk_fa' as F)) return [...formats];
  return [...new Set(formats.map((f) => (f === 'jpk_fa' ? ('csv_universal' as F) : f)))];
}
