// Dopasowanie słowa z reguły kategorii do nazwy sprzedawcy: cały wyraz, nie fragment.

/**
 * Formy odmiany słów z listy globalnej (`kpir_global_rules`, migracja 00034),
 * klucz i formy małymi literami. Lista jest jawna, bez zgadywania końcówek:
 * „Bolt” z dowolną końcówką łapałby „Bolty”. Słowo spoza listy pasuje tylko
 * w podanej formie. Nową formę dopisuje się razem z przypadkiem w teście.
 */
export const FORMY_SLOW: Readonly<Record<string, readonly string[]>> = {
  hotel: ['hotelu', 'hotele', 'hoteli', 'hotelem'],
  restauracja: ['restauracji', 'restaurację'],
  hurtownia: ['hurtowni', 'hurtownię'],
  stacja: ['stacji', 'stację'],
  mcdonald: ['mcdonalds'],
  orlen: ['orlenu'],
};

/**
 * Formy dopisane w Z-050. Ustępują dawnym słowom (`classifyByKeyword`):
 * „Hotele i Restauracje” to dalej podróż, a nie reprezentacja, którą KPiR pomija.
 */
export const NOWE_FORMY_SLOW: Readonly<Record<string, readonly string[]>> = {
  restauracja: ['restauracje'],
  hurtownia: ['hurtownie'],
  stacja: ['stacje'],
};

/**
 * Paliwo w nazwie sprzedawcy: rdzenie, LPG, sieci z reguł migracji 00034 (BP i AMIC są tam po NIP)
 * i inne sieci stacji. Lokalną stację bez takiej nazwy rozstrzygają pozycje, a bez nich model:
 * nazwa „Stacja Testowa” nie mówi, czy to paliwo, czy wyciąg narciarski.
 */
const PALIWO_W_NAZWIE =
  /(?<![\p{L}\p{M}])(?:(?:paliw|benzyn)\p{L}*|lpg|orlenu?|lotosu?|shell|circle ?k|bp|amic|moya|avia|mol|lukoil|huzar)(?![\p{L}\p{M}])/u;
/** Paliwo w pozycji: także nazwy z paragonu. „ON” tylko samo, przed liczbą albo nawiasem, bo „roll on” i „on-line” to nie paliwo. */
const PALIWO_W_POZYCJI =
  /(?<![\p{L}\p{M}])(?:(?:paliw|benzyn)\p{L}*|lpg|autogaz|olej napędowy|(?:eko)?diesel|pb[ -]?9[58](?!\p{N})|eurosuper|verva|efecta|dynamic ?9[58](?!\p{N})|e9[58](?!\p{N})|adblue)(?![\p{L}\p{M}])|^(?:(?:tankowanie|zakup|dostawa|olej) )?on(?=[ ,.:;*]*(?:$|[\d(]))/u;

/** „Stacja” sama nie znaczy paliwa: jest też stacja narciarska i kontroli pojazdów. */
export function maPaliwoObok(nazwa: string, pozycje: readonly string[]): boolean {
  return PALIWO_W_NAZWIE.test(ujednolic(nazwa)) || pozycje.some((pozycja) => PALIWO_W_POZYCJI.test(ujednolic(pozycja)));
}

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
 *
 * `dawne` to samo słowo i `FORMY_SLOW`, `nowe` tylko `NOWE_FORMY_SLOW`.
 */
export function pasujeSlowo(nazwa: string, slowo: string, formy: 'dawne' | 'nowe' = 'dawne'): boolean {
  const szukane = ujednolic(slowo);
  if (!szukane) return false;

  const lista = formy === 'dawne' ? FORMY_SLOW : NOWE_FORMY_SLOW;
  const odmiana = Object.hasOwn(lista, szukane) ? lista[szukane] : [];
  const szukaneFormy = formy === 'dawne' ? [szukane, ...odmiana] : odmiana;
  if (szukaneFormy.length === 0) return false;

  const wzorzec = szukaneFormy
    .map((forma) => forma.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))
    .join('|');
  return new RegExp(`(?<![\\p{L}\\p{M}])(?:${wzorzec})(?![\\p{L}\\p{M}])`, 'u').test(ujednolic(nazwa));
}
