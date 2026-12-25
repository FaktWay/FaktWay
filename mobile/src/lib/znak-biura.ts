/**
 * Znak biura (Z-047): co pokazać z `GET /biuro` i skąd wziąć obrazek. Bez React Native, żeby miał test
 * (`tests/unit/mobile-znak-biura.test.ts`), stąd importy względne.
 *
 * Adres trasy z logo jest ten sam dla każdej firmy i każdego logo, więc obrazek leży pod kontem, firmą
 * i skrótem logo. Skrót podaje `GET /biuro`, o które ekran pyta przy każdym otwarciu: bez niego (inna
 * firma, brak biura, nowe logo) zapamiętany obrazek nie wraca na ekran. Obrazki są tylko w pamięci.
 */
import { czyscPrzyKoncuSesji } from '../stan/czyszczenie';
import type { Obraz, Wynik } from './api/rdzen';
import type { BiuroFirmy } from './api/kontrakt-biuro';
import { odmowaBezZadania } from './odczyty';

export const SCIEZKA_BIURA = 'biuro';
export const SCIEZKA_LOGO = 'biuro/logo';

export type Wymiary = { szer: number; wys: number };
/** `ponow`: awaria albo brak sieci; brak pliku i zły plik nie zmienią się do następnego logo. */
export type WpisLogo = { stan: 'trwa' } | ({ stan: 'gotowe'; wymiary: Wymiary | null } & Obraz) | { stan: 'blad'; ponow: boolean };

/** `logo: null`: sama nazwa. `wymiary: null`: obrazek jest, a telefon jeszcze go mierzy (też sama nazwa). */
export type Znak = { nazwa: string; logo: ({ klucz: string; wymiary: Wymiary | null } & Obraz) | null };

const loga = new Map<string, WpisLogo>();
const sluchacze = new Set<() => void>();
/** Rośnie przy końcu sesji: obrazek pobierany dla poprzedniego konta niczego nie zapisze. */
let epoka = 0;

function powiadom(): void {
  for (const s of sluchacze) s();
}

function ustaw(klucz: string, wpis: WpisLogo): void {
  loga.set(klucz, wpis);
  powiadom();
}

czyscPrzyKoncuSesji(() => {
  epoka += 1;
  loga.clear();
  powiadom();
});

export function subskrybujLoga(sluchacz: () => void): () => void {
  sluchacze.add(sluchacz);
  return () => sluchacze.delete(sluchacz);
}

export const kluczLogo = (konto: string, firma: string, skrot: string): string => `${konto}:${firma}:${skrot}`;

/** Klucz obrazka biura tej firmy; `undefined`: nie ma czego pobierać. */
export function kluczBiura(konto: string | undefined, firma: string | undefined, biuro: BiuroFirmy | null | undefined): string | undefined {
  return konto && firma && biuro?.logo ? kluczLogo(konto, firma, biuro.logo) : undefined;
}

export const wpisLogo = (klucz: string | undefined): WpisLogo | undefined => (klucz === undefined ? undefined : loga.get(klucz));

/**
 * `null`: firma bez biura albo serwer jeszcze nie odpowiedział. Ekran podaje `wpis` ze swojej subskrypcji:
 * React Compiler zapamiętuje wynik według argumentów, więc zmiany w samym magazynie by nie zauważył.
 */
export function znakBiura(biuro: BiuroFirmy | null | undefined, klucz: string | undefined, wpis = wpisLogo(klucz)): Znak | null {
  if (!biuro) return null;
  return { nazwa: biuro.nazwa, logo: klucz !== undefined && wpis?.stan === 'gotowe' ? { klucz, adres: wpis.adres, ciemneTlo: wpis.ciemneTlo, wymiary: wpis.wymiary } : null };
}

/**
 * Znak pod kwotami. Kwoty i biuro to dwa odczyty: po zmianie biura jeden z nich może być jeszcze stary, a logo
 * poprzedniego biura pod kwotami nowego byłoby nieprawdą. Identyfikatora biura telefon nie dostaje (Z-053), a nazwę
 * obie trasy biorą z tego samego miejsca (`czytajBiuroKlienta`).
 */
export const znakPodKwotami = (znak: Znak | null, odBiura: string | null): Znak | null => (znak !== null && znak.nazwa === odBiura ? znak : null);

/** Pobiera obrazek raz; po awarii próbuje ponownie dopiero przy następnym wywołaniu (otwarcie albo odświeżenie ekranu). */
export async function pobierzLogo(klucz: string, pytaj: () => Promise<Wynik<Obraz>>): Promise<void> {
  const jest = loga.get(klucz);
  if (jest && !(jest.stan === 'blad' && jest.ponow)) return;
  const zEpoki = epoka;
  ustaw(klucz, { stan: 'trwa' });
  const w = await pytaj();
  if (zEpoki !== epoka) return;
  if (w.ok) return ustaw(klucz, { stan: 'gotowe', ...w.dane, wymiary: null });
  if (odmowaBezZadania(w.blad)) {
    // Firma zmieniła się w międzyczasie i żądanie nie wyszło.
    loga.delete(klucz);
    return powiadom();
  }
  ustaw(klucz, { stan: 'blad', ponow: ![200, 404, 500].includes(w.blad.status) });
}

/** Telefon nie umie narysować obrazka: zostaje nazwa. */
export function odrzucLogo(klucz: string): void {
  if (loga.has(klucz)) ustaw(klucz, { stan: 'blad', ponow: false });
}

/** Wymiary z narysowanego obrazka; następne ekrany od razu znają miejsce na logo. */
export function zapiszWymiary(klucz: string, wymiary: Wymiary): void {
  const wpis = loga.get(klucz);
  if (wpis?.stan !== 'gotowe' || wpis.wymiary) return;
  if (wymiary.szer > 0 && wymiary.wys > 0) ustaw(klucz, { ...wpis, wymiary });
  else odrzucLogo(klucz);
}

/** Miejsce na logo obok nazwy, w pt. */
export const MIEJSCE_NA_LOGO: Wymiary = { szer: 64, wys: 24 };

/** Logo w całości w swoim miejscu, bez zniekształcenia. */
export function rozmiarLogo(logo: Wymiary, miejsce = MIEJSCE_NA_LOGO): Wymiary {
  const skala = Math.min(miejsce.szer / logo.szer, miejsce.wys / logo.wys);
  return { szer: Math.max(1, Math.round(logo.szer * skala)), wys: Math.max(1, Math.round(logo.wys * skala)) };
}
