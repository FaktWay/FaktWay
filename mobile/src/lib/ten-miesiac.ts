/**
 * Magazyn „Ten miesiąc” (`GET /ksiegowosc`) z `stan/ksiegowosc.tsx`, bez React Native: czyta go też
 * `tests/unit/mobile-ten-miesiac-odswiezanie.test.tsx`, stąd importy względne.
 *
 * Jeden wpis na konto, firmę, miesiąc i nadwyżkę VAT. Odpowiedź dla miesiąca domyślnego (poprzedniego,
 * jak strona) trafia też pod klucz właściwego miesiąca, żeby arkusz przelewu miał ją od razu.
 */
import { czyscPrzyKoncuSesji } from '../stan/czyszczenie';
import { KOMUNIKATY } from './api/bledy';
import type { TenMiesiacOdpowiedz } from './api/kontrakt';
import type { TenMiesiacDodatki } from './api/kontrakt-ksiegowosc';
import type { Wynik } from './api/rdzen';
import { odmowaBezZadania } from './odczyty';

/** Odpowiedź „Ten miesiąc” z dodatkami M10d (nadwyżka VAT, zapłaty spoza wyliczenia). */
export type TenMiesiacTelefonu = TenMiesiacOdpowiedz & TenMiesiacDodatki;

/** `numer`: które pytanie dało ten wpis. Wolniejsza odpowiedź na wcześniejsze pytanie go nie nadpisze. */
export type WpisTenMiesiac = { stan: 'ladowanie' | 'gotowe' | 'blad'; dane?: TenMiesiacTelefonu; blad?: string; numer: number };

/** `miesiac`: RRRR-MM albo brak (domyślny). `nadwyzka`: P_39 w pełnych złotych, same cyfry. */
export type PytanieTenMiesiac = { konto: string; firma: string; miesiac?: string; nadwyzka?: string };

const wpisy = new Map<string, WpisTenMiesiac>();
const sluchacze = new Set<() => void>();
const LADOWANIE: WpisTenMiesiac = { stan: 'ladowanie', numer: 0 };
let pytan = 0;
/** Rośnie przy końcu sesji: odpowiedź na pytanie poprzedniego konta niczego nie zapisze. */
let epoka = 0;

const powiadom = () => {
  for (const s of sluchacze) s();
};

export function subskrybujTenMiesiac(sluchacz: () => void): () => void {
  sluchacze.add(sluchacz);
  return () => sluchacze.delete(sluchacz);
}

czyscPrzyKoncuSesji(() => {
  epoka += 1;
  wpisy.clear();
  powiadom();
});

export function kluczTenMiesiac(p: PytanieTenMiesiac): string {
  return `${p.konto}:${p.firma}:${p.miesiac ?? 'domyslny'}:${p.nadwyzka ?? ''}`;
}

export function wpisTenMiesiac(klucz: string | undefined): WpisTenMiesiac {
  return (klucz && wpisy.get(klucz)) || LADOWANIE;
}

function zapisz(klucz: string, wpis: WpisTenMiesiac): void {
  const byl = wpisTenMiesiac(klucz);
  if (byl.numer <= wpis.numer) wpisy.set(klucz, wpis);
  // Nowsze pytanie padło, zanim były jakiekolwiek kwoty: starsza odpowiedź jest lepsza niż pusty ekran, a zdanie o błędzie zostaje.
  else if (!byl.dane && wpis.dane) wpisy.set(klucz, { ...byl, stan: 'gotowe', dane: wpis.dane });
}

type Zapytaj = (sciezka: string, opcje: { firmaEkranu: string }) => Promise<Wynik<unknown>>;

/** Pyta serwer za każdym razem: po odpowiedzi na pytanie w księgach wcześniejsze pytanie ma jeszcze starą kwotę. */
export async function pobierzTenMiesiac(p: PytanieTenMiesiac, zapytaj: Zapytaj): Promise<void> {
  const numer = ++pytan;
  const zEpoki = epoka;
  const zapytanie = [p.miesiac ? `miesiac=${p.miesiac}` : '', p.nadwyzka ? `nadwyzka=${p.nadwyzka}` : ''].filter(Boolean).join('&');
  const w = (await zapytaj(zapytanie ? `ksiegowosc?${zapytanie}` : 'ksiegowosc', { firmaEkranu: p.firma })) as Wynik<TenMiesiacTelefonu>;
  // Po zmianie firmy w trakcie wpis zostaje, jaki był.
  if (zEpoki !== epoka || (!w.ok && odmowaBezZadania(w.blad))) return;
  const klucz = kluczTenMiesiac(p);
  if (w.ok) {
    for (const k of [klucz, kluczTenMiesiac({ ...p, miesiac: w.dane.miesiac })]) zapisz(k, { stan: 'gotowe', dane: w.dane, numer });
  } else {
    const { dane } = wpisTenMiesiac(klucz);
    zapisz(klucz, { stan: dane ? 'gotowe' : 'blad', dane, blad: w.blad.komunikat, numer });
  }
  powiadom();
}

/** Zdanie przy kwotach z poprzedniego pytania; bez sieci nowe pytanie nie wychodzi, więc błędu odczytu wtedy nie ma. */
export function nieOdswiezono(blad: string | undefined, bezSieci = false): string | undefined {
  const powod = blad ?? (bezSieci ? KOMUNIKATY.polaczenie : undefined);
  return powod && `Nie udało się odświeżyć: ${powod}`;
}
