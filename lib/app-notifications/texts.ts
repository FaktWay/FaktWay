import { createHash } from 'node:crypto';

import { monthLabel } from '@/lib/expenses/month';
import { formatPlMoney } from '@/lib/format/pl';
import { countLabel } from '@/lib/i18n/plural';

import type { AppNotificationInput } from './types';

/**
 * Treści i klucze wpisów w dzwonku (plan kompletnej aplikacji, krok 8.1,
 * część 2, 00188). Klucz obiektu jest STAŁY dla tego samego zdarzenia, więc
 * ponowienie joba trafia w UNIQUE i nie dubluje wpisu.
 *
 * Teksty bez trybu rozkazującego przy podatkach i bez długich myślników;
 * termin podatku bierze treść z modułu księgowości (ta sama co push i mail).
 */

/** Sprzedawca bez nazwy w metadanych KSeF ma w koszcie „Nieznany” (`auto-categorize-inbox.ts`). */
const UNKNOWN_SELLER = 'Nieznany';

/** Kwota z walutą; kwot w walutach obcych nie podpisujemy „zł” (plan Finora §2.4 pkt 6). */
function money(amount: number, currency: string): string {
  const code = currency.trim().toUpperCase();
  return `${formatPlMoney(amount)} ${code === 'PLN' ? 'zł' : code}`;
}

function invoiceLabel(invoiceNumber: string | null): string {
  return invoiceNumber?.trim() || 'Faktura bez numeru';
}

/** Nowa faktura zakupu ze skrzynki KSeF; link do kosztu, który z niej powstał. */
export function inboxNewNotification(input: {
  tenantId: string;
  invoiceId: string;
  expenseId: string;
  documentNumber: string;
  sellerName: string | null;
  grossAmount: number;
  currency: string;
}): AppNotificationInput {
  const seller = input.sellerName?.trim();
  const from = seller && seller !== UNKNOWN_SELLER ? ` od ${seller}` : '';
  const amount = Number.isFinite(input.grossAmount) ? `, ${money(input.grossAmount, input.currency)}` : '';
  return {
    tenantId: input.tenantId,
    kind: 'inbox_new',
    objectKey: input.invoiceId,
    title: 'Nowa faktura zakupu',
    body: `${input.documentNumber}${from}${amount}`,
    link: `/expenses/${input.expenseId}`,
  };
}

/** Faktura sprzedaży przyjęta w KSeF (raz na fakturę). */
export function invoiceAcceptedNotification(input: {
  tenantId: string;
  invoiceId: string;
  invoiceNumber: string | null;
  ksefNumber: string | null;
}): AppNotificationInput {
  const label = invoiceLabel(input.invoiceNumber);
  const ksef = input.ksefNumber?.trim();
  return {
    tenantId: input.tenantId,
    kind: 'invoice_accepted',
    objectKey: input.invoiceId,
    title: 'Faktura przyjęta w KSeF',
    body: ksef ? `${label}, numer KSeF ${ksef}` : label,
    link: `/invoices/${input.invoiceId}`,
  };
}

/**
 * Faktura odrzucona za treść. Klucz z faktury i skrótu powodu, jak klucz maila
 * o odrzuceniu (`notify-user.ts`): ponowienie tego samego zdarzenia trafia
 * w ten sam klucz, a odrzucenie z innym powodem dostaje własny wpis. Powodu nie
 * przepisujemy (bywa techniczny); strona faktury pokazuje go z podpowiedzią.
 *
 * `beforeKsef`: plik nie przeszedł sprawdzenia schematu FA(3) przed wysyłką
 * (`XSD_INVALID`), więc do KSeF nie trafił. Tekst mówi wtedy właśnie to, a nie
 * „odrzucona w KSeF”.
 */
export function invoiceRejectedNotification(input: {
  tenantId: string;
  invoiceId: string;
  invoiceNumber: string | null;
  error: string;
  beforeKsef?: boolean;
}): AppNotificationInput {
  const digest = createHash('sha256').update(input.error).digest('hex').slice(0, 16);
  const label = invoiceLabel(input.invoiceNumber);
  return {
    tenantId: input.tenantId,
    kind: 'invoice_rejected',
    objectKey: `${input.invoiceId}:${digest}`,
    title: input.beforeKsef ? 'Faktura nie trafiła do KSeF' : 'Faktura odrzucona w KSeF',
    body: input.beforeKsef
      ? `${label}: dane nie przeszły sprawdzenia przed wysyłką. Szczegóły są na stronie faktury.`
      : `${label}: powód odrzucenia jest na stronie faktury.`,
    link: `/invoices/${input.invoiceId}`,
  };
}

/**
 * Wpłata zapisana przy fakturze sprzedaży (krok 8.1, część 3, 00197). Tytuł
 * mówi o stanie faktury PO tej wpłacie: „Otrzymana płatność”, gdy nic nie
 * zostało do zapłaty, inaczej „Wpłata częściowa” z pozostałą sumą. Klucz to
 * wpłata: jedna wpłata ma najwyżej jeden wpis, nawet gdy ponowienie zadania
 * policzy stan inaczej (np. po cofnięciu innej wpłaty w międzyczasie).
 *
 * Kwoty w walucie faktury: wpłaty z „Zapisz wpłatę” są tylko w PLN (00176),
 * ale „Zapłacone” (00158) oznacza też fakturę walutową na całą resztę.
 */
