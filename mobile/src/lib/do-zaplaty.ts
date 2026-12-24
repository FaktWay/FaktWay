/**
 * Ile zostało do zapłaty z pozycji rozliczenia: jedna reguła dla „Ten miesiąc”,
 * danych do przelewu i „Nadchodzące” na Pulpicie. Bez React Native: czyta ją
 * test strony (`tests/unit/mobile-pulpit.test.ts`), stąd import względny.
 */
import type { PozycjaRozliczeniaTelefonu } from './api/kontrakt';

/** Kwota minus to, co już zapłacono (dopłata po nowej wersji); pozycja bez kwoty daje 0. */
export function doZaplatyGr(p: Pick<PozycjaRozliczeniaTelefonu, 'kwotaGr' | 'zaplaconoGr'>): number {
  return p.kwotaGr === null ? 0 : Math.max(0, p.kwotaGr - p.zaplaconoGr);
}
