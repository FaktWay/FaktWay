/**
 * Biuro, które prowadzi firmę (Z-004): nazwa i klucz logo. Jedno źródło dla
 * panelu, powiadomień i API aplikacji.
 *
 * Czyta funkcja `biuro_klienta(p_tenant)` (00246), zawsze dla firmy podanej
 * wprost. `db` to klient z sesji użytkownika (wynik tylko dla aktywnego członka
 * tej firmy) albo klient administracyjny zadań w tle.
 */

import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import { czyKluczLogoBiura } from '@/lib/storage/logo-biura';

import type { BiuroKlientaRow } from './db-types';

export interface BiuroKlienta {
  biuroId: string;
  nazwa: string;
  /** Klucz pliku w magazynie (`czytajLogoBiura`) albo null, gdy biuro nie ma logo. */
  logoKlucz: string | null;
}

function poprawnyWiersz(w: unknown): w is BiuroKlientaRow {
  const r = w as Partial<BiuroKlientaRow> | null;
  return typeof r?.biuro_id === 'string' && typeof r.nazwa === 'string' && r.nazwa !== '';
}

/**
 * `null` znaczy: firma nie ma biura albo flaga `biuroEnabled` jest wyłączona
 * (także bez wiersza). Błąd odczytu flagi albo bazy rzuca, żeby awaria nie
 * wyglądała jak „firma bez biura”.
 */
export async function czytajBiuroKlienta(db: KlientRpc, tenantId: string): Promise<BiuroKlienta | null> {
  if (!(await getGlobalFlagForExecution('biuroEnabled'))) return null;

  const { data, error } = await db.rpc('biuro_klienta', { p_tenant: tenantId });
  if (error || !Array.isArray(data) || data.length > 1 || !data.every(poprawnyWiersz)) {
    console.error('[biuro] biuro firmy:', error?.message ?? 'odpowiedź poza kształtem z 00246');
    throw new Error('Nie udało się odczytać biura firmy');
  }
  const wiersz = data[0];
  if (!wiersz) return null;

  let logoKlucz = wiersz.logo_storage_key ?? null;
  if (logoKlucz !== null && !czyKluczLogoBiura(logoKlucz, wiersz.biuro_id)) {
    // Bez klucza w logu. Baza ma na to CHECK, więc to znak, że coś go obeszło.
    console.warn('[biuro] klucz logo spoza katalogu biura, biuro bez logo', { biuroId: wiersz.biuro_id });
    logoKlucz = null;
  }
  return { biuroId: wiersz.biuro_id, nazwa: wiersz.nazwa, logoKlucz };
}
