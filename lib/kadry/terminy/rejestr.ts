import { liczba } from '@/lib/ksiegowosc/parametry/liczba';
import type { Liczba, Sekcja } from '@/lib/ksiegowosc/parametry/typy';

/**
 * Rejestr terminów kadr (plan kadr i płac, K7, inwariant I-16): dni miesiąca
 * terminów dla zaliczki PIT płatnika, składek i dokumentów ZUS oraz dokumentów
 * rocznych. Jedyne miejsce z tymi liczbami. Zasady jak w parametrach płacowych:
 * każda liczba ma źródło i datę odczytu, a sekcja pole `sprawdzila` (księgowa
 * kadrowa). Dopóki jest `null`, kalendarz nie podaje terminów, a przypomnienia
 * nie wychodzą (fail-closed: zły termin kosztowałby klienta odsetki).
 *
 * Wszystkie wpisy „z pamięci, do potwierdzenia” (decyzja agenta zamiast
 * księgowej, opis PR K7). Dzień 31 przy dokumentach rocznych znaczy „ostatni
 * dzień miesiąca” (kalendarz obcina go do długości miesiąca).
 */
export type KluczTerminuKadr =
  | 'zaliczkaPitDzien'
  | 'zusOsobaPrawnaDzien'
  | 'zusOsobaFizycznaDzien'
  | 'pit4rMiesiac'
  | 'pit4rDzien'
  | 'pit11Miesiac'
  | 'pit11Dzien';

export type TerminyKadr = Sekcja<KluczTerminuKadr>;

const ODCZYT = { odczyt: '2026-11-29' } as const;
const PIT_ZALICZKA =
  'ustawa o podatku dochodowym od osób fizycznych, art. 41 ust. 1 (zaliczka do 20. dnia miesiąca następnego); z pamięci, do potwierdzenia';
const PIT_ROCZNE =
  'ustawa o podatku dochodowym od osób fizycznych, art. 42 ust. 2 (PIT-4R do końca stycznia, PIT-11 do końca lutego); z pamięci, do potwierdzenia';
const ZUS_TERMIN =
  'ustawa o systemie ubezpieczeń społecznych, art. 47 ust. 1 (składki i dokumenty rozliczeniowe za miesiąc, w miesiącu następnym); z pamięci, do potwierdzenia';
const PRZESUNIECIE = 'Dzień wolny: termin upływa następnego dnia roboczego (art. 12 § 5 Ordynacji podatkowej, art. 47 ust. 1 ustawy o SUS), liczone w kalendarzu do przodu.';

function l(wartosc: number, jednostka: Liczba['jednostka'], zrodlo: string, uwagi?: string): Liczba {
  return liczba(wartosc, jednostka, zrodlo, 'srednia', { ...ODCZYT, ...(uwagi ? { uwagi } : {}) });
}

export const TERMINY_KADR: TerminyKadr = {
  liczby: {
    zaliczkaPitDzien: l(20, 'dzien', PIT_ZALICZKA, PRZESUNIECIE),
    zusOsobaPrawnaDzien: l(15, 'dzien', ZUS_TERMIN, 'Płatnik będący osobą prawną albo jednostką bez osobowości prawnej. Jednostki budżetowe mają inny dzień i kalendarz ich nie obsługuje.'),
    zusOsobaFizycznaDzien: l(20, 'dzien', ZUS_TERMIN, 'Pozostali płatnicy, w tym osoba fizyczna prowadząca działalność.'),
    pit4rMiesiac: l(1, 'mies', PIT_ROCZNE, 'Styczeń roku następnego.'),
    pit4rDzien: l(31, 'dzien', PIT_ROCZNE, 'Koniec stycznia.'),
    pit11Miesiac: l(2, 'mies', PIT_ROCZNE, 'Luty roku następnego.'),
    pit11Dzien: l(31, 'dzien', PIT_ROCZNE, 'Koniec lutego (obcięty do długości miesiąca).'),
  },
  sprawdzila: null,
};

export type BrakTerminow = { powod: 'brak_liczby'; liczby: string[] } | { powod: 'niesprawdzone' };

/** Powód, dla którego terminów nie wolno podawać, albo `null` (liczby kompletne i potwierdzone przez księgową). */
export function brakujaceTerminy(rejestr: TerminyKadr): BrakTerminow | null {
  const bez = Object.entries(rejestr.liczby)
    .filter(([, x]) => x.wartosc === null || !Number.isInteger(x.wartosc) || x.wartosc < 1)
    .map(([klucz]) => klucz);
  if (bez.length > 0) return { powod: 'brak_liczby', liczby: bez };
  if (rejestr.sprawdzila === null) return { powod: 'niesprawdzone' };
  return null;
}
