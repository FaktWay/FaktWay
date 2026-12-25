/**
 * Zaliczki w ewidencji przychodów i w KPiR (Z-073, decyzja D36, reguły
 * R-0032-v4 i R-0076-v4). Pobrana wpłata na poczet dostawy albo usługi
 * wykonanej w następnym okresie nie jest przychodem (art. 14 ust. 3 pkt 1
 * ustawy o PIT; ryczałt przez art. 6 ust. 1 ustawy o ryczałcie), a w dniu
 * wykonania przychodem jest pełna kwota netto zamówienia:
 *
 * - zaliczka z innego miesiąca niż wykonanie albo jeszcze nierozliczona jest
 *   poza przychodem (lista pominiętych z powodem), a faktura rozliczająca
 *   wchodzi w pełnej kwocie;
 * - zaliczka z miesiąca wykonania jest przychodem w tym miesiącu, a faktura
 *   rozliczająca jest o nią pomniejszona (razem jeden przychód);
 * - korekta zaliczki nie zmienia przychodu w żadnym układzie, bo rozliczenie
 *   wchodzi (samo albo razem z zaliczką) w pełnej kwocie zamówienia;
 * - zaliczka, jej korekta i faktura rozliczająca z importu nie mają powiązania,
 *   więc dają brak;
 * - zaliczki na całą cenę nie mają faktury rozliczającej (art. 106f ust. 3 i 4
 *   ustawy o VAT), więc dzień wykonania wpisuje firma (Z-107, `zaliczki_wykonanie`,
 *   00279) i zaliczki wchodzą tego dnia. Przyjęta faktura rozliczająca go wyłącza;
 * - faktura rozliczająca wystawiona w miesiącu wcześniejszym niż wykonanie daje brak
 *   od miesiąca wystawienia do miesiąca wykonania, a z nią zaliczki z tych miesięcy
 *   (Z-132), jak zwykła faktura z takimi datami (Z-074).
 *
 * Poza zakresem: wykonanie w częściach (Z-079) i VAT od zaliczki (Z-075).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { kpirSaleEventDate } from '@/lib/categorization/kpir-revenue';
import { monthLabel } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { isReceiptInvoiceColumns } from '@/lib/invoices/receipt-invoice';
import type { FakturaEwidencji, PominietaFaktura } from '@/lib/ksiegowosc/ewidencja';
import { miesiaceMiedzy, type OkresFaktury } from '@/lib/ksiegowosc/pytania';
import { multiplyToGrosze, toGrosze } from '@/lib/xml/invoice-calculator';
import type { KsefEnvironment } from '@/types/ksef';

const POWOD_ZALICZKA =
  'Zaliczka na zamówienie, którego nie wykonano w tym samym miesiącu, nie jest przychodem (art. 14 ust. 3 pkt 1 ustawy o PIT). ' +
  'Przychodem jest pełna kwota zamówienia w dniu wykonania, z faktury rozliczającej.';
const POWOD_ZALICZKA_WYKONANA =
  'Zaliczka na zamówienie wykonane w innym miesiącu nie jest przychodem w miesiącu otrzymania (art. 14 ust. 3 pkt 1 ustawy o PIT). ' +
  'Przychodem jest pełna kwota zamówienia w dniu wykonania, wpisanym na stronie faktury zaliczkowej.';
/**
 * Zaliczka bez przyjętej faktury rozliczającej stoi na liście pominiętych, a nie w brakach. Opis zadania Z-073:
 * „Zaliczka czekająca na wykonanie jest na liście pominiętych z powodem”. Art. 14 ust. 3 pkt 1 ustawy o PIT
 * (Dz.U. z 2026 r. poz. 592): do przychodów „nie zalicza się: 1) pobranych wpłat lub zarachowanych należności na poczet
 * dostaw towarów i usług, które zostaną wykonane w następnych okresach sprawozdawczych”. Do wykonania przychodem jest
 * więc 0 zł, a brak zatrzymałby każdy miesiąc z zamówieniem w toku. Dnia wykonania program nie zna, więc zdanie na ekranie
 * i w telefonie mówi też, co dalej, gdy zamówienie już wykonano.
 *
 * Bramka: ewidencja, KPiR, „Ten miesiąc” i pliki JPK działają tylko w firmie z ręcznie włączonym modułem
 * (`tenant_feature_flags.ksiegowosc_enabled`, 00165, domyślnie `false`; `czyKsiegowoscWlaczona` w `wylacznik.ts`).
 */
export const POWOD_ZALICZKA_CZEKA =
  'Zaliczka czeka na wykonanie zamówienia i nie jest jeszcze przychodem (art. 14 ust. 3 pkt 1 ustawy o PIT). Przychodem będzie pełna kwota zamówienia ' +
  'w dniu wykonania. Gdy zaliczki obejmują całą cenę, ten dzień wpisuje się na stronie faktury zaliczkowej; przy części ceny podaje go faktura rozliczająca przyjęta w KSeF. ' +
  'Jeśli zamówienie już wykonano, a takiej faktury nie ma w FaktWay, przychód ustalimy po zgłoszeniu w Pomocy.';
