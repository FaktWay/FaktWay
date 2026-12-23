/**
 * Pytania biura do klienta z wyborem odpowiedzi (Z-020): `payment.unknown`
 * („Co to było?” o przelew bez dokumentu) i `expense.vehicle` („Do którego
 * auta?” przy koszcie paliwa).
 *
 * ODPOWIEDŹ JEST TYLKO INFORMACJĄ. Wykonawca zapisuje ją w szczegółach decyzji i
 * nic więcej: nie tworzy kosztu, nie zmienia kategorii ani `is_reviewed`, nie
 * dodaje reguły. Skutek w księgach wymaga zatwierdzonej karty reguły.
 *
 * Rysuje je tylko aplikacja na telefon; karty strony ich nie znają.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { renderCopy } from '@/lib/flo/copy';
import { floDb, type FloProposalRow } from '@/lib/flo/db-types';
import { factsFromPayload, fingerprintOf, vehicleFacts } from '@/lib/flo/fingerprint';
import { registerFloHandler, type FloHandler } from '@/lib/flo/handlers';
import { formatMoneyPlain } from '@/lib/flo/money';
import {
  createProposal,
  readOdpowiedzi,
  type CreateProposalInput,
  type CreateProposalResult,
} from '@/lib/flo/proposals';
import { documentCurrency, HOME_CURRENCY, STORED_GROSS_COLUMNS, storedGrossPln } from '@/lib/ocr/currency';
import { createAdminClient } from '@/lib/supabase/admin';
import { toGrosze } from '@/lib/xml/invoice-calculator';
import type { Database } from '@/types/database';
import type { FloAnswer, FloApproveInput, FloProposalKind } from '@/types/flo';

// ═══════════════════════════════════════════════════════════════
// Czy karta jest pytaniem do klienta
// ═══════════════════════════════════════════════════════════════

/** Rodzaje kart, które bywają pytaniem do klienta: ta sama lista co w `biuro_stan_miesiaca` (00244). */
export const RODZAJE_PYTAN_DO_KLIENTA = [
  'expense.review',
  'expense.rule',
  'expense.missing',
  'payment.unknown',
  'expense.vehicle',
] as const satisfies readonly FloProposalKind[];

/** Koszt z karty `expense.review`, odczytany przez wołającego. */
export interface KosztPytania {
  id: string;
  source: string;
  ksef_invoice_id: string | null;
  /** `expense_ksef_copies.status = 'linked'`: dokumentem jest koszt z KSeF, nie ta kopia. */
  polaczonaKopia: boolean;
}

/**
 * Czy karta czeka na odpowiedź klienta. Status i termin sprawdzane są tutaj, bo
 * `listOpen` oddaje też karty zatwierdzone i te po terminie, które dzienny puls
 * wygasza dopiero następnego ranka.
 *
 * `koszt` to koszt o identyfikatorze z ładunku karty albo `null`, gdy go nie ma;
 * liczy się tylko przy `expense.review`.
 */
export function czyPytanieDoKlienta(
  karta: Pick<FloProposalRow, 'kind' | 'status' | 'expires_at' | 'payload'>,
  koszt: KosztPytania | null,
  teraz: Date,
): boolean {
  if (karta.status !== 'open') return false;
  // Nieczytelna data daje NaN, a porównanie z NaN to „nie”.
  if (!(Date.parse(karta.expires_at) > teraz.getTime())) return false;
  if (!(RODZAJE_PYTAN_DO_KLIENTA as readonly string[]).includes(karta.kind)) return false;
  if (karta.kind !== 'expense.review') return true;

  const expenseId = karta.payload?.expenseId;
  return (
    typeof expenseId === 'string' &&
    koszt !== null &&
    koszt.id === expenseId &&
    koszt.source !== 'ksef_inbox' &&
    koszt.ksef_invoice_id === null &&
    !koszt.polaczonaKopia
  );
}

// ═══════════════════════════════════════════════════════════════
// Odpowiedzi
// ═══════════════════════════════════════════════════════════════

/** Zawsze ostatnia: klient ma wyjście, gdy nie zna odpowiedzi. */
export const NIE_WIEM: FloAnswer = { id: 'nie_wiem', label: 'Nie wiem, zapytaj biuro' };

const ODPOWIEDZI_PRZELEWU: readonly FloAnswer[] = [
  { id: 'podwykonawca', label: 'Podwykonawca, mam rachunek' },
  { id: 'prywatne', label: 'Prywatne' },
  { id: 'inne', label: 'Inne' },
  NIE_WIEM,
];

/** Z „Nie wiem” daje najwyżej sześć odpowiedzi. */
const MAX_POJAZDOW = 5;

/** Odpowiedź z listy na karcie albo `null`, gdy wartości nie ma lub jest spoza listy. */
export function wybranaOdpowiedz(
  payload: Record<string, unknown>,
  input: FloApproveInput | undefined,
): FloAnswer | null {
  return readOdpowiedzi(payload)?.find((odpowiedz) => odpowiedz.id === input?.value) ?? null;
}

