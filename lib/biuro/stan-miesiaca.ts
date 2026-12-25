/**
 * Stan miesiąca klientów biura (Z-019, Z-117): miesiąc z adresu i kształt stanu dla
 * wszystkich ekranów. Importują go też komponenty przeglądarki, dlatego reguła stoi osobno,
 * w `stan-klienta.ts`, a odczyt listy firm (`biuro_stan_miesiaca`, 00254) w `stan-miesiaca-odczyt.ts`.
 */

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { shiftMonth } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';

// ─── Miesiąc ────────────────────────────────────────────────────

/** Parametr adresu: `?miesiac=RRRR-MM`. */
export const PARAMETR_MIESIACA = 'miesiac' as const;

const MIESIAC = /^20\d{2}-(0[1-9]|1[0-2])$/;

export function biezacyMiesiac(teraz: Date = new Date()): string {
  return todayInWarsaw(teraz).slice(0, 7);
}

/** Biuro rozlicza miesiąc, który się skończył: poprzedni według Europe/Warsaw. */
export function domyslnyMiesiacBiura(teraz: Date = new Date()): string {
  return shiftMonth(biezacyMiesiac(teraz), -1);
}

/** Pierwszy miesiąc, który biuro rozlicza: poprzedni względem dnia powiązania firmy (`biuro_klienci.created_at`). Zła data rzuca. */
export function pierwszyMiesiacBiura(powiazanoO: string): string {
  return domyslnyMiesiacBiura(new Date(powiazanoO));
}

/** Miesiąc z adresu; zła, powtórzona albo przyszła wartość to domyślny. */
export function miesiacBiura(raw: string | string[] | undefined, teraz: Date = new Date()): string {
  const poprawny = typeof raw === 'string' && raw.length === 7 && MIESIAC.test(raw) && raw <= biezacyMiesiac(teraz);
  return poprawny ? raw : domyslnyMiesiacBiura(teraz);
}

/**
 * Miesiąc trwa do końca ostatniego dnia według Europe/Warsaw: jego dokumenty mogą
 * jeszcze przyjść. Liczy to serwer, raz na stronę, a komponenty dostają gotową
 * odpowiedź, żeby zegar przeglądarki nie zmieniał stanu firm.
 */
export function miesiacTrwa(miesiac: string, teraz: Date = new Date()): boolean {
  return miesiac === biezacyMiesiac(teraz);
}

// ─── Stan firmy ─────────────────────────────────────────────────

/**
 * Stany z `stanFirmy` (`stan-klienta.ts`). Spółki nikt nie zatwierdza, więc ma tylko `czeka`, `do_decyzji`,
 * `brak_dokumentow`, `trwa` i `gotowy`. `nieznany`: czegoś nie udało się odczytać, więc nie wiadomo.
 * `bez_ksef` daje tylko dawna reguła z wierszy listy (`stanKlienta`), którą ekrany zamieniają w następnych PR.
 */
export type StanKlienta =
  | 'czeka' | 'do_ponownego' | 'do_decyzji' | 'do_wyslania' | 'zatwierdzony' | 'brak_dokumentow' | 'trwa' | 'gotowy' | 'nieznany'
  | 'bez_ksef';

export type Etap = 'dokumenty' | 'pytania' | 'przeglad' | 'zatwierdzenie' | 'kwoty';
export type StanEtapu = 'zrobione' | 'otwarte';

/** Brak etapu znaczy „nie dotyczy”: miesiąca spółki nikt nie zatwierdza i nie wysyła jej kwot (Z-031). */
export type EtapyFirmy = Record<'dokumenty' | 'pytania' | 'przeglad', StanEtapu> & Partial<Record<Etap, StanEtapu>>;