const POWOD_KOREKTA_ZALICZKI =
  'Korekta zaliczki nie zmienia przychodu: jest nim pełna kwota zamówienia w dniu wykonania, z faktury rozliczającej (art. 14 ust. 1c i ust. 3 pkt 1 ustawy o PIT).';

/** Zaliczki rozliczone jedną fakturą, w groszach waluty faktury, z numerami. */
export interface GrupaZaliczek {
  kwotaGr: number;
  numery: string[];
}

export interface RozliczoneZaliczki {
  /** Zaliczki z miesiąca wykonania: były przychodem, więc rozliczenie jest o nie pomniejszone. */
  wPrzychodzie: GrupaZaliczek;
  /** Zaliczki z innych miesięcy: przychodem nie były, rozliczenie wchodzi w pełnej kwocie. */
  pozaPrzychodem: GrupaZaliczek;
  /**
   * Czego nie da się policzyć: rozliczenie bez daty wykonania (FaktWay jej dziś nie zapisuje, `issue-final.ts`), zaliczka do
   * paragonu (jej kwota jest w raporcie kasy) albo w innej walucie.
   */
  przeszkoda: 'bez_daty' | 'waluta' | 'paragon' | null;
}

/** Dokument z importu bez powiązania z zaliczką albo z rozliczeniem; reszta: rozliczenie, którego FaktWay nie policzy (`przeszkoda`). */
export type BezPowiazaniaZaliczki = 'zaliczka' | 'rozliczenie' | 'korekta' | 'korekta_nieznana' | 'korekta_nieodczytana' | 'korekta_wykonanej' | 'zly_dzien' | 'nie_cala_cena' | 'waluta' | 'paragon' | 'bez_daty';

/** Dzień przychodu z samych dat, jak `dzienPrzychodu` faktury innej niż korekta. */
const dzienZDat = (saleDate: string | null, issueDate: string) => kpirSaleEventDate({ saleDate, issueDate });
const miesiac = (dzien: string) => dzien.slice(0, 7);
const waluta = (w: string | null) => (w ?? 'PLN').trim().toUpperCase() || 'PLN';

/**
 * Powód, dla którego zaliczka albo jej korekta nie jest przychodem; null, gdy
 * dokument jest przychodem albo nie dotyczy zaliczki. Zaliczka jest przychodem
 * tylko w miesiącu wykonania (dzień przychodu faktury rozliczającej).
 */
export function zaliczkaNieJestPrzychodem(
  f: Pick<FakturaEwidencji, 'rodzaj' | 'dataWystawienia' | 'dataSprzedazy' | 'zaliczkaRozliczonaDnia' | 'zaliczkaWykonanaDnia' | 'korektaZaliczki'>,
): string | null {
  if (f.rodzaj === 'zaliczka') {
    if (f.zaliczkaWykonanaDnia) return null;
    if (!f.zaliczkaRozliczonaDnia) return POWOD_ZALICZKA_CZEKA;
    return miesiac(f.zaliczkaRozliczonaDnia) === miesiac(dzienZDat(f.dataSprzedazy, f.dataWystawienia)) ? null : POWOD_ZALICZKA;
  }
  return f.rodzaj === 'korekta' && f.korektaZaliczki ? POWOD_KOREKTA_ZALICZKI : null;
}

/**
 * Zaliczka z wpisanym dniem wykonania w innym miesiącu niż jej otrzymanie: na liście pominiętych w miesiącu otrzymania
 * (przychodem jest w dniu wykonania, `dzienPrzychodu`). Bez niej zaliczka zniknęłaby z tego miesiąca bez słowa.
 */
export function pominietaPrzedWykonaniem(
  f: Pick<FakturaEwidencji, 'numer' | 'rodzaj' | 'dataWystawienia' | 'dataSprzedazy' | 'zaliczkaWykonanaDnia'>,
  rok: number,
): PominietaFaktura | null {
  if (f.rodzaj !== 'zaliczka' || !f.zaliczkaWykonanaDnia) return null;
  const dzien = dzienZDat(f.dataSprzedazy, f.dataWystawienia);
  if (miesiac(dzien) === miesiac(f.zaliczkaWykonanaDnia) || !dzien.startsWith(String(rok))) return null;
  return { numer: f.numer, dzien, powod: POWOD_ZALICZKA_WYKONANA };
}

/** Uwagi wiersza zaliczki, wspólne dla ewidencji i KPiR. */
export const uwagaZaliczki = (f: Pick<FakturaEwidencji, 'zaliczkaWykonanaDnia'>): string =>
  f.zaliczkaWykonanaDnia ? `Zaliczka, zamówienie wykonane ${formatIsoDatePl(f.zaliczkaWykonanaDnia)}` : 'Zaliczka';

