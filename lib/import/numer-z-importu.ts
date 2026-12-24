import { dekodujOdwolaniaXml } from '@/lib/xml/odwolania-znakow';

interface WierszZNumerem {
  internal_number: string | null;
  // Wymagane: zapytanie bez tych kolumn ma nie przejść typów, a nie po cichu dać numer dosłowny.
  origin: string | null;
  notes: string | null;
}

/**
 * Import sprzed Z-013 zapisał numer faktury dosłownie („FV&#47;1”), a KSeF i ponowny
 * plik podają „FV/1”. Zwraca numer rozkodowany, a `null`, gdy zapis nie ma odwołań
 * albo faktura nie jest z importu: numeru wpisanego ręcznie nie dekodujemy.
 *
 * Importy między migracją 00065 a zapisem `origin` w silniku mają 'app' i ślad tylko
 * w `notes`. Notatkę klient może zmienić, więc `ksef_import` i `file_import` wystarczą same.
 */
export function dawnyNumerZImportu(row: WierszZNumerem): string | null {
  if (!row.internal_number?.includes('&#')) return null;
  const zImportu = row.origin === 'ksef_import' || row.origin === 'file_import' || row.notes?.startsWith('[import]');
  return zImportu ? dekodujOdwolaniaXml(row.internal_number).trim() : null;
}

/** Numer do JPK, eksportów i kontroli: taki, jaki stoi na fakturze, także przy dawnym zapisie w bazie. */
export function numerDokumentu(row: WierszZNumerem): string | null {
  return dawnyNumerZImportu(row) || row.internal_number;
}
