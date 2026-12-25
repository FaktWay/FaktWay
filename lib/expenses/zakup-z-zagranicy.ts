/**
 * Zakup bez VAT na dokumencie od firmy z zagranicy (Z-101).
 *
 * VAT od takiego zakupu nalicza kupujący (art. 17 ust. 1 pkt 3-5 ustawy o VAT): reklamy,
 * program w abonamencie, towar z innego kraju UE. FaktWay go nie liczy, więc odmawia:
 * miesiąc nie ma kwot VAT ani pliku JPK_V7M, a powód podaje numer dokumentu. KPiR,
 * ryczałt i składki się nie zmieniają. Dokument z obcym VAT (hotel, paliwo) tu nie należy.
 *
 * Bez zależności serwerowych: listę odpowiedzi czyta też karta przy koszcie.
 */

import { readCompletePagesByKey, type KeysetPageQuery } from '@/lib/accounting/read-complete-pages';
import { shiftMonth } from '@/lib/expenses/month';
import { stanyPojazdow, zamykaBiuro, type StanPrzyKoszcie } from '@/lib/expenses/pojazd-z-ue';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { validateNipChecksum } from '@/lib/xml/invoice-calculator';

/** `obcy_vat`: sprzedawca spoza Polski, ale na dokumencie jest VAT innego kraju, więc kupujący niczego nie nalicza. */
export const ODPOWIEDZI = ['tak', 'obcy_vat', 'nie'] as const;
export type Odpowiedz = (typeof ODPOWIEDZI)[number];

export interface ZapisZakupu {
  odpowiedz: Odpowiedz | null;
  dzienUslugi: string | null;
}

export interface KosztDoRozpoznania {
  source: string | null;
  ksef_invoice_id: string | null;
  seller_nip: string | null;
  vat_amount: number | string | null;
  vat_rate: string | null;
  ocr_extracted_data: unknown;
  /** Wiersz `zakupy_z_zagranicy` (00262): zapisana odpowiedź i dzień; zastępuje dzień z odczytu, także pusty. */
  zapis?: ZapisZakupu | null;
}

/** `zakup`: wiadomo, że z zagranicy. `pytanie`: kraju nie widać, a dokument na to wygląda. */
export type Rozpoznanie = 'zakup' | 'pytanie' | null;

function odczytKosztu(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data'>): Record<string, unknown> {
  const o = k.ocr_extracted_data;
  return typeof o === 'object' && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
}

/** Kraj z odczytu zdjęcia (`seller_country`, Z-093): kod ISO albo null, gdy go nie widać. */
function krajZOdczytu(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data'>): string | null {
  const kraj = odczytKosztu(k).seller_country;
  return typeof kraj === 'string' && /^[A-Z]{2}$/.test(kraj) ? kraj : null;
}

/** VAT z dokumentu, a nie z formularza: wpisany ręką VAT nie zdejmuje odmowy, a wyzerowany obcy VAT jej nie włącza. */
function bezVatNaDokumencie(k: KosztDoRozpoznania): boolean {
  const zOdczytu = odczytKosztu(k).vat_amount;
  return (typeof zOdczytu === 'number' ? zOdczytu : Number(k.vat_amount ?? 0)) === 0;
}

function wObcejWalucie(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data'>): boolean {
  const waluta = odczytKosztu(k).currency;
  return typeof waluta === 'string' && waluta.trim() !== '' && waluta.trim().toUpperCase() !== 'PLN';
}

const zKsef = (k: KosztDoRozpoznania) => k.source === 'ksef_inbox' || k.ksef_invoice_id !== null;
const polskiNip = (k: KosztDoRozpoznania) => validateNipChecksum((k.seller_nip ?? '').replace(/^PL/i, '').replace(/[\s-]/g, ''));

/**
 * Kolejność: odpowiedź klienta, kraj z odczytu, polski NIP, a na końcu wygląd dokumentu
 * (obca waluta albo stawka „oo” lub „np”). Zagraniczny kraj wygrywa z NIP-em: firma z innego
 * kraju może mieć polski NIP, a VAT od jej usługi i tak nalicza kupujący.
 */
