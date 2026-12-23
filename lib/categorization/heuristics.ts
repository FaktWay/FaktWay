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
   * Krótkie słowo o wielu znaczeniach („on”, „bar”). Przed spacją i kolejnym
   * wyrazem trafia tak jak dotąd. Poza tym tylko w jawnych miejscach jednego
   * pola: `pole` sprawdza nazwę sprzedawcy i każdą pozycję, `sprzedawca` samą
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
    keywords: ['wynagrodzenie', 'umowa o pracę', 'umowa zlecenie', 'umowa o dzieło', 'honorarium'],
    kpir_column: 'col_12',
    category_label: 'Wynagrodzenia',
  },
];

/**
 * Granica wyrazu: obok nie stoi litera ani cyfra. `\b` się nie nadaje, bo nie
 * zna polskich liter. `pasujeSlowo` też nie: tam cyfra jest granicą, a odmiana
 * z `FORMY_SLOW` dołożyłaby tu nowe trafienia.
 */
const REGULY = HEURISTIC_RULES.map((rule) => {
  const wzorce = [...rule.keywords, ...(rule.krotkie ? [`${rule.krotkie.slowo}(?= [a-z0-9_])`] : [])];
  return {
    rule,
    wzorzec: new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${wzorce.join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'u'),
  };
});

/** Małe litery, NFC i pojedyncze spacje, żeby zapis nie zmieniał wyniku. */
function ujednolic(tekst: string | null | undefined): string {
  return (tekst ?? '').toLowerCase().normalize('NFC').replace(/\s+/g, ' ').trim();
}

/**
 * Próbuje sklasyfikować na podstawie heurystyk — skanuje seller_name + line_items.
 */
export function classifyByHeuristics(
  data: ExtractedInvoice
): CategorizationResult | null {
  const sprzedawca = ujednolic(data.seller_name);
  const pola = [sprzedawca, ...(data.line_items?.map((l) => ujednolic(l.name)) ?? [])].filter(Boolean);
  const searchText = pola.join(' ');

  for (const { rule, wzorzec } of REGULY) {
    const { krotkie } = rule;
    if (
      wzorzec.test(searchText) ||
      (krotkie && (pola.some((pole) => krotkie.pole.test(pole)) || krotkie.sprzedawca?.test(sprzedawca)))
    ) {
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
