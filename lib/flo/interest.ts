// NIEAKTYWNE (AUD-115): moduł agenta FLO bez importera w kodzie produkcyjnym —
// na produkcji nie działa. Podpięcie = przegląd i zdjęcie znacznika
// (pilnuje tests/unit/flo-nieaktywne.test.ts).

/**
 * K-05 — odsetki do wezwania o zapłatę (krok 24 planu).
 *
 * Rejestr stawek (krok 2.9, D37) ma przy każdej pozycji źródło: obwieszczenie
 * w Monitorze Polskim, sprawdzone 29.11.2026 w api.sejm.gov.pl/eli. Dlatego
 * `RATES_VERIFIED` jest `true`. Nowa pozycja wchodzi tylko z numerem obwieszczenia
 * (czujka przepisów pilnuje zmian stopy NBP), a bez źródła test padnie.
 *
 * Czego rejestr NIE zna, tego nie liczy (fail-closed): dni przed pierwszą
 * pozycją (FZ-004) i odsetki handlowe po `COMMERCIAL_COVERED_UNTIL` (stawkę na
 * następne półrocze ogłasza minister w grudniu i w czerwcu) trafiają do
 * `uncovered`, a `complete` jest wtedy `false`. Wezwanie ani nota z kwotą
 * z luką nie powstają: `shouldOfferInterest` wymaga `complete`.
 *
 * DWA RODZAJE ODSETEK, KTÓRYCH NIE WOLNO MYLIĆ:
 * - ustawowe za opóźnienie — gdy dłużnikiem jest konsument,
 * - w transakcjach handlowych — gdy obie strony to firmy; wyższe.
 * Wybór wynika z tego, KIM jest kontrahent, a nie z tego, co jest korzystniejsze.
 */

import { roundToCents } from '@/lib/xml/invoice-calculator';

// ═══════════════════════════════════════════════════════════════
// Tabela stóp
// ═══════════════════════════════════════════════════════════════

/** Rejestr sprawdzony w źródłach urzędowych (29.11.2026), każda pozycja ma `source`. */
export const RATES_VERIFIED = true;

/**
 * `commercial_public_health`: transakcje handlowe, w których dłużnikiem jest
 * publiczny podmiot leczniczy (stawka niższa o 2 pp, art. 11c ustawy
 * o przeciwdziałaniu nadmiernym opóźnieniom; potwierdzone w każdym obwieszczeniu).
 */
export type InterestKind = 'statutory_late' | 'commercial' | 'commercial_public_health';

export interface InterestRate {
  /** Data, od której stawka obowiązuje (YYYY-MM-DD). */
  validFrom: string;
  /** Odsetki ustawowe za opóźnienie, ułamek roczny (0.0925 = 9,25%). */
  statutoryLate: number;
  /** Odsetki w transakcjach handlowych (dłużnik inny niż publiczny podmiot leczniczy), ułamek roczny. */
  commercial: number;
  /** Obwieszczenia, z których wzięto obie wartości. Puste pole = wartość niesprawdzona. */
  source: string;
}

/** Różnica stawki dla publicznego podmiotu leczniczego (obwieszczenia: 13,75/15,75, 13,25/15,25, 12/14, 11,75/13,75). */
const PUBLIC_HEALTH_DISCOUNT = 0.02;

/**
 * Ostatni dzień, dla którego znamy stawkę handlową (obwieszczenie na II półrocze
 * 2026). Po nim odsetki handlowe są luką, nie przedłużeniem ostatniej stawki.
 * Przy nowym obwieszczeniu dopisz pozycję i przesuń datę.
 */
export const COMMERCIAL_COVERED_UNTIL = '2026-12-31';

const MS_USTAWOWE_2023 = 'M.P. 2023 poz. 1123 (11,25 % od 5.10.2023)';
const MS_USTAWOWE_2025 = {
  '2025-05-08': 'M.P. 2025 poz. 540',
  '2025-07-03': 'M.P. 2025 poz. 685',
  '2025-09-04': 'M.P. 2025 poz. 1015',
  '2025-10-09': 'M.P. 2025 poz. 1136',
  '2025-11-06': 'M.P. 2025 poz. 1192',
  '2025-12-04': 'M.P. 2025 poz. 1308',
} as const;

/**
 * Stawki posortowane rosnąco po dacie, jedna pozycja na każdą zmianę którejkolwiek
 * z dwóch stawek. Ustawowe: obwieszczenia Ministra Sprawiedliwości (stopa
 * referencyjna NBP + 5,5 pp). Handlowe: obwieszczenia ministra finansów, rozwoju
 * albo sprawiedliwości z art. 11c (stopa referencyjna z 1.01 albo 1.07 + 10 pp).
 */
