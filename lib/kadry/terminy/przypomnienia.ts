import { czyKadryWlaczone } from '@/lib/kadry/wylacznik';
import { dniMiedzy, terminyDlaWyplaty, type PlatnikZus, type RodzajTerminuKadr, type TerminKadr } from './kalendarz';
import { TERMINY_KADR, type TerminyKadr } from './rejestr';

/**
 * Przypomnienia o terminach kadr (plan kadr i płac, K7, I-13 i I-17): na 5 i 1
 * dzień przed terminem, raz na firmę, rodzaj terminu i okres. Cały obszar za
 * wyłącznikiem `kadry`: wyłączony nic nie czyta ani nie wysyła, a błąd odczytu
 * wyłącznika przerywa zadanie (ponowienie), bo „nie wiem” nie znaczy „tak”.
 *
 * Źródło wypłat, wysyłka i zapis stanu to zależności (`PrzypomnieniaDeps`):
 * tabele osób i umów dochodzą z K2, a rejestracja zadania i kanał (mail, push,
 * dzwonek) w kroku, który ich użyje. Tu logika i idempotencja.
 *
 * Idempotencja (worker pg-boss wykonuje handler od zera): klucz
 * `kadry/<firma>/<rodzaj>:<okres>/<etap>` jest kluczem wpisu (`zajmij`, unikalny
 * indeks po stronie zapisu: „sent” blokuje, „failed” i porzucone „zajete” wolno
 * zająć ponownie) i kluczem idempotencji dostawcy wysyłki. Ponowienie po błędzie
 * `zajmij`: nic nie wyszło, zajmie jeszcze raz. Po błędzie `wyslij`: status
 * „failed”, ponowienie wyśle raz. Po błędzie `zamknij`: wysyłka mogła pójść,
 * ponowienie wyśle ją pod tym samym kluczem dostawcy (nie dubluje). Treść i
 * zdarzenia nie niosą danych osobowych (I-11), tylko firmę, rodzaj i okres.
 */
export const DNI_PRZED_TERMINEM = [5, 1] as const;

export interface OczekujacaWyplata {
  tenantId: string;
  dataWyplaty: string;
  dataPostawieniaDoDyspozycji: string | null;
  platnikZus: PlatnikZus | null;
}

export interface PrzypomnienieDoWyslania {
  tenantId: string;
  klucz: string;
  tytul: string;
  tresc: string;
}

export interface PrzypomnieniaDeps {
  czyWlaczone: () => Promise<boolean>;
  /** Wypłaty, dla których terminy jeszcze mogą być przed nami (bez danych osobowych). */
  pobierzWyplaty: () => Promise<OczekujacaWyplata[]>;
  zajmij: (klucz: string) => Promise<'nowy' | 'duplikat'>;
  wyslij: (przypomnienie: PrzypomnienieDoWyslania) => Promise<void>;
  zamknij: (klucz: string, status: 'sent' | 'failed', blad?: string) => Promise<void>;
}

/** Odczyt wyłącznika dla prawdziwych zależności zadania: błąd odczytu rzuca (I-17). */
export const czyWlaczoneKadry: PrzypomnieniaDeps['czyWlaczone'] = czyKadryWlaczone;

export interface WynikPrzypomnien {
  wlaczone: boolean;
  wyslane: number;
  duplikaty: number;
  /** Wypłaty bez terminów (brak podpisu rejestru albo płatnika): bez przypomnienia, z odmową po stronie kalendarza. */
  bezTerminow: number;
}

const NAZWY: Record<RodzajTerminuKadr, { tytul: string; opis: string }> = {
  zaliczkaPit: { tytul: 'Termin zaliczki na podatek od wypłat ze zleceń i dzieł', opis: 'zaliczki na podatek dochodowy od wypłat ze zleceń i dzieł' },
  zusDraRca: { tytul: 'Termin składek i dokumentów ZUS za zlecenia i dzieła', opis: 'składek i dokumentów rozliczeniowych ZUS za zlecenia i dzieła' },
  pit4r: { tytul: 'Termin deklaracji PIT-4R', opis: 'deklaracji PIT-4R za rok' },
  pit11: { tytul: 'Termin informacji PIT-11', opis: 'informacji PIT-11 dla osób, którym wypłacono wynagrodzenie, za rok' },
};

export function trescPrzypomnienia(t: TerminKadr, dni: number): { tytul: string; tresc: string } {
  const nazwa = NAZWY[t.rodzaj];
  const kiedy = dni === 1 ? 'Jutro' : `Za ${dni} dni`;
  const przesuniecie = t.przesuniety ? ` (termin ustawowy ${t.nominalny} wypada w dzień wolny)` : '';
  return {
    tytul: nazwa.tytul,
    tresc: `${kiedy} upływa termin ${nazwa.opis}, okres ${t.okres}: ${t.faktyczny}${przesuniecie}. Termin wynika z przepisów i rejestru terminów FaktWay; sprawdź go u księgowej, jeśli masz wątpliwości.`,
  };
}

export async function przypomnijOTerminachKadr(
  dzis: string,
  deps: PrzypomnieniaDeps,
  rejestr: TerminyKadr = TERMINY_KADR,
): Promise<WynikPrzypomnien> {
  const wynik: WynikPrzypomnien = { wlaczone: false, wyslane: 0, duplikaty: 0, bezTerminow: 0 };
  // Błąd odczytu wyłącznika leci dalej: zadanie się ponowi, nic nie wychodzi.
  if ((await deps.czyWlaczone()) !== true) return wynik;
  wynik.wlaczone = true;

  const doWyslania = new Map<string, PrzypomnienieDoWyslania>();
  for (const w of await deps.pobierzWyplaty()) {
    const terminy = terminyDlaWyplaty(w, rejestr);
    if (!terminy.ok) {
      wynik.bezTerminow++;
      continue;
    }
    for (const t of terminy.terminy) {
      const dni = dniMiedzy(dzis, t.faktyczny);
      if (!(DNI_PRZED_TERMINEM as readonly number[]).includes(dni)) continue;
      const klucz = `kadry/${w.tenantId}/${t.rodzaj}:${t.okres}/termin-${dni}:${t.faktyczny}`;
      if (doWyslania.has(klucz)) continue;
      doWyslania.set(klucz, { tenantId: w.tenantId, klucz, ...trescPrzypomnienia(t, dni) });
    }
  }

  for (const p of doWyslania.values()) {
    if ((await deps.zajmij(p.klucz)) === 'duplikat') {
      wynik.duplikaty++;
      continue;
    }
    try {
      await deps.wyslij(p);
    } catch (e) {
      await deps.zamknij(p.klucz, 'failed', e instanceof Error ? e.message : String(e)).catch(() => undefined);
      throw e;
    }
    await deps.zamknij(p.klucz, 'sent');
    wynik.wyslane++;
  }
  return wynik;
}
