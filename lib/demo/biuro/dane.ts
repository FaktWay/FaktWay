/**
 * Stałe dane biura demo (Z-005): identyfikatory, nazwy i NIP-y 60 firm.
 *
 * Wszystko jest zmyślone i wynika z numeru firmy, bez losowania: każde
 * uruchomienie daje te same firmy. Stałe identyfikatory pozwalają też
 * dokończyć przerwane uruchomienie i usunąć tylko to, co założył skrypt.
 */

import { BIURO_DEMO_ID } from '@/lib/biuro/dane-demo';

export const BIURO_ID = BIURO_DEMO_ID;
export const KONTO_ID = '0de00000-0000-4000-8000-000000000002';
export const KONTO_EMAIL = 'biuro-demo@ksef-saas.test';
export const BIURO_NAZWA = 'Biuro Demo';

/** Dwie pozostałe osoby z biura (Z-180). Nazwiska są zmyślone, a hasło mają to samo co konto biura. */
export const PRACOWNICY_DEMO = [
  { id: '0de00000-0000-4000-8000-000000000004', email: 'biuro-demo-2@ksef-saas.test', nazwa: 'Zofia Przykładna' },
  { id: '0de00000-0000-4000-8000-000000000005', email: 'biuro-demo-3@ksef-saas.test', nazwa: 'Tadeusz Wzorek' },
] as const;

/** Konto klienta (Z-038): właściciel jednej działalności, na której pokazujemy całą drogę miesiąca. */
export const KLIENT_ID = '0de00000-0000-4000-8000-000000000003';
export const KLIENT_EMAIL = 'klient-demo@ksef-saas.test';
/** Numer tej działalności w `FIRMY_DEMO` („Remonty Gipsoria”): ryczałt, płatnik VAT, stan „czeka”. */
export const NR_KLIENTA = 6;
/** Numer spółki, do której jest plik JPK_V7M bez jednej faktury („Meblorytm”): stan „gotowy”. */
export const NR_SPOLKI_JPK = 46;

/** Profil podatkowy firm: od pierwszego dnia, który przyjmuje baza (00166). */
export const PROFIL_OD = '2026-01-01';
/** Dzień powiązania firm z biurem: przed rokiem każdego pokazu (od `PROFIL_OD`), więc przychód ryczałtu od stycznia jest znany (Z-121). */
export const POWIAZANIE_O = '2025-12-01T09:00:00Z';

/**
 * Początek NIP-u to kod urzędu, który go nadał. Kodu 999 nie ma w opublikowanych
 * spisach (ostatni to 998; sprawdzone 22.12.2026, urzędowego spisu nie ma),
 * więc NIP z poprawną sumą kontrolną nie trafia w prawdziwą firmę.
 */
export const PREFIKS_NIP = '999';

const WAGI_NIP = [6, 5, 7, 2, 3, 4, 5, 6, 7];

export type Forma = 'ryczalt' | 'skala' | 'liniowy';

export interface FirmaDemo {
  id: string;
  nip: string;
  nazwa: string;
  rodzaj: 'dzialalnosc' | 'spolka';
  /** Spółka nie ma formy opodatkowania działalności, więc nie dostaje profilu. */
  forma: Forma | null;
  /** Domyślna stawka ryczałtu w setnych procenta; tylko przy ryczałcie. */
  stawka: number | null;
}

const RYCZALT: ReadonlyArray<readonly [nazwa: string, stawka: number]> = [
  ['Kawiarnia Morelin', 300], ['Kwiaciarnia Tulivia', 300], ['Bistro Zapiekla', 300],
  ['Sklep Drobinek', 300], ['Księgarnia Szelestka', 300], ['Lodziarnia Mroźna Pestka', 300],
  ['Remonty Gipsoria', 550], ['Dachy Krokwiarz', 550], ['Posadzki Rówienka', 550],
  ['Malowanie Barwniczek', 550], ['Brukarstwo Kostkowiec', 550],
  ['Salon Fryzur Lokowisko', 850], ['Studio Paznokci Lakierka', 850], ['Pralnia Bąbelnica', 850],
  ['Szkoła Tańca Obrotka', 850], ['Fotografia Migawnik', 850], ['Serwis Rowerów Szprychowo', 850],
  ['Opieka nad Psami Merdakowo', 850], ['Warsztat Krawiecki Fastryga Plus', 850], ['Sprzątanie Miotełkowo', 850],
  ['Aplikacje Kodownik', 1200], ['Strony WWW Pikselnia', 1200], ['Usługi IT Serwerynka', 1200],
  ['Projekty Wnętrz Kątownik', 1400], ['Gabinet Fizjoterapii Prostownik', 1400],
];

