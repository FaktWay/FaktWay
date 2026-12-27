/**
 * Wiersze tabel biura i wyniki funkcji z migracji 00243 (Z-003).
 *
 * Ręcznie, bo `types/database.ts` powstaje z produkcji dopiero po wgraniu
 * migracji (docs/runbooks/wgrywanie-migracji.md); ta sama zasada co w
 * `lib/flo/db-types.ts`.
 *
 * Wszystkie trzy tabele czyta tylko pracownik biura (RLS). Członek firmy
 * klienta woła `biuro_mojej_firmy()`. Zapisuje tylko funkcja z kontrolą roli
 * `biuro_zmien_dane(p_biuro, p_nazwa, p_logo_storage_key)`: bez wyniku, odmowa
 * to błąd 42501 (`insufficient_role`), zła nazwa albo klucz logo to 23514, a
 * nazwa null to 23502.
 */

export interface BiuroRow {
  id: string;
  nazwa: string;
  /** `biura/<id biura>/logo/<uuid>.png|jpg` albo null (bez logo). */
  logo_storage_key: string | null;
  demo: boolean;
  created_at: string;
}

export interface BiuroPracownikRow {
  id: string;
  biuro_id: string;
  user_id: string;
  rola: 'wlasciciel' | 'pracownik';
  created_at: string;
}

export interface BiuroKlientRow {
  id: string;
  biuro_id: string;
  tenant_id: string;
  rodzaj: 'dzialalnosc' | 'spolka';
  created_at: string;
  /** Nazwy aut klienta, od 0 do 5 (00290). Zapisuje je tylko `biuro_zapisz_auta`. */
  auta: string[];
  /** Kto w biurze prowadzi klienta (00300); `null`: bez osoby. Zapisuje tylko `biuro_przypisz_osobe`. */
  osoba: string | null;
}

/** Wynik `biuro_mojej_firmy()`: jeden wiersz albo pusta lista (firma bez biura). */
export type BiuroFirmyRow = Pick<BiuroRow, 'nazwa' | 'logo_storage_key'>;

/** Wynik `biuro_klienta(p_tenant)` (00246): jeden wiersz albo pusta lista (firma bez biura albo cudza). */
export type BiuroKlientaRow = BiuroFirmyRow & { biuro_id: BiuroRow['id'] };