export function rozpoznajZakupZZagranicy(k: KosztDoRozpoznania): Rozpoznanie {
  if (zKsef(k)) return null;
  const odpowiedz = k.zapis?.odpowiedz ?? null;
  if (odpowiedz !== null) return odpowiedz === 'tak' ? 'zakup' : null;
  if (!bezVatNaDokumencie(k)) return null;
  const kraj = krajZOdczytu(k);
  if (kraj !== null) return kraj === 'PL' ? null : 'zakup';
  if (polskiNip(k)) return null;
  const stawka = k.vat_rate ?? odczytKosztu(k).vat_rate;
  return wObcejWalucie(k) || stawka === 'oo' || stawka === 'np' ? 'pytanie' : null;
}

/**
 * Czy formularz pokazuje pole „Sprzedawca spoza Polski”: zawsze, gdy odczyt mógł się pomylić w którąkolwiek stronę.
 * Poza kosztem rozpoznanym i z odpowiedzią to obcy kraj albo waluta (także z VAT, który odczyt widział) i koszt bez VAT
 * i bez polskiego NIP (np. reklamy wpisane ręcznie albo kraj kupującego wzięty za kraj sprzedawcy).
 */
export function czyPytacOSprzedawce(k: KosztDoRozpoznania): boolean {
  if (zKsef(k)) return false;
  const kraj = krajZOdczytu(k);
  return (k.zapis?.odpowiedz ?? null) !== null || (kraj !== null && kraj !== 'PL') || wObcejWalucie(k) || (bezVatNaDokumencie(k) && !polskiNip(k));
}

/** Dzień usługi albo dostawy: zapisany przy koszcie, a bez zapisu z odczytu dokumentu (`service_date`, `lib/ocr/schema.ts`). */
export function dzienUslugi(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data' | 'zapis'>): string | null {
  if (k.zapis) return k.zapis.dzienUslugi;
  const dzien = odczytKosztu(k).service_date;
  return typeof dzien === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dzien) ? dzien : null;
}

/** Wiersz tabeli `zakupy_z_zagranicy` jako zapis przy koszcie. */
export const zapisZWiersza = (w: { odpowiedz: string | null; dzien_uslugi: string | null }): ZapisZakupu => ({
  odpowiedz: ODPOWIEDZI.find((o) => o === w.odpowiedz) ?? null,
  dzienUslugi: w.dzien_uslugi,
});

interface OdczytZapisu {
  from(tabela: 'zakupy_z_zagranicy'): {
    select(kolumny: string): {
      eq(kolumna: string, wartosc: string): {
        maybeSingle(): PromiseLike<{ data: { odpowiedz: string | null; dzien_uslugi: string | null } | null; error: { message: string } | null }>;
      };
    };
  };
}

/** Zapis przy jednym koszcie (RLS firmy); null, gdy go nie ma. Kształt ręczny, bo typy bazy przychodzą z produkcji po wgraniu 00262. */
export async function czytajZapisZakupu(client: unknown, expenseId: string): Promise<ZapisZakupu | null | 'blad'> {
  const { data, error } = await (client as OdczytZapisu).from('zakupy_z_zagranicy').select('odpowiedz, dzien_uslugi').eq('expense_id', expenseId).maybeSingle();
  if (error) {
    console.error('[koszty] zakup z zagranicy:', error.message);
    return 'blad';
  }
  return data ? zapisZWiersza(data) : null;
}

/**
 * Kto widzi pole przy koszcie i kto może je zapisać (baza sprawdza to samo, 00262). `mozeZamknac` to właściciel, administrator albo
 * księgowa, a w firmie z biurem tylko pracownik biura. Klient takiej firmy pytania nie dostaje, bo jej VAT liczy program
 * biura; pracownik biura pole ma, bo inaczej źle odczytany kraj zabierałby kwoty VAT bez wyjścia. Samochód z UE ma swoją kartę.
 */
