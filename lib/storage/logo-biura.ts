import { randomUUID } from 'node:crypto';

import type { PreparedLogo } from '@/lib/pdf/logo-obraz';

import { czytajObiektLogo, zapiszObiektLogo } from './logo';

/**
 * Logo biura rachunkowego w magazynie plików (odczyt Z-004, zapis Z-040). Klucz:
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

/**
 * Zapisuje sprawdzone logo (`prepareLogoUpload`) pod nowym kluczem w katalogu
 * biura i oddaje ten klucz. Plik pod kluczem nigdy się nie zmienia.
 */
export async function zapiszLogoBiura(biuroId: string, logo: PreparedLogo): Promise<string> {
  const klucz = `biura/${biuroId}/logo/${randomUUID()}.${logo.format === 'jpeg' ? 'jpg' : 'png'}`;
  if (!czyKluczLogoBiura(klucz, biuroId)) throw new Error('Invalid office id for a logo key');
  await zapiszObiektLogo(klucz, logo.data, logo.format, { 'biuro-id': biuroId, 'document-type': 'office-logo' });
  return klucz;
}
