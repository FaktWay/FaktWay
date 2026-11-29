import type { Sprawdzenie } from '@/lib/ksiegowosc/parametry/typy';

/**
 * Parametry PIT-11 i PIT-4R (plan kadr i płac, K6): jedyne miejsce z danymi
 * schematów plików i stałymi dokumentów rocznych. FAIL-CLOSED jak parametry
 * ZUS (K5): dopóki schematu (przestrzeń nazw i wersja z XSD Ministerstwa
 * Finansów) nie ma w rejestrze ORAZ nie ma podpisu porównania z bramką
 * e-Deklaracji, plik nie powstaje (`brakujacySchematPit`); klient dostaje
 * policzone kwoty i prośbę o wpis ręczny. Ścieżka operatora: PR z plikiem
 * XSD w repo, mapowaniem elementów w `xml.ts` i podpisem w `sprawdzila`
 * (wczytanie pliku testowego robi człowiek, plan sekcja 8).
 *
 * Żadnych stawek tu nie ma: dokumenty roczne to SUMY z zatwierdzonych
 * rachunków (K4), a stawki i progi żyją w `lib/kadry/parametry/`.
 */

export type RodzajDokumentuPit = 'pit11' | 'pit4r';

export interface SchematPit {
  /** Przestrzeń nazw i wersja schematu z XSD MF; `null` = schematu w repo jeszcze nie ma. */
  przestrzenNazw: string | null;
  wersjaSchematu: string | null;
  /** Kto porównał plik z wczytaniem w bramce e-Deklaracji; `null` = nikt. */
  sprawdzila: Sprawdzenie | null;
}

export interface ParametryPit {
  rok: number;
  pit11: SchematPit;
  pit4r: SchematPit;
}

/** Liczba miesięcy w rozbiciu zaliczek PIT-4R. */
export const MIESIECY_W_ROKU = 12;

/** Długość kodu urzędu skarbowego płatnika (cztery cyfry, jak w JPK). */
export const DLUGOSC_KODU_URZEDU = 4;

const BRAK_SCHEMATU: SchematPit = { przestrzenNazw: null, wersjaSchematu: null, sprawdzila: null };

export const PARAMETRY_PIT_2026: ParametryPit = {
  rok: 2026,
  pit11: { ...BRAK_SCHEMATU },
  pit4r: { ...BRAK_SCHEMATU },
};

export const PARAMETRY_PIT: Readonly<Record<number, ParametryPit>> = {
  2026: PARAMETRY_PIT_2026,
};

export type PowodBrakuPit = 'brak_schematu' | 'niesprawdzony_schemat';

/** Brak danych schematu albo porównania z bramką blokuje wydanie pliku (nie samo liczenie). */
export function brakujacySchematPit(rejestr: Readonly<Record<number, ParametryPit>>, rok: number, dokument: RodzajDokumentuPit): PowodBrakuPit | null {
  const p = rejestr[rok];
  if (!p) return 'brak_schematu';
  const s = p[dokument];
  if (!s.przestrzenNazw || !s.wersjaSchematu) return 'brak_schematu';
  if (s.sprawdzila === null) return 'niesprawdzony_schemat';
  return null;
}
