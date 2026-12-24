import { createHash } from 'node:crypto';

import { rachunekZnormalizowany } from './rachunek';
import { cleanText, foldText } from './tekst';
import type { BankOperation } from './typy';

/**
 * Klucz duplikatu operacji (krok 3.2, `payment_imports.transaction_id`).
 *
 * SHA-256 z: własnego rachunku, dnia księgowania, kwoty w groszach ze znakiem,
 * rachunku kontrahenta i numeru kolejnego identycznej operacji w pliku. Tytułu
 * i referencji banku w kluczu nie ma celowo: bank zapisuje je inaczej w MT940,
 * CAMT.053 i CSV (podział na linie, inna referencja dla tej samej operacji,
 * w CAMT ta sama referencja przy przelewie i jego opłacie), a ta sama
 * operacja z drugiego pliku, także w innym formacie, nie może wejść drugi raz.
 * Numer kolejny odróżnia dwa identyczne przelewy jednego dnia (dwie faktury na
 * tę samą kwotę od tego samego nabywcy); ten sam plik wgrany jeszcze raz daje
 * te same numery. Klucz zostaje po zamaskowaniu danych operacji (RODO), więc
 * pominięta operacja też nie wraca.
 *
 * Rachunek nadawcy zapisany w CAMT.053 odwołaniem do znaku (`PL27…&#13;`) był do Z-064 nieczytelny i wpływ
 * wchodził z kluczem bez rachunku. Klucz wpływu zostaje tu taki na stałe (`dawnyRachunekKontrahenta`): baza
 * poznaje po nim wiersze zapisane przed Z-104. Nowe wpływy zapisują się pod kluczem z `senderKeys`.
 *
 * Wypływ ma klucz z rachunkiem rozkodowanym. Dawnego klucza w bazie nie ma: przelew do ZUS i urzędu rozpoznaje
 * `rodzajPrzelewu`, a zapłatę kosztu `dopasujKoszty`, oba tylko po rachunku odbiorcy (to samo sprawdza baza,
 * 00189 i 00196). Dawny klucz byłby tu groźny: przelewy podatkowe i koszty numeruje się osobno, więc dwa bez
 * rachunku na tę samą kwotę jednego dnia dostałyby ten sam klucz i jeden by zginął.
 */
export function operationKeys(operations: ReadonlyArray<Pick<BankOperation, 'account' | 'bookingDate' | 'amountGrosze' | 'counterpartyAccount' | 'dawnyRachunekKontrahenta'>>): string[] {
  return ponumerowane(operations.map((op) => {
    const kontrahent = op.amountGrosze > 0 && op.dawnyRachunekKontrahenta !== undefined ? op.dawnyRachunekKontrahenta : op.counterpartyAccount;
    return podstawa(op, rachunekZnormalizowany(kontrahent) ?? '');
  }));
}

/**
 * Klucze wpływów z nadawcą (Z-104, 00256), pod którymi baza zapisuje nowe wpływy: rachunek nadawcy po
 * rozkodowaniu, więc ten sam w MT940, CAMT.053 i CSV, a przy braku rachunku nazwa (w skrócie, jak rachunek).
 * Sam numer kolejny wpływu bez rachunku nie mówi, kto zapłacił: w drugim pliku pierwszy może być ktoś inny.
 * Przy czytelnym rachunku to ten sam klucz co w `operationKeys`. Rachunek z dawnego odczytu liczy się, gdy
 * dziś go nie ma: pozycja zbiorcza z dwoma płacącymi, z których dawniej czytelny był jeden.
 */
export function senderKeys(credits: ReadonlyArray<Pick<BankOperation, 'account' | 'bookingDate' | 'amountGrosze' | 'counterpartyName' | 'counterpartyAccount' | 'dawnyRachunekKontrahenta'>>): string[] {
  return ponumerowane(credits.map((op) => podstawa(
    op,
    rachunekZnormalizowany(op.counterpartyAccount ?? op.dawnyRachunekKontrahenta) ?? `nazwa:${foldText(cleanText(op.counterpartyName) ?? '')}`,
  )));
}

function podstawa(op: Pick<BankOperation, 'account' | 'bookingDate' | 'amountGrosze'>, kontrahent: string): string {
  return ['v1', rachunekZnormalizowany(op.account) ?? op.account, op.bookingDate, String(op.amountGrosze), kontrahent].join('|');
}

function ponumerowane(podstawy: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return podstawy.map((base) => {
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return `v1:${createHash('sha256').update(`${base}|${occurrence}`).digest('hex')}`;
  });
}
