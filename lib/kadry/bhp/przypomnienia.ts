import { czyKadryWlaczone } from '@/lib/kadry/wylacznik';
import { dniMiedzy } from '@/lib/kadry/terminy/kalendarz';
import { DNI_PRZED_WAZNOSCIA, trescPrzypomnieniaBhp, type RodzajWpisuBhp } from './badania';

/**
 * Przypomnienia o końcu ważności badań i szkoleń BHP (plan kadr i płac, K11,
 * R2; I-13 i I-17): na 30, 7 i 1 dzień przed datą ważności wpisaną przez
 * klienta oraz w dniu jej końca, raz na wpis i datę. Cały obszar za
 * wyłącznikiem `kadry`: wyłączony nic nie czyta ani nie wysyła, a błąd odczytu
 * wyłącznika przerywa zadanie (ponowienie), bo „nie wiem” nie znaczy „tak”.
 *
 * Źródło wpisów, wysyłka i zapis stanu to zależności (`PrzypomnieniaBhpDeps`),
 * jak w przypomnieniach terminów (K7): rejestracja zadania i kanał w kroku,
 * który ich użyje. Idempotencja (worker pg-boss wykonuje handler od zera):
 * klucz `kadry/<firma>/bhp:<wpis>/<data ważności>/przed-<dni>` jest kluczem
 * wpisu (`zajmij`: „sent” blokuje, „failed” i porzucone „zajete” wolno zająć
 * ponownie) i kluczem idempotencji dostawcy wysyłki. Ponowienie po błędzie
 * `zajmij`: nic nie wyszło, zajmie jeszcze raz. Po błędzie `wyslij`: status
 * „failed”, ponowienie wyśle raz. Po błędzie `zamknij`: wysyłka mogła pójść,
 * ponowienie wyśle ją pod tym samym kluczem dostawcy (nie dubluje). Data
 * ważności w kluczu sprawia, że odnowione zaświadczenie dostaje nowe
 * przypomnienia. Treść i zdarzenia bez danych osobowych (I-11).
 */
export interface OczekujacyWpisBhp {
  tenantId: string;
  wpisId: string;
  rodzaj: RodzajWpisuBhp;
  wazneDo: string;
}

export interface PrzypomnienieBhpDoWyslania {
  tenantId: string;
  klucz: string;
  tytul: string;
  tresc: string;
}

export interface PrzypomnieniaBhpDeps {
  czyWlaczone: () => Promise<boolean>;
  /** Wpisy z datą ważności, które jeszcze mogą być przed progiem (bez danych osobowych). */
  pobierzWpisy: () => Promise<OczekujacyWpisBhp[]>;
  zajmij: (klucz: string) => Promise<'nowy' | 'duplikat'>;
  wyslij: (przypomnienie: PrzypomnienieBhpDoWyslania) => Promise<void>;
  zamknij: (klucz: string, status: 'sent' | 'failed', blad?: string) => Promise<void>;
}

/** Odczyt wyłącznika dla prawdziwych zależności zadania: błąd odczytu rzuca (I-17). */
export const czyWlaczoneKadryBhp: PrzypomnieniaBhpDeps['czyWlaczone'] = czyKadryWlaczone;

export interface WynikPrzypomnienBhp {
  wlaczone: boolean;
  wyslane: number;
  duplikaty: number;
}

export async function przypomnijOBhp(dzis: string, deps: PrzypomnieniaBhpDeps): Promise<WynikPrzypomnienBhp> {
  const wynik: WynikPrzypomnienBhp = { wlaczone: false, wyslane: 0, duplikaty: 0 };
  // Błąd odczytu wyłącznika leci dalej: zadanie się ponowi, nic nie wychodzi.
  if ((await deps.czyWlaczone()) !== true) return wynik;
  wynik.wlaczone = true;

  const doWyslania = new Map<string, PrzypomnienieBhpDoWyslania>();
  for (const w of await deps.pobierzWpisy()) {
    const dni = dniMiedzy(dzis, w.wazneDo);
    if (!(DNI_PRZED_WAZNOSCIA as readonly number[]).includes(dni)) continue;
    const klucz = `kadry/${w.tenantId}/bhp:${w.wpisId}/${w.wazneDo}/przed-${dni}`;
    if (doWyslania.has(klucz)) continue;
    doWyslania.set(klucz, { tenantId: w.tenantId, klucz, ...trescPrzypomnieniaBhp(w.rodzaj, w.wazneDo, dni) });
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