export function czyPokazacPoleSprzedawcy(pojazd: StanPrzyKoszcie | 'blad' | null): boolean {
  return pojazd !== null && pojazd !== 'blad' && pojazd.stan === 'zwykly' && pojazd.mozeZamknac;
}

export interface ZakupZZagranicy {
  id: string;
  /** Data wystawienia, RRRR-MM-DD. */
  data: string;
  /** Dzień usługi albo dostawy z dokumentu; null, gdy go nie podaje. */
  dzienUslugi: string | null;
  dokument: string;
  rozpoznanie: Exclude<Rozpoznanie, null>;
}

/**
 * Miesiące (RRRR-MM), do których może należeć VAT od zakupu: wystawienia i usługi albo dostawy.
 * Gdy fakturę wystawiono później niż w miesiącu po dostawie, także miesiąc po dostawie: przy towarze
 * z UE obowiązek powstaje najpóźniej 15. dnia tego miesiąca (art. 20 ust. 5 ustawy o VAT).
 */
export function miesiaceZakupu(z: Pick<ZakupZZagranicy, 'data' | 'dzienUslugi'>): string[] {
  const wystawienia = z.data.slice(0, 7);
  if (z.dzienUslugi === null) return [wystawienia];
  const uslugi = z.dzienUslugi.slice(0, 7);
  const poDostawie = shiftMonth(uslugi, 1);
  return [...new Set([wystawienia, uslugi, ...(poDostawie < wystawienia ? [poDostawie] : [])])];
}

type Wiersz = KosztDoRozpoznania & { id: string; issue_date: string; document_number: string | null };
type WierszZapisu = { id: string; expense_id: string; odpowiedz: string | null; dzien_uslugi: string | null };
interface Zapytanie {
  eq(kolumna: string, wartosc: string): Zapytanie;
  in(kolumna: string, wartosci: readonly string[]): Zapytanie;
  is(kolumna: string, wartosc: null): Zapytanie;
  or(warunki: string): Zapytanie;
  gt(kolumna: string, wartosc: string): Zapytanie;
  order(kolumna: string, opcje: { ascending: boolean }): Zapytanie;
  limit(n: number): PromiseLike<{ data: unknown; count: number | null; error: { message: string } | null }>;
}
/**
 * Klient z sesji (RLS firmy) albo administracyjny; kształt ręczny: filtra po polu JSON ani tabeli z 00262 nie ma w typach.
 * 00262 jest na main i wgrywa się PRZED wdrożeniem, więc brak tabeli to błąd odczytu, a nie „brak odpowiedzi”.
 * Polityka odczytu jest ta sama co przy `expenses` (aktywna firma), więc kto widzi koszt, widzi odpowiedź: rls-zakup-z-zagranicy-zapis.test.ts.
 */
interface KlientBazy {
  from(tabela: 'expenses' | 'zakupy_z_zagranicy'): { select(kolumny: string, opcje?: { count: 'exact'; head: boolean }): Zapytanie };
}

const KOLUMNY = 'id, source, ksef_invoice_id, seller_nip, vat_amount, vat_rate, issue_date, document_number, ocr_extracted_data';
/** Dzień usługi z odczytu zdjęcia; schemat (`lib/ocr/schema.ts`) i `dzienUslugi` przepuszczają tylko RRRR-MM-DD. */
const DZIEN_Z_ODCZYTU = 'ocr_extracted_data->>service_date';
/** Tyle identyfikatorów mieści się w adresie jednego zapytania. */
const PORCJA = 100;

/**
 * Zakupy z zagranicy z okresu [od, do], także z wyłączonym „Uwzględnij w KPiR”: VAT nie zależy od tego,
 * czy zakup jest kosztem. Koszty z KSeF pomija rozpoznanie, a innych stanów (usunięty, odrzucony) koszt nie ma.
 * Błąd odczytu rzuca, bo bez tej listy VAT wyszedłby za niski.
 */
export async function czytajZakupyZZagranicy(client: unknown, tenantId: string, od: string, doDnia: string): Promise<ZakupZZagranicy[]> {
  return (await czytajOkres(client, tenantId, od, doDnia)).zakupy;
}

