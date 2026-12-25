/**
 * Treść pytania biura do klienta (Z-007, Z-136): jedno miejsce dla trasy aplikacji i dla panelu, więc biuro
 * czyta to samo pytanie i te same napisy odpowiedzi, które widział klient. Funkcje czyste.
 *
 * Tytuł i treść karty pisze agent w pierwszej osobie, dlatego nie wychodzą do klienta (D13).
 */

import { ID_ODPOWIEDZI, type OdpowiedzDoWyboru, type PytanieOdBiura, type SprzedawcaBezDokumentu } from '@/lib/api/mobile/kontrakt-pytania';
import { monthLabel } from '@/lib/expenses/month';
import type { FloProposalRow } from '@/lib/flo/db-types';
import { formatMoneyPlain } from '@/lib/flo/money';
import { readOdpowiedzi } from '@/lib/flo/proposals';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { documentCurrency, HOME_CURRENCY, storedGrossPln } from '@/lib/ocr/currency';
import { toGrosze } from '@/lib/xml/invoice-calculator';

type Karta = Pick<FloProposalRow, 'kind' | 'status' | 'title' | 'payload' | 'created_at'>;

/** Koszt z kolumnami `STORED_GROSS_COLUMNS`. */
export interface KosztTresci {
  id: string;
  issue_date: string;
  seller_name: string | null;
  gross_amount: number | string | null;
  currency: string | null;
  fx: unknown;
  pln_confirmation: unknown;
}

export interface TrescPytania extends Omit<PytanieOdBiura, 'id' | 'wersja' | 'rodzaj' | 'odpowiedzi'> {
  /** `null`: listy odpowiedzi nie da się odczytać, więc klient nie miałby jak odpowiedzieć. */
  odpowiedzi: OdpowiedzDoWyboru[] | null;
}

type Pola = Pick<TrescPytania, 'pytanie' | 'odpowiedzi'> & Partial<TrescPytania>;

const PUSTE = { kwotaGr: null, waluta: null, kontrahent: null, data: null, kosztId: null, sprzedawcy: [] };

/** Napisy odpowiedzi stałych; `nieMamDokumentow` zależy od liczby sprzedawców. */
const ZGADZA_SIE: OdpowiedzDoWyboru = { id: ID_ODPOWIEDZI.zgadzaSie, etykieta: 'Zgadza się' };
const ZAWSZE_TAK: OdpowiedzDoWyboru = { id: ID_ODPOWIEDZI.zawszeTak, etykieta: 'Zawsze tak' };
const PYTAJ: OdpowiedzDoWyboru = { id: ID_ODPOWIEDZI.pytajZaKazdymRazem, etykieta: 'Pytaj za każdym razem' };

const tekst = (wartosc: unknown): string | null => (typeof wartosc === 'string' && wartosc.trim() ? wartosc.trim() : null);

/** Kwota zawsze z walutą: jedno bez drugiego to brak kwoty. */
function kwota(kwotaGr: unknown, waluta: unknown): { kwotaGr: number; waluta: string } | null {
  return typeof kwotaGr === 'number' && Number.isSafeInteger(kwotaGr) && typeof waluta === 'string' && /^[A-Z]{3}$/.test(waluta)
    ? { kwotaGr, waluta }
    : null;
}

/** Złote, gdy je znamy, a bez kursu kwota i waluta z dokumentu. Nieznana kwota to `null`, nie zero. */
function kwotaKosztu(koszt: KosztTresci) {
  // `Number(null)` i `Number('')` to 0, a „0 zł” klient mógłby potwierdzić.
  if (koszt.gross_amount === null || koszt.gross_amount === '' || !Number.isFinite(Number(koszt.gross_amount))) return null;
  const zlote = storedGrossPln({ ...koszt });
  return zlote === null
    ? kwota(toGrosze(Number(koszt.gross_amount)), documentCurrency(koszt))
    : kwota(toGrosze(zlote), HOME_CURRENCY);
}

/** Tytuł karty kosztu: „{sprzedawca}, {kwota z walutą}”, czasem z dopiskiem (`expense.review` w `lib/flo/copy.ts`). */
const TYTUL_KOSZTU = /^(.+), (-?\d[\d\s]*,\d{2})\s(zł|[A-Z]{3})(?: — .*)?$/;