const SKALA = [
  'Auto Serwis Gaźnikowo', 'Piekarnia Zakwasek', 'Stolarnia Heblarka', 'Hurtownia Pudełkowo',
  'Drukarnia Farbownik', 'Ogrody Grabinek', 'Catering Chochelka', 'Transport Paletkowo',
  'Cukiernia Kremówek', 'Ślusarstwo Zawiasik', 'Sklep Zoologiczny Karmikowo', 'Tapicernia Sprężynka',
];

const LINIOWY = [
  'Instalacje Kolanko', 'Klimatyzacja Chłodnik', 'Automatyka Przekaźnik', 'Spedycja Naczepka',
  'Agencja Reklamowa Szyldownia', 'Meble na Wymiar Szufladkowo', 'Elektryka Bezpiecznik Demo', 'Geodezja Tyczka',
];

const SPOLKI = [
  'Budotrama', 'Meblorytm', 'Logipestka', 'Softokrąg', 'Agroszyszka', 'Metalopuch', 'Drewnofala', 'Elektrokwant',
  'Medikropla', 'Pakoszelka', 'Tekstylmgła', 'Wentyliściek', 'Szkłoróżek', 'Chemolisek', 'Turystopa',
];

/** Kolejne NIP-y z puli od numeru `od`; numery, którym wychodzi cyfra kontrolna 10, są pomijane. */
export function pulaNip(ile: number, od = 1): string[] {
  const wynik: string[] = [];
  for (let n = od; wynik.length < ile; n += 1) {
    const dziewiec = `${PREFIKS_NIP}${String(n).padStart(6, '0')}`;
    const kontrolna = WAGI_NIP.reduce((suma, waga, i) => suma + waga * Number(dziewiec[i]), 0) % 11;
    if (kontrolna < 10) wynik.push(`${dziewiec}${kontrolna}`);
  }
  return wynik;
}

const OPISY: ReadonlyArray<Omit<FirmaDemo, 'id' | 'nip'>> = [
  ...RYCZALT.map(([nazwa, stawka]) => ({ nazwa, rodzaj: 'dzialalnosc' as const, forma: 'ryczalt' as const, stawka })),
  ...SKALA.map((nazwa) => ({ nazwa, rodzaj: 'dzialalnosc' as const, forma: 'skala' as const, stawka: null })),
  ...LINIOWY.map((nazwa) => ({ nazwa, rodzaj: 'dzialalnosc' as const, forma: 'liniowy' as const, stawka: null })),
  ...SPOLKI.map((nazwa) => ({ nazwa: `${nazwa} sp. z o.o.`, rodzaj: 'spolka' as const, forma: null, stawka: null })),
];

const NIPY = pulaNip(OPISY.length);

export const FIRMY_DEMO: readonly FirmaDemo[] = OPISY.map((opis, i) => ({
  ...opis,
  id: `0de00000-0000-4000-8000-${String(1001 + i).padStart(12, '0')}`,
  nip: NIPY[i]!,
}));

/** Powtarza się co 12 firm, więc każda osoba ma działalności i spółki: z 60 firm wychodzi 20, 20, 15 i 5 bez osoby. */
const KTO_PROWADZI = [
  KONTO_ID, PRACOWNICY_DEMO[0].id, PRACOWNICY_DEMO[1].id, KONTO_ID, PRACOWNICY_DEMO[0].id, null,
  KONTO_ID, PRACOWNICY_DEMO[0].id, PRACOWNICY_DEMO[1].id, KONTO_ID, PRACOWNICY_DEMO[0].id, PRACOWNICY_DEMO[1].id,
] as const;

/** Osoba prowadząca firmę z `FIRMY_DEMO` (Z-180); `null`: bez osoby. */
export const osobaFirmy = (nr: number): string | null => KTO_PROWADZI[nr % KTO_PROWADZI.length]!;