const zapiszOdpowiedz: FloHandler = async ({ proposal, input }) => {
  const odpowiedz = wybranaOdpowiedz(proposal.payload, input);
  if (!odpowiedz) throw new Error('Odpowiedź spoza listy na karcie');
  return {
    summary: `Odpowiedź klienta: ${odpowiedz.label}`,
    details: { odpowiedz: odpowiedz.id, odpowiedzEtykieta: odpowiedz.label },
  };
};

registerFloHandler('payment.unknown', zapiszOdpowiedz);
registerFloHandler('expense.vehicle', zapiszOdpowiedz);

// ═══════════════════════════════════════════════════════════════
// Zadawanie pytań
// ═══════════════════════════════════════════════════════════════

export type Pytanie =
  | {
      rodzaj: 'payment.unknown';
      operacjaId: string;
      /** Kwota przelewu w groszach, dodatnia. */
      kwotaGr: number;
      /** Kod ISO waluty przelewu. */
      waluta: string;
      odbiorca: string | null;
      /** Dzień operacji, RRRR-MM-DD. Jego miesiąc jest miesiącem pytania. */
      data: string;
    }
  | {
      rodzaj: 'expense.vehicle';
      expenseId: string;
      /** Nazwy pojazdów firmy, od jednej do pięciu, w kolejności na ekranie. */
      pojazdy: readonly string[];
    };

export type WynikPytania =
  | CreateProposalResult
  /** Klient już odpowiedział; drugi raz nie pytamy. */
  | { status: 'answered'; id: string }
  /** Odpowiedź jest właśnie zapisywana; przerwany zapis otwiera pytanie ponownie (`flo.tick`). */
  | { status: 'in_progress'; id: string }
  /** Kosztu nie ma w tej firmie. */
  | { status: 'no_expense' };

/** Tyle dni pytanie czeka na odpowiedź; ponowne wywołanie liczy je od nowa. */
const WAZNOSC_DNI = 30;

/**
 * Zadaje klientowi pytania. Wynik ma tę samą kolejność co `pytania`. Klucz
 * tematu to rodzaj i identyfikator operacji albo kosztu, więc powtórzone
 * wywołanie odświeża otwartą kartę zamiast stawiać drugą.
 *
 * Błędne pytanie to wyjątek, zanim powstanie którakolwiek karta.
 */
export async function zapytajKlienta(tenantId: string, pytania: readonly Pytanie[]): Promise<WynikPytania[]> {
  pytania.forEach(sprawdzPytanie);
  const wyniki: WynikPytania[] = [];
  for (const pytanie of pytania) wyniki.push(await zadajPytanie(tenantId, pytanie));
  return wyniki;
}

async function zadajPytanie(tenantId: string, pytanie: Pytanie): Promise<WynikPytania> {
  const karta =
    pytanie.rodzaj === 'payment.unknown'
      ? kartaPrzelewu(tenantId, pytanie)
      : await kartaPojazdu(tenantId, pytanie);
  if (!karta) return { status: 'no_expense' };

  // `createProposal` zna tylko żywe karty, a zamknięta odpowiedzią ma zostać zamknięta.
  const odpowiedziane = await odpowiedzianaKarta(tenantId, karta.topicKey);
  if (odpowiedziane) return odpowiedziane;

  let wynik = await createProposal(karta);
  // Puste id: równoległe wywołanie utworzyło tę kartę przed nami. Teraz już ją widać.
  if (wynik.status === 'updated' && !wynik.id) wynik = await createProposal(karta);
  if (wynik.status !== 'created') return wynik;

  // Klient mógł odpowiedzieć między sprawdzeniem a zapisem: wtedy nowa karta pyta drugi raz o to samo.
  const wMiedzyczasie = await odpowiedzianaKarta(tenantId, karta.topicKey);
  if (!wMiedzyczasie) return wynik;
  const { error } = await floDb()
    .from('flo_proposals')
    .update({ status: 'expired', dismissed_reason: 'stale' })
    .eq('id', wynik.id)
    .eq('tenant_id', tenantId)
    .eq('status', 'open');
  if (error) throw new Error(error.message);
  return wMiedzyczasie;
}

async function odpowiedzianaKarta(tenantId: string, topicKey: string): Promise<WynikPytania | null> {
  const { data, error } = await floDb()
    .from('flo_proposals')
    .select('id, status')
    .eq('tenant_id', tenantId)
    .eq('topic_key', topicKey)
    .in('status', ['executing', 'done'])
    .limit(1);
  if (error) throw new Error(error.message);
  const karta = (data ?? [])[0];
  return karta ? { status: karta.status === 'done' ? 'answered' : 'in_progress', id: karta.id } : null;
}