/**
 * Co klient miał przed sobą, gdy zamykał kartę kosztu. Koszt ktoś mógł potem poprawić, a biuro nie może czytać, że klient potwierdził
 * nowe dane, więc obecnego kosztu tu nie ma. Kwota z tytułu jest tą ze zgody: wykonawca przyjmuje ją tylko wtedy, gdy koszt ma jeszcze
 * tę samą (`fingerprint`). Dnia karta nie zapisuje, a z nieczytelnego tytułu nie zgadujemy niczego.
 */
function zZamknietejKarty(title: string): Pick<TrescPytania, 'kwotaGr' | 'waluta' | 'kontrahent' | 'data'> {
  const [, sprzedawca, liczba, waluta] = TYTUL_KOSZTU.exec(title) ?? [];
  if (!sprzedawca || !liczba || !waluta) return { kwotaGr: null, waluta: null, kontrahent: null, data: null };
  return { kwotaGr: Number(liczba.replace(/[\s,]/g, '')), waluta: waluta === 'zł' ? HOME_CURRENCY : waluta, kontrahent: sprzedawca, data: null };
}

const zamknieta = (karta: Pick<Karta, 'status'>) => karta.status === 'done' || karta.status === 'dismissed';

function pytanieOKoszt(karta: Karta, koszt: KosztTresci): Pola {
  const stan = zamknieta(karta) ? zZamknietejKarty(karta.title) : { ...PUSTE, ...kwotaKosztu(koszt), kontrahent: tekst(koszt.seller_name), data: koszt.issue_date };
  // Bez złotych „Zgadza się” potwierdziłoby kwotę, której nikt nie zna. Rozstrzyga też obecny
  // koszt, nie sama karta: po jej utworzeniu ktoś mógł zmienić walutę albo kwotę.
  const nieznana = zamknieta(karta) && stan.waluta === null;
  const bezZlotych = karta.payload?.primaryIntent === 'open' || (!nieznana && stan.waluta !== HOME_CURRENCY);
  return {
    pytanie: bezZlotych
      ? 'Ile ten wydatek kosztował w złotych?'
      : 'Czy to wydatek Twojej firmy, a sprzedawca, kwota i data się zgadzają?',
    ...stan,
    kosztId: koszt.id,
    odpowiedzi: bezZlotych ? [] : [ZGADZA_SIE],
  };
}

function pytanieORegule({ payload }: Karta): Pola | null {
  const kontrahent = tekst(payload?.sellerName);
  const kategoria = tekst(payload?.categoryLabel);
  if (!kontrahent || !kategoria) return null;
  return {
    // Koszt bez nazwy kategorii ma w jej miejscu kod kolumny KPiR, a tego klient nie zna.
    pytanie: kategoria === payload?.kpirColumn
      ? 'Czy wydatki od tego sprzedawcy zawsze opisywać tak samo?'
      : `Czy wydatki od tego sprzedawcy zawsze zaliczać do kategorii „${kategoria}”?`,
    kontrahent,
    odpowiedzi: [ZAWSZE_TAK, PYTAJ],
  };
}

function brakujacy(payload: Karta['payload']): SprzedawcaBezDokumentu[] {
  if (!Array.isArray(payload?.missing)) return [];
  return (payload.missing as unknown[]).flatMap((wpis) => {
    const { sellerName, zwykle } = (wpis ?? {}) as { sellerName?: unknown; zwykle?: { kwotaGr?: unknown; waluta?: unknown } | null };
    const nazwa = tekst(sellerName);
    // Karty sprzed Z-007 mają same nazwy.
    return nazwa ? [{ nazwa, zwykle: kwota(zwykle?.kwotaGr, zwykle?.waluta) }] : [];
  });
}

function pytanieOBraki(karta: Karta): Pola | null {
  const sprzedawcy = brakujacy(karta.payload);
  if (sprzedawcy.length === 0) return null;
  const miesiac = monthLabel(miesiacPytania(karta, null));
  const jeden = sprzedawcy.length === 1;
  return {
    pytanie: jeden
      ? `Czy masz dokument za ${miesiac} od tego sprzedawcy?`
      : `Czy masz dokumenty za ${miesiac} od tych sprzedawców?`,
    kontrahent: jeden ? sprzedawcy[0]!.nazwa : null,
    sprzedawcy,
    odpowiedzi: [{ id: ID_ODPOWIEDZI.nieMamDokumentow, etykieta: jeden ? 'Nie mam tego dokumentu' : 'Nie mam tych dokumentów' }],
  };
}

