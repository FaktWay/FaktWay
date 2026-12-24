/**
 * Zakup bez VAT na dokumencie od firmy z zagranicy (Z-101).
 *
 * VAT od takiego zakupu nalicza kupujący (art. 17 ust. 1 pkt 3-5 ustawy o VAT): reklamy,
 * program w abonamencie, towar z innego kraju UE. FaktWay go nie liczy, więc odmawia:
 * miesiąc nie ma kwot VAT ani pliku JPK_V7M, a powód podaje numer dokumentu. KPiR,
 * ryczałt i składki się nie zmieniają. Dokument z obcym VAT (hotel, paliwo) tu nie należy.
 *
 * Bez zależności serwerowych: rozpoznania używa też formularz kosztu.
 */

import { readCompletePagesByKey, type KeysetPageQuery } from '@/lib/accounting/read-complete-pages';
import { shiftMonth } from '@/lib/expenses/month';
import { stanyPojazdow, zamykaBiuro, type StanPrzyKoszcie } from '@/lib/expenses/pojazd-z-ue';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { validateNipChecksum } from '@/lib/xml/invoice-calculator';

/** Odpowiedź na pytanie przy koszcie, w `expenses.ocr_extracted_data`. Pole opcjonalne. */
export const POLE_ODPOWIEDZI = 'zakup_z_zagranicy';
/** `obcy_vat`: sprzedawca spoza Polski, ale na dokumencie jest VAT innego kraju, więc kupujący niczego nie nalicza. */
export const ODPOWIEDZI = ['tak', 'obcy_vat', 'nie'] as const;
export type Odpowiedz = (typeof ODPOWIEDZI)[number];

export interface KosztDoRozpoznania {
  source: string | null;
  ksef_invoice_id: string | null;
  seller_nip: string | null;
  vat_amount: number | string | null;
  vat_rate: string | null;
  ocr_extracted_data: unknown;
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

export function odpowiedzOSprzedawcy(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data'>): Odpowiedz | null {
  return ODPOWIEDZI.find((o) => o === odczytKosztu(k)[POLE_ODPOWIEDZI]) ?? null;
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
  const odpowiedz = odpowiedzOSprzedawcy(k);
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
  return odpowiedzOSprzedawcy(k) !== null || (kraj !== null && kraj !== 'PL') || wObcejWalucie(k) || (bezVatNaDokumencie(k) && !polskiNip(k));
}

/** Dzień usługi albo dostawy z dokumentu (`service_date`, `lib/ocr/schema.ts`) albo poprawiony przy koszcie; null, gdy go nie ma. */
export function dzienUslugi(k: Pick<KosztDoRozpoznania, 'ocr_extracted_data'>): string | null {
  const dzien = odczytKosztu(k).service_date;
  return typeof dzien === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dzien) ? dzien : null;
}

/**
 * Kto widzi pole przy koszcie i kto może je zapisać (`reviewExpense`). `mozeZamknac` to właściciel, administrator albo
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
interface Zapytanie {
  eq(kolumna: string, wartosc: string): Zapytanie;
  gte(kolumna: string, wartosc: string): Zapytanie;
  lte(kolumna: string, wartosc: string): Zapytanie;
  gt(kolumna: string, wartosc: string): Zapytanie;
  order(kolumna: string, opcje: { ascending: boolean }): Zapytanie;
  limit(n: number): PromiseLike<{ data: Wiersz[] | null; count: number | null; error: { message: string } | null }>;
}
/** Klient z sesji (RLS firmy) albo administracyjny; kształt ręczny, bo typy nie znają filtra po polu JSON. */
interface KlientBazy {
  from(tabela: 'expenses'): { select(kolumny: string, opcje?: { count: 'exact'; head: boolean }): Zapytanie };
}

const KOLUMNY = 'id, source, ksef_invoice_id, seller_nip, vat_amount, vat_rate, issue_date, document_number, ocr_extracted_data';
/** `service_date` z odczytu zdjęcia (`lib/ocr/schema.ts`): dzień usługi albo dostawy. */
const DZIEN_USLUGI = 'ocr_extracted_data->>service_date';

/**
 * Zakupy z zagranicy z okresu [od, do], także z wyłączonym „Uwzględnij w KPiR”: VAT nie zależy od tego,
 * czy zakup jest kosztem. Błąd odczytu rzuca, bo bez tej listy VAT wyszedłby za niski.
 */