function kartaPrzelewu(
  tenantId: string,
  pytanie: Extract<Pytanie, { rodzaj: 'payment.unknown' }>,
): CreateProposalInput {
  const { waluta } = pytanie;
  const kontrahent = pytanie.odbiorca?.trim() || null;
  const payload = {
    ...wspolnyLadunek(ODPOWIEDZI_PRZELEWU),
    operacjaId: pytanie.operacjaId,
    month: pytanie.data.slice(0, 7),
    kwotaGr: pytanie.kwotaGr,
    waluta,
    kontrahent,
    data: pytanie.data,
  };
  return {
    tenantId,
    kind: 'payment.unknown',
    topicKey: `payment.unknown:${pytanie.operacjaId}`,
    ...renderCopy('payment.unknown', {
      kwota: formatMoneyPlain(pytanie.kwotaGr / 100, waluta),
      odbiorca: kontrahent ?? 'bez nazwy na wyciągu',
      data: dataPoPolsku(pytanie.data),
    }),
    fingerprint: fingerprintOf(factsFromPayload(payload)),
    payload,
    ...wspolnePola(),
  };
}

async function kartaPojazdu(
  tenantId: string,
  pytanie: Extract<Pytanie, { rodzaj: 'expense.vehicle' }>,
): Promise<CreateProposalInput | null> {
  const client: SupabaseClient<Database> = createAdminClient();
  const { data: koszt, error } = await client
    .from('expenses')
    .select(`seller_name, issue_date, ${STORED_GROSS_COLUMNS}` as const)
    .eq('id', pytanie.expenseId)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!koszt) return null;

  // Koszt w walucie bez kursu ma w bazie kwotę dokumentu, więc bez „zł”.
  const waluta = storedGrossPln(koszt) === null ? documentCurrency({ currency: koszt.currency }) : HOME_CURRENCY;
  const kwota = Number(koszt.gross_amount);
  const facts = vehicleFacts(koszt);
  const odpowiedzi = [
    ...pytanie.pojazdy.map((nazwa, i) => ({ id: `pojazd_${i + 1}`, label: nazwa.trim() })),
    NIE_WIEM,
  ];
  return {
    tenantId,
    kind: 'expense.vehicle',
    topicKey: `expense.vehicle:${pytanie.expenseId}`,
    ...renderCopy('expense.vehicle', {
      sprzedawca: koszt.seller_name.trim() || 'Koszt bez nazwy sprzedawcy',
      kwota: formatMoneyPlain(kwota, waluta),
      data: dataPoPolsku(koszt.issue_date),
    }),
    fingerprint: fingerprintOf(facts),
    payload: {
      ...wspolnyLadunek(odpowiedzi),
      expenseId: pytanie.expenseId,
      kwotaGr: toGrosze(kwota),
      waluta,
      kontrahent: koszt.seller_name.trim() || null,
      data: koszt.issue_date,
      facts,
    },
    evidence: [{ label: 'Wydatek', href: `/expenses/${pytanie.expenseId}` }],
    ...wspolnePola(),
  };
}

function wspolnyLadunek(odpowiedzi: readonly FloAnswer[]) {
  return {
    odpowiedzi,
    primaryLabel: 'Wybierz odpowiedź',
    // Bez „Nigdy więcej takich”: jedno dotknięcie uciszyłoby pytania biura na kwartał.
    secondary: [{ label: 'Nie teraz', intent: 'snooze' }],
  };
}

function wspolnePola() {
  return { expiresAt: new Date(Date.now() + WAZNOSC_DNI * 86_400_000), priority: 30 };
}

function dataPoPolsku(iso: string): string {
  return iso.slice(0, 10).split('-').reverse().join('.');
}

function sprawdzPytanie(pytanie: Pytanie): void {
  if (pytanie.rodzaj === 'payment.unknown') {
    if (!pytanie.operacjaId.trim()) throw new Error('Pytanie o przelew bez identyfikatora operacji');
    if (!Number.isSafeInteger(pytanie.kwotaGr) || pytanie.kwotaGr <= 0) {
      throw new Error('Pytanie o przelew wymaga dodatniej kwoty w groszach');
    }
    // `documentCurrency` nieznany kod zamienia na PLN, a obca kwota nie może udawać złotych.
    if (!/^[A-Z]{3}$/.test(pytanie.waluta)) throw new Error('Pytanie o przelew wymaga kodu waluty ISO');
    if (!dzienKalendarza(pytanie.data)) throw new Error('Pytanie o przelew wymaga daty RRRR-MM-DD');
    return;
  }
  const nazwy = pytanie.pojazdy.map((nazwa) => nazwa.trim());
  if (nazwy.length < 1 || nazwy.length > MAX_POJAZDOW || nazwy.includes('') || new Set(nazwy).size !== nazwy.length) {
    throw new Error(`Pytanie o pojazd wymaga od 1 do ${MAX_POJAZDOW} różnych nazw`);
  }
}

function dzienKalendarza(data: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return false;
  const dzien = new Date(`${data}T00:00:00Z`);
  return !Number.isNaN(dzien.getTime()) && dzien.toISOString().slice(0, 10) === data;
}
