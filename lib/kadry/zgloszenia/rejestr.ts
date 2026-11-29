import { liczba } from '@/lib/ksiegowosc/parametry/liczba';
import type { Liczba, Sprawdzenie } from '@/lib/ksiegowosc/parametry/typy';

/**
 * Rejestr zgłoszeń do ZUS (plan kadr i płac, K11, inwarianty I-3 i I-4):
 * jedyne miejsce z terminem zgłoszenia i kodem tytułu ubezpieczenia
 * pracownika. Zasady jak w pozostałych rejestrach kadr: każdy wpis ma źródło i
 * datę odczytu, a rejestr pole `sprawdzila` (księgowa kadrowa). Dopóki jest
 * `null`, zgłoszenia nie powstają (fail-closed): zły kod tytułu albo termin
 * kosztowałby klienta korektę i odsetki.
 *
 * Wpisy „z pamięci, do potwierdzenia” (decyzja agenta zamiast księgowej, opis
 * PR K11). Kod tytułu obejmuje cztery pierwsze cyfry kodu ubezpieczenia z
 * formularza ZUA; pozostałe pola kodu (stopień niepełnosprawności, skrócony
 * czas pracy) klient uzupełnia w e-Płatniku, bo wynikają z danych, których
 * kartoteka nie przechowuje.
 */
export interface WpisTekstowy {
  /** `null` = niepotwierdzony; zgłoszenie z niego nie powstaje. */
  wartosc: string | null;
  zrodlo: string;
  /** Kiedy źródło przeczytano, RRRR-MM-DD. */
  odczyt: string;
  uwagi?: string;
}

export interface RejestrZgloszenZus {
  /** Termin zgłoszenia i wyrejestrowania, w dniach od zdarzenia. */
  terminDni: Liczba;
  /** Kod tytułu ubezpieczenia pracownika (umowa o pracę, każdy rodzaj i wymiar etatu). */
  kodTytuluPracownik: WpisTekstowy;
  sprawdzila: Sprawdzenie | null;
}

const ODCZYT = '2026-11-29';
const ZRODLO_TERMIN =
  'ustawa o systemie ubezpieczeń społecznych, art. 36 ust. 1 (zgłoszenie do ubezpieczeń i wyrejestrowanie w ciągu siedmiu dni); z pamięci, do potwierdzenia';
const ZRODLO_KOD =
  'rozporządzenie w sprawie szczegółowego zakresu danych w zgłoszeniach i dokumentach rozliczeniowych oraz instrukcja wypełniania formularza ZUS ZUA (kod tytułu ubezpieczenia pracownika); z pamięci, do potwierdzenia';

export const REJESTR_ZGLOSZEN_ZUS: RejestrZgloszenZus = {
  terminDni: liczba(7, 'dzien', ZRODLO_TERMIN, 'srednia', {
    odczyt: ODCZYT,
    uwagi: 'Dni kalendarzowe od powstania obowiązku ubezpieczenia albo od jego ustania; termin przypadający na dzień wolny upływa następnego dnia roboczego.',
  }),
  kodTytuluPracownik: {
    wartosc: '0110',
    zrodlo: ZRODLO_KOD,
    odczyt: ODCZYT,
    uwagi: 'Tylko pracownik. Zbieg tytułów (np. drugi etat, emeryt, uczeń) zmienia kod i wymaga osobnej decyzji księgowej; kartoteka ich jeszcze nie rozróżnia.',
  },
  sprawdzila: null,
};