const BEZ_POWIAZANIA: Readonly<Record<BezPowiazaniaZaliczki, string>> = {
  zaliczka:
    'to zaliczka z importu bez powiązania z fakturą rozliczającą, więc nie wiadomo, w którym miesiącu wykonano zamówienie, a przychód powstaje w dniu wykonania',
  rozliczenie:
    'to faktura rozliczająca z importu bez powiązania z fakturami zaliczkowymi. Jej kwota może być samą resztą po zaliczkach, a przychodem w dniu wykonania jest pełna kwota zamówienia',
  korekta:
    'to korekta zaliczki albo faktury rozliczającej z importu, bez powiązania między nimi, więc nie wiadomo, jaka jest pełna kwota zamówienia i kiedy je wykonano',
  korekta_nieznana:
    'to korekta z importu bez zapisanego rodzaju z pliku KSeF, więc nie wiadomo, czy koryguje zwykłą fakturę, czy zaliczkę, której korekta nie zmienia przychodu',
  korekta_nieodczytana:
    'to korekta faktury, której nie udało się odczytać, więc nie wiadomo, czy koryguje zwykłą fakturę, czy zaliczkę, której korekta nie zmienia przychodu',
  korekta_wykonanej:
    'to korekta zaliczki z wpisanym dniem wykonania zamówienia, więc nie wiadomo, jaka jest pełna kwota zamówienia po korekcie',
  nie_cala_cena:
    'to zaliczka z zapisanym dniem wykonania, ale zaliczki tego zamówienia nie dają razem całej jego ceny w złotych, więc nie wiadomo, jaka jest pełna kwota zamówienia',
  zly_dzien: 'to zaliczka z zapisanym dniem wykonania wcześniejszym niż jej otrzymanie, więc nie wiadomo, w którym miesiącu wykonano zamówienie',
  paragon:
    'rozlicza zaliczkę do paragonu, której kwota weszła już do przychodu z raportem kasy, więc pełna kwota zamówienia policzyłaby ją drugi raz',
  bez_daty:
    'rozlicza zaliczki, ale nie ma daty wykonania zamówienia, a pełna kwota zamówienia jest przychodem w dniu wykonania, nie wystawienia faktury',
  waluta: 'rozlicza zaliczkę w innej walucie, więc nie wiadomo, jaka część zamówienia jest już przychodem',
};

/** Brak przy dokumencie, którego zaliczek FaktWay nie rozliczy, wzór: `brakFakturyZImportu`. */
export function brakPowiazaniaZaliczki(numer: string, dzien: string, rodzaj: BezPowiazaniaZaliczki, gdzie: 'ewidencji' | 'księgi'): string {
  return (
    `Faktura ${numer} z ${formatIsoDatePl(dzien)} ${BEZ_POWIAZANIA[rodzaj]}. Tego miesiąca (${monthLabel(miesiac(dzien))}) ` +
    `FaktWay nie liczy, żeby przychód nie wszedł do ${gdzie} w złej kwocie albo w złym miesiącu. Miesiąc policzymy ręcznie po zgłoszeniu w Pomocy.`
  );
}

/** Uwagi (K_10 ewidencji, K_17 KPiR) mają 256 znaków, a po numerach stoi jeszcze kurs waluty. */
const MAKS_ZNAKOW_NUMEROW = 60;

function numeryTekst(numery: readonly string[]): string {
  if (numery.length === 0) return '';
  const wypisane: string[] = [];
  for (const n of numery) {
    if (wypisane.length > 0 && [...wypisane, n].join(', ').length > MAKS_ZNAKOW_NUMEROW) break;
    wypisane.push(n);
  }
  const reszta = numery.length - wypisane.length;
  return ` (${wypisane.join(', ')}${reszta > 0 ? ` i jeszcze ${reszta}` : ''})`;
}

/** Uwagi wiersza faktury rozliczającej, wspólne dla ewidencji i KPiR: przy zaliczkach spoza przychodu z ich numerami. */
export function uwagiRozliczenia(
  f: Pick<FakturaEwidencji, 'rodzaj' | 'waluta' | 'rozliczoneZaliczkiGr' | 'zaliczkiPozaPrzychodem'>,
  kwotaTekst: (gr: number) => string,
): string[] {
  if (f.rodzaj !== 'rozliczenie') return [];
  const uwagi: string[] = [];
  const poza = f.zaliczkiPozaPrzychodem;
  if (f.rozliczoneZaliczkiGr !== 0) {
    uwagi.push(`Rozliczenie, pomniejszone o zaliczki ${kwotaTekst(f.rozliczoneZaliczkiGr)} ${f.waluta}`);
  }
  if (poza && poza.numery.length > 0) {
    uwagi.push(`${uwagi.length === 0 ? 'Rozliczenie w pełnej kwocie, zaliczki' : 'Zaliczki'} poza przychodem ${kwotaTekst(poza.kwotaGr)} ${f.waluta}${numeryTekst(poza.numery)}`);
  }
  return uwagi;
}

