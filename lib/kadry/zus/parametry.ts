import { liczba } from '@/lib/ksiegowosc/parametry/liczba';
import type { Sekcja, Sprawdzenie } from '@/lib/ksiegowosc/parametry/typy';

/**
 * Parametry ZUS RCA i DRA (plan kadr i płac, K5, I-4): jedyne miejsce z liczbami
 * i danymi schematu pliku dla e-Płatnika. FAIL-CLOSED jak parametry K3: dopóki
 * `sprawdzila` jest `null` albo brakuje liczby czy danych schematu, plik nie
 * powstaje (`brakujaceZus`). Ścieżka operatora: PR z plikiem roku po
 * porównaniu z e-Płatnikiem (konto płatnika, robi człowiek, plan sekcja 8)
 * i podpisem księgowej kadrowej.
 *
 * Stopy w punktach bazowych (1 pb = 0,01 %). Wartości poniżej są „z pamięci,
 * do potwierdzenia”: nie miały odczytu aktu w tym kroku.
 */

export type KluczPlatnika = 'emerytalnaPlatnik' | 'rentowaPlatnik' | 'wypadkowa' | 'funduszPracy' | 'fgsp';

export interface SchematKedu {
  /** Przestrzeń nazw i wersja schematu z XSD ZUS; `null` = schematu w repo jeszcze nie ma. */
  przestrzenNazw: string | null;
  wersjaSchematu: string | null;
  /** Kod tytułu ubezpieczenia zleceniobiorcy, jedyny tytuł; `null` = niepotwierdzony. */
  kodTytuluZlecenieJedyny: string | null;
  /** Kto porównał plik z wczytaniem w e-Płatniku; `null` = nikt. */
  sprawdzila: Sprawdzenie | null;
}

export interface ParametryZus {
  rok: number;
  /** Stopy składek finansowanych przez płatnika (od podstawy składek na ubezpieczenia społeczne). */
  platnik: Sekcja<KluczPlatnika>;
  kedu: SchematKedu;
}

/** Deklaracja XML pliku (kodowanie i wersja składni XML, nie schematu ZUS). */
export const NAGLOWEK_XML = '<?xml version="1.0" encoding="UTF-8"?>';

/** Ile zatwierdzonych rachunków roku wczytuje jedno generowanie; powyżej: odmowa, nie ucięcie. */
export const LIMIT_RACHUNKOW_ROKU = 5_000;

/** Rozmiar strony odczytu rachunków roku (połowa limitu odpowiedzi PostgREST). */
export const STRONA_RACHUNKOW = 500;

/** Długość NIP płatnika w pliku: dziesięć cyfr, bez myślników i prefiksu kraju. */
export const DLUGOSC_NIP = 10;

const PRZYPIS = { odczyt: '2026-11-29' } as const;
const SUS_PLATNIK = 'ustawa o systemie ubezpieczeń społecznych, art. 22 ust. 1 i art. 18 (stopy po stronie płatnika); z pamięci, do potwierdzenia';
const SUS_WYPADKOWA = 'ustawa o systemie ubezpieczeń społecznych, art. 28; z pamięci, do potwierdzenia';
const FP_FGSP = 'ustawa o promocji zatrudnienia, art. 104 (FP) i ustawa o FGŚP, art. 3 (FGŚP); z pamięci, do potwierdzenia';

export const PARAMETRY_ZUS_2026: ParametryZus = {
  rok: 2026,
  platnik: {
    liczby: {
      emerytalnaPlatnik: liczba(976, 'pb', SUS_PLATNIK, 'srednia', PRZYPIS),
      rentowaPlatnik: liczba(650, 'pb', SUS_PLATNIK, 'srednia', PRZYPIS),
      wypadkowa: liczba(167, 'pb', SUS_WYPADKOWA, 'niska', {
        ...PRZYPIS,
        uwagi: 'Stawka domyślna; płatnik z dużą liczbą ubezpieczonych ma własną stawkę z decyzji ZUS. Potwierdzić dla firmy przed włączeniem.',
      }),
      funduszPracy: liczba(245, 'pb', FP_FGSP, 'srednia', {
        ...PRZYPIS,
        uwagi: 'Należy się, gdy podstawa w miesiącu osiąga minimalne wynagrodzenie; wyjątki (wiek, inny tytuł) poza zakresem pliku.',
      }),
      fgsp: liczba(10, 'pb', FP_FGSP, 'srednia', PRZYPIS),
    },
    sprawdzila: null,
  },
  kedu: {
    przestrzenNazw: null,
    wersjaSchematu: null,
    kodTytuluZlecenieJedyny: null,
    sprawdzila: null,
  },
};

export const PARAMETRY_ZUS: Readonly<Record<number, ParametryZus>> = {
  2026: PARAMETRY_ZUS_2026,
};

export type PowodBrakuZus =
  | 'brak_roku'
  | 'brak_liczby'
  | 'niesprawdzone_skladki'
  | 'brak_schematu'
  | 'niesprawdzony_schemat';

/** Pierwszy brak blokujący deklarację albo `null`, gdy parametry składek są kompletne i potwierdzone. */
export function brakujaceSkladkiZus(rejestr: Readonly<Record<number, ParametryZus>>, rok: number): PowodBrakuZus | null {
  const p = rejestr[rok];
  if (!p) return 'brak_roku';
  const bez = Object.values(p.platnik.liczby).some((l) => l.wartosc === null || !Number.isInteger(l.wartosc) || l.wartosc < 0);
  if (bez) return 'brak_liczby';
  if (p.platnik.sprawdzila === null) return 'niesprawdzone_skladki';
  return null;
}

/** Brak danych schematu albo porównania z e-Płatnikiem blokuje wydanie pliku (nie samo liczenie). */
export function brakujacySchematZus(p: ParametryZus): PowodBrakuZus | null {
  const k = p.kedu;
  if (!k.przestrzenNazw || !k.wersjaSchematu || !k.kodTytuluZlecenieJedyny) return 'brak_schematu';
  if (k.sprawdzila === null) return 'niesprawdzony_schemat';
  return null;
}
