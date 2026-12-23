// Warstwa 2: heurystyki — słowa kluczowe w nazwie sprzedawcy / pozycjach

import type { ExtractedInvoice } from '@/lib/ocr/schema';

import type { CategorizationResult, KpirColumn } from './rule-engine';

interface HeuristicRule {
  /**
   * Słowa małymi literami; każde pasuje tylko jako cały wyraz. Odmiana jest
   * jawna, bez zgadywania końcówek (tak samo jak `FORMY_SLOW`).
   */
  keywords: readonly string[];
  /** Krótkie słowo o wielu znaczeniach, zob. `wzorzecKrotkiegoSlowa`. */
  krotkie?: { slowo: string; niePo: string };
  kpir_column: KpirColumn;
  category_label: string;
}

const HEURISTIC_RULES: HeuristicRule[] = [
  {
    keywords: ['benzyna', 'olej napędowy', 'pb95', 'pb98', 'diesel', 'paliwo', 'adblue', 'lpg', 'gaz lpg'],
    // Zwroty angielskie („add on”, „roll on”) i buty marki On to nie olej napędowy.
    krotkie: { slowo: 'on', niePo: 'add|always|buty|carry|clip|hands|log|plug|power|roll|sign|slip|snap|stick|switch|try|turn' },
    kpir_column: 'col_13',
    category_label: 'Paliwo',
  },
  {
    keywords: [
      'abonament', 'abonamentów', 'opłata abonamentowa',
      // Rdzeń zostaje jako skrót z uciętego wydruku.
      'usługi telekomunikac', 'usługi telekomunikacyjne', 'usługa telekomunikacyjna', 'usług telekomunikacyjnych',
      'telefon', 'telefonów', 'internet', 'światłowód',
    ],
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
      'licencja', 'oprogramowanie', 'saas',
      'subskrypc', 'subskrypcja', 'subskrypcji', 'subskrypcję', 'subskrypcje', 'subskrypcją',
      'aplikacja', 'software', 'cloud', 'github', 'figma', 'notion', 'slack', 'jetbrains',
    ],
    kpir_column: 'col_13',
    category_label: 'Oprogramowanie',
  },
  {
    keywords: [
      'restauracja', 'kawiarnia', 'catering', 'cateringów', 'pizza', 'obiad', 'obiadów',
      'kolacja', 'śniadanie', 'kebab', 'kebabów', 'sushi',
    ],
    // „10 bar” to ciśnienie, a „sound bar”, „grab bar” czy „protein bar” to towar, nie lokal.
    krotkie: { slowo: 'bar', niePo: '\\p{N}|chocolate|energy|grab|light|power|protein|roll|sound|space|status|task|tool|tow' },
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
    keywords: ['wynagrodzenie', 'umowa o pracę', 'umowa zlecenie', 'umowa o dzieło', 'honorarium'],
    kpir_column: 'col_12',
    category_label: 'Wynagrodzenia',
  },
];

/**
 * „on” i „bar” trafiają przed spacją i kolejnym wyrazem (tak jak dotąd), a na
 * końcu nazwy, w cudzysłowie i przed znakiem tylko wtedy, gdy stoją jako osobny
 * wyraz (nie „add-on”) i nie po wyrazie z listy `niePo`, który zmienia znaczenie.
 */
function wzorzecKrotkiegoSlowa({ slowo, niePo }: { slowo: string; niePo: string }): string {
  return [
    `${slowo}(?= [a-z0-9_])`,
    `(?<=^|[ "„“«'])(?<!(?:${niePo}) )${slowo}(?=["”»'.]*(?: |$))`,
  ].join('|');
}

/**
 * Granica wyrazu: obok nie stoi litera ani cyfra. `\b` się nie nadaje, bo nie
 * zna polskich liter. `pasujeSlowo` też nie: tam cyfra jest granicą, a odmiana
 * z `FORMY_SLOW` dołożyłaby tu nowe trafienia.
 */
const REGULY = HEURISTIC_RULES.map((rule) => {
  const wzorce = [...rule.keywords, ...(rule.krotkie ? [wzorzecKrotkiegoSlowa(rule.krotkie)] : [])];
  return {
    rule,
    wzorzec: new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${wzorce.join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'u'),
  };
});

/**
 * Próbuje sklasyfikować na podstawie heurystyk — skanuje seller_name + line_items.
 */
export function classifyByHeuristics(
  data: ExtractedInvoice
): CategorizationResult | null {
  const searchText = [
    data.seller_name,
    ...(data.line_items?.map((l) => l.name) ?? []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();

  for (const { rule, wzorzec } of REGULY) {
    if (wzorzec.test(searchText)) {
      return {
        kpir_column: rule.kpir_column,
        category_label: rule.category_label,
        confidence: 0.75,
        method: 'ml_heuristic',
      };
    }
  }

  return null;
}