/** Tyle numerów w zdaniu; reszta jako liczba. */
const MAKS_CZEKAJACYCH = 10;

/** Zaliczka bez faktury rozliczającej i bez dnia wykonania. */
export const zaliczkaCzeka = (f: Parameters<typeof zaliczkaNieJestPrzychodem>[0] & Pick<FakturaEwidencji, 'fp' | 'bezPowiazania'>): boolean =>
  !f.fp && !f.bezPowiazania && zaliczkaNieJestPrzychodem(f) === POWOD_ZALICZKA_CZEKA;

/**
 * Zdanie w „Ten miesiąc” i przy pliku JPK: zaliczki do `doDnia`, które czekają na wykonanie, także z poprzednich lat.
 * Podatek i plik są bez nich, a zaliczki z poprzedniego roku nie ma na liście pominiętych żadnego miesiąca tego roku.
 */
export function zdanieCzekajacychZaliczek(ksiega: { pominiete: readonly PominietaFaktura[]; czekajaceZPoprzednichLat?: readonly PominietaFaktura[] }, doDnia: string): string | null {
  const numery = [...(ksiega.czekajaceZPoprzednichLat ?? []), ...ksiega.pominiete.filter((p) => p.powod === POWOD_ZALICZKA_CZEKA && p.dzien <= doDnia)].map((p) => p.numer);
  if (numery.length === 0) return null;
  const reszta = numery.length - MAKS_CZEKAJACYCH;
  return (
    `Poza przychodem są zaliczki, dla których nie znamy dnia wykonania zamówienia: ${numery.slice(0, MAKS_CZEKAJACYCH).join(', ')}${reszta > 0 ? ` i jeszcze ${reszta}` : ''}. ` +
    'Gdy zaliczki obejmują całą cenę, ten dzień wpisuje się w przeglądarce, na stronie faktury zaliczkowej. ' +
    'W innych przypadkach, gdy zamówienie już wykonano albo zaliczkę zwrócono, przychód ustalimy po zgłoszeniu w Pomocy.'
  );
}

/** Przyjęta zaliczka bez faktury rozliczającej i bez wpisanego dnia wykonania: nie jest przychodem w żadnym miesiącu. */
export interface ZaliczkaBezDnia {
  id: string;
  numer: string;
  /** Dzień z dat faktury, jak w ewidencji. */
  dzien: string;
  /** Netto zaliczki w groszach waluty `waluta`; `null`: nieczytelne. */
  nettoGr: number | null;
  waluta: string;
  /** Wartość całego zamówienia brutto z faktury; `null`: faktura jej nie podaje. */
  zamowienieGr: number | null;
  /** Z importu: bez powiązania z rozliczeniem, a dnia wykonania nie ma gdzie wpisać. */
  zImportu: boolean;
  /** Zaliczka obejmuje całą cenę, więc dzień wykonania wpisuje się na jej stronie (Z-107). */
  calaCena: boolean;
  /** Najwięcej, ile to zamówienie doda do przychodu w dniu wykonania, w groszach; `null`: nie wiadomo (waluta obca albo faktura bez wartości zamówienia). */
  przychodDoGr: number | null;
}

/** Dzień wykonania wpisany przez firmę (00279); `zamowienie` łączy zaliczki, które razem obejmują całą cenę. */
export interface WpisanyDzien {
  dzien: string;
  zamowienie: string;
}

/** Wpisane dni wykonania po `id` zaliczki. Każdy błąd odczytu rzuca, bo bez dnia brakowałoby przychodu. */
export async function czytajDniWykonania(client: SupabaseClient, tenantId: string): Promise<Map<string, WpisanyDzien>> {
  type Wiersz = { id: string; invoice_id: string; zamowienie_id: string; dzien_wykonania: string };
  const wiersze = await readCompletePagesByKey<Wiersz>('dni wykonania zamówień', async ({ afterId, limit, count, head }) => {
    let q = client
      .from('zaliczki_wykonanie')
      .select('id, invoice_id, zamowienie_id, dzien_wykonania', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId);
    if (afterId !== null) q = q.gt('id', afterId);
    const w = await q.order('id', { ascending: true }).limit(limit);
    return { data: w.data as Wiersz[] | null, count: w.count, error: w.error };
  });
  const dni = new Map(wiersze.map((w) => [w.invoice_id, { dzien: w.dzien_wykonania, zamowienie: w.zamowienie_id }]));
  // Baza trzyma jeden dzień na zaliczkę (UNIQUE w 00279); dwa to nie „któryś z nich”.
  if (dni.size !== wiersze.length) throw new Error('dni wykonania zamówień: zaliczka ma więcej niż jeden dzień');
  return dni;
}