export async function czytajZakupyZZagranicy(client: unknown, tenantId: string, od: string, doDnia: string): Promise<ZakupZZagranicy[]> {
  const czytaj = (kolumna: string, odDnia: string) =>
    readCompletePagesByKey<Wiersz>('zakupy z zagranicy', ({ afterId, limit, count, head }: KeysetPageQuery) => {
      const q = (client as KlientBazy)
        .from('expenses').select(KOLUMNY, count ? { count: 'exact', head } : undefined)
        .eq('tenant_id', tenantId).gte(kolumna, odDnia).lte(kolumna, doDnia);
      return (afterId === null ? q : q.gt('id', afterId)).order('id', { ascending: true }).limit(limit);
    });
  // Drugi odczyt sięga miesiąc wstecz: dostawa z poprzedniego miesiąca może dać VAT w tym (`miesiaceZakupu`).
  const poprzedni = `${shiftMonth(od.slice(0, 7), -1)}-01`;
  const [zOkresu, zUsluga] = await Promise.all([czytaj('issue_date', od), czytaj(DZIEN_USLUGI, poprzedni)]);

  const zakupy = new Map<string, ZakupZZagranicy>();
  for (const w of [...zOkresu, ...zUsluga]) {
    const rozpoznanie = rozpoznajZakupZZagranicy(w);
    if (rozpoznanie === null) continue;
    const zakup: ZakupZZagranicy = {
      id: w.id,
      data: w.issue_date,
      dzienUslugi: dzienUslugi(w),
      dokument: w.document_number?.trim() || 'bez numeru',
      rozpoznanie,
    };
    if (miesiaceZakupu(zakup).some((m) => m >= od.slice(0, 7) && m <= doDnia.slice(0, 7))) zakupy.set(w.id, zakup);
  }
  return [...zakupy.values()].sort((a, b) => a.data.localeCompare(b.data) || a.dokument.localeCompare(b.dokument, 'pl'));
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

/**
 * Powód braku VAT u czynnego podatnika: dokumenty, skutek i co dalej (bez trybu rozkazującego, NZ-TRESC-04).
 * Firma z biurem nie dostaje pytania: jej VAT liczy program biura.
 */
export function powodZakupuZZagranicy(zakupy: readonly ZakupZZagranicy[], zBiurem: boolean): string {
  const { pewne, pytania } = podzial(zakupy);
  const czesci: string[] = [];
  if (pewne.length > 0) {
    czesci.push(
      `${przy(pewne)} VAT nalicza kupujący, a FaktWay go nie liczy, więc za ten miesiąc nie ma kwot VAT ani pliku JPK_V7M. ` +
        (zBiurem ? 'Ten VAT rozlicza biuro rachunkowe, a pomyłkę w odczycie poprawia przy tym koszcie pracownik biura.' : 'Ten VAT rozlicza księgowa. Pomyłkę w odczycie poprawia się przy tym koszcie na stronie faktway.pl.'),
    );
  }
  if (pytania.length > 0) {
    czesci.push(
      `${przy(pytania)} nie widać, czy sprzedawca jest spoza Polski. Wtedy VAT nalicza kupujący, więc do wyjaśnienia nie ma kwot VAT ani pliku JPK_V7M za ten miesiąc. ` +
        (zBiurem ? 'Ten VAT rozlicza biuro rachunkowe, a pomyłkę w odczycie poprawia przy tym koszcie pracownik biura.' : GDZIE_ODPOWIEDZ),
    );
  }
  return czesci.map((c, i) => (i === 0 ? ODMOWA_ZAKUPU_Z_ZAGRANICY + c : `Poza tym ${c}`)).join(' ');
}

/** Odmowa kwot VAT i pliku JPK_V7M za okres; powód jest w treści. */
export class ZakupZZagranicyError extends Error {
  constructor(powod: string) {
    super(powod);
    this.name = 'ZakupZZagranicyError';
  }
}

/** Rzuca `ZakupZZagranicyError`, gdy w okresie jest zakup z zagranicy albo koszt bez odpowiedzi. */
export async function odmowPrzyZakupieZZagranicy(client: unknown, tenantId: string, od: string, doDnia: string): Promise<void> {
  const zakupy = await czytajZakupyZZagranicy(client, tenantId, od, doDnia);
  if (zakupy.length > 0) throw new ZakupZZagranicyError(powodZakupuZZagranicy(zakupy, await zamykaBiuro(client, tenantId)));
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
