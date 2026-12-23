import { createHash } from 'node:crypto';

import { rachunekZnormalizowany } from './rachunek';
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
 */
export function operationKeys(operations: ReadonlyArray<Pick<BankOperation, 'account' | 'bookingDate' | 'amountGrosze' | 'counterpartyAccount'>>): string[] {
  const seen = new Map<string, number>();
  return operations.map((op) => {
    const base = [
      'v1',
      rachunekZnormalizowany(op.account) ?? op.account,
      op.bookingDate,
      String(op.amountGrosze),
      rachunekZnormalizowany(op.counterpartyAccount) ?? '',
    ].join('|');
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return `v1:${createHash('sha256').update(`${base}|${occurrence}`).digest('hex')}`;
  });
}

type OperacjaZKluczem = Parameters<typeof operationKeys>[0][number] & Pick<BankOperation, 'dawnyRachunekKontrahenta'>;

/**
 * Klucze do zapisu wyciągu z uwzględnieniem operacji zapisanych przed Z-064, gdy rachunek kontrahenta zapisany
 * odwołaniem do znaku był nieczytelny, a klucz powstał bez niego. Jeśli taka operacja jest już w bazie, wszystkie
 * operacje z tego samego rachunku, dnia i na tę samą kwotę dostają dawne klucze: ta z bazy zostaje pominięta,
 * a numery kolejne pozostałych się nie przesuwają. Bez takich operacji w pliku nie pyta bazy. Błąd odczytu
 * przerywa zapis, bo bez niego operacja weszłaby drugi raz.
 */
export async function kluczeZDawnymZapisem(
  operations: readonly OperacjaZKluczem[],
  czytajZnane: (keys: string[]) => Promise<Pick<ReadonlyMap<string, unknown>, 'has'>>,
): Promise<string[]> {
  const keys = operationKeys(operations);
  const zmienione = operations.flatMap((op, i) => (op.dawnyRachunekKontrahenta === undefined ? [] : [i]));
  if (zmienione.length === 0) return keys;

  const dawne = operationKeys(operations.map((op) => (
    op.dawnyRachunekKontrahenta === undefined ? op : { ...op, counterpartyAccount: op.dawnyRachunekKontrahenta }
  )));
  const znane = await czytajZnane(zmienione.map((i) => dawne[i]!));
  const grupa = (op: OperacjaZKluczem) => [op.account, op.bookingDate, op.amountGrosze].join('|');
  const grupyZBazy = new Set(zmienione.filter((i) => znane.has(dawne[i]!)).map((i) => grupa(operations[i]!)));
  return keys.map((key, i) => (grupyZBazy.has(grupa(operations[i]!)) ? dawne[i]! : key));
}
