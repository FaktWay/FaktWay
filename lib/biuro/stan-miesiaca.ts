/**
 * Stan miesiąca klientów biura (Z-019): miesiąc z adresu i jedna reguła stanu dla
 * wszystkich ekranów. Importują go też komponenty przeglądarki, dlatego odczyt
 * `biuro_stan_miesiaca` (00254) jest osobno, w `stan-miesiaca-odczyt.ts`.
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

// ─── Reguła stanu ───────────────────────────────────────────────

export type StanKlienta = 'czeka' | 'do_decyzji' | 'zatwierdzony' | 'brak_dokumentow' | 'bez_ksef' | 'gotowy' | 'trwa';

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

export type Etap = 'dokumenty' | 'pytania' | 'przeglad' | 'zatwierdzenie' | 'kwoty';
export type StanEtapu = 'zrobione' | 'otwarte';

/** Brak etapu znaczy „nie dotyczy”. */
export type EtapyFirmy = Record<'dokumenty' | 'pytania' | 'przeglad', StanEtapu> & Partial<Record<Etap, StanEtapu>>;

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
