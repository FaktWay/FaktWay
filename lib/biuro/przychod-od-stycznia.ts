/**
 * Czy w FaktWay jest przychód ryczałtu od 1 stycznia (Z-121). Od niego zależy próg
 * składki zdrowotnej (R-0041-v1), a biuro, które zaczyna w trakcie roku, ma w programie
 * tylko jego część. Funkcja czysta; dane czyta `czytajWyliczenie` w `miesiac-klienta-dane.ts`,
 * a o kwocie rozstrzyga `kwotyKlienta`.
 */

import { domyslnyMiesiacBiura } from '@/lib/biuro/stan-miesiaca';

export interface PrzychodNiepewny {
  stan: 'niepewny';
  rok: string;
  /** Pierwszy miesiąc, który biuro rozlicza w FaktWay, RRRR-MM. */
  odMiesiaca: string;
  /** Klucz potwierdzenia w `biuro_miesiace.sprawdzone_wyjatki`. */
  klucz: string;
}

export type PrzychodOdStycznia =
  /** Biuro prowadzi firmę od stycznia, firma nie działała wcześniej, biuro potwierdziło przychód albo forma inna niż ryczałt. */
  | { stan: 'znany'; /** Co potwierdziło biuro; bez pola potwierdzenia nie było trzeba. Potrzebne tylko do „Cofnij” (Z-147), którego nie ma, gdy w tym roku jest już zatwierdzony miesiąc. */ potwierdzony?: PrzychodNiepewny; rokZatwierdzony?: boolean }
  | { stan: 'nieodczytany' }
  | PrzychodNiepewny;

/**
 * `powiazanoO`: `biuro_klienci.created_at`. `startDzialalnosci`: `tenants.business_started_on`; bez daty przyjmujemy,
 * że firma działała, zanim przyszła do biura. Zła data powiązania rzuca.
 *
 * W kluczu jest biuro, bo wiersz miesiąca przechodzi na następne biuro razem ze sprawdzonymi wyjątkami (00244), a cudze
 * potwierdzenie nic nie daje. Pierwszy miesiąc jest po to, żeby po ponownym powiązaniu firmy trzeba było potwierdzić jeszcze raz.
 */
export function poczatekPrzychodu(o: { miesiac: string; biuroId: string; powiazanoO: string; startDzialalnosci: string | null }): Exclude<PrzychodOdStycznia, { stan: 'nieodczytany' }> {
  const rok = o.miesiac.slice(0, 4);
  const odMiesiaca = domyslnyMiesiacBiura(new Date(o.powiazanoO));
  const dzialalaWczesniej = o.startDzialalnosci === null || o.startDzialalnosci < `${odMiesiaca}-01`;
  if (odMiesiaca <= `${rok}-01` || !dzialalaWczesniej) return { stan: 'znany' };
  return { stan: 'niepewny', rok, odMiesiaca, klucz: `przychod-od-stycznia:${rok}:${odMiesiaca}:${o.biuroId}` };
}
