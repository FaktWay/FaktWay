/**
 * Odczyty z API dla ekranów Więcej (M10e): kontrahenci, import danych i karty
 * Księgowa, Zespół, Abonament, Dziennik. Jeden magazyn na konto, firmę i
 * ścieżkę (wzór `stan/ustawienia.tsx`): lista i szczegół otwarte razem pytają
 * raz i widzą tę samą odpowiedź.
 *
 * Każde otwarcie ekranu pyta serwer od nowa, a do odpowiedzi pokazuje dane z
 * poprzedniego pytania (stan importu, dziennik i zmiany ze strony nie stoją
 * przez całą sesję). Po zapisie ekran oznacza odczyty jako nieaktualne
 * (`oznaczNieaktualne`): magazyn pyta jeszcze raz, a odpowiedź na pytanie
 * wysłane przed zapisem odrzuca (`wersja`), żeby nowy kontrahent nie zniknął
 * z listy.
 *
 * Importy względne, bo hook uruchamia też `tests/unit/mobile-sumy-wydatkow-odswiezanie.test.tsx`.
 * Na danych przykładowych `useOdczyt` zwraca `null`: ekran pokazuje wtedy swoją
 * wersję przykładową. Czyszczenie przy końcu sesji: `stan/czyszczenie.ts`.
 */
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from 'react';

import { kluczOdczytu, numerOdpowiedzi, pobierzOdczyt, subskrybujOdczyty, wpisOdczytu } from '../lib/odczyty';
import { useKontoFirmy } from './dane';

export { oznaczNieaktualne, wpiszOdczyt } from '../lib/odczyty';

export type StanOdczytu<T> = {
  stan: 'ladowanie' | 'gotowe' | 'blad';
  dane?: T;
  /** Zdanie dla klienta, gdy ostatnie pytanie się nie udało (przy starych danych też). */
  blad?: string;
  /** Odpowiedź (także odmowa) przyszła już po otwarciu tego ekranu, a nie z poprzedniego. */
  swiezy?: boolean;
  odswiez: () => Promise<void>;
};

/**
 * `GET /api/mobile/v1/{sciezka}` w wybranej firmie. `sciezka: null`: jeszcze
 * nie pytamy. Błąd przy starych danych zostawia dane i dopisuje zdanie
 * (`blad`), bez szkieletu.
 */
export function useOdczyt<T>(sciezka: string | null): StanOdczytu<T> | null {
  const k = useKontoFirmy();
  const firma = k?.firma?.id;
  const konto = k?.konto?.konto.id;
  const klucz = konto && firma && sciezka !== null ? kluczOdczytu(konto, firma, sciezka) : undefined;
  const [otwarto] = useState(numerOdpowiedzi);
  const wpis = useSyncExternalStore(subskrybujOdczyty, () => wpisOdczytu(klucz));

  const pobierz = async (): Promise<void> => {
    if (k && konto && firma && sciezka !== null) await pobierzOdczyt({ konto, firma, sciezka }, k.zapytaj);
  };
  const pobierzTeraz = useEffectEvent(() => pobierz());
  const wersja = wpis.wersja;
  // Każde otwarcie ekranu i każdy zapis (nowa wersja) pyta serwer; do odpowiedzi zostają stare dane.
  useEffect(() => {
    if (klucz) void pobierzTeraz();
  }, [klucz, wersja]);

  if (!k) return null;
  return {
    stan: wpis.stan,
    dane: wpis.dane as T | undefined,
    blad: wpis.blad,
    swiezy: (wpis.odebrano ?? 0) > otwarto,
    odswiez: pobierz,
  };
}
