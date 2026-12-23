import { czytajObiektLogo } from './logo';

/**
 * Logo biura rachunkowego w magazynie plików (Z-004), odczyt. Klucz:
 * `biura/<id biura>/logo/<uuid>.png|jpg`; ten sam wzór pilnuje CHECK
 * `biura_logo_storage_key_check` (00243). Wzorem jest logo firmy (`logo.ts`).
 */

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_RE = new RegExp(`^${UUID}$`);
const NAZWA_RE = new RegExp(`^${UUID}\\.(?:png|jpg)$`);

/** Klucz logo tego biura: jego katalog `logo/`, nazwa z UUID i rozszerzeniem PNG albo JPEG. */
export function czyKluczLogoBiura(klucz: unknown, biuroId: string): klucz is string {
  if (typeof klucz !== 'string' || !UUID_RE.test(biuroId)) return false;
  const katalog = `biura/${biuroId}/logo/`;
  return klucz.startsWith(katalog) && NAZWA_RE.test(klucz.slice(katalog.length));
}

/**
 * Plik logo albo `null`, gdy biuro nie ma logo (bez zapytania do magazynu) albo
 * pliku nie ma. Klucz spoza katalogu biura i awaria magazynu rzucają.
 */
export async function czytajLogoBiura(klucz: string | null, biuroId: string): Promise<Buffer | null> {
  if (klucz === null) return null;
  // Celowo bez klucza i biura w treści (jak w logo.ts).
  if (!czyKluczLogoBiura(klucz, biuroId)) throw new Error('Storage key is not a logo of this office');
  return czytajObiektLogo(klucz);
}
