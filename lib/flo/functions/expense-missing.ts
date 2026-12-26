/**
 * W-04 — łowca zapomnianych kosztów (krok 21 planu).
 *
 * Co miesiąc ten sam hosting, ta sama subskrypcja, ten sam abonament.
 * W tym miesiącu dokumentu nie ma. Agent pyta, czy się zgubił.
 *
 * ZASADA JĘZYKOWA, KTÓRA JEST TU WAŻNIEJSZA OD KODU:
 *
 * Mówimy WYŁĄCZNIE o dokumencie, nigdy o kwocie do dopisania. Zdanie
 * „brakuje kosztu za hosting — dodać?" czyta się jak propozycja dorobienia
 * dokumentu, czyli zachęta do zaniżenia podatku. Zdanie „czy zgubił się
 * dokument za hosting?" pyta o to samo i nie proponuje niczego, czego nie
 * wolno. Różnica jest w jednym słowie i w tym, kto poniesie konsekwencje.
 *
 * Dlatego w tym module NIE MA i nie będzie ścieżki tworzącej wydatek.
 * Jedyne wyjście z tej karty prowadzi do wgrania pliku albo zdjęcia —
 * pilnuje tego osobny test przeszukujący źródła.
 */

import { fingerprintOf } from '@/lib/flo/fingerprint';
import { formatMoneyPlain } from '@/lib/flo/money';
import type { CreateProposalInput } from '@/lib/flo/proposals';
import { warsawMidnightIso } from '@/lib/format/warsaw-date';
import { HOME_CURRENCY } from '@/lib/ocr/currency';
import { toGrosze } from '@/lib/xml/invoice-calculator';

// ═══════════════════════════════════════════════════════════════
// Wykrywanie cykli
// ═══════════════════════════════════════════════════════════════

/** Ile miesięcy z rzędu musi wystąpić koszt, żeby nazwać to cyklem. */
const CYCLE_MIN_MONTHS = 3;

/**
 * W ilu poprzednich miesiącach szukamy ostatniego kosztu. Zakończony abonament
 * daje więc najwyżej dwa pytania, nawet gdy klient nie odpowie na żadne.
 */
const CYCLE_ALIVE_MONTHS = 2;

/** O ile kwota może się wahać, a nadal jest „tym samym kosztem". */
const AMOUNT_TOLERANCE = 0.35;

/** Ile pozycji pokazujemy wprost. Reszta zwinięta. */
export const MAX_SHOWN = 3;

export interface ExpenseRecord {
  id: string;
  sellerName: string | null;
  grossAmount: number;
  /** Waluta `grossAmount`: złote tylko wtedy, gdy koszt je naprawdę ma. */
  currency: string;
  /** YYYY-MM-DD */
  issueDate: string;
}

export interface TypicalAmount {
  amount: number;
  currency: string;
}

export interface RecurringCycle {
  sellerName: string;
  /** Mediana kwoty do opisu, nie do księgowania; `null`, gdy koszty są w różnych walutach. */
  typical: TypicalAmount | null;
  /** Miesiące, w których koszt wystąpił, jako YYYY-MM. */
  months: string[];
}

function monthKey(isoDate: string): string {
  return isoDate.slice(0, 7);
}

/** Miesiąc (YYYY-MM) o tyle miesięcy wcześniejszy. */
export function monthsBefore(month: string, count: number): string {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year!, number! - 1 - count, 1)).toISOString().slice(0, 7);
}

/** Po czym poznajemy tego samego sprzedawcę: w cyklu i na liście zapomnianych. */
export function sellerKey(sellerName: string): string {
  return sellerName.trim().toLowerCase();
}

/** Korekta zmniejszająca od sprzedawcy to nie dokument, o który pytamy: faktury za ten miesiąc dalej może nie być. */
const isPurchase = ({ grossAmount }: ExpenseRecord): boolean => grossAmount > 0;