/** `payment.unknown` i `expense.vehicle` mają kwotę, kontrahenta, datę i odpowiedzi w ładunku (Z-020). */
function pytanieZWyborem({ payload }: Karta, pytanie: string, koszt: { id: string } | null): Pola {
  return {
    pytanie,
    ...kwota(payload?.kwotaGr, payload?.waluta),
    kontrahent: tekst(payload?.kontrahent),
    data: tekst(payload?.data),
    kosztId: koszt?.id ?? null,
    odpowiedzi: readOdpowiedzi(payload ?? {})?.map(({ id, label }) => ({ id, etykieta: label })) ?? null,
  };
}

function pola(karta: Karta, koszt: KosztTresci | null): Pola | null {
  switch (karta.kind) {
    case 'expense.review': return koszt && pytanieOKoszt(karta, koszt);
    case 'expense.rule': return pytanieORegule(karta);
    case 'expense.missing': return pytanieOBraki(karta);
    case 'payment.unknown': return pytanieZWyborem(karta, 'Za co był ten przelew?', null);
    case 'expense.vehicle': return pytanieZWyborem(karta, 'Którego auta dotyczy ten wydatek?', koszt);
    default: return null;
  }
}

/** `null`: z ładunku karty nie da się ułożyć pytania. Takiej karty żaden budowniczy nie tworzy. */
export function trescPytania(karta: Karta, koszt: KosztTresci | null): TrescPytania | null {
  const wynik = pola(karta, koszt);
  return wynik && { ...PUSTE, ...wynik };
}

/** Napis stałej odpowiedzi, którą zapisał telefon; `null`: takiej wartości telefon nie wysyła. */
export const napisZTelefonu = (id: unknown): string | null => [ZGADZA_SIE, ZAWSZE_TAK].find((o) => o.id === id)?.etykieta ?? null;

/** Pytanie dla biura: zdanie, które widział klient, i to, co aplikacja pokazuje obok niego. */
export interface OpisPytania {
  pytanie: string;
  /** Kwota, kontrahent i dzień; `null`, gdy karta ich nie ma. */
  szczegoly: string | null;
}

const kwotaSlownie = (k: { kwotaGr: number; waluta: string }) => formatMoneyPlain(k.kwotaGr / 100, k.waluta);

export function opisPytania(karta: Karta, koszt: KosztTresci | null): OpisPytania {
  const tresc = trescPytania(karta, koszt);
  // Bez czytelnego ładunku zostaje tytuł karty: biuro ma wiedzieć, że sprawa jest.
  if (tresc === null) return { pytanie: karta.title, szczegoly: null };
  const { pytanie, kwotaGr, waluta, kontrahent, data, sprzedawcy } = tresc;
  if (karta.kind === 'expense.review' && zamknieta(karta) && kwotaGr === null) return { pytanie, szczegoly: 'nie wiemy, jakie dane kosztu widział wtedy klient' };
  const kto =
    karta.kind === 'payment.unknown'
      ? kontrahent === null ? 'wyciąg nie podał odbiorcy' : `odbiorca: ${kontrahent}`
      : sprzedawcy.length > 0
        ? sprzedawcy.map((s) => (s.zwykle ? `${s.nazwa} (zwykle ${kwotaSlownie(s.zwykle)})` : s.nazwa)).join(', ')
        : kontrahent;
  const czesci = [
    kwotaGr !== null && waluta !== null ? kwotaSlownie({ kwotaGr, waluta }) : null,
    kto,
    data !== null && /^\d{4}-\d{2}-\d{2}$/.test(data) ? formatIsoDatePl(data) : null,
  ].filter((c) => c !== null);
  return { pytanie, szczegoly: czesci.length > 0 ? czesci.join(', ') : null };
}

/**
 * Miesiąc pytania (RRRR-MM): data wystawienia kosztu, o który pyta, bez kosztu
 * pole `month` z ładunku, a bez niego miesiąc utworzenia w Polsce.
 */
export function miesiacPytania(karta: Pick<Karta, 'payload' | 'created_at'>, koszt: { issue_date: string } | null): string {
  if (koszt) return koszt.issue_date.slice(0, 7);
  const zLadunku = karta.payload?.month;
  if (typeof zLadunku === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(zLadunku)) return zLadunku;
  return todayInWarsaw(new Date(karta.created_at)).slice(0, 7);
}