export interface ZaliczkiOkresowe {
  /** Po `id` faktury rozliczającej. */
  rozliczenia: Map<string, RozliczoneZaliczki>;
  /** Po `id` zaliczki: dzień wykonania, czyli dzień przychodu rozliczającej ją faktury. Jedną zaliczkę rozlicza jedna faktura (wyzwalacz z 00125). */
  rozliczonaDnia: Map<string, string>;
  /**
   * Po `id` zaliczki: dzień wykonania wpisany przez firmę (Z-107), o ile działa. Przyjęta faktura rozliczająca choć jedną
   * zaliczkę zamówienia (także bez daty) wyłącza go wszystkim: pełną kwotę zamówienia ma ona, więc przychód jest jeden.
   */
  wykonanaDnia: Map<string, string>;
  /** Po `id` zaliczki: rozliczenie wystawione w miesiącu wcześniejszym niż wykonanie (Z-132). */
  przedWykonaniem: Map<string, OkresPrzedWykonaniem>;
  /** Jak `wykonanaDnia`, ale zaliczki zamówienia nie dają razem całej jego ceny: tego dnia jest brak, a nie przychód. */
  nieCalaCena: Map<string, string>;
}

export type OkresPrzedWykonaniem = Extract<OkresFaktury, { stan: 'przed_wykonaniem' }>;

/** Rozliczenie z dniem wykonania w miesiącu późniejszym niż wystawienie: brak od jednego do drugiego; `null`: daty tego nie mówią. */
export function rozliczeniePrzedWykonaniem(numer: string, r: { issue_date: string; sale_date: string | null }): OkresPrzedWykonaniem | null {
  if (!r.sale_date || miesiac(r.sale_date) <= miesiac(r.issue_date)) return null;
  return { stan: 'przed_wykonaniem', dokument: 'rozliczenie', numer, wykonanie: r.sale_date, miesiace: miesiaceMiedzy(miesiac(r.issue_date), miesiac(r.sale_date)) };
}

/**
 * Ten sam brak przy zaliczce, w miesiącu jej otrzymania. Zaliczka sprzed miesiąca rozliczenia na pewno nie jest przychodem
 * swojego miesiąca, więc zostaje na liście pominiętych (`null`).
 */
export function zaliczkaPrzedWykonaniem(rozliczenie: OkresPrzedWykonaniem | undefined, z: { issue_date: string; sale_date: string | null }): OkresPrzedWykonaniem | null {
  const otrzymana = miesiac(dzienZDat(z.sale_date, z.issue_date));
  return rozliczenie?.miesiace.includes(otrzymana) ? { ...rozliczenie, dokument: 'zaliczka', miesiace: [otrzymana] } : null;
}

/** Tyle identyfikatorów na jedno zapytanie (długość adresu PostgREST). */
const PORCJA = 100;

function porcje(ids: Iterable<string>): string[][] {
  const lista = [...new Set(ids)];
  const wynik: string[][] = [];
  for (let i = 0; i < lista.length; i += PORCJA) wynik.push(lista.slice(i, i + PORCJA));
  return wynik;
}

const numerDokumentu = (w: { internal_number: string | null; ksef_number: string | null }, bezNumeru: string) =>
  (w.internal_number ?? w.ksef_number ?? '').replace(/\s+/g, ' ').trim() || bezNumeru;

interface WierszZaliczki {
  id: string;
  internal_number: string | null;
  ksef_number: string | null;
  net_total: number | string | null;
  currency: string | null;
  fp: string | boolean | null;
  fp_paragon?: unknown;
  issue_date: string;
  sale_date: string | null;
}

interface WierszRozliczenia {
  id: string;
  internal_number: string | null;
  ksef_number: string | null;
  issue_date: string;
  sale_date: string | null;
  advance_invoice_ids: string[] | null;
}

/**
 * Czy firma ma w tym środowisku choć jedną fakturę zaliczkową albo rozliczającą (także z importu).
 * Bez niej żadna korekta nie jest korektą zaliczki, więc nie trzeba czytać faktur pierwotnych.
 */
export async function firmaMaZaliczki(client: SupabaseClient, tenantId: string, srodowisko: KsefEnvironment): Promise<boolean> {
  const { count, error } = await client
    .from('invoices')
    .select('id', { count: 'exact', head: true })
    .eq('tenant_id', tenantId)
    .eq('direction', 'outgoing')
    .eq('ksef_status', 'accepted')
    .eq('ksef_environment', srodowisko)
    .or('invoice_kind.eq.advance,invoice_kind.eq.final,invoice_type.eq.ZAL,invoice_type.eq.ROZ');
  if (error || typeof count !== 'number') throw new Error(`Nie można sprawdzić, czy firma ma zaliczki: ${error?.message ?? 'brak licznika'}`);
  return count > 0;
}

/**
 * Wartość zamówienia z faktury w groszach, dla księgi i strony faktury; `null`: to nie liczba. Zaokrąglenie dziesiętne,
 * jak `round(numeric, 2)` w `zaliczki_wykonanie_zapisz`: inny grosz znaczyłby przyjęty dzień bez przychodu.
 */