export const INTEREST_RATES: readonly InterestRate[] = [
  { validFrom: '2025-01-01', statutoryLate: 0.1125, commercial: 0.1575, source: `ustawowe: ${MS_USTAWOWE_2023}; handlowe: M.P. 2024 poz. 1106` },
  { validFrom: '2025-05-08', statutoryLate: 0.1075, commercial: 0.1575, source: `ustawowe: ${MS_USTAWOWE_2025['2025-05-08']}; handlowe: M.P. 2024 poz. 1106` },
  { validFrom: '2025-07-01', statutoryLate: 0.1075, commercial: 0.1525, source: `ustawowe: ${MS_USTAWOWE_2025['2025-05-08']}; handlowe: M.P. 2025 poz. 602` },
  { validFrom: '2025-07-03', statutoryLate: 0.105, commercial: 0.1525, source: `ustawowe: ${MS_USTAWOWE_2025['2025-07-03']}; handlowe: M.P. 2025 poz. 602` },
  { validFrom: '2025-09-04', statutoryLate: 0.1025, commercial: 0.1525, source: `ustawowe: ${MS_USTAWOWE_2025['2025-09-04']}; handlowe: M.P. 2025 poz. 602` },
  { validFrom: '2025-10-09', statutoryLate: 0.1, commercial: 0.1525, source: `ustawowe: ${MS_USTAWOWE_2025['2025-10-09']}; handlowe: M.P. 2025 poz. 602` },
  { validFrom: '2025-11-06', statutoryLate: 0.0975, commercial: 0.1525, source: `ustawowe: ${MS_USTAWOWE_2025['2025-11-06']}; handlowe: M.P. 2025 poz. 602` },
  { validFrom: '2025-12-04', statutoryLate: 0.095, commercial: 0.1525, source: `ustawowe: ${MS_USTAWOWE_2025['2025-12-04']}; handlowe: M.P. 2025 poz. 602` },
  { validFrom: '2026-01-01', statutoryLate: 0.095, commercial: 0.14, source: `ustawowe: ${MS_USTAWOWE_2025['2025-12-04']}; handlowe: M.P. 2025 poz. 1257` },
  { validFrom: '2026-03-05', statutoryLate: 0.0925, commercial: 0.14, source: 'ustawowe: M.P. 2026 poz. 367; handlowe: M.P. 2025 poz. 1257' },
  { validFrom: '2026-07-01', statutoryLate: 0.0925, commercial: 0.1375, source: 'ustawowe: M.P. 2026 poz. 367; handlowe: M.P. 2026 poz. 642' },
];

/** Poniżej tej kwoty odsetki są śmieszne i agent w ogóle o nich nie mówi. */
export const MIN_INTEREST_PLN = 10;

/** Polska konwencja: rok = 365 dni, liczone po dniach rzeczywistych. */
const DAYS_IN_YEAR = 365;

// ═══════════════════════════════════════════════════════════════
// Naliczanie
// ═══════════════════════════════════════════════════════════════

export interface InterestPeriod {
  from: string;
  to: string;
  days: number;
  /** Stawka roczna użyta w tym podokresie. */
  rate: number;
  amount: number;
}

/** Dni, dla których rejestr nie ma stawki (od `from` włącznie, do `to` wyłącznie). */
export interface InterestGap {
  from: string;
  to: string;
  days: number;
}

export interface InterestResult {
  /** Suma za dni pokryte rejestrem. Przy `complete === false` NIE jest kwotą do żądania. */
  total: number;
  periods: InterestPeriod[];
  /** Dni bez stawki w rejestrze (FZ-004). */
  uncovered: InterestGap[];
  /** `true` tylko gdy rejestr pokrywa każdy dzień opóźnienia. */
  complete: boolean;
}

function toUtcDay(iso: string): number {
  return Math.floor(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / 86_400_000);
}

