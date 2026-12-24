// Warstwa 2: heurystyki — słowa kluczowe w nazwie sprzedawcy / pozycjach

import type { ExtractedInvoice } from '@/lib/ocr/schema';

import type { CategorizationResult, KpirColumn } from './rule-engine';

interface HeuristicRule {
  /**
   * Słowa małymi literami; każde pasuje tylko jako cały wyraz. Odmiana jest
   * jawna, bez zgadywania końcówek (tak samo jak `FORMY_SLOW`).
   */
  keywords: readonly string[];
  /**
   * Słowa, które do Z-050 nie pasowały (`\b` nie zna polskich liter, rdzeń bez
   * końcówki). Sprawdzane dopiero, gdy żadna reguła nie trafiła w `keywords`:
   * nocleg z pozycją „Śniadanie” zostaje podróżą, a nie reprezentacją, którą
   * KPiR pomija.
   */
  nowe?: readonly string[];
  /** Gdy to stoi gdziekolwiek na dokumencie, `nowe` tej reguły nie działają. */
  noweBezObok?: RegExp;
  /**
   * Krótkie słowo o wielu znaczeniach („on”, „bar”). Przed spacją i kolejnym
   * wyrazem trafia tak jak dotąd. Poza tym, na równi z `nowe`, tylko w jawnych
   * miejscach jednego pola: `pole` sprawdza nazwę sprzedawcy i każdą pozycję, `sprzedawca` samą
   * nazwę sprzedawcy. „10 bar” to ciśnienie, „LED bar” lampa, a „roll on” zwrot.
   */
  krotkie?: { slowo: string; pole: RegExp; sprzedawca?: RegExp };
  kpir_column: KpirColumn;
  category_label: string;
}