/** Komplet wierszy firmy albo wyjątek z początkiem `opis`. */
function czytajWiersze<T extends { id: string }>(
  client: unknown, tenantId: string, opis: string, tabela: 'expenses' | 'zakupy_z_zagranicy', kolumny: string, zawez: (q: Zapytanie) => Zapytanie,
): Promise<T[]> {
  return readCompletePagesByKey<T>(opis, async ({ afterId, limit, count, head }: KeysetPageQuery) => {
    const q = zawez((client as KlientBazy).from(tabela).select(kolumny, count ? { count: 'exact', head } : undefined).eq('tenant_id', tenantId));
    const wynik = await (afterId === null ? q : q.gt('id', afterId)).order('id', { ascending: true }).limit(limit);
    return { ...wynik, data: wynik.data as T[] | null };
  });
}

/**
 * Koszty z odpowiedzią „VAT innego kraju” (Z-142): JPK_V7M nie ma ich w ewidencji zakupu (`odmowPrzyZakupieZZagranicy`),
 * więc nie dają VAT do odliczenia także w Wydatkach i Analizach. Błąd odczytu rzuca, bo bez tej listy kwota byłaby za wysoka.
 */
export async function kosztyZObcymVat(client: unknown, tenantId: string): Promise<ReadonlySet<string>> {
  const zapisy = await czytajWiersze<{ id: string; expense_id: string }>(
    client, tenantId, 'Nie można odczytać zakupów z zagranicy', 'zakupy_z_zagranicy', 'id, expense_id', (q) => q.eq('odpowiedz', 'obcy_vat'));
  return new Set(zapisy.map((z) => z.expense_id));
}

async function czytajOkres(client: unknown, tenantId: string, od: string, doDnia: string): Promise<{ zakupy: ZakupZZagranicy[]; obcyVat: ReadonlySet<string> }> {
  const czytaj = <T extends { id: string }>(tabela: 'expenses' | 'zakupy_z_zagranicy', kolumny: string, zawez: (q: Zapytanie) => Zapytanie) =>
    czytajWiersze<T>(client, tenantId, 'zakupy z zagranicy', tabela, kolumny, zawez);
  // Dzień usługi sięga miesiąc wstecz: dostawa z poprzedniego miesiąca może dać VAT w tym (`miesiaceZakupu`).
  const poprzedni = `${shiftMonth(od.slice(0, 7), -1)}-01`;
  // Jeden odczyt po obu datach (Z-122: Pulpit czyta to przy każdym wejściu); bez dnia usługi zostaje sama data wystawienia. Koszt z datami
  // po dwóch stronach okresu odrzuca `miesiaceZakupu` niżej. Kosztu z `ksef_invoice_id` `zKsef` nigdy nie uznaje za zakup z zagranicy, bez względu
  // na `source`. Dwa `or` PostgREST łączy przez AND, jak `filtryOkresuVat`; na bazie: tests/rls-zakup-z-zagranicy.test.ts (kontrola „RLS isolation”).
  const [zOkresu, zapisy] = await Promise.all([
    czytaj<Wiersz>('expenses', KOLUMNY, (q) => q
      .is('ksef_invoice_id', null)
      .or(`issue_date.gte.${od},${DZIEN_Z_ODCZYTU}.gte.${poprzedni}`)
      .or(`issue_date.lte.${doDnia},${DZIEN_Z_ODCZYTU}.lte.${doDnia}`)),
    czytaj<WierszZapisu>('zakupy_z_zagranicy', 'id, expense_id, odpowiedz, dzien_uslugi', (q) => q),
  ]);
  const koszty = new Map(zOkresu.map((w) => [w.id, w]));
  // Koszt wystawiony w innym miesiącu, z dniem usługi wpisanym przy koszcie.
  const brakujace = zapisy
    .filter((z) => z.dzien_uslugi !== null && z.dzien_uslugi >= poprzedni && z.dzien_uslugi <= doDnia && !koszty.has(z.expense_id))
    .map((z) => z.expense_id);
  for (let i = 0; i < brakujace.length; i += PORCJA) {
    for (const w of await czytaj<Wiersz>('expenses', KOLUMNY, (q) => q.in('id', brakujace.slice(i, i + PORCJA)))) koszty.set(w.id, w);
  }
  const zapisKosztu = new Map(zapisy.map((z) => [z.expense_id, zapisZWiersza(z)]));

  const zakupy: ZakupZZagranicy[] = [];
  for (const w of koszty.values()) {
    const koszt = { ...w, zapis: zapisKosztu.get(w.id) ?? null };
    const rozpoznanie = rozpoznajZakupZZagranicy(koszt);
    if (rozpoznanie === null) continue;
    const zakup: ZakupZZagranicy = {
      id: w.id, data: w.issue_date, dzienUslugi: dzienUslugi(koszt), dokument: w.document_number?.trim() || 'bez numeru', rozpoznanie,
    };
    if (miesiaceZakupu(zakup).some((m) => m >= od.slice(0, 7) && m <= doDnia.slice(0, 7))) zakupy.push(zakup);
  }
  zakupy.sort((a, b) => a.data.localeCompare(b.data) || a.dokument.localeCompare(b.dokument, 'pl'));
  return { zakupy, obcyVat: new Set(zapisy.filter((z) => z.odpowiedz === 'obcy_vat').map((z) => z.expense_id)) };
}