export const wartoscZamowieniaGr = (wartosc: unknown): number | null => (typeof wartosc === 'number' ? multiplyToGrosze(wartosc, 1) : null);

/**
 * Zamówienia, których zaliczki (przyjęte w tym środowisku KSeF, w złotych) dają razem dokładnie jego wartość brutto
 * z faktury. FaktWay wystawia zaliczki tylko w złotych, a dnia kursu dla waluty obcej żadna reguła jeszcze nie wskazuje, więc daje ona brak. To samo sprawdza zapis (00279), ale przychodem jest suma zaliczek, więc odczyt nie wierzy samemu wpisowi.
 */
async function zamowieniaWCalejCenie(client: SupabaseClient, tenantId: string, srodowisko: KsefEnvironment, wpisane: ReadonlyMap<string, WpisanyDzien>): Promise<Set<string>> {
  type Wiersz = { id: string; gross_total: number | string | null; currency: string | null; wartosc: unknown };
  const zaliczki = new Map<string, Wiersz>();
  for (const porcja of porcje(wpisane.keys())) {
    const odczyt = await readCompletePagesByKey<Wiersz>('zaliczki z wpisanym dniem wykonania', ({ afterId, limit, count, head }) => {
      let q = client
        .from('invoices')
        .select('id, gross_total, currency, wartosc:fa3_data->advanceEnvelope->totalContractAmount', count ? { count: 'exact', head } : undefined)
        .eq('tenant_id', tenantId)
        .eq('direction', 'outgoing')
        .eq('invoice_kind', 'advance')
        .eq('ksef_status', 'accepted')
        .eq('ksef_environment', srodowisko)
        .in('id', porcja);
      if (afterId !== null) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    });
    for (const z of odczyt) zaliczki.set(z.id, z);
  }
  const zamowienia = new Map<string, (Wiersz | undefined)[]>();
  for (const [id, w] of wpisane) zamowienia.set(w.zamowienie, [...(zamowienia.get(w.zamowienie) ?? []), zaliczki.get(id)]);
  const pelne = new Set<string>();
  for (const [zamowienie, lista] of zamowienia) {
    const razem = lista.reduce((s, z) => s + toGrosze(Number(z?.gross_total ?? 0)), 0);
    if (lista.every((z) => z && wartoscZamowieniaGr(z.wartosc) === razem && waluta(z.currency) === 'PLN')) pelne.add(zamowienie);
  }
  return pelne;
}

/**
 * Które zaliczki są przychodem: zaliczki rozliczone fakturami z `wiersze`
 * i dzień wykonania zaliczek z `wiersze`. Tylko dokumenty firmy przyjęte
 * w podanym środowisku KSeF, jak reszta ewidencji. Błąd odczytu rzuca:
 * „nie wiem, ile było zaliczek” to nie „zero zaliczek”.
 */
