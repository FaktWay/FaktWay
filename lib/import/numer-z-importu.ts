import { dekodujOdwolaniaXml } from '@/lib/xml/odwolania-znakow';

interface WierszZNumerem {
  internal_number: string | null;
  // Wymagane: zapytanie bez tych kolumn ma nie przejść typów.
  origin: string | null;
  notes: string | null;
}

/**
 * Import sprzed Z-013 zapisał numer faktury dosłownie („FV&#47;1”), a KSeF i ponowny
 * plik podają „FV/1”. Zwraca numer rozkodowany, a `null`, gdy zapis nie ma odwołań
 * albo faktura nie jest z importu: numeru wpisanego ręcznie nie dekodujemy.
 * Tylko do rozpoznania tej samej faktury; do plików i ewidencji służy `numerDokumentu`.
 *
 * Importy między migracją 00065 a zapisem `origin` w silniku mają 'app' i ślad tylko
 * w `notes`. Notatkę klient może zmienić, więc `ksef_import` i `file_import` wystarczą same.
 */
export function dawnyNumerZImportu(row: WierszZNumerem): string | null {
  if (!row.internal_number?.includes('&#')) return null;
  const zImportu = row.origin === 'ksef_import' || row.origin === 'file_import' || row.notes?.startsWith('[import]');
  return zImportu ? dekodujOdwolaniaXml(row.internal_number).trim() : null;
}

/**
 * Znacznik w śladzie importu (`fa3_data.import`): numer jest taki jak w dokumencie, więc „&#47;” to jego prawdziwa
 * część. Zapisuje go każdy import od Z-108 i zadanie, które poprawia dawne numery (`runners/numery-z-importu.ts`).
 */
export const NUMER_ROZKODOWANY = 'numerRozkodowany';

/**
 * Numer z oryginału KSeF, zapisany przy uzupełnieniu faktury z dawnym zapisem numeru
 * (`backfillImportedContent`), obok niezmienionego `internal_number`.
 */
export const NUMER_Z_ORYGINALU = 'numerZOryginalu';
/** Ten numer w odczycie faktury bez całego `fa3_data`. */
export const KOLUMNA_NUMERU_Z_ORYGINALU = `numer_z_oryginalu:fa3_data->>${NUMER_Z_ORYGINALU}` as const;

export function numerZOryginalu(fa3: unknown): string | null {
  const numer = fa3 && typeof fa3 === 'object' && !Array.isArray(fa3) ? (fa3 as Record<string, unknown>)[NUMER_Z_ORYGINALU] : null;
  return typeof numer === 'string' && numer ? numer : null;
}

/**
 * Numer do JPK, eksportów i kontroli. Tylko potwierdzony oryginałem: „&#47;” zapisane po
 * Z-013 to prawdziwa część numeru, więc z samego zapisu i pochodzenia nic tu nie zgadujemy.
 * Uzupełnienie dotyczy tylko `ksef_import`, więc przy innym pochodzeniu dopisany klucz się nie liczy.
 */
export function numerDokumentu(row: { internal_number: string | null; origin: string | null; numer_z_oryginalu: string | null }): string | null {
  return (row.origin === 'ksef_import' && row.numer_z_oryginalu) || row.internal_number;
}