/** Początek powodu: rozpoznaje go historia eksportu. */
export const ODMOWA_ZAKUPU_Z_ZAGRANICY = 'Zakup od firmy z zagranicy: ';

/** Najwyżej trzy dokumenty z datą (i dniem usługi z innego miesiąca), reszta liczbą. */
function lista(zakupy: readonly ZakupZZagranicy[]): string {
  const usluga = (z: ZakupZZagranicy) =>
    z.dzienUslugi !== null && z.dzienUslugi.slice(0, 7) !== z.data.slice(0, 7) ? ` (usługa albo dostawa: ${formatIsoDatePl(z.dzienUslugi)})` : '';
  const nazwy = zakupy.slice(0, 3).map((z) => `${z.dokument} z ${formatIsoDatePl(z.data)}${usluga(z)}`).join(', ');
  return zakupy.length > 3 ? `${nazwy} (i jeszcze ${zakupy.length - 3})` : nazwy;
}

const przy = (zakupy: readonly ZakupZZagranicy[]) => `przy ${zakupy.length === 1 ? 'koszcie' : 'kosztach'} ${lista(zakupy)}`;

const podzial = (zakupy: readonly ZakupZZagranicy[]) => ({
  pewne: zakupy.filter((z) => z.rozpoznanie === 'zakup'),
  pytania: zakupy.filter((z) => z.rozpoznanie === 'pytanie'),
});

const GDZIE_ODPOWIEDZ = 'Odpowiedź wybiera się przy tym koszcie na stronie faktway.pl, w polu „Sprzedawca spoza Polski”.';

const BEZ_KWOT = 'nie ma kwot VAT ani pliku JPK_V7M za ten miesiąc';

/**
 * Powód braku VAT u czynnego podatnika: dokumenty, skutek i co dalej (bez trybu rozkazującego, NZ-TRESC-04).
 * Klient firmy z biurem nie dostaje pytania: jej VAT liczy program biura. Samochód z UE (Z-093) trafia tu tylko
 * w miesiącu dnia odbioru z dokumentu; pola o sprzedawcy przy nim nie ma, więc powód do niego nie odsyła.
 */