export function paymentReceivedNotification(input: {
  tenantId: string;
  invoiceId: string;
  paymentId: string;
  invoiceNumber: string | null;
  buyerName: string | null;
  amount: number;
  /** Do zapłaty po tej wpłacie, już zaokrąglone do groszy (`outstandingOf`); 0 = opłacona. */
  remaining: number;
  currency: string;
}): AppNotificationInput {
  const number = input.invoiceNumber?.trim();
  const buyer = input.buyerName?.trim();
  const paid = `${money(input.amount, input.currency)} za ${number || 'fakturę bez numeru'}${buyer ? ` od ${buyer}` : ''}`;
  const fullyPaid = input.remaining <= 0;
  return {
    tenantId: input.tenantId,
    kind: 'payment_received',
    objectKey: input.paymentId,
    title: fullyPaid ? 'Otrzymana płatność' : 'Wpłata częściowa',
    body: fullyPaid
      ? `${paid}, faktura opłacona w całości`
      : `${paid}, pozostało do zapłaty ${money(input.remaining, input.currency)}`,
    link: `/invoices/${input.invoiceId}`,
  };
}

/**
 * Termin podatku albo składek z kalendarza modułu księgowości: tytuł, treść
 * i link przypomnienia (`trescTerminu`), klucz jak w `tax_notifications`
 * (rozliczenie i etap, np. `2026-10:termin-5:2026-11-20`).
 */
export function taxDeadlineNotification(input: {
  tenantId: string;
  miesiac: string;
  etap: string;
  tytul: string;
  tresc: string;
  adres: string;
}): AppNotificationInput {
  return {
    tenantId: input.tenantId,
    kind: 'tax_deadline',
    objectKey: `${input.miesiac}:${input.etap}`,
    title: input.tytul,
    body: input.tresc,
    link: input.adres,
  };
}

/** „Biuro <nazwa>”; słowa „Biuro” nie powtarza, gdy nazwa sama się od niego zaczyna. */
export function biuroLabel(nazwaBiura: string): string {
  const nazwa = nazwaBiura.trim();
  return /^biuro(\s|$)/i.test(nazwa) ? nazwa : `Biuro ${nazwa}`;
}

/**
 * Otwarte pytania biura do klienta (Z-033). Klucz to dzień w Polsce, więc firma
 * dostaje najwyżej jeden wpis dziennie. Bez linku: odpowiada się w aplikacji na
 * telefonie, strona nie ma takiego ekranu. Bez kwot i nazw kontrahentów.
 */
export function biuroPytaniaNotification(input: {
  tenantId: string;
  nazwaBiura: string;
  liczba: number;
  /** RRRR-MM-DD, Europe/Warsaw. */
  dzien: string;
}): AppNotificationInput {
  const pytania = countLabel(input.liczba, ['krótkie pytanie', 'krótkie pytania', 'krótkich pytań']);
  return {
    tenantId: input.tenantId,
    kind: 'biuro_pytania',
    objectKey: input.dzien,
    title: `${biuroLabel(input.nazwaBiura)}: ${pytania}`,
    body: 'Odpowiesz na nie w aplikacji FaktWay na telefonie.',
    link: null,
  };
}

/** Klucz powiadomienia o kwotach: jedno na wersję miesiąca `RRRR-MM`. */
export const kluczKwotBiura = (miesiac: string, wersja: number): string => `${miesiac}:${wersja}`;

/** Kwoty wysłane przez biuro (Z-033): jeden wpis na wersję miesiąca, bez samych kwot i bez linku. Poprawka ma własny tekst (Z-145). */
export function biuroKwotyNotification(input: {
  tenantId: string;
  nazwaBiura: string;
  /** RRRR-MM. */
  miesiac: string;
  wersja: number;
  /** Klient dostał już wcześniej inne kwoty za ten miesiąc (`czyPoprawka`). */
  poprawka: boolean;
}): AppNotificationInput {
  // „listopad 2026”: sama nazwa, bo biernik („za listopad”) ma tę samą formę.
  const [miesiac] = monthLabel(input.miesiac).split(' ');
  return {
    tenantId: input.tenantId,
    kind: 'biuro_kwoty',
    objectKey: kluczKwotBiura(input.miesiac, input.wersja),
    title: `${biuroLabel(input.nazwaBiura)}: ${input.poprawka ? 'poprawione kwoty' : 'kwoty do zapłaty'} za ${miesiac}`,
    body: input.poprawka
      ? 'Zmieniły się kwoty albo terminy wysłane wcześniej. Aktualne są w aplikacji FaktWay na telefonie.'
      : 'Kwoty i terminy są w aplikacji FaktWay na telefonie.',
    link: null,
  };
}
