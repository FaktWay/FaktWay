import { PARAMETRY_KADR_2026 } from '@/lib/kadry/parametry/2026';
import { liczba, nieznana } from '@/lib/ksiegowosc/parametry/liczba';
import type { ParametryPlac } from './typy';

/**
 * Parametry listy płac 2026 (K10). Wszystkie sekcje `sprawdzila: null`: żadna
 * kwota dla klienta, dopóki księgowa kadrowa ich nie potwierdzi (plan kadr,
 * brama B4). Liczby wspólne z rachunkiem do zlecenia (płaca minimalna, stopy
 * składek pracownika, zdrowotna, limit roczny, skala PIT) bierzemy z rejestru K3,
 * żeby nie mieć dwóch źródeł tej samej wartości. Reszta „z pamięci, do
 * potwierdzenia”, pewność `srednia`; kwota wolna od potrąceń zostaje pusta.
 */
const PRZYPIS = { odczyt: '2026-11-29' } as const;
const SUS_PRACODAWCA = 'ustawa o systemie ubezpieczeń społecznych, art. 22 ust. 1 (stopy po stronie płatnika); z pamięci, do potwierdzenia';
const SUS_FP = 'ustawa o promocji zatrudnienia, art. 104 (Fundusz Pracy); ustawa o FGŚP, art. 4 (FGŚP); z pamięci, do potwierdzenia';
const PIT_PRACOWNICZE =
  'ustawa o podatku dochodowym od osób fizycznych, art. 22 ust. 2 pkt 1 i 2 (koszty pracownicze miesięczne) oraz art. 27 ust. 1b i art. 32 ust. 3 (kwota zmniejszająca według PIT-2); z pamięci, do potwierdzenia';
const KP_POTRACENIA = 'Kodeks pracy, art. 87, art. 871 i art. 91 oraz art. 108 (limity i kwota wolna); z pamięci, do potwierdzenia';

const K = PARAMETRY_KADR_2026;

export const PARAMETRY_PLAC_2026: ParametryPlac = {
  rok: 2026,
  placa: {
    liczby: { minimalneWynagrodzenie: K.placa.liczby.minimalneWynagrodzenie },
    sprawdzila: null,
  },
  skladki: {
    liczby: {
      emerytalnaPracownik: K.skladki.liczby.emerytalnaPracownik,
      rentowaPracownik: K.skladki.liczby.rentowaPracownik,
      chorobowaPracownik: K.skladki.liczby.chorobowaPracownik,
      zdrowotna: K.skladki.liczby.zdrowotna,
      limitPodstawyRocznej: K.skladki.liczby.limitPodstawyRocznej,
      emerytalnaPracodawca: liczba(976, 'pb', SUS_PRACODAWCA, 'srednia', PRZYPIS),
      rentowaPracodawca: liczba(650, 'pb', SUS_PRACODAWCA, 'srednia', PRZYPIS),
      funduszPracy: liczba(245, 'pb', SUS_FP, 'srednia', {
        ...PRZYPIS,
        uwagi: 'Zwolnienia z FP i FGŚP zależą od wieku i okoliczności; kartoteka nie ma tych danych, lista płac pokazuje ostrzeżenie.',
      }),
      fgsp: liczba(10, 'pb', SUS_FP, 'srednia', PRZYPIS),
    },
    sprawdzila: null,
  },
  podatek: {
    liczby: {
      stawkaDoProgu: K.podatek.liczby.stawkaDoProgu,
      stawkaPonadProg: K.podatek.liczby.stawkaPonadProg,
      prog: K.podatek.liczby.prog,
      kosztyPracowniczeZwykle: liczba(25_000, 'gr', PIT_PRACOWNICZE, 'srednia', PRZYPIS),
      kosztyPracowniczePodwyzszone: liczba(30_000, 'gr', PIT_PRACOWNICZE, 'srednia', PRZYPIS),
      kwotaZmniejszajacaMiesieczna: liczba(30_000, 'gr', PIT_PRACOWNICZE, 'srednia', {
        ...PRZYPIS,
        uwagi: 'Roczna kwota zmniejszająca podzielona na dwanaście miesięcy; stosowana przy złożonym PIT-2.',
      }),
      limitUlgiDlaMlodych: K.podatek.liczby.limitUlgiDlaMlodych,
    },
    sprawdzila: null,
  },
  potracenia: {
    liczby: {
      limitAlimenty: liczba(6_000, 'pb', KP_POTRACENIA, 'srednia', { ...PRZYPIS, uwagi: 'Trzy piąte wynagrodzenia po odliczeniach.' }),
      limitInne: liczba(5_000, 'pb', KP_POTRACENIA, 'srednia', { ...PRZYPIS, uwagi: 'Połowa wynagrodzenia po odliczeniach.' }),
      limitKary: liczba(3_333, 'pb', KP_POTRACENIA, 'srednia', { ...PRZYPIS, uwagi: 'Jedna trzecia, zaokrąglona w dół na korzyść pracownika.' }),
      kwotaWolna: nieznana('gr', 'Kwota wolna od potrąceń (płaca minimalna po odliczeniach) do wpisania przez księgową kadrową razem z podpisem sekcji.'),
    },
    sprawdzila: null,
  },
};