export function powodZakupuZZagranicy(zakupy: readonly ZakupZZagranicy[], zBiurem: boolean, samochody: ReadonlySet<string> = new Set()): string {
  const auta = zakupy.filter((z) => samochody.has(z.id));
  const { pewne, pytania } = podzial(zakupy.filter((z) => !samochody.has(z.id)));
  const kto = zBiurem ? 'biuro rachunkowe' : 'księgowa';
  const czesci: string[] = [];
  if (auta.length > 0) {
    czesci.push(`${przy(auta)} (samochód z innego kraju UE) VAT nalicza kupujący, a FaktWay go nie liczy, więc ${BEZ_KWOT}. Rozlicza go ${kto}, a źle odczytany dzień dostawy poprawimy po zgłoszeniu w Pomocy.`);
  }
  if (pewne.length > 0) {
    czesci.push(`${przy(pewne)} VAT nalicza kupujący, a FaktWay go nie liczy, więc ${BEZ_KWOT}. Rozlicza go ${kto}.${zBiurem ? '' : ' Pomyłkę w odczycie poprawia się przy tym koszcie na stronie faktway.pl.'}`);
  }
  if (pytania.length > 0) {
    czesci.push(`${przy(pytania)} nie widać, czy sprzedawca jest spoza Polski. Wtedy VAT nalicza kupujący, więc do wyjaśnienia ${BEZ_KWOT}.${zBiurem ? '' : ` ${GDZIE_ODPOWIEDZ}`}`);
  }
  if (zBiurem && pewne.length + pytania.length > 0) czesci.push('Dane sprzedawcy przy koszcie poprawia pracownik biura.');
  return czesci.map((c, i) => (i === 0 ? ODMOWA_ZAKUPU_Z_ZAGRANICY + c : c.startsWith('przy ') ? `Poza tym ${c}` : c)).join(' ');
}

/** Odmowa kwot VAT i pliku JPK_V7M za okres; powód jest w treści. */
export class ZakupZZagranicyError extends Error {
  constructor(powod: string) {
    super(powod);
    this.name = 'ZakupZZagranicyError';
  }
}

/**
 * Rzuca `ZakupZZagranicyError`, gdy w okresie jest zakup z zagranicy albo koszt bez odpowiedzi. Oddaje koszty
 * z odpowiedzią „VAT innego kraju”: do ewidencji zakupu JPK_V7M nie należą, a odliczenie mogło się wpisać z odczytu.
 */
export async function odmowPrzyZakupieZZagranicy(client: unknown, tenantId: string, od: string, doDnia: string): Promise<ReadonlySet<string>> {
  const { zakupy, obcyVat } = await czytajOkres(client, tenantId, od, doDnia);
  if (zakupy.length === 0) return obcyVat;
  const [zBiurem, samochody] = await Promise.all([zamykaBiuro(client, tenantId), stanyPojazdow(client, tenantId)]);
  throw new ZakupZZagranicyError(powodZakupuZZagranicy(zakupy, zBiurem, new Set(samochody.keys())));
}

/**
 * Firma zwolniona z VAT: zdanie o osobnej deklaracji (art. 99 ust. 8 i 9 ustawy o VAT) w miesiącu z takim zakupem, inaczej null.
 * „Może”, bo np. towar z UE do 50 000 zł rocznie jej nie wymaga (art. 10). Samochodu z UE (Z-093) tu nie ma: nowy ma własną deklarację, VAT-10.
 */
export async function zdanieDlaZwolnionej(client: unknown, tenantId: string, od: string, doDnia: string): Promise<string | null> {
  const wszystkie = await czytajZakupyZZagranicy(client, tenantId, od, doDnia);
  if (wszystkie.length === 0) return null;
  const pojazdy = await stanyPojazdow(client, tenantId);
  const { pewne, pytania } = podzial(wszystkie.filter((z) => !pojazdy.has(z.id)));
  const zdania: string[] = [];
  if (pewne.length > 0) {
    zdania.push(`Zakup od firmy z zagranicy (${pewne.length === 1 ? 'koszt' : 'koszty'} ${lista(pewne)}) może jednak wymagać osobnej deklaracji: VAT-8 albo VAT-9M. Ustala to księgowa.`);
  }
  // Klient firmy z biurem pytania nie dostaje.
  if (pytania.length > 0 && !(await zamykaBiuro(client, tenantId))) {
    zdania.push(`P${przy(pytania).slice(1)} nie widać, czy sprzedawca jest spoza Polski. Taki zakup może wymagać osobnej deklaracji: VAT-8 albo VAT-9M, a ustala to księgowa. ${GDZIE_ODPOWIEDZ}`);
  }
  return zdania.length > 0 ? zdania.join(' ') : null;
}