/** Wynik dla przeglądarki, liczy go tylko serwer. Poza zdaniem w `powod`, które stoi też na stronie klienta, nie ma w nim danych firmy. */
export interface StanFirmy {
  stan: StanKlienta;
  /** Pierwszy powód, słowo w słowo jak na stronie klienta. */
  powod: string | null;
  /** Ile powodów jest poza nim. Przy „czeka” poza pytaniami. */
  pozostale: number;
  pytania: number;
  /** Chwila najstarszego otwartego pytania z tego miesiąca. */
  najstarszePytanie: string | null;
  zatwierdzony: boolean;
  /** Oznaczony komplet dokumentów, z którym liczono stan; `null`: nie wiadomo. */
  komplet: boolean | null;
  /** Działalność z KSeF nie ma w tym miesiącu żadnego dokumentu, a kompletu nikt nie oznaczył. */
  bezDokumentow: boolean;
  /** `null`: którejś części nie udało się odczytać, więc etapów nie znamy. */
  etapy: EtapyFirmy | null;
}

/** Stan według `tenant_id`; firma bez wpisu to `NIEZNANY`. */
export type StanyKlientow = Readonly<Record<string, StanFirmy>>;

export const NIEZNANY: StanFirmy = {
  stan: 'nieznany', powod: null, pozostale: 0, pytania: 0, najstarszePytanie: null, zatwierdzony: false, komplet: null, bezDokumentow: false, etapy: null,
};

/** Bez oznaczonego kompletu spółka czeka na dokumenty zawsze, a działalność tylko bez KSeF: biuro nie widzi wtedy jej faktur. */
export function etapDokumentow(rodzaj: BiuroStanMiesiacaRow['rodzaj'], ksefPodlaczony: boolean, komplet: boolean): StanEtapu {
  return komplet || (rodzaj === 'dzialalnosc' && ksefPodlaczony) ? 'zrobione' : 'otwarte';
}

// ─── Dawna reguła z wierszy listy (do usunięcia razem z „Dziś”, Z-117) ───

/**
 * Bez oznaczonego kompletu spółka czeka na dokumenty zawsze, a działalność tylko
 * bez KSeF, także po wygaśnięciu certyfikatu: biuro nie widzi wtedy jej faktur. Oznaczony komplet zamyka sprawę u obu.
 */
function brakujeDokumentow(w: BiuroStanMiesiacaRow): boolean {
  return w.dokumenty_komplet_o === null && (w.rodzaj === 'spolka' || !w.ksef_podlaczony);
}

/**
 * Jeden stan firmy, ten sam na każdym ekranie. Kolejność warunków to reguła:
 * wygrywa pierwszy spełniony. Zatwierdzony miesiąc z nowym pytaniem albo kosztem
 * znów wymaga pracy, dlatego te dwa są pierwsze. „Gotowy” jest dopiero po końcu
 * miesiąca; wcześniej firma bez otwartych spraw ma stan „trwa” (`trwa` z `miesiacTrwa`).
 * Stan służy tylko do pokazania na ekranach „Dziś” i „Klienci”; o tym, kto co może
 * zapisać, decyduje baza (00244).
 */
export function stanKlienta(w: BiuroStanMiesiacaRow, trwa: boolean): StanKlienta {
  if (w.pytania_otwarte > 0) return 'czeka';
  if (w.koszty_do_opisania > 0) return 'do_decyzji';
  if (w.zatwierdzono_o !== null) return 'zatwierdzony';
  if (brakujeDokumentow(w)) return w.rodzaj === 'spolka' ? 'brak_dokumentow' : 'bez_ksef';
  return trwa ? 'trwa' : 'gotowy';
}

/**
 * Każdy etap mówi o swoim fakcie, więc po zatwierdzeniu wcześniejszy może być znów otwarty.
 * Miesiąca spółki nikt nie zatwierdza i nie wysyła jej kwot, więc tych dwóch etapów nie ma:
 * nigdy by się nie zamknęły (Z-031).
 */
export function etapy(w: BiuroStanMiesiacaRow): EtapyFirmy {
  const stan = (zrobione: boolean): StanEtapu => (zrobione ? 'zrobione' : 'otwarte');
  const wspolne = {
    dokumenty: stan(!brakujeDokumentow(w)),
    pytania: stan(w.pytania_otwarte === 0),
    przeglad: stan(w.koszty_do_opisania === 0),
  };
  if (w.rodzaj === 'spolka') return wspolne;
  return { ...wspolne, zatwierdzenie: stan(w.zatwierdzono_o !== null), kwoty: stan(w.kwoty_wyslano_o !== null) };
}
