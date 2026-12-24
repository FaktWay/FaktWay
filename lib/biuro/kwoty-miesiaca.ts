/**
 * Kwoty miesiąca klienta biura (Z-023): jedna lista pozycji dla ekranów biura
 * i klienta. Funkcja czysta: niczego nie liczy, bierze pozycje z wyniku
 * `czytajTenMiesiac` (odczyt dla pracownika biura).
 *
 * - Składki społeczne i zdrowotna: kwota z terminem albo „brak” z powodem.
 *   Zero (np. ulga na start) to kwota, a brak nigdy nie jest zerem.
 * - Podatek dochodowy i VAT liczy biuro w swoim programie, więc ich kwoty nie
 *   wychodzą stąd nigdy, także gdy moduł je policzył.
 * - Składka na Fundusz Pracy nie ma zatwierdzonej reguły: kwota składek, która
 *   ją zawiera, to „brak”, a nie kwota bez niej (przelew do ZUS jest jeden).
 * - Kwota składki zdrowotnej ma `uwaga`: program pomija tylko oznaczoną
 *   sprzedaż rzeczy używanych w firmie i nie zna zawieszenia (Z-087).
 * - `termin` to dzień po przesunięciu na dzień roboczy, taki przyjmuje
 *   `biuro_zatwierdz_miesiac` (00245).
 */

import { RODZAJE_KWOT, type RodzajKwoty } from '@/lib/biuro/kwoty-zapis';
import type { DaneMiesiaca } from '@/lib/ksiegowosc/ten-miesiac-dane';

export const LICZY_PROGRAM = 'liczy Twój program';
/** To samo zdanie co w lib/ksiegowosc/zus.ts przy braku stopy; zgodność sprawdza ksiegowosc-odbior-miesiaca.test.ts. */
const BRAK_FUNDUSZU_PRACY = 'Kwoty składek społecznych nie pokazujemy, bo składka na Fundusz Pracy czeka na potwierdzenie.';
const BEZ_TERMINU = 'Nie znamy terminu tej składki, więc kwoty nie pokazujemy.';
/** Czego program nie wie o podstawie składki zdrowotnej (Z-087): ekran pokazuje to przy kwocie, a biuro sprawdza przed zatwierdzeniem. */
export const UWAGA_ZDROWOTNEJ =
  'Pominęliśmy tylko sprzedaż i koszty oznaczone jako rzeczy używane w firmie. Nie wiemy, czy była też inna taka sprzedaż ani czy działalność była w tym roku zawieszona. Jedno i drugie zmienia tę składkę.';
const BEZ_POZYCJI = 'Nie udało się policzyć tej składki, więc kwoty nie pokazujemy.';

export type PozycjaSkladki =
  /** `termin`: RRRR-MM-DD. */
  | { rodzaj: RodzajKwoty; stan: 'kwota'; kwotaGr: number; termin: string; uwaga?: string }
  | { rodzaj: RodzajKwoty; stan: 'brak'; powod: string };

export type PozycjaKlienta =
  | PozycjaSkladki
  | { rodzaj: 'podatek_dochodowy' | 'vat'; stan: 'liczy_program'; tekst: typeof LICZY_PROGRAM };

export function kwotyKlienta(dane: DaneMiesiaca): PozycjaKlienta[] {
  return [
    ...RODZAJE_KWOT.map((rodzaj) => skladka(dane, rodzaj)),
    { rodzaj: 'podatek_dochodowy', stan: 'liczy_program', tekst: LICZY_PROGRAM },
    { rodzaj: 'vat', stan: 'liczy_program', tekst: LICZY_PROGRAM },
  ];
}

function skladka(dane: DaneMiesiaca, rodzaj: RodzajKwoty): PozycjaSkladki {
  const brak = (powod: string): PozycjaSkladki => ({ rodzaj, stan: 'brak', powod });
  if (!dane.ok) return brak(dane.braki.join(' ') || BEZ_POZYCJI);
  const poz = dane.pozycje.find((p) => p.rodzaj === rodzaj);
  if (!poz) return brak(BEZ_POZYCJI);
  if (!poz.ok) return brak(poz.brak);
  // Reszta ponad część bez Funduszu Pracy to Fundusz Pracy; nieznana część też zatrzymuje kwotę.
  if (rodzaj === 'zus_spoleczne' && poz.kwotaGr !== (poz.spoleczneBezFpGr ?? 0)) return brak(BRAK_FUNDUSZU_PRACY);
  if (!poz.termin) return brak(BEZ_TERMINU);
  return { rodzaj, stan: 'kwota', kwotaGr: poz.kwotaGr, termin: poz.termin.faktyczny, ...(rodzaj === 'zdrowotna' ? { uwaga: UWAGA_ZDROWOTNEJ } : {}) };
}
