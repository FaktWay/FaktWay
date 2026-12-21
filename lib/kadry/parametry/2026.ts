import { liczba } from '@/lib/ksiegowosc/parametry/liczba';
import { PIT_STAWKI_I_LIMITY, ZUS_KOMUNIKAT_2026 } from '@/lib/ksiegowosc/parametry/zrodla';
import type { ParametryKadr } from './typy';

/**
 * Parametry płacowe 2026 (K3). Wszystkie sekcje `sprawdzila: null`: żadna
 * kwota dla klienta, dopóki księgowa kadrowa ich nie potwierdzi (plan kadr,
 * sekcja 7, brama B4). Liczby ze źródłem „z pamięci” nie miały odczytu aktu
 * w tym kroku i czekają na potwierdzenie; pewność `srednia`.
 */
const PRZYPIS = { odczyt: '2026-11-29' } as const;

const PLACA_2026 = 'Rozporządzenie Rady Ministrów z 11.09.2025, Dz.U. 2025 poz. 1242 (wartość jak w parametrach księgowości)';
const SUS_ART_22 = 'ustawa o systemie ubezpieczeń społecznych, art. 22 ust. 1 i art. 18 (stopy po stronie ubezpieczonego); z pamięci, do potwierdzenia';
const SUS_ZDROWOTNA = 'ustawa o świadczeniach opieki zdrowotnej, art. 79 ust. 1 (9 % podstawy); z pamięci, do potwierdzenia';
const SUS_LIMIT =
  'ustawa o systemie ubezpieczeń społecznych, art. 19 ust. 1: trzydziestokrotność prognozowanego przeciętnego wynagrodzenia (942 000 gr z komunikatu MRPiPS, M.P. 2025 poz. 1206); z pamięci, do potwierdzenia';
const PIT_KOSZTY =
  'ustawa o podatku dochodowym od osób fizycznych, art. 22 ust. 2 (koszty zwykłe) i art. 22 ust. 9 (koszty autorskie, limit roczny); z pamięci, do potwierdzenia';
const PIT_ZRYCZALT =
  'ustawa o podatku dochodowym od osób fizycznych, art. 30 (zryczałtowany podatek od drobnych przychodów); z pamięci, do potwierdzenia';
const PIT_MLODZI = 'ustawa o podatku dochodowym od osób fizycznych, art. 21 ust. 1 pkt 148 (przychód do ukończenia 26 lat); z pamięci, do potwierdzenia';

export const PARAMETRY_KADR_2026: ParametryKadr = {
  rok: 2026,
  placa: {
    liczby: {
      minimalneWynagrodzenie: liczba(480_600, 'gr', PLACA_2026, 'wysoka', PRZYPIS),
      stawkaGodzinowaMinimalna: liczba(3_140, 'gr', PLACA_2026, 'srednia', {
        ...PRZYPIS,
        uwagi: 'Minimalna stawka godzinowa z tego samego rozporządzenia; do potwierdzenia odczytem.',
      }),
    },
    sprawdzila: null,
  },
  skladki: {
    liczby: {
      emerytalnaPracownik: liczba(976, 'pb', SUS_ART_22, 'srednia', PRZYPIS),
      rentowaPracownik: liczba(150, 'pb', SUS_ART_22, 'srednia', PRZYPIS),
      chorobowaPracownik: liczba(245, 'pb', ZUS_KOMUNIKAT_2026, 'wysoka', PRZYPIS),
      zdrowotna: liczba(900, 'pb', SUS_ZDROWOTNA, 'wysoka', PRZYPIS),
      limitPodstawyRocznej: liczba(28_260_000, 'gr', SUS_LIMIT, 'srednia', PRZYPIS),
    },
    sprawdzila: null,
  },
  podatek: {
    liczby: {
      stawkaDoProgu: liczba(1_200, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka', PRZYPIS),
      stawkaPonadProg: liczba(3_200, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka', PRZYPIS),
      prog: liczba(12_000_000, 'gr', PIT_STAWKI_I_LIMITY, 'wysoka', PRZYPIS),
      kosztyZwykle: liczba(2_000, 'pb', PIT_KOSZTY, 'srednia', PRZYPIS),
      kosztyAutorskie: liczba(5_000, 'pb', PIT_KOSZTY, 'srednia', PRZYPIS),
      limitKosztowAutorskich: liczba(12_000_000, 'gr', PIT_KOSZTY, 'srednia', PRZYPIS),
      progPrzychoduZryczaltowanego: liczba(20_000, 'gr', PIT_ZRYCZALT, 'srednia', {
        ...PRZYPIS,
        uwagi: 'Przychód do tej kwoty włącznie: silnik odmawia (zryczałtowany podatek wymaga osobnej decyzji), bo warunki zastosowania zależą od osoby.',
      }),
      limitUlgiDlaMlodych: liczba(8_552_800, 'gr', PIT_MLODZI, 'srednia', PRZYPIS),
    },
    sprawdzila: null,
  },
};
