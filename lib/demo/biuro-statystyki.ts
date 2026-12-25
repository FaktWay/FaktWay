import type { StanKlienta } from '@/lib/biuro/stan-miesiaca';
import { najblizszyTermin, opisTerminu } from '@/lib/dashboard/moi-klienci';
import { addDaysToIsoDate } from '@/lib/format/warsaw-date';

/**
 * Statystyki biura demo (Z-039). Pomiaru czasu i podziału pracy jeszcze nie ma,
 * więc liczby są stałe i zmyślone, a ekran pisze nad nimi „Liczby przykładowe”.
 * Prawdziwe są tylko daty terminów: biorą się z kalendarza, bo zmyślona data
 * wprowadzałaby w błąd. Zgodność sum pilnuje `tests/unit/biuro-statystyki.test.tsx`.
 */

const DNI_TERMINOW = 14;
const DZIALALNOSCI = 48;
const SPOLKI = 12;
/** Tyle działalności z zestawu rozlicza VAT. */
const PODATNICY_VAT = 36;

/** Nazwy jak w filtrze na ekranie „Klienci”; `Record` wymusza komplet stanów. Przykład to zakończony i sprawdzony miesiąc, więc bez „trwa” i „nieznany”. */
const ETAPY: Readonly<Record<Exclude<StanKlienta, 'trwa' | 'nieznany' | 'bez_ksef'>, { nazwa: string; klienci: number }>> = {
  brak_dokumentow: { nazwa: 'Brak dokumentów', klienci: 4 },
  do_decyzji: { nazwa: 'Do decyzji', klienci: 9 },
  do_ponownego: { nazwa: 'Do ponownego zatwierdzenia', klienci: 1 },
  czeka: { nazwa: 'Czeka na klienta', klienci: 10 },
  gotowy: { nazwa: 'Gotowy', klienci: 11 },
  do_wyslania: { nazwa: 'Do wysłania', klienci: 1 },
  zatwierdzony: { nazwa: 'Zatwierdzony', klienci: 24 },
};

const ZESPOL = [
  { nazwa: 'Pracownik 1', klienci: 18, zatwierdzone: 8 },
  { nazwa: 'Pracownik 2', klienci: 16, zatwierdzone: 7 },
  { nazwa: 'Pracownik 3', klienci: 14, zatwierdzone: 5 },
  { nazwa: 'Pracownik 4', klienci: 12, zatwierdzone: 4 },
] as const;

const CZAS = [
  { nazwa: 'Działalności', klienci: DZIALALNOSCI, minutNaKlienta: 40 },
  { nazwa: 'Spółki', klienci: SPOLKI, minutNaKlienta: 90 },
] as const;

export interface TerminPrzykladowy {
  /** Prawdziwy termin z kalendarza, RRRR-MM-DD. */
  data: string;
  nazwa: string;
  /** Liczba przykładowa. */
  klienci: number;
}

export interface StatystykiBiura {
  klienci: number;
  zatwierdzone: number;
  sredniCzasMin: number;
  etapy: readonly { nazwa: string; klienci: number }[];
  zespol: readonly { nazwa: string; klienci: number; zatwierdzone: number }[];
  czas: readonly { nazwa: string; klienci: number; minutNaKlienta: number }[];
  /** `null`: kalendarz nie ma wszystkich dat na ten czas. */
  terminy: readonly TerminPrzykladowy[] | null;
}

/**
 * Terminy działalności od `dzis` do czternastego dnia włącznie. `null`, gdy kalendarz
 * nie zna dat do końca tego okna: niepełna lista wyglądałaby jak pełna.
 */
export function terminyPrzykladowe(dzis: string): TerminPrzykladowy[] | null {
  const ostatni = addDaysToIsoDate(dzis, DNI_TERMINOW);
  if (ostatni === null) return null;
  const wynik: TerminPrzykladowy[] = [];
  let od: string | null = dzis;
  while (od !== null && od <= ostatni) {
    const termin = najblizszyTermin(od, { vat: true });
    if (termin === null) return null;
    const { data, rodzaje } = termin;
    if (data > ostatni) break;
    const bezVat = rodzaje.filter((r) => r !== 'vatJpk');
    if (bezVat.length > 0) wynik.push({ data, nazwa: opisTerminu(bezVat), klienci: DZIALALNOSCI });
    if (rodzaje.includes('vatJpk')) wynik.push({ data, nazwa: opisTerminu(['vatJpk']), klienci: PODATNICY_VAT });
    od = addDaysToIsoDate(data, 1);
  }
  return wynik;
}

export function statystykiPrzykladowe(dzis: string): StatystykiBiura {
  const klienci = DZIALALNOSCI + SPOLKI;
  return {
    klienci,
    zatwierdzone: ETAPY.zatwierdzony.klienci,
    sredniCzasMin: CZAS.reduce((suma, c) => suma + c.klienci * c.minutNaKlienta, 0) / klienci,
    etapy: Object.values(ETAPY),
    zespol: ZESPOL,
    czas: CZAS,
    terminy: terminyPrzykladowe(dzis),
  };
}
