/** Magazyn odczytów z `stan/odczyt.tsx`, bez React Native: czyta go też `tests/unit/mobile-pytania.test.ts`, stąd importy względne. */
import { czyscPrzyKoncuSesji } from '../stan/czyszczenie';
import type { BladApi } from './api/bledy';
import type { Wynik } from './api/rdzen';

/** `wersja` rośnie przy każdym `oznaczNieaktualne`: odpowiedź z wcześniejszej wersji jest nieaktualna. */
export type Wpis = { stan: 'ladowanie' | 'gotowe' | 'blad'; dane?: unknown; blad?: string; wersja: number; odebrano?: number };

const wpisy = new Map<string, Wpis>();
const sluchacze = new Set<() => void>();
const LADOWANIE: Wpis = { stan: 'ladowanie', wersja: 0 };
/** Zapytania, które już idą. */
const wToku = new Map<string, Promise<void>>();
/** Numer ostatniej odpowiedzi w magazynie (`Wpis.odebrano`): po nim ekran poznaje odpowiedź nowszą niż jego otwarcie. */
let odebranych = 0;
/** Rośnie przy końcu sesji: odpowiedź na pytanie poprzedniego konta niczego nie zapisze. */
let epoka = 0;

function ustaw(klucz: string, wpis: Wpis): void {
  wpisy.set(klucz, wpis);
  for (const s of sluchacze) s();
}

export function subskrybujOdczyty(sluchacz: () => void): () => void {
  sluchacze.add(sluchacz);
  return () => sluchacze.delete(sluchacz);
}

czyscPrzyKoncuSesji(() => {
  epoka += 1;
  wpisy.clear();
  wToku.clear();
  for (const s of sluchacze) s();
});

export function kluczOdczytu(konto: string, firma: string, sciezka: string): string {
  return `${konto}:${firma}:${sciezka}`;
}

/**
 * Po zapisie: odczyty tej firmy, których ścieżka spełnia `ktore` (np. lista
 * kontrahentów z wyszukiwaniami), pobiorą się od nowa. Także ten, na który pierwsza
 * odpowiedź jeszcze nie przyszła: wyszła przed zapisem, więc się nie liczy.
 */
export function oznaczNieaktualne(konto: string, firma: string, ktore: (sciezka: string) => boolean): void {
  const poczatek = kluczOdczytu(konto, firma, '');
  let zmiana = false;
  for (const klucz of new Set([...wpisy.keys(), ...wToku.keys()])) {
    const wpis = wpisOdczytu(klucz);
    if (klucz.startsWith(poczatek) && ktore(klucz.slice(poczatek.length))) {
      wpisy.set(klucz, { ...wpis, wersja: wpis.wersja + 1 });
      zmiana = true;
    }
  }
  if (zmiana) for (const s of sluchacze) s();
}

/** Wynik zapisu od razu w odczycie (np. kontrahent po poprawce), bez czekania na drugie pytanie. */
export function wpiszOdczyt<T>(konto: string, firma: string, sciezka: string, dane: T): void {
  const klucz = kluczOdczytu(konto, firma, sciezka);
  ustaw(klucz, { stan: 'gotowe', dane, wersja: (wpisy.get(klucz)?.wersja ?? 0) + 1 });
}

/**
 * Zmiana w odczycie, który już jest w pamięci (np. pytanie z odpowiedzią schodzi z listy, Z-030): ekrany
 * widzą ją od razu, a nowa wersja pyta serwer jeszcze raz i odrzuca odpowiedź sprzed zapisu.
 */
export function zmienOdczyt<T>(konto: string, firma: string, sciezka: string, zmiana: (dane: T) => T): void {
  const klucz = kluczOdczytu(konto, firma, sciezka);
  const wpis = wpisy.get(klucz);
  if (wpis?.dane !== undefined) ustaw(klucz, { ...wpis, dane: zmiana(wpis.dane as T), wersja: wpis.wersja + 1 });
}

export const numerOdpowiedzi = (): number => odebranych;

export function wpisOdczytu(klucz: string | undefined): Wpis {
  return (klucz && wpisy.get(klucz)) || LADOWANIE;
}

/** Odmowa telefonu (`zapytaj` w `stan/dane.tsx`, inna firma niż ekranu): status 0, bo żądanie nie wyszło. */
export function odmowaBezZadania(blad: BladApi): boolean {
  return blad.rodzaj === 'odmowa' && blad.status === 0;
}

type Zapytaj = (sciezka: string, opcje: { firmaEkranu: string }) => Promise<Wynik<unknown>>;

/**
 * Pyta serwer o ścieżkę w firmie z klucza i zapisuje wynik. Drugie pytanie o to samo w trakcie nie rusza, tylko czeka
 * na wynik pierwszego: kto oznaczył odczyt jako nieaktualny, ma po nim już nowe dane.
 */
export function pobierzOdczyt({ konto, firma, sciezka }: { konto: string; firma: string; sciezka: string }, zapytaj: Zapytaj): Promise<void> {
  const klucz = kluczOdczytu(konto, firma, sciezka);
  const trwa = wToku.get(klucz);
  if (trwa) return trwa;
  const zEpoki = epoka;
  const pytanie = pytajDoSkutku(klucz, () => zapytaj(sciezka, { firmaEkranu: firma })).finally(() => {
    if (zEpoki === epoka) wToku.delete(klucz);
  });
  wToku.set(klucz, pytanie);
  return pytanie;
}

async function pytajDoSkutku(klucz: string, pytaj: () => Promise<Wynik<unknown>>): Promise<void> {
  const zEpoki = epoka;
  for (;;) {
    const { wersja } = wpisOdczytu(klucz);
    // Firma z klucza: ponowienie po zmianie firmy zapisałoby dane nowej firmy pod kluczem poprzedniej.
    const w = await pytaj();
    // Po zmianie firmy wpis zostaje, jaki był, a powrót do tej firmy pyta od nowa.
    if (zEpoki !== epoka || (!w.ok && odmowaBezZadania(w.blad))) return;
    const teraz = wpisOdczytu(klucz);
    // Zapis w trakcie pytania: odpowiedź jest sprzed zapisu, pytamy jeszcze raz.
    if (teraz.wersja !== wersja) continue;
    if (w.ok) ustaw(klucz, { stan: 'gotowe', dane: w.dane, wersja, odebrano: ++odebranych });
    else ustaw(klucz, { stan: teraz.dane !== undefined ? 'gotowe' : 'blad', dane: teraz.dane, blad: w.blad.komunikat, wersja, odebrano: ++odebranych });
    return;
  }
}
