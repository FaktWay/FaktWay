/**
 * Stan miesiąca klientów biura (Z-019, Z-117): miesiąc z adresu i kształt stanu dla
 * wszystkich ekranów. Importują go też komponenty przeglądarki, dlatego reguła stoi osobno,
 * w `stan-klienta.ts`, a odczyt listy firm (`biuro_stan_miesiaca`, 00254) w `stan-miesiaca-odczyt.ts`.
 */

import type { BiuroMiesiacRow, BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { shiftMonth } from '@/lib/expenses/month';
import { PARAMETR_LISTY, type ListaKosztow } from '@/lib/expenses/powrot-na-liste';
import { todayInWarsaw } from '@/lib/format/warsaw-date';

// ─── Miesiąc ────────────────────────────────────────────────────

/** Parametr adresu: `?miesiac=RRRR-MM`. */
export const PARAMETR_MIESIACA = 'miesiac' as const;
/** Miesiąc powrotu z „Ewidencji” i „Wydatków” (Z-148): te listy mają w adresie własny miesiąc. */
export const PARAMETR_POWROTU = 'powrot';

const zParametrem = (sciezka: string, parametr?: string) => (parametr ? `${sciezka}?${parametr}` : sciezka);

/**
 * Adres kosztu z listy. Z parametrem powrotu (`dokument` z `powrotZListy`: miesiąc i filtry listy klientów) strona kosztu prowadzi
 * do „Miesiąca klienta” (Z-166), a bez niego na listę, z której koszt otwarto (Z-179). Bez obu adres jest zwykły.
 */
export const adresKosztu = (id: string, parametrPowrotu?: string, lista?: ListaKosztow): string =>
  zParametrem(`/expenses/${id}`, parametrPowrotu ?? (lista && `${PARAMETR_LISTY}=${lista}`));

/** Formularz kosztu wpisywanego ręcznie, z tym samym powrotem. */
export const adresNowegoKosztu = (parametrPowrotu?: string): string => zParametrem('/expenses/new', parametrPowrotu);

const MIESIAC = /^20\d{2}-(0[1-9]|1[0-2])$/;

export function biezacyMiesiac(teraz: Date = new Date()): string {
  return todayInWarsaw(teraz).slice(0, 7);
}

/** Biuro rozlicza miesiąc, który się skończył: poprzedni według Europe/Warsaw. */
export function domyslnyMiesiacBiura(teraz: Date = new Date()): string {
  return shiftMonth(biezacyMiesiac(teraz), -1);
}

/**
 * Czy miesiąc prowadzi biuro powiązane z firmą w tej chwili (Z-065): od pierwszego miesiąca, który biuro rozlicza w dniu powiązania, a wcześniejszy
 * tylko wtedy, gdy biuro go zatwierdziło albo oznaczyło komplet dokumentów. Jedna reguła dla `miesiacProwadziBiuro` i „Starszych miesięcy”.
 */
export function prowadziBiuro(miesiac: string, powiazanoO: string, zapis: Pick<BiuroMiesiacRow, 'zatwierdzono_o' | 'dokumenty_komplet_o'> | null): boolean {
  return miesiac >= domyslnyMiesiacBiura(new Date(powiazanoO)) || Boolean(zapis?.zatwierdzono_o ?? zapis?.dokumenty_komplet_o);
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
 */
export type StanKlienta =
  | 'czeka' | 'do_ponownego' | 'do_decyzji' | 'do_wyslania' | 'zatwierdzony' | 'brak_dokumentow' | 'trwa' | 'gotowy' | 'nieznany';

export type Etap = 'dokumenty' | 'pytania' | 'przeglad' | 'zatwierdzenie' | 'kwoty';
export type StanEtapu = 'zrobione' | 'otwarte';

/** Brak etapu znaczy „nie dotyczy”: miesiąca spółki nikt nie zatwierdza i nie wysyła jej kwot (Z-031). */
export type EtapyFirmy = Record<'dokumenty' | 'pytania' | 'przeglad', StanEtapu> & Partial<Record<Etap, StanEtapu>>;

/** Wynik dla przeglądarki, liczy go tylko serwer. Poza zdaniem w `powod`, które stoi też na stronie klienta, nie ma w nim danych firmy. */
export interface StanFirmy {
  stan: StanKlienta;
  /** Pierwszy powód, słowo w słowo jak na stronie klienta. Wynik kontroli JPK ma tam, w liście kontrolnej, dłuższe zdanie. */
  powod: string | null;
  /** `powod` to wynik kontroli JPK, więc przy zdaniu stoi link do niej (Z-167). */
  doKontroliJpk: boolean;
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

/** Sprawy z miesięcy przed wybranym (Z-168, Z-174). Stanu firmy nie zmieniają. */
export interface StarszeSprawy {
  /** Klient może jeszcze odpowiedzieć. */
  pytania: number;
  /** Pytania bez odpowiedzi albo z „Nie wiem” i koszty do opisania: w swoim miesiącu to pozycje „Do obejrzenia”, których biuro nie oznaczyło jako sprawdzone. */
  doObejrzenia: number;
  /** Zatwierdzone miesiące, w których potem zmieniły się dokumenty, a nic innego się z nich nie liczy. */
  doPonownego: number;
  /** RRRR-MM; `null`: nie ma żadnej. */
  najstarszyMiesiac: string | null;
  /** Czegoś nie udało się odczytać, więc spraw może być więcej. */
  niepelne: boolean;
}

export interface StanNaLiscie extends StanFirmy {
  starsze: StarszeSprawy;
}

/** Stan według `tenant_id`; firma bez wpisu to `NIEZNANY`. */
export type StanyKlientow = Readonly<Record<string, StanNaLiscie>>;

export const NIEZNANY: StanNaLiscie = {
  stan: 'nieznany', powod: null, doKontroliJpk: false, pozostale: 0, pytania: 0, najstarszePytanie: null, zatwierdzony: false, komplet: null, bezDokumentow: false, etapy: null,
  starsze: { pytania: 0, doObejrzenia: 0, doPonownego: 0, najstarszyMiesiac: null, niepelne: true },
};

/** Bez oznaczonego kompletu spółka czeka na dokumenty zawsze, a działalność tylko bez KSeF: biuro nie widzi wtedy jej faktur. */
export function etapDokumentow(rodzaj: BiuroStanMiesiacaRow['rodzaj'], ksefPodlaczony: boolean, komplet: boolean): StanEtapu {
  return komplet || (rodzaj === 'dzialalnosc' && ksefPodlaczony) ? 'zrobione' : 'otwarte';
}
