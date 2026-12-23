// Dopasowanie słowa z reguły kategorii do nazwy sprzedawcy: cały wyraz, nie fragment.

/**
 * Formy odmiany słów z listy globalnej (`kpir_global_rules`, migracja 00034),
 * klucz i formy małymi literami. Lista jest jawna, bez zgadywania końcówek:
 * „Bolt” z dowolną końcówką łapałby „Bolty”. Słowo spoza listy pasuje tylko
 * w podanej formie. Nową formę dopisuje się razem z przypadkiem w teście.
 */
export const FORMY_SLOW: Readonly<Record<string, readonly string[]>> = {
  hotel: ['hotelu', 'hotele', 'hoteli', 'hotelem'],
  restauracja: ['restauracji', 'restaurację', 'restauracje'],
  hurtownia: ['hurtowni', 'hurtownię', 'hurtownie'],
  stacja: ['stacji', 'stację', 'stacje'],
  mcdonald: ['mcdonalds'],
  orlen: ['orlenu'],
};

/** Małe litery, NFC i pojedyncze spacje, żeby zapis nie zmieniał wyniku. */
function ujednolic(tekst: string): string {
  return tekst.toLowerCase().normalize('NFC').replace(/\s+/g, ' ').trim();
}

/**
 * Czy `slowo` stoi w `nazwa` jako cały wyraz (albo cały ciąg wyrazów).
 *
 * Granicą jest wszystko, co nie jest literą: kropka, myślnik, cudzysłów,
 * apostrof, cyfra, początek i koniec nazwy. `\b` się nie nadaje, bo nie zna
 * polskich znaków. Znak łączący (`\p{M}`) liczy się do litery, przy której stoi.
 */
export function pasujeSlowo(nazwa: string, slowo: string): boolean {
  const szukane = ujednolic(slowo);
  if (!szukane) return false;

  const formy = Object.hasOwn(FORMY_SLOW, szukane) ? FORMY_SLOW[szukane] : [];
  const wzorzec = [szukane, ...formy]
    .map((forma) => forma.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))
    .join('|');
  return new RegExp(`(?<![\\p{L}\\p{M}])(?:${wzorzec})(?![\\p{L}\\p{M}])`, 'u').test(ujednolic(nazwa));
}
