/**
 * Kategorie, w których pytamy ZAWSZE, niezależnie od reguł i pewności.
 * Nie dlatego, że OCR sobie nie radzi — dlatego, że to są zakupy, przy
 * których granica między firmowym a prywatnym jest cienka, a konsekwencje
 * pomyłki ponosi wyłącznie klient.
 */
const ALWAYS_ASK_CATEGORIES = new RegExp(
  [
    'spozyw|zywnos|jedzeni',
    'odziez|(?<!\\p{L})(?:ubran|obuwi|buty(?!\\p{L}))',
    'elektronik|laptop|(?:sprzet|akcesori)\\p{L}* komputerow|(?<!\\p{L})(?:rtv|agd)(?!\\p{L})',
    // „Elektroniczne” bywają też usługi i dokumenty: to nie zakup sprzętu. Nazwa spoza tej listy daje zbędne pytanie, a nie ciszę.
    '(?<!(?:uslug|podpis|faktur|dokument|komunikacj|platnos|publikacj|obieg|poczt|ksiaz|prenumerat|bilet|przesyl|bankowos)\\p{L}* )elektroniczn',
  ].join('|'),
  'u',
);

/**
 * Kategorię nazywa po polsku model albo reguła firmy („Artykuły spożywcze”, „Odzież robocza”), a stałej listy nazw nie ma,
 * więc szukamy rdzeni słów, bez polskich znaków i wielkości liter. Pyta o to ocena odczytu i, z bieżącą nazwą, ekran biura.
 */
export function isAlwaysAskCategory(label: string): boolean {
  return ALWAYS_ASK_CATEGORIES.test(label.toLowerCase().replace(/ł/g, 'l').normalize('NFD').replace(/\p{M}/gu, ''));
}