export async function zaliczkiOkresowe(
  client: SupabaseClient,
  tenantId: string,
  srodowisko: KsefEnvironment,
  wiersze: ReadonlyArray<{ id: string; invoice_kind: string | null; issue_date: string; sale_date: string | null; currency: string | null; advance_invoice_ids: string[] | null }>,
  wpisane: ReadonlyMap<string, WpisanyDzien> = new Map(),
): Promise<ZaliczkiOkresowe> {
  const wynik: ZaliczkiOkresowe = { rozliczenia: new Map(), rozliczonaDnia: new Map(), wykonanaDnia: new Map(), przedWykonaniem: new Map(), nieCalaCena: new Map() };
  const rozliczoneZamowienia = new Set<string>();

  const rozliczajace = wiersze.filter((w) => w.invoice_kind === 'final' && (w.advance_invoice_ids?.length ?? 0) > 0);
  const zaliczki = new Map<string, { nettoGr: number; waluta: string; paragon: boolean; dzien: string; numer: string }>();
  for (const porcja of porcje(rozliczajace.flatMap((w) => w.advance_invoice_ids ?? []))) {
    const odczyt = await readCompletePagesByKey<WierszZaliczki>('zaliczki rozliczone fakturą rozliczającą', ({ afterId, limit, count, head }) => {
      let q = client
        .from('invoices')
        .select('id, internal_number, ksef_number, net_total, currency, issue_date, sale_date, fp:fa3_data->ksefMarkers->>fp, fp_paragon:fa3_data->receipt', count ? { count: 'exact', head } : undefined)
        .eq('tenant_id', tenantId)
        .eq('direction', 'outgoing')
        .eq('invoice_kind', 'advance')
        .eq('ksef_status', 'accepted')
        .eq('ksef_environment', srodowisko)
        .in('id', porcja);
      if (afterId !== null) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    });
    for (const r of odczyt) {
      zaliczki.set(r.id, {
        nettoGr: toGrosze(Number(r.net_total ?? 0)),
        waluta: waluta(r.currency),
        paragon: isReceiptInvoiceColumns(r.fp_paragon, r.fp),
        dzien: dzienZDat(r.sale_date, r.issue_date),
        numer: numerDokumentu(r, 'zaliczka bez numeru'),
      });
    }
  }
  for (const roz of rozliczajace) {
    const wykonanie = miesiac(dzienZDat(roz.sale_date, roz.issue_date));
    const grupy: RozliczoneZaliczki = { wPrzychodzie: { kwotaGr: 0, numery: [] }, pozaPrzychodem: { kwotaGr: 0, numery: [] }, przeszkoda: roz.sale_date ? null : 'bez_daty' };
    for (const id of new Set(roz.advance_invoice_ids ?? [])) {
      const z = zaliczki.get(id);
      if (!z) continue;
      if (z.paragon) grupy.przeszkoda ??= 'paragon';
      else if (z.waluta !== waluta(roz.currency)) grupy.przeszkoda ??= 'waluta';
      const grupa = miesiac(z.dzien) === wykonanie ? grupy.wPrzychodzie : grupy.pozaPrzychodem;
      grupa.kwotaGr += z.nettoGr;
      grupa.numery.push(z.numer);
    }
    wynik.rozliczenia.set(roz.id, grupy);
  }

  for (const porcja of porcje([...wiersze.filter((w) => w.invoice_kind === 'advance').map((w) => w.id), ...wpisane.keys()])) {
    const odczyt = await readCompletePagesByKey<WierszRozliczenia>('faktury rozliczające zaliczki', ({ afterId, limit, count, head }) => {
      let q = client
        .from('invoices')
        .select('id, internal_number, ksef_number, issue_date, sale_date, advance_invoice_ids', count ? { count: 'exact', head } : undefined)
        .eq('tenant_id', tenantId)
        .eq('direction', 'outgoing')
        .eq('invoice_kind', 'final')
        .eq('ksef_status', 'accepted')
        .eq('ksef_environment', srodowisko)
        .overlaps('advance_invoice_ids', porcja);
      if (afterId !== null) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    });
    for (const r of odczyt) {
      for (const id of r.advance_invoice_ids ?? []) {
        const zamowienie = wpisane.get(id)?.zamowienie;
        if (zamowienie) rozliczoneZamowienia.add(zamowienie);
      }
      // Bez daty wykonania nie wiadomo, czy to miesiąc zaliczki: zaliczka czeka na liście, a rozliczenie daje brak.
      if (!r.sale_date) continue;
      const przed = rozliczeniePrzedWykonaniem(numerDokumentu(r, 'faktura bez numeru'), r);
      const dzien = przed ? przed.wykonanie : dzienZDat(r.sale_date, r.issue_date);
      for (const id of r.advance_invoice_ids ?? []) {
        const dotychczas = wynik.rozliczonaDnia.get(id);
        if (dotychczas && dzien >= dotychczas) continue;
        wynik.rozliczonaDnia.set(id, dzien);
        // Brak zaliczki idzie za tym samym rozliczeniem co jej dzień, więc nie zależy od kolejności wierszy.
        if (przed) wynik.przedWykonaniem.set(id, przed);
        else wynik.przedWykonaniem.delete(id);
      }
    }
  }
  const pelne = await zamowieniaWCalejCenie(client, tenantId, srodowisko, wpisane);
  for (const [id, w] of wpisane) {
    if (rozliczoneZamowienia.has(w.zamowienie)) continue;
    if (pelne.has(w.zamowienie)) wynik.wykonanaDnia.set(id, w.dzien);
    else wynik.nieCalaCena.set(id, w.dzien);
  }
  return wynik;
}

interface WierszCzekajacej {
  id: string;
  internal_number: string | null;
  ksef_number: string | null;
  issue_date: string;
  sale_date: string | null;
  net_total: number | string | null;
  gross_total: number | string | null;
  currency: string | null;
  invoice_kind: string | null;
  zamowienie_brutto: unknown;
  bez_kwot: string | boolean | null;
  fp: string | boolean | null;
  fp_paragon: unknown;
}

/** Kwota z bazy w groszach; `null`: nieczytelna. */
function groszeAlboBrak(zl: number | string | null): number | null {
  const liczba = zl === null ? NaN : Number(zl);
  return Number.isFinite(liczba) ? toGrosze(liczba) : null;
}

/**
 * Netto całego zamówienia z proporcji zaliczki. Faktura podaje wartość zamówienia tylko brutto, a netto małej zaliczki jest
 * zaokrąglone do grosza, więc zaokrąglamy w górę: za niska kwota mogłaby ukryć przekroczony próg. Bez wartości zamówienia
 * zaliczka może być dowolnie małą jego częścią, więc granicy nie ma (`null`).
 */
function nettoZamowienia(nettoGr: number, bruttoGr: number | null, zamowienieGr: number | null): number | null {
  if (zamowienieGr === null || bruttoGr === null || bruttoGr <= 0) return null;
  if (zamowienieGr <= bruttoGr) return Math.max(0, nettoGr);
  return Math.min(zamowienieGr, Math.ceil((zamowienieGr * (nettoGr + 1)) / bruttoGr));
}

