/**
 * Stan miesiąca klientów biura: wiersz tabeli i wynik funkcji z migracji 00244 (Z-017) i 00254 (Z-060).
 *
 * Ręcznie, bo `types/database.ts` powstaje z produkcji dopiero po wgraniu
 * migracji (docs/runbooks/wgrywanie-migracji.md); ta sama zasada co w
 * `lib/biuro/db-types.ts`.
 *
 * Miesiąc to zawsze pierwszy dzień (`RRRR-MM-01`), inna wartość to błąd 22023.
 * Zapisują tylko `biuro_oznacz_dokumenty(p_tenant, p_miesiac, p_komplet)`,
 * `biuro_sprawdz_wyjatek(p_tenant, p_miesiac, p_klucz)` i
 * `biuro_cofnij_wyjatek(p_tenant, p_miesiac, p_klucze)` (00292): bez wyniku, odmowa to
 * błąd 42501 (`insufficient_role`), a cofnięcie po zatwierdzeniu to `month_approved`.
 *
 * Listę dokumentów z chwili zatwierdzenia zapisuje `biuro_zatwierdz_miesiac_z_dokumentami` (00287, Z-149), wołane przez `biuro_zatwierdz_miesiac_sprawdzony` (00292).
 *
 * `biuro_klienci_bez_dostepu()` (00257, Z-080) oddaje samą liczbę: ilu klientów
 * swojego biura zalogowany nie widzi, bo nie ma do nich dostępu.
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
  /** Dokumenty z ekranu w chwili zatwierdzenia (00287). */
  zatwierdzone_dokumenty: unknown;
  created_at: string;
}

/** Wiersz `biuro_stan_miesiaca(p_miesiac, p_ksef_environment)`; bez zapisu w `biuro_miesiace` pola miesiąca są puste. */
export interface BiuroStanMiesiacaRow
  extends Omit<BiuroMiesiacRow, 'id' | 'biuro_id' | 'miesiac' | 'created_at' | 'zatwierdzone_dokumenty'> {
  nazwa: string;
  nip: string;
  rodzaj: BiuroKlientRow['rodzaj'];
  /** Otwarte pytania do klienta, które dotyczą tego miesiąca. Panel tego nie używa: baza nie wie, że koszt bez uwag nie jest pytaniem (Z-162). */
  pytania_otwarte: number;
  /** Panel tego nie używa, tak jak `pytania_otwarte`: kształt wiersza sprawdza tylko `stan-miesiaca-odczyt.ts`. */
  najstarsze_pytanie_o: string | null;
  /** Otwarte pytania z miesięcy przed wybranym. Panel tego nie używa: „Starsze miesiące” liczy kod (`StarszeSprawy`, Z-168), bo baza nie zna pytań bez odpowiedzi. */
  starsze_pytania: number;
  /** `RRRR-MM-01`; null, gdy starszych pytań nie ma. Panel tego nie używa, tak jak `starsze_pytania`. */
  najstarszy_miesiac_pytan: string | null;
  /** Bez kosztów, o które biuro pyta klienta, i bez kopii połączonych z kosztem z KSeF. Panel tego nie używa, tak jak `pytania_otwarte`. */
  koszty_do_opisania: number;
  /** Przyjęta sprzedaż i koszty z datą wystawienia w miesiącu; sprzedaż tylko ze środowiska KSeF z argumentu. */
  dokumenty: number;
  /** Potwierdzony w środowisku z argumentu, z ważnym certyfikatem (albo bez jego daty). */
  ksef_podlaczony: boolean;
  /** Koniec certyfikatu, gdy firma jest potwierdzona, ale certyfikat wygasł; inaczej null. */
  ksef_certyfikat_wygasl_o: string | null;
}
