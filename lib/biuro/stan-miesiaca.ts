/**
 * Stan miesiąca klientów biura (Z-019): miesiąc z adresu, odczyt
 * `biuro_stan_miesiaca` (00248) i jedna reguła stanu dla wszystkich ekranów.
 */

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { shiftMonth } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { configuredKsefEnvironment } from '@/lib/ksef/claim-environment';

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

// ─── Odczyt ─────────────────────────────────────────────────────

/** Tyle wierszy PostgREST oddaje najwyżej (`max_rows`); resztę ucina bez błędu, więc równe 1000 też jest podejrzane. */
const LIMIT_WIERSZY = 1000;

export type WynikStanuMiesiaca =
  | { ok: true; wiersze: BiuroStanMiesiacaRow[] }
  | { ok: false; powod: 'odczyt' | 'za_duzo_firm' };

const TEKSTY = ['tenant_id', 'nazwa', 'nip'] as const;
const LICZNIKI = ['pytania_otwarte', 'starsze_pytania', 'koszty_do_opisania', 'dokumenty'] as const;
const TEKSTY_LUB_NULL = [
  'najstarsze_pytanie_o', 'najstarszy_miesiac_pytan', 'ksef_certyfikat_wygasl_o', 'dokumenty_komplet_o', 'dokumenty_komplet_kto', 'zatwierdzono_o', 'zatwierdzil', 'kwoty_wyslano_o',
] as const;

/** Zły wiersz to błąd, a nie zero: z zera wyszłoby „gotowy”. */
function poprawnyWiersz(w: unknown): w is BiuroStanMiesiacaRow {
  if (typeof w !== 'object' || w === null) return false;
  const r = w as Record<string, unknown>;
  return (
    TEKSTY.every((k) => typeof r[k] === 'string') &&
    LICZNIKI.every((k) => Number.isSafeInteger(r[k]) && (r[k] as number) >= 0) &&
    TEKSTY_LUB_NULL.every((k) => r[k] === null || typeof r[k] === 'string') &&
    (r.rodzaj === 'dzialalnosc' || r.rodzaj === 'spolka') &&
    typeof r.ksef_podlaczony === 'boolean' &&
    Array.isArray(r.sprawdzone_wyjatki)
  );
}

/**
 * Klienci biura zalogowanego w miesiącu `RRRR-MM`, jednym wywołaniem. Klient
 * z sesji: firmy wybiera baza z `auth.uid()`. Błąd to `{ ok: false }`, nigdy pusta lista.
 * Środowisko KSeF daje konfiguracja; bez niej liczby byłyby zgadywane, więc też jest błąd.
 */
export async function czytajStanMiesiaca(client: KlientRpc, miesiac: string): Promise<WynikStanuMiesiaca> {
  try {
    const srodowisko = configuredKsefEnvironment();
    if (srodowisko === null) throw new Error('brak poprawnego środowiska KSeF w konfiguracji');
    const { data, error } = await client.rpc('biuro_stan_miesiaca', {
      p_miesiac: `${miesiac}-01`,
      p_ksef_environment: srodowisko,
    });
    if (error) throw new Error(error.message);
    if (!Array.isArray(data)) throw new Error('odpowiedź funkcji nie jest listą');
    if (data.length >= LIMIT_WIERSZY) {
      console.error('[biuro] stan miesiąca: lista firm doszła do limitu wierszy API');
      return { ok: false, powod: 'za_duzo_firm' };
    }
    if (!data.every(poprawnyWiersz)) throw new Error('wiersz poza kształtem z 00248');
    return { ok: true, wiersze: data };
  } catch (e) {
    console.error('[biuro] stan miesiąca:', e instanceof Error ? e.message : e);
    return { ok: false, powod: 'odczyt' };
  }
}
