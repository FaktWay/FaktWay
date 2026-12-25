/**
 * Dokumenty miesiąca z chwili zatwierdzenia (Z-149): lista, którą zapisuje `biuro_zatwierdz_miesiac_z_dokumentami` (00287).
 * Kwota wpisana przez biuro sama się nie zmieni, gdy po zatwierdzeniu dojdzie koszt albo faktura. Z tą listą następna zmiana
 * porówna dzisiejsze dokumenty i powie biuru, co doszło, zmieniło się albo ubyło.
 */

import type { KosztKlienta, SprzedazMiesiaca } from '@/lib/biuro/miesiac-klienta-dane';

export interface DokumentyDoZapisu {
  /** Kwota brutto w walucie kosztu; `null`: nieczytelna. */
  koszty: { id: string; kwota_gr: number | null; waluta: string | null }[];
  /** Kwota netto w złotych; `null`: bez znanej kwoty w złotych. */
  sprzedaz: { id: string; kwota_gr: number | null }[];
}

/** Dokumenty z tego samego odczytu co kwoty i skrót ekranu. */
export function dokumentyDoZapisu({ koszty, faktury }: { koszty: readonly KosztKlienta[]; faktury: SprzedazMiesiaca['faktury'] }): DokumentyDoZapisu {
  return {
    koszty: koszty.map((k) => ({ id: k.id, kwota_gr: k.bruttoGr, waluta: k.waluta })),
    sprzedaz: faktury.map((f) => ({ id: f.id, kwota_gr: f.nettoGr })),
  };
}
