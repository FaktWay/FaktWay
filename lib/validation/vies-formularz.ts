import type { CachedValidationResult } from '@/lib/validation/cache';

/**
 * Ocena odpowiedzi VIES dla formularza faktury (krok 2.3, PR3a, RP-VIES-01).
 * Czysta funkcja, bez I/O. Fail-closed: „potwierdzony” tylko przy jednoznacznej,
 * aktywnej odpowiedzi VIES; brak odpowiedzi to osobny stan „brak-odpowiedzi”
 * (nie „nieaktywny”), z instrukcją co zrobić. Sama ocena niczego nie blokuje:
 * blokadę stawki 0 % WDT bez potwierdzenia dokłada kolejny PR (stawki WDT).
 */
export type StanVies = 'potwierdzony' | 'nieaktywny' | 'brak-odpowiedzi';

export interface OcenaVies {
  stan: StanVies;
  komunikat: string;
  /** Wynik z pamięci podręcznej (do 24 h), nie odpowiedź na żywo. */
  zCache: boolean;
  nazwa?: string;
}

export const KOMUNIKAT_VIES_POTWIERDZONY =
  'Numer VAT-UE jest aktywny w VIES.';
export const KOMUNIKAT_VIES_NIEAKTYWNY =
  'VIES nie potwierdza tego numeru VAT-UE. Sprawdź numer z nabywcą. Bez aktywnego numeru nie stosuje się stawki 0 % dla dostawy towarów do UE (WDT).';
export const KOMUNIKAT_VIES_BRAK_ODPOWIEDZI =
  'Nie udało się sprawdzić numeru w VIES (serwis albo państwo nabywcy nie odpowiada). To nie znaczy, że numer jest zły. Spróbuj ponownie za chwilę albo sprawdź go ręcznie w serwisie VIES przed wystawieniem faktury WDT.';

export function ocenaViesDlaFormularza(wynik: CachedValidationResult): OcenaVies {
  const zCache = wynik.fromCache === true;
  if (wynik.unavailable === true || wynik.vatStatus === 'unknown') {
    return { stan: 'brak-odpowiedzi', komunikat: KOMUNIKAT_VIES_BRAK_ODPOWIEDZI, zCache };
  }
  if (wynik.isValid === true && wynik.vatStatus === 'active') {
    return { stan: 'potwierdzony', komunikat: KOMUNIKAT_VIES_POTWIERDZONY, zCache, nazwa: wynik.legalName };
  }
  return { stan: 'nieaktywny', komunikat: KOMUNIKAT_VIES_NIEAKTYWNY, zCache };
}

export const OCENA_VIES_BRAK_ODPOWIEDZI: OcenaVies = {
  stan: 'brak-odpowiedzi',
  komunikat: KOMUNIKAT_VIES_BRAK_ODPOWIEDZI,
  zCache: false,
};
