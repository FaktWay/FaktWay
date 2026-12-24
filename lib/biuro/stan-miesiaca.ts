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

/** Miesiąc z adresu; zła, powtórzona albo przyszła wartość to domyślny. */
export function miesiacBiura(raw: string | string[] | undefined, teraz: Date = new Date()): string {
  const poprawny = typeof raw === 'string' && raw.length === 7 && MIESIAC.test(raw) && raw <= biezacyMiesiac(teraz);
  return poprawny ? raw : domyslnyMiesiacBiura(teraz);
}

// ─── Reguła stanu ───────────────────────────────────────────────

export type StanKlienta = 'czeka' | 'do_decyzji' | 'zatwierdzony' | 'brak_dokumentow' | 'bez_ksef' | 'gotowy';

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
 * znów wymaga pracy, dlatego te dwa są pierwsze. Stan służy tylko do pokazania na
 * ekranach „Dziś” i „Klienci”; o tym, kto co może zapisać, decyduje baza (00244).
 */
export function stanKlienta(w: BiuroStanMiesiacaRow): StanKlienta {
  if (w.pytania_otwarte > 0) return 'czeka';
  if (w.koszty_do_opisania > 0) return 'do_decyzji';
  if (w.zatwierdzono_o !== null) return 'zatwierdzony';
  if (brakujeDokumentow(w)) return w.rodzaj === 'spolka' ? 'brak_dokumentow' : 'bez_ksef';
  return 'gotowy';
}

export type Etap = 'dokumenty' | 'pytania' | 'przeglad' | 'zatwierdzenie' | 'kwoty';
export type StanEtapu = 'zrobione' | 'otwarte';

/** Każdy etap mówi o swoim fakcie, więc po zatwierdzeniu wcześniejszy może być znów otwarty. */
export function etapy(w: BiuroStanMiesiacaRow): Record<Etap, StanEtapu> {
  const stan = (zrobione: boolean): StanEtapu => (zrobione ? 'zrobione' : 'otwarte');
  return {
    dokumenty: stan(!brakujeDokumentow(w)),
    pytania: stan(w.pytania_otwarte === 0),
    przeglad: stan(w.koszty_do_opisania === 0),
    zatwierdzenie: stan(w.zatwierdzono_o !== null),
    kwoty: stan(w.kwoty_wyslano_o !== null),
  };
}
