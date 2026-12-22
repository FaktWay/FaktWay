/**
 * Stan miesiąca klientów biura: wiersz tabeli i wynik funkcji z migracji 00244 (Z-017).
 *
 * Ręcznie, bo `types/database.ts` powstaje z produkcji dopiero po wgraniu
 * migracji (docs/runbooks/wgrywanie-migracji.md); ta sama zasada co w
 * `lib/biuro/db-types.ts`.
 *
 * Miesiąc to zawsze pierwszy dzień (`RRRR-MM-01`), inna wartość to błąd 22023.
 * Zapisują tylko `biuro_oznacz_dokumenty(p_tenant, p_miesiac, p_komplet)` i
 * `biuro_sprawdz_wyjatek(p_tenant, p_miesiac, p_klucz)`: bez wyniku, odmowa to
 * błąd 42501 (`insufficient_role`).
 */

import type { BiuroKlientRow } from '@/lib/biuro/db-types';

export interface BiuroMiesiacRow {
  id: string;
  /** Biuro, które zapisało ostatnie; null, gdy je usunięto. */
  biuro_id: string | null;
  tenant_id: string;
  /** `RRRR-MM-01`. */
  miesiac: string;
  dokumenty_komplet_o: string | null;
  dokumenty_komplet_kto: string | null;
  sprawdzone_wyjatki: string[];
  zatwierdzono_o: string | null;
  zatwierdzil: string | null;
  kwoty_wyslano_o: string | null;
  created_at: string;
}

/** Wiersz `biuro_stan_miesiaca(p_miesiac)`; bez zapisu w `biuro_miesiace` pola miesiąca są puste. */
export interface BiuroStanMiesiacaRow
  extends Omit<BiuroMiesiacRow, 'id' | 'biuro_id' | 'miesiac' | 'created_at'> {
  nazwa: string;
  nip: string;
  rodzaj: BiuroKlientRow['rodzaj'];
  /** Otwarte pytania do klienta, bez względu na miesiąc, którego dotyczą. */
  pytania_otwarte: number;
  najstarsze_pytanie_o: string | null;
  koszty_do_opisania: number;
  /** Przyjęta sprzedaż i koszty z datą wystawienia w miesiącu, w każdym środowisku KSeF. */
  dokumenty: number;
  ksef_podlaczony: boolean;
}