/**
 * Zaliczki otrzymane do `doDnia` (także w poprzednich latach), o których program nie wie, kiedy wykonano zamówienie (Z-125).
 * O tym, czy zaliczka czeka, rozstrzyga ta sama `zaliczkaCzeka` co w ewidencji. Faktura rozliczająca i wpisany dzień
 * wystarczają także wtedy, gdy są późniejsze niż `doDnia`: wtedy wiadomo, że to przychód późniejszego miesiąca. Błąd odczytu rzuca.
 *
 * Zaliczka z importu ma `invoice_kind` zwykłej faktury i sam typ ZAL. W roku otrzymania brak daje przy niej ewidencja
 * (`bezPowiazania`), ale ewidencja następnego roku już jej nie widzi, więc tu jest na liście razem z pozostałymi.
 *
 * Korekt zaliczek tu nie ma: do zaliczki z FaktWay baza ich nie przyjmuje (00118), a zaliczka z importu nie podaje wartości
 * zamówienia, więc `przychodDoGr` jest przy niej `null` i korekta, która ją zwiększa, niczego już nie dołoży.
 */
export async function czytajZaliczkiBezDnia(client: SupabaseClient, tenantId: string, srodowisko: KsefEnvironment, doDnia: string): Promise<ZaliczkaBezDnia[]> {
  const przeczytane = await readCompletePagesByKey<WierszCzekajacej>('zaliczki bez dnia wykonania', async ({ afterId, limit, count, head }) => {
    let q = client
      .from('invoices')
      .select(
        'id, internal_number, ksef_number, issue_date, sale_date, net_total, gross_total, currency, invoice_kind, bez_kwot:fa3_data->>lineAmountTotalsUnknown, zamowienie_brutto:fa3_data->advanceEnvelope->totalContractAmount, ' +
          'fp:fa3_data->ksefMarkers->>fp, fp_paragon:fa3_data->receipt',
        count ? { count: 'exact', head } : undefined,
      )
      .eq('tenant_id', tenantId)
      .eq('direction', 'outgoing')
      .or('invoice_kind.eq.advance,invoice_type.eq.ZAL')
      .eq('ksef_status', 'accepted')
      .eq('ksef_environment', srodowisko)
      .or(`issue_date.lte.${doDnia},sale_date.lte.${doDnia}`);
    if (afterId !== null) q = q.gt('id', afterId);
    const w = await q.order('id', { ascending: true }).limit(limit);
    return { data: w.data as WierszCzekajacej[] | null, count: w.count, error: w.error };
  });
  const wiersze = przeczytane.filter((w) => dzienZDat(w.sale_date, w.issue_date) <= doDnia);
  if (wiersze.length === 0) return [];
  const { rozliczonaDnia, wykonanaDnia, nieCalaCena } = await zaliczkiOkresowe(
    client,
    tenantId,
    srodowisko,
    wiersze.map((w) => ({ ...w, invoice_kind: 'advance', advance_invoice_ids: null })),
    await czytajDniWykonania(client, tenantId),
  );
  return wiersze
    .filter((w) =>
      zaliczkaCzeka({
        rodzaj: 'zaliczka',
        dataWystawienia: w.issue_date,
        dataSprzedazy: w.sale_date,
        zaliczkaRozliczonaDnia: rozliczonaDnia.get(w.id) ?? null,
        // Dzień przy niepełnej cenie daje w ewidencji brak w miesiącu wykonania, więc zaliczka już nie czeka.
        zaliczkaWykonanaDnia: wykonanaDnia.get(w.id) ?? nieCalaCena.get(w.id) ?? null,
        fp: isReceiptInvoiceColumns(w.fp_paragon, w.fp),
      }),
    )
    .map((w): ZaliczkaBezDnia => {
      const [nettoGr, bruttoGr, zamowienieGr] = [String(w.bez_kwot) === 'true' ? null : groszeAlboBrak(w.net_total), groszeAlboBrak(w.gross_total), wartoscZamowieniaGr(w.zamowienie_brutto)];
      return {
        id: w.id,
        numer: numerDokumentu(w, 'bez numeru'),
        dzien: dzienZDat(w.sale_date, w.issue_date),
        nettoGr,
        waluta: waluta(w.currency),
        zamowienieGr,
        zImportu: w.invoice_kind !== 'advance',
        calaCena: zamowienieGr !== null && bruttoGr !== null && bruttoGr >= zamowienieGr,
        przychodDoGr: nettoGr === null || waluta(w.currency) !== 'PLN' ? null : nettoZamowienia(nettoGr, bruttoGr, zamowienieGr),
      };
    })
    .sort((a, b) => a.dzien.localeCompare(b.dzien) || a.numer.localeCompare(b.numer, 'pl'));
}
