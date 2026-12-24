import type { OdpowiedzNaPytanieZadanie, PolePytaniaTelefonu, PytanieTelefonu } from './api/kontrakt-ksiegi';

/**
 * Pytania programu przy księdze i VAT (Z-074): wartości pól i treść żądania. Pola opisuje
 * serwer, więc nowe pytanie nie wymaga zmiany aplikacji. Bez zależności od React Native
 * (test: `tests/unit/mobile-pytania-ksiegi.test.ts`).
 */

export type WartosciPytania = Record<string, string>;

function dniMiesiaca(miesiac: string): [string, string] {
  const [rok, m] = miesiac.split('-').map(Number) as [number, number];
  return [`${miesiac}-01`, `${miesiac}-${String(new Date(Date.UTC(rok, m, 0)).getUTCDate()).padStart(2, '0')}`];
}

/** Zapisana odpowiedź, a bez niej puste pola; dni zaczynają od okresu z pliku KSeF albo od miesiąca ekranu, bo pole daty nie bywa puste. */
export function wartosciStartowe(p: PytanieTelefonu, miesiac: string): WartosciPytania {
  const w: WartosciPytania = {};
  for (const pole of p.pola) {
    const [od, doDnia] = pole.rodzaj === 'okres' && pole.domyslnie ? [pole.domyslnie.od, pole.domyslnie.do] : dniMiesiaca(miesiac);
    w[pole.klucz] = p.odpowiedz?.[pole.klucz] ?? (pole.rodzaj === 'dzien' || pole.rodzaj === 'okres' ? od : '');
    if (pole.rodzaj === 'okres') w[pole.kluczDo] = p.odpowiedz?.[pole.kluczDo] ?? doDnia;
  }
  return w;
}

export const polaWidoczne = (p: PytanieTelefonu, w: WartosciPytania): PolePytaniaTelefonu[] => p.pola.filter((pole) => !pole.gdy || w[pole.gdy.klucz] === pole.gdy.wartosc);

/** Czy widoczne pola mają wartość: bez niej serwer i tak odmówi. */
export const gotowaOdpowiedz = (p: PytanieTelefonu, w: WartosciPytania): boolean => polaWidoczne(p, w).every((pole) => (w[pole.klucz] ?? '').trim() !== '');

/** Żądanie z samymi widocznymi polami: ukryte dni okresu nie idą z odpowiedzią „to nie jest usługa za okres”. */
export function zadanieOdpowiedzi(p: PytanieTelefonu, miesiac: string, w: WartosciPytania): OdpowiedzNaPytanieZadanie {
  const odpowiedz: WartosciPytania = {};
  for (const pole of polaWidoczne(p, w)) {
    odpowiedz[pole.klucz] = (w[pole.klucz] ?? '').trim();
    if (pole.rodzaj === 'okres') odpowiedz[pole.kluczDo] = (w[pole.kluczDo] ?? '').trim();
  }
  return { miesiac, rodzaj: p.rodzaj, dotyczy: p.dotyczy, dotyczyId: p.dotyczyId, odpowiedz };
}