function hasMonthsInRow(months: readonly string[], count: number): boolean {
  return months.some((month) =>
    Array.from({ length: count }, (_, back) => monthsBefore(month, back)).every((m) =>
      months.includes(m),
    ),
  );
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Mediana kwot w każdej walucie osobno albo `null`, gdy w którejś nie ma rytmu.
 *
 * Kwoty muszą być do siebie podobne. Sprzedawca, u którego raz jest 50 zł,
 * a raz 5000, nie ma rytmu, tylko dużo zakupów. Sto euro obok czterystu
 * złotych niczego takiego nie dowodzi, więc walut nie porównujemy ze sobą.
 */
function typicalAmounts(records: readonly ExpenseRecord[]): TypicalAmount[] | null {
  const byCurrency = new Map<string, number[]>();
  for (const { currency, grossAmount } of records) {
    byCurrency.set(currency, [...(byCurrency.get(currency) ?? []), grossAmount]);
  }

  const result: TypicalAmount[] = [];
  for (const [currency, amounts] of byCurrency) {
    const typical = median(amounts);
    if (typical <= 0) return null;
    if (amounts.some((a) => Math.abs(a - typical) / typical > AMOUNT_TOLERANCE)) return null;
    result.push({ amount: typical, currency });
  }
  return result;
}

/**
 * Znajduje koszty powtarzające się miesiąc w miesiąc.
 *
 * Wymagamy trzech miesięcy z rzędu, nie trzech dokumentów: dwie faktury
 * z tego samego miesiąca to nie jest rytm, tylko dwa zakupy, a faktury co
 * kwartał nie mają prawa być szukane co miesiąc.
 */
export function detectRecurringCycles(
  expenses: readonly ExpenseRecord[],
): RecurringCycle[] {
  const bySeller = new Map<string, ExpenseRecord[]>();

  for (const expense of expenses) {
    if (!expense.sellerName || !isPurchase(expense)) continue;
    const key = sellerKey(expense.sellerName);
    const list = bySeller.get(key) ?? [];
    list.push(expense);
    bySeller.set(key, list);
  }

  const cycles: RecurringCycle[] = [];

  for (const records of bySeller.values()) {
    const months = [...new Set(records.map((r) => monthKey(r.issueDate)))].sort();
    if (!hasMonthsInRow(months, CYCLE_MIN_MONTHS)) continue;

    const typical = typicalAmounts(records);
    if (!typical) continue;

    cycles.push({
      sellerName: records[0]!.sellerName!,
      typical: typical.length === 1 ? typical[0]! : null,
      months,
    });
  }

  return cycles;
}

export interface MissingDocument {
  sellerName: string;
  /** `null`: koszty w różnych walutach, karta podaje samą nazwę. */
  typical: TypicalAmount | null;
  /** Miesiąc, w którym brakuje dokumentu (YYYY-MM). */
  month: string;
}

/**
 * Najpierw złote od największej kwoty (największa realna strata na górze),
 * potem reszta po nazwie: kwot w różnych walutach nie da się porównać.
 */
function byLoss(a: MissingDocument, b: MissingDocument): number {
  const pln = ({ typical }: MissingDocument) =>
    typical?.currency === HOME_CURRENCY ? typical.amount : null;
  const [x, y] = [pln(a), pln(b)];
  if (x !== null && y !== null) return y - x;
  if (x === null && y === null) return a.sellerName.localeCompare(b.sellerName, 'pl');
  return x === null ? 1 : -1;
}

/**
 * Które cykle nie mają dokumentu w bieżącym miesiącu.
 *
 * Sprawdzamy dopiero po dziesiątym dniu: faktura za hosting potrafi przyjść
 * piątego, a pytanie pierwszego byłoby nagabywaniem o coś, co jest w drodze.
 *
 * Cykl bez kosztu w dwóch poprzednich miesiącach uznajemy za zakończony.
 */
export function findMissingThisMonth(
  cycles: readonly RecurringCycle[],
  now: Date,
  minDayOfMonth = 10,
): MissingDocument[] {
  if (now.getUTCDate() < minDayOfMonth) return [];

  const current = now.toISOString().slice(0, 7);
  const recent = Array.from({ length: CYCLE_ALIVE_MONTHS }, (_, i) =>
    monthsBefore(current, i + 1),
  );

  return cycles
    .filter((cycle) => !cycle.months.includes(current))
    .filter((cycle) => recent.some((month) => cycle.months.includes(month)))
    .map((cycle) => ({
      sellerName: cycle.sellerName,
      typical: cycle.typical,
      month: current,
    }))
    .sort(byLoss);
}

/**
 * Sprzedawcy z otwartej karty, których dokumentu dalej nie ma, choć rytm kosztów już ich nie wskazuje,
 * np. bo ktoś poprawił kwotę przy starszym koszcie. Pytanie znika z dokumentem, nie z rytmem.
 * Sprzedawca bez żadnego kosztu odpada: to dawna nazwa, zmieniona we wszystkich kosztach, a nowa jest na liście sama.
 */
export function withStillMissing(
  missing: readonly MissingDocument[],
  asked: readonly MissingDocument[],
  expenses: readonly ExpenseRecord[],
): MissingDocument[] {
  const known = new Set(missing.map(({ sellerName }) => sellerKey(sellerName)));
  const still = asked.filter(({ sellerName, month }) => {
    if (known.has(sellerKey(sellerName))) return false;
    const own = expenses.filter((e) => e.sellerName !== null && sellerKey(e.sellerName) === sellerKey(sellerName) && isPurchase(e));
    return own.length > 0 && !own.some((e) => monthKey(e.issueDate) === month);
  });
  return [...missing, ...still].sort(byLoss);
}

// ═══════════════════════════════════════════════════════════════
// Karta
// ═══════════════════════════════════════════════════════════════

/** Tyle dni żyje pytanie w firmie bez biura. */
const WAZNOSC_DNI = 21;

/** W firmie, którą prowadzi biuro, pytanie czeka do tego dnia następnego miesiąca włącznie (Z-151): do ostatniego dnia na składki. */
const OSTATNI_DZIEN_Z_BIUREM = 20;

/** Koniec pytania w firmie z biurem. Zależy tylko od miesiąca pytania, więc odświeżanie karty go nie przesuwa. */
export function biuroCardExpiry(month: string): Date {
  return new Date(warsawMidnightIso(`${monthsBefore(month, -1)}-${OSTATNI_DZIEN_Z_BIUREM + 1}`));
}

export function buildMissingDocsProposal(input: {
  tenantId: string;
  missing: readonly MissingDocument[];
  month: string;
  /** Firmę prowadzi biuro. */
  zBiurem?: boolean;
  /** Zdjęci z tej karty, bo ich dokument jest. Klient ich nie widzi; wracają, gdy dokument okaże się z innego miesiąca. */
  found?: readonly MissingDocument[];
  now?: Date;
}): CreateProposalInput | null {
  const now = input.now ?? new Date();
  if (input.missing.length === 0) return null;

  const shown = input.missing.slice(0, MAX_SHOWN);
  const hidden = input.missing.length - shown.length;

  const list = shown
    .map(({ sellerName, typical }) =>
      typical
        ? `${sellerName} (zwykle ${formatMoneyPlain(typical.amount, typical.currency)})`
        : sellerName,
    )
    .join(', ');

  const title =
    input.missing.length === 1
      ? `Brakuje dokumentu: ${shown[0]!.sellerName}`
      : `Brakuje dokumentów za ten miesiąc`;

  const tail = hidden > 0 ? ` i jeszcze ${hidden} podobnych` : '';

  return {
    tenantId: input.tenantId,
    kind: 'expense.missing',
    topicKey: `expense.missing:${input.month}`,
    title,
    // Zdanie mówi o DOKUMENCIE, nigdy o dopisaniu kwoty.
    body: `Co miesiąc masz tu koszt: ${list}${tail}. W tym miesiącu nie widzę dokumentu — zgubił się?`,
    fingerprint: fingerprintOf({
      month: input.month,
      sellers: input.missing.map((m) => m.sellerName).join('|'),
    }),
    expiresAt: input.zBiurem ? biuroCardExpiry(input.month) : new Date(now.getTime() + WAZNOSC_DNI * 86_400_000),
    priority: 75,
    payload: {
      month: input.month,
      // Nazwy czyta `sellersToForget`, a zwykłe kwoty lista pytań w aplikacji
      // (Z-007). Kwota zawsze z walutą, żeby nikt nie odczytał jej jako złotych.
      // Jest tylko do pokazania: wydatku z niej nie tworzymy.
      missing: cardEntries(input.missing),
      ...(input.found?.length ? { found: cardEntries(input.found) } : {}),
      hiddenCount: hidden,
      // Ta karta nie ma czego wykonać — prowadzi do wgrania dokumentu.
      // Gdyby miała akcję „wykonaj", handler musiałby udawać, że coś zrobił.
      primaryIntent: 'open',
      primaryLabel: 'Wgraj dokument',
    },
    evidence: [{ label: 'Twoje koszty', href: '/expenses' }],
  };
}

/**
 * Sprzedawcy z karty, na którą klient odpowiedział „Nie mam tych dokumentów”.
 *
 * Klient rezygnujący z hostingu ma usłyszeć pytanie raz, nie co miesiąc.
 * Listę czyta z zamkniętych kart producent; niczego osobno nie zapisujemy.
 */
export function sellersToForget(
  payload: Record<string, unknown>,
): string[] {
  const missing = payload.missing;
  if (!Array.isArray(missing)) return [];
  return missing
    .map((entry) =>
      typeof entry === 'object' && entry !== null
        ? String((entry as Record<string, unknown>).sellerName ?? '')
        : '',
    )
    .filter((name) => name.length > 0);
}

export const cardEntries = (documents: readonly MissingDocument[]) =>
  documents.map(({ sellerName, typical }) => ({
    sellerName,
    zwykle: typical && { kwotaGr: toGrosze(typical.amount), waluta: typical.currency },
  }));

/** Sprzedawcy z karty razem ze zwykłą kwotą: `missing`, o których pyta, albo `found`, których dokument już jest. Karty sprzed Z-007 mają same nazwy. */
export function sellersFromCard(payload: Record<string, unknown>, list: 'missing' | 'found', month: string): MissingDocument[] {
  const entries = payload[list];
  if (!Array.isArray(entries)) return [];
  return (entries as unknown[]).flatMap((entry) => {
    const { sellerName, zwykle } = (entry ?? {}) as { sellerName?: unknown; zwykle?: { kwotaGr?: unknown; waluta?: unknown } | null };
    if (typeof sellerName !== 'string' || !sellerName.trim()) return [];
    const typical = typeof zwykle?.kwotaGr === 'number' && typeof zwykle.waluta === 'string'
      ? { amount: zwykle.kwotaGr / 100, currency: zwykle.waluta }
      : null;
    return [{ sellerName, typical, month }];
  });
}

/** Karta z odpowiedzią „Nie mam tych dokumentów” i miesiąc (YYYY-MM), o który pytała. */
export interface ForgottenCard {
  month: string;
  payload: Record<string, unknown>;
}

/**
 * Zdejmuje z listy braków sprzedawców, których dokumentów klient już nie ma.
 *
 * Sprzedawca wraca, gdy ma koszt z datą w miesiącu pytania albo późniejszą:
 * skoro znowu coś przysłał, to jednak jest. Przy kilku odpowiedziach liczy się
 * ostatnia, inaczej koszt sprzed niej unieważniałby ją od razu.
 */
export function withoutForgotten(
  missing: readonly MissingDocument[],
  cards: readonly ForgottenCard[],
  expenses: readonly Pick<ExpenseRecord, 'sellerName' | 'issueDate'>[],
): MissingDocument[] {
  const askedIn = new Map<string, string>();
  for (const card of cards) {
    for (const seller of sellersToForget(card.payload)) {
      const key = sellerKey(seller);
      const known = askedIn.get(key);
      if (!known || known < card.month) askedIn.set(key, card.month);
    }
  }

  return missing.filter(({ sellerName }) => {
    const key = sellerKey(sellerName);
    const month = askedIn.get(key);
    if (!month) return true;
    return expenses.some(
      (expense) =>
        expense.sellerName !== null &&
        sellerKey(expense.sellerName) === key &&
        monthKey(expense.issueDate) >= month,
    );
  });
}
