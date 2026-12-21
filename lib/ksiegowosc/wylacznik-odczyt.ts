import 'server-only';

import * as Sentry from '@sentry/nextjs';

import type { ObszarModulu } from '@/lib/ksiegowosc/wylacznik';

/**
 * Błąd odczytu wyłącznika Księgowości na ścieżkach zapisu i plików (KSW-01).
 *
 * `czyKsiegowoscWlaczona` rzuca przy błędzie odczytu flagi firmy albo
 * globalnego stopu, bo „nie wiem” to nie „nie” (RP-WYL-01, F11-B6). Pomocnicy
 * w akcjach łapali ten wyjątek i odpowiadali zdaniem o wyłączonym module („nie
 * jest jeszcze dostępne dla tej firmy”), bez śladu dla operatora. Teraz każdy
 * pomocnik (woła `czyKsiegowoscWlaczona` wprost, tego pilnuje NZ-WYL-01) zwraca
 * stan z trzech: błąd odczytu zostaje odmową (nic się nie zapisuje i plik nie
 * wychodzi), ale z osobnym zdaniem dla klienta i zgłoszeniem w Sentry.
 */

/** Stan obszaru po pytaniu o wyłącznik; to nie boolean, więc porównuje się go z `'wlaczony'`. */
export type StanWylacznika = 'wlaczony' | 'wylaczony' | 'blad';

export const WYLACZNIK_BLAD_ODCZYTU =
  'Nie udało się sprawdzić, czy ta część Księgowości jest włączona dla firmy. To błąd odczytu po naszej stronie i nic się nie zmieniło; można spróbować za chwilę.';

/** Zgłoszenie błędu odczytu wyłącznika dla operatora (Sentry); pomocnik zwraca wtedy `'blad'`. */
export function bladOdczytuWylacznika(error: unknown, tenantId: string, obszar: ObszarModulu): 'blad' {
  Sentry.captureException(error, { tags: { area: 'ksiegowosc.wylacznik' }, extra: { tenantId, obszar } });
  return 'blad';
}

/** Zdanie odmowy: błąd odczytu ma własne zdanie, wyłączony obszar zdanie wołającego (jak dotąd). */
export function odmowaWylacznika(stan: Exclude<StanWylacznika, 'wlaczony'>, niedostepne: string): string {
  return stan === 'blad' ? WYLACZNIK_BLAD_ODCZYTU : niedostepne;
}