const HEURISTIC_RULES: HeuristicRule[] = [
  {
    keywords: ['benzyna', 'olej napędowy', 'pb95', 'pb98', 'diesel', 'paliwo', 'adblue', 'lpg', 'gaz lpg'],
    krotkie: { slowo: 'on', pole: /^(?:(?:tankowanie|zakup|dostawa|olej) )?["„“«']?on["”»'.]*$/u },
    kpir_column: 'col_13',
    category_label: 'Paliwo',
  },
  {
    keywords: [
      'abonament', 'abonamentów', 'opłata abonamentowa',
      // Rdzeń zostaje jako skrót z uciętego wydruku.
      'usługi telekomunikac', 'telefon', 'telefonów', 'internet',
    ],
    nowe: ['usługi telekomunikacyjne', 'usługa telekomunikacyjna', 'usług telekomunikacyjnych', 'światłowód'],
    kpir_column: 'col_13',
    category_label: 'Telekomunikacja',
  },
  {
    keywords: ['energia elektryczna', 'prąd', 'kwh', 'moc bierna', 'gaz ziemny', 'gaz sieciowy'],
    kpir_column: 'col_13',
    category_label: 'Media',
  },
  {
    keywords: [
      'licencja', 'oprogramowanie', 'saas', 'subskrypc', 'aplikacja', 'software', 'cloud',
      'github', 'figma', 'notion', 'slack', 'jetbrains',
    ],
    nowe: ['subskrypcja', 'subskrypcji', 'subskrypcję', 'subskrypcje', 'subskrypcją'],
    kpir_column: 'col_13',
    category_label: 'Oprogramowanie',
  },
  {
    keywords: [
      'restauracja', 'kawiarnia', 'catering', 'cateringów', 'pizza', 'obiad', 'obiadów',
      'kolacja', 'kebab', 'kebabów', 'sushi',
    ],
    nowe: ['śniadanie'],
    krotkie: { slowo: 'bar', pole: /^["„“«']?bar(?: |["”»'.]*$)/u, sprzedawca: /[ "„“«']bar["”»'.]*$/u },
    kpir_column: 'col_13',
    category_label: 'Reprezentacja',
  },
  {
    keywords: [
      'hotel', 'nocleg', 'noclegów', 'booking', 'airbnb', 'pkp', 'pociąg', 'pociągów', 'bilet', 'biletów',
      'przelot', 'przelotów', 'samolot', 'samolotów', 'uber', 'bolt', 'taxi',
    ],
    kpir_column: 'col_13',
    category_label: 'Podróże służbowe',
  },
  {
    keywords: ['reklama', 'kampania', 'google ads', 'facebook ads', 'meta ads', 'linkedin', 'seo', 'sem', 'copywriting'],
    kpir_column: 'col_13',
    category_label: 'Marketing',
  },
  {
    keywords: [
      'papier', 'papierów', 'toner', 'tonerów', 'tusz', 'tuszów', 'drukarka', 'biurowe',
      'długopis', 'długopisów', 'notatnik', 'notatników', 'kalendarz',
    ],
    kpir_column: 'col_13',
    category_label: 'Materiały biurowe',
  },
  {
    keywords: [
      'usługi księgowe', 'biuro rachunkowe', 'doradztwo', 'prawnik', 'prawników', 'kancelaria',
      'adwokat', 'adwokatów', 'radca',
    ],
    kpir_column: 'col_13',
    category_label: 'Usługi obce',
  },
  {
    keywords: ['prowizja', 'opłata bankowa', 'leasing', 'leasingów', 'rata leasingu', 'odsetki'],
    kpir_column: 'col_13',
    category_label: 'Usługi finansowe',
  },
  {
    keywords: ['wynagrodzenie', 'umowa zlecenie', 'umowa o dzieło', 'honorarium'],
    nowe: ['umowa o pracę'],
    // Faktura biura kadrowego za obsługę umów to usługa, a nie wypłata w kolumnie 12.
    noweBezObok: /(?<![\p{L}\p{M}])(?:obsłu|usłu|doradztw|doradcz|biur|kadr)\p{L}*/u,
    kpir_column: 'col_12',
    category_label: 'Wynagrodzenia',
  },
];

/**
 * Granica wyrazu: obok nie stoi litera ani cyfra. `\b` się nie nadaje, bo nie
 * zna polskich liter. `pasujeSlowo` też nie: tam cyfra jest granicą, a odmiana
 * z `FORMY_SLOW` dołożyłaby tu nowe trafienia.
 */
function calyWyraz(wzorce: readonly string[]): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${wzorce.join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'u');
}

/**
 * Rachunek za nocleg z posiłkiem to podróż służbowa. Same posiłki dają
 * „Reprezentację”, a KPiR pomija koszty z tą kategorią
 * (`lib/ksiegowosc/kpir-dane.ts`), więc wypadałby cały rachunek z hotelu.
 *
 * Lista rozstrzyga tylko spór z posiłkiem i tylko w pozycjach: kolacja
 * w „Pensjonacie Testowym” bez noclegu na rachunku to dalej sam posiłek. Bez
 * posiłku „pokój” czy „pensjonat” niczego nie podpowiadają (remont, meble).
 * Nie ma na niej „hotelu”, bo „kolacja w hotelu” to miejsce posiłku.
 * „Śniadanie” to słowo z `nowe`, więc rachunek z innym dawnym słowem
 * („Reklama”) zostaje przy jego kategorii.
 */
const NOCLEG_PEWNY = calyWyraz([
  'nocleg', 'noclegi', 'noclegu', 'noclegów',
  '(?:usługa|usługi|usług|usługę|usł\\.|doba|doby|dób|dobę) (?:(?:noclegow|hotelow)(?:a|e|ych|ej|ą)|hotelarsk(?:a|ie|ich|iej|ą))',
]);
/** Od firmy gastronomicznej to może być miejsce dostawy („Obiad, pokój 12”), więc tam nie wystarcza. */
const NOCLEG_MIEJSCE = calyWyraz([
  'pokój', 'pokoje', 'pokoju', 'pokoi', 'hotel', 'pensjonat', 'pensjonaty',
  // Sam „pobyt” to także przedszkole albo termy.
  'pobyt (?:(?:\\d+ )?(?:doba|doby|dób|noc|noce|nocy)|w hotelu|w pensjonacie)',
]);
/** Odmiana „restauracji” w nazwie sprzedawcy; samo „restauracja” jest w regule. */
const RESTAURACJE = calyWyraz(['restauracji', 'restaurację', 'restauracje']);
const POSILEK = calyWyraz(['obiad', 'obiadów', 'kolacja', 'śniadanie']);

const doslownie = (slowo: string) => slowo.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

const REGULY = HEURISTIC_RULES.map((rule) => ({
  rule,
  dotychczasowe: calyWyraz([
    ...rule.keywords.map(doslownie),
    ...(rule.krotkie ? [`${rule.krotkie.slowo}(?= [a-z0-9_])`] : []),
  ]),
  nowe: rule.nowe ? calyWyraz(rule.nowe.map(doslownie)) : null,
}));

const PODROZE = HEURISTIC_RULES.find((rule) => rule.category_label === 'Podróże służbowe')!;
const REPREZENTACJA = REGULY.find(({ rule }) => rule.category_label === 'Reprezentacja')!;

/** Małe litery, NFC i pojedyncze spacje, żeby zapis nie zmieniał wyniku. */
function ujednolic(tekst: string | null | undefined): string {
  return (tekst ?? '').toLowerCase().normalize('NFC').replace(/\s+/g, ' ').trim();
}

/**
 * Próbuje sklasyfikować na podstawie heurystyk — skanuje seller_name + line_items.
 *
 * `tylkoDawne` pomija słowa dopisane w Z-050 (`nowe`, `krotkie`); nocleg
 * z posiłkiem rozstrzyga w obu trybach.
 */
export function classifyByHeuristics(
  data: Pick<ExtractedInvoice, 'seller_name' | 'line_items'>,
  { tylkoDawne = false }: { tylkoDawne?: boolean } = {},
): CategorizationResult | null {
  const sprzedawca = ujednolic(data.seller_name);
  const pozycje = data.line_items?.map((l) => ujednolic(l.name)) ?? [];
  const pola = [sprzedawca, ...pozycje].filter(Boolean);
  const searchText = pola.join(' ');

  const { krotkie: bar } = REPREZENTACJA.rule;
  const gastronomia =
    REPREZENTACJA.dotychczasowe.test(sprzedawca) || RESTAURACJE.test(sprzedawca) ||
    bar?.pole.test(sprzedawca) || bar?.sprzedawca?.test(sprzedawca);
  const nocleg = pozycje.some((p) => NOCLEG_PEWNY.test(p) || (!gastronomia && NOCLEG_MIEJSCE.test(p)));
  const noclegZPosilkiem = nocleg && POSILEK.test(searchText);

  const dawna = REGULY.find((regula) => regula.dotychczasowe.test(searchText));
  const wygrywaNocleg = noclegZPosilkiem && (!dawna || dawna === REPREZENTACJA);
  const nowa = () =>
    REGULY.find(
      ({ rule: { krotkie, noweBezObok }, nowe }) =>
        (nowe?.test(searchText) && !noweBezObok?.test(searchText)) ||
        (krotkie && (pola.some((pole) => krotkie.pole.test(pole)) || krotkie.sprzedawca?.test(sprzedawca))),
    );
  const rule = wygrywaNocleg ? PODROZE : (dawna ?? (tylkoDawne ? undefined : nowa()))?.rule;
  if (!rule) return null;

  return {
    kpir_column: rule.kpir_column,
    category_label: rule.category_label,
    confidence: 0.75,
    method: 'ml_heuristic',
  };
}