function fromUtcDay(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

/** Stawka na dzień albo `null`, gdy rejestr jej nie zna. */
function rateAt(day: number, kind: InterestKind): number | null {
  let value: InterestRate | null = null;
  for (const entry of INTEREST_RATES) {
    if (toUtcDay(entry.validFrom) <= day) value = entry;
  }
  if (!value) return null;
  if (kind === 'statutory_late') return value.statutoryLate;
  if (day > toUtcDay(COMMERCIAL_COVERED_UNTIL)) return null;
  return kind === 'commercial' ? value.commercial : value.commercial - PUBLIC_HEALTH_DISCOUNT;
}

function round2(value: number): number {
  return roundToCents(value);
}

/**
 * Odsetki od kwoty za okres, z podziałem na podokresy według zmian stopy.
 *
 * DLACZEGO PODOKRESY, A NIE JEDNA STAWKA: zaległość ciągnąca się przez
 * zmianę stopy naliczana jedną stawką daje kwotę, której klient nie obroni
 * przed kontrahentem — a wezwanie z kwotą nie do obronienia traci powagę
 * i zabiera powagę wszystkiemu, co wyślemy później.
 *
 * `from` to pierwszy dzień opóźnienia (dzień PO terminie), `to` to dzień
 * naliczenia. Dzień płatności nie jest dniem opóźnienia.
 */
export function calculateInterest(input: {
  principal: number;
  from: string;
  to: string;
  kind: InterestKind;
}): InterestResult {
  const start = toUtcDay(input.from);
  const end = toUtcDay(input.to);

  if (!Number.isFinite(input.principal) || input.principal <= 0 || end <= start) {
    return { total: 0, periods: [], uncovered: [], complete: true };
  }

  // Granice podokresów: start, każda zmiana stopy w środku, koniec.
  const boundaries = new Set<number>([start, end]);
  for (const entry of INTEREST_RATES) {
    const day = toUtcDay(entry.validFrom);
    if (day > start && day < end) boundaries.add(day);
  }
  // Koniec znanych stawek handlowych to osobna granica: dzień po nim to luka.
  const afterCovered = toUtcDay(COMMERCIAL_COVERED_UNTIL) + 1;
  if (afterCovered > start && afterCovered < end) boundaries.add(afterCovered);

  const sorted = [...boundaries].sort((a, b) => a - b);
  const periods: InterestPeriod[] = [];
  const uncovered: InterestGap[] = [];

  for (let i = 0; i < sorted.length - 1; i++) {
    const segmentStart = sorted[i]!;
    const segmentEnd = sorted[i + 1]!;
    const days = segmentEnd - segmentStart;
    const rate = rateAt(segmentStart, input.kind);
    if (rate === null) {
      const last = uncovered[uncovered.length - 1];
      if (last && last.to === fromUtcDay(segmentStart)) {
        last.to = fromUtcDay(segmentEnd);
        last.days += days;
      } else {
        uncovered.push({ from: fromUtcDay(segmentStart), to: fromUtcDay(segmentEnd), days });
      }
      continue;
    }
    const amount = round2((input.principal * rate * days) / DAYS_IN_YEAR);

    // Zmiana tylko drugiej stawki nie dzieli rozliczenia: sąsiednie odcinki
    // o tej samej stawce łączymy i liczymy kwotę od sumy dni.
    const prev = periods[periods.length - 1];
    if (prev && prev.rate === rate && prev.to === fromUtcDay(segmentStart)) {
      prev.to = fromUtcDay(segmentEnd);
      prev.days += days;
      prev.amount = round2((input.principal * rate * prev.days) / DAYS_IN_YEAR);
      continue;
    }

    periods.push({
      from: fromUtcDay(segmentStart),
      to: fromUtcDay(segmentEnd),
      days,
      rate,
      amount,
    });
  }

  return {
    total: round2(periods.reduce((sum, p) => sum + p.amount, 0)),
    periods,
    uncovered,
    complete: uncovered.length === 0,
  };
}

/**
 * Czy w ogóle proponować odsetki.
 *
 * Cztery warunki i każdy potrafi sam zablokować: stawki muszą być sprawdzone,
 * rejestr musi pokrywać cały okres, klient musi tego chcieć, a kwota musi mieć sens. Wezwanie z odsetkami
 * na osiemnaście groszy ośmiesza nadawcę.
 */
export function shouldOfferInterest(input: {
  total: number;
  clientOptedIn: boolean;
  /** `InterestResult.complete`: luka w rejestrze stawek blokuje propozycję. */
  complete: boolean;
}): boolean {
  if (!RATES_VERIFIED) return false;
  if (!input.complete) return false;
  if (!input.clientOptedIn) return false;
  return input.total >= MIN_INTEREST_PLN;
}

/**
 * Rozliczenie „od–do, stawka, kwota" do dołączenia do wezwania.
 *
 * Kontrahent ma widzieć, skąd wzięła się liczba. Kwota bez rozliczenia jest
 * dla niego żądaniem, a z rozliczeniem — wyliczeniem, z którym da się
 * dyskutować albo je przyjąć.
 */
export function formatInterestBreakdown(result: InterestResult): string[] {
  return result.periods.map(
    (p) =>
      `${p.from} – ${p.to} (${p.days} dni), stawka ${Number((p.rate * 100).toFixed(2))}% w skali roku: ${p.amount.toFixed(2)} zł`,
  );
}
