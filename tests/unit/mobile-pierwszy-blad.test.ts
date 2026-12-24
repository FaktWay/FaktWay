import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Z-063 (usterki AN9 i U2): po odmowie zapisu faktury ekran sam pokazuje
 * pierwszy błąd. Który jest pierwszy, mówi kolejność pól na ekranie, a nie
 * kolejność, w jakiej formularz albo serwer wpisał błędy.
 */

import { miejscePrzewiniecia } from '../../mobile/src/lib/przewiniecie';
import { KOLEJNOSC_POL, pierwszyBlad, pozycjaZPolaSerwera } from '../../mobile/src/lib/faktura/pierwszy-blad';
import { poleRodzaju } from '../../mobile/src/lib/faktura/rodzaje';
import { poleFormularza } from '../../mobile/src/lib/faktura/wystawienie';

const EKRAN = readFileSync(join(__dirname, '../../mobile/src/app/(zakladki)/faktury/nowa/[rodzaj].tsx'), 'utf8');
const Z_MIEJSCEM: string[] = [...KOLEJNOSC_POL, 'serwer'];

describe('pierwszyBlad', () => {
  it('bierze pole, które stoi najwyżej na ekranie, nie pierwsze wpisane', () => {
    expect(pierwszyBlad({ numer: 'Wpisz numer faktury.', pozycje: 'Każda pozycja potrzebuje nazwy.', nip: 'NIP ma 10 cyfr.' })).toBe('nip');
    expect(pierwszyBlad({ numer: 'Wpisz numer faktury.', pozycje: 'Każda pozycja potrzebuje nazwy.' })).toBe('pozycje');
    expect(pierwszyBlad({ rachunek: 'MPP wymaga numeru rachunku.', przyczyna: 'Podaj przyczynę.', zrodlo: 'Wybierz fakturę.' })).toBe('zrodlo');
  });

  it('sam błąd serwera wskazuje listę błędów, a błąd pola ma przed nim pierwszeństwo', () => {
    expect(pierwszyBlad({ serwer: 'Brak połączenia.' })).toBe('lista');
    expect(pierwszyBlad({ serwer: 'Brak połączenia.', rachunek: 'MPP wymaga numeru rachunku.' })).toBe('rachunek');
  });
});

describe('pierwszyBlad, gdy ekran nie pokazuje wszystkich pól', () => {
  it('pomija pole bez miejsca na ekranie: korekta nie ma pól nabywcy', () => {
    const bledy = { nip: 'NIP ma 10 cyfr.', przyczyna: 'Podaj przyczynę.' };
    expect(pierwszyBlad(bledy, (pole) => pole !== 'nip')).toBe('przyczyna');
    expect(pierwszyBlad(bledy, () => false)).toBe('lista');
  });
});

describe('miejsce każdego błędu na ekranie', () => {
  it('każdy klucz, który ekran wpisuje do błędów, jest w kolejności', () => {
    const klucze = [
      ...[...EKRAN.matchAll(/\bb\.([a-z]\w*) = /g)].map((m) => m[1]!),
      ...[...EKRAN.matchAll(/setBledy\(\(b\) => \(\{ \.\.\.b, (\w+):/g)].map((m) => m[1]!),
      ...[...EKRAN.matchAll(/pokazOdmowe\(\{ (\w+):/g)].map((m) => m[1]!),
    ];
    // Bez tego zmiana zapisu w ekranie dałaby pustą listę i zielony test o niczym.
    expect(new Set(klucze)).toEqual(new Set(['numer', 'nazwa', 'adres', 'nip', 'zrodlo', 'przyczyna', 'zmiana', 'zaliczka', 'zaliczki', 'pozycje', 'rachunek', 'serwer']));
    expect(klucze.filter((k) => !Z_MIEJSCEM.includes(k))).toEqual([]);
  });

  it('każde pole z odmowy serwera jest w kolejności', () => {
    const zwykla = ['internalNumber', 'issueDate', 'saleDate', 'buyerName', 'buyerNip', 'buyerVatUe', 'buyerPesel', 'buyerAddressLine1', 'lines.0.name', 'bankAccount', 'splitPayment', 'paymentDueDate'].map(poleFormularza);
    const rodzaje = ['internalNumber', 'buyer.nip', 'buyer.address.line1', 'buyer.name', 'linesAfter.1.name', 'bankAccount', 'paymentDueDate', 'advanceAmount', 'advanceInvoiceIds', 'parentInvoiceId', 'correctionReason', 'amountChange.net'].map(poleRodzaju);
    const pola = [...zwykla, ...rodzaje];
    expect(pola).not.toContain('ogolny');
    expect(pola.filter((p) => !Z_MIEJSCEM.includes(p))).toEqual([]);
  });

  it('kolejność jest taka jak na ekranie: każde pole ma w nim swoje miejsce, od góry do dołu', () => {
    const naEkranie = [...EKRAN.matchAll(/<(?:MiejsceBledu|BladCzesci)\b[^>]*?\bpole="(\w+)"/g)].map((m) => m[1]!);
    expect([...new Set(naEkranie)]).toEqual([...KOLEJNOSC_POL, 'lista']);
  });
});

describe('pozycjaZPolaSerwera', () => {
  it('mówi, którą pozycję rozwinąć', () => {
    expect(pozycjaZPolaSerwera('lines.2.name', 3)).toBe(2);
    expect(pozycjaZPolaSerwera('linesAfter.0.unitPriceNet', 1)).toBe(0);
  });

  it('bez numeru, z numerem spoza formularza i dla innego pola nie zgaduje', () => {
    expect(pozycjaZPolaSerwera('lines', 3)).toBeNull();
    expect(pozycjaZPolaSerwera('linesBefore.1.name', 3)).toBeNull();
    expect(pozycjaZPolaSerwera('lines.3.name', 3)).toBeNull();
    expect(pozycjaZPolaSerwera('advanceInvoiceIds.0', 3)).toBeNull();
    expect(pozycjaZPolaSerwera(undefined, 3)).toBeNull();
  });
});

describe('miejscePrzewiniecia', () => {
  const ekran = { zasloniete: 60, wysokoscOkna: 700, wysokoscTresci: 2000, klawiatura: 0, margines: 20 };

  it('stawia pole pod paskiem nawigacji, z odstępem', () => {
    expect(miejscePrzewiniecia({ ...ekran, y: 900 })).toBe(820);
  });

  it('pole z samej góry pokazuje początek listy, nie treść schowaną pod paskiem', () => {
    expect(miejscePrzewiniecia({ ...ekran, y: 30 })).toBe(-50);
    expect(miejscePrzewiniecia({ ...ekran, y: 0 })).toBe(-60);
  });

  it('nie wyjeżdża poza koniec listy, a otwarta klawiatura daje miejsce pod treścią', () => {
    expect(miejscePrzewiniecia({ ...ekran, y: 1900 })).toBe(1300);
    expect(miejscePrzewiniecia({ ...ekran, y: 1900, klawiatura: 300 })).toBe(1600);
  });

  it('treść krótsza niż ekran zostaje na początku', () => {
    expect(miejscePrzewiniecia({ ...ekran, wysokoscTresci: 400, y: 350 })).toBe(-60);
  });
});
