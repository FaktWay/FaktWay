import { randomUUID } from 'node:crypto';

import { ListObjectsV2Command, type ListObjectsV2CommandOutput } from '@aws-sdk/client-s3';

import type { PreparedLogo } from '@/lib/pdf/logo-obraz';

import { czytajObiektLogo, usunObiektLogo, zapiszObiektLogo } from './logo';
import { getR2Client, getR2Config } from './r2-client';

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

/** Klucze wszystkich plików logo tego biura, także dawnych. Innych plików z katalogu nie podaje; błąd magazynu rzuca. */
export async function listaLogBiura(biuroId: string): Promise<string[]> {
  if (!UUID_RE.test(biuroId)) throw new Error('Invalid office id for a logo sweep');
  const { bucketName } = getR2Config();
  const klucze: string[] = [];
  let dalej: string | undefined;
  do {
    const strona: ListObjectsV2CommandOutput = await getR2Client().send(
      new ListObjectsV2Command({ Bucket: bucketName, Prefix: `biura/${biuroId}/logo/`, ContinuationToken: dalej }),
    );
    for (const { Key } of strona.Contents ?? []) {
      if (czyKluczLogoBiura(Key, biuroId)) klucze.push(Key);
    }
    dalej = strona.IsTruncated ? strona.NextContinuationToken : undefined;
  } while (dalej);
  return klucze;
}

/** Usuwa jeden plik logo tego biura. Brak pliku to sukces; klucz spoza katalogu biura i błąd magazynu rzucają. */
export async function usunLogoBiura(klucz: string, biuroId: string): Promise<void> {
  if (!czyKluczLogoBiura(klucz, biuroId)) throw new Error('Storage key is not a logo of this office');
  await usunObiektLogo(klucz);
}

/**
 * Usuwa wszystkie pliki logo biura, które znika (Z-059): także dawne, bo przy
 * zmianie logo poprzedni plik zostaje, a baza już na niego nie wskazuje.
 * Tylko klucze logo tego biura. Ponowienie jest bezpieczne; błąd magazynu rzuca.
 * Usuwanie konta z tą funkcją: `tests/unit/rodo-biuro-po-koncie.test.tsx`.
 */
export async function usunLogaBiura(biuroId: string): Promise<void> {
  for (const klucz of await listaLogBiura(biuroId)) await usunLogoBiura(klucz, biuroId);
}
