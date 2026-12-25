/**
 * Odczyt danych ewidencji przychodów za rok (plan księgowości JDG, K3).
 * Liczy `zbudujEwidencje` z `ewidencja.ts`; tu są tylko zapytania, z tymi
 * samymi filtrami co KPiR (`lib/reports/kpir-data.ts`, PLAN-FINORA §2.4):
 * faktury `outgoing` przyjęte w aktywnym środowisku KSeF, komplet wierszy
 * stronami po kluczu (`readCompletePagesByKey`, QRY-07), zaliczki przez
 * `zaliczkiOkresowe` (D36: przychodem jest tylko zaliczka z miesiąca wykonania).
 *
 * Przychód roku to faktury wystawione w roku i faktury wystawione później
 * za sprzedaż z tego roku: dzień przychodu to dzień sprzedaży, nie później
 * niż dzień wystawienia (art. 14 ust. 1c ustawy o PIT). Faktura z 10 stycznia
 * albo z 5 marca za sprzedaż z 28 grudnia to przychód roku poprzedniego
 * (F11-C3: do 11.11 okno kończyło się 60 dni po roku i faktura z marca ginęła
 * z obu lat).
 *
 * Usługa za okres (R-0039-v4, Z-074) jest przychodem ostatniego dnia okresu, więc
 * dochodzą faktury wystawione poza rokiem: z roku poprzedniego (okres ma najwyżej
 * rok) i styczniowe za grudzień (`fakturyZBrzegowRoku`). Okres zna tylko klient (`pytania-dane.ts`;
 * tabela 00260 i zasady są na `main` od #1341).
 *
 * Księgą firmy z modułem jest ta ewidencja albo KPiR modułu. Stary raport KPiR i jego eksport (`lib/reports/kpir-data.ts`,
 * `lib/exports/kpir-generator.ts`) to podgląd dokumentów według dat na fakturach i sam odsyła tutaj (decyzja D20,
 * `odeslanie.ts`); zaliczek z Z-073 też nie przelicza.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { formatBuyerAddress, type BuyerDataJson } from '@/lib/exports/data-fetcher';
import type { RateLookup } from '@/lib/flo/nbp';
import { klucz as kluczNumeruKsef } from '@/lib/biuro/kontrola-jpk';
import { paczki, zapisyNumeru } from '@/lib/biuro/korygowane-faktury';
import { kpirSaleEventDate } from '@/lib/categorization/kpir-revenue';
import { monthRange, shiftMonth } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { KOLUMNA_NUMERU_Z_ORYGINALU, numerDokumentu } from '@/lib/import/numer-z-importu';
import { isReceiptInvoiceColumns } from '@/lib/invoices/receipt-invoice';
import { assertAcceptedInvoiceEnvironmentComplete } from '@/lib/ksef/accounting-provenance';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import {
  dzienPrzychodu,
  kluczKursu,
  zbudujEwidencje,
  type Ewidencja,
  type FakturaEwidencji,
  type NiepewnyImport,
  type PominietaFaktura,
  type KursPrzychodu,
  type ProgNajmu,
  type RodzajFaktury,
  type WpisReczny,
} from '@/lib/ksiegowosc/ewidencja';
import { brakPrzySporze, miesiaceSporu, PIERWSZY_ROK, przyczynaKorekty, sporPrzyczyn } from '@/lib/ksiegowosc/korekty';
import { czytajOdpowiedziKorekt, ocenyKorekt, pozycjeKorekty, type KorektaFirmy, type NowaFaktura } from '@/lib/ksiegowosc/korekty-dane';
import { brakujace, parametryRoku } from '@/lib/ksiegowosc/parametry';
import { brakDlaKlienta } from '@/lib/biuro/widok-kwot';
import { czytajWersjeProfilu, stawkaRyczaltuPozycji, wersjaNa, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { kluczOdpowiedzi, miesiaceMozliwe, okresKorekty, type OkresFaktury, type Pytanie } from '@/lib/ksiegowosc/pytania';
import { czytajPodstawyOkresu, firmaMaUslugiZaOkres, okresyFaktur, zakresFaktur, type DokumentOkresu } from '@/lib/ksiegowosc/pytania-dane';
import { czytajWpisyReczne } from '@/lib/ksiegowosc/wpisy-reczne';
import { czytajDniWykonania, firmaMaZaliczki, POWOD_ZALICZKA_CZEKA, rozliczeniePrzedWykonaniem, zaliczkaCzeka, zaliczkaPrzedWykonaniem, zaliczkiOkresowe, type BezPowiazaniaZaliczki, type RozliczoneZaliczki, type ZaliczkiOkresowe } from '@/lib/ksiegowosc/zaliczki';
import { nbpRateForCost } from '@/lib/nbp/client';
import type { KsefEnvironment } from '@/types/ksef';

/**
 * `wpisy`: wszystkie wpisy ręczne roku, także te, które ewidencja odrzuciła
 * brakiem (do usunięcia na liście); `wersje`: profil do podpowiedzi stawki.
 */
export type WynikEwidencji =
  | { ok: true; ewidencja: Ewidencja; wpisy: WpisReczny[]; wersje: WersjaProfilu[]; pytania: Pytanie[] }
  | { ok: false; komunikat: string };

export interface OpcjeOdczytu {
  /** Kurs NBP sprzed dnia przychodu; domyślnie API NBP (`nbpRateForCost`). */
  kurs?: (waluta: string, dzien: string) => Promise<RateLookup>;
  /** Wersje profilu, jeśli wołający już je przeczytał (bez drugiego zapytania). */
  wersje?: readonly WersjaProfilu[];
  /**
   * Czy odbiorca widzi kwoty z sekcji parametrów z podpisem (Z-018). Domyślnie nie: wiersz najmu jest wtedy w `braki`,
   * a nie w `wiersze`, więc kto liczy kwotę, dostaje brak, a nie niższy przychód (listy wołających pilnuje test). `true` podaje tylko
   * `czytajTenMiesiac` po sprawdzeniu pracownika biura (`lib/biuro/widok-kwot.ts`).
   */
  kwotyDlaBiura?: boolean;
  /**
   * Plik JPK_EWP (Z-018): świadomy wyjątek od zasłaniania. Dokument dla urzędu musi mieć komplet wierszy ze stawkami
   * i powstaje jak przed zasadą „kwoty widzi biuro”, także dla klienta: zasłonięty jest ekran, nie dokument. Nie ma w nim kwoty podatku ani składek.
   */
  doPliku?: true;
}

export const KOMUNIKAT_SRODOWISKO =
  'Część przyjętych faktur z tego okresu nie ma zapisanego środowiska KSeF, więc ewidencji nie liczymy, ' +
  'żeby nie pomieszać faktur testowych z prawdziwymi. Sprawdzimy to po zgłoszeniu w Pomocy.';
export const KOMUNIKAT_ODCZYT =
  'Nie udało się odczytać danych ewidencji, więc nie pokazujemy niepełnych kwot. Strona spróbuje ponownie przy następnym otwarciu.';

// FP z importu KSeF (`ksefMarkers.fp`) i FP wystawiona w FaktWay (`receipt`, krok 1.2).
// F11-C4: pochodzenie i flagi treści z pliku KSeF, jak `importedContentFlags` w eksporcie.
const KOLUMNY_FAKTURY =
  'id, internal_number, issue_date, sale_date, net_total, invoice_kind, invoice_type, advance_invoice_ids, ' +
  `currency, ksef_number, buyer_data, fp:fa3_data->ksefMarkers->>fp, fp_paragon:fa3_data->receipt, origin, ${KOLUMNA_NUMERU_Z_ORYGINALU}, ` +
  'import_adnotacje:fa3_data->annotations, import_daty_niejasne:fa3_data->saleDates->>unclear, ' +
  'import_rodzaj:fa3_data->parsed->>invoiceTypeCode, import_sumy_nieznane:fa3_data->>lineAmountTotalsUnknown, correction_cause, parent_invoice_id, ' +
  'ksef_environment, recurring_invoice_id, recurring_period, import_okres:fa3_data->saleDates->period, ' +
  'import_korygowane:fa3_data->parsed->correctedInvoices, vat_total, gross_total, ksef_accepted_at';
/** Korekta: do tego koperta ze stanem pozycji przed i po (Z-076). */
const KOLUMNY_KOREKTY = `${KOLUMNY_FAKTURY}, koperta:special_data->correctionData`;
const KAWALEK = 100;

interface WierszFaktury {
  id: string;
  internal_number: string | null;
  issue_date: string;
  sale_date: string | null;
  net_total: number | string | null;
  invoice_kind: string | null;
  invoice_type: string | null;
  advance_invoice_ids: string[] | null;
  currency: string | null;
  ksef_number: string | null;
  buyer_data: unknown;
  fp: string | boolean | null;
  /** `fa3_data.receipt`: każdy zapis paragonu (także niepełny) to FP. */
  fp_paragon?: unknown;
  origin: string | null;
  numer_z_oryginalu: string | null;
  /** `fa3_data.annotations`: brak obiektu przy imporcie z KSeF = import sprzed odczytu treści (C5b). */
  import_adnotacje?: unknown;
  import_daty_niejasne?: string | boolean | null;
  /** `Fa/RodzajFaktury` z pliku (C0b): kolumna `invoice_type` ma dla każdej korekty z importu samo KOR. */
  import_rodzaj?: string | null;
  import_sumy_nieznane?: string | boolean | null;
  /** D35 (00222). */
  correction_cause?: string | null;
  parent_invoice_id?: string | null;
  ksef_environment?: string | null;
  /** N1 (00154): szablon faktury cyklicznej i okres, na który ją wystawiono („2027-11”, „2027-Q4”, „2027”). */
  recurring_invoice_id?: string | null;
  recurring_period?: string | null;
  /** `OkresFa` z pliku KSeF. */
  import_okres?: unknown;
  /** Faktury poprawiane korektą z importu (`DaneFaKorygowanej`, Z-090). */
  import_korygowane?: unknown;
  vat_total?: number | string | null;
  gross_total?: number | string | null;
  ksef_accepted_at?: string | null;
  /** `special_data.correctionData`, tylko przy korekcie. */
  koperta?: unknown;
}

/** Korekta z błędu rachunkowego bez odczytywalnej faktury pierwotnej: odczyt kończy się komunikatem z numerem korekty. */
class BrakFakturyPierwotnej extends Error {
  constructor(
    readonly idKorekty: string,
    readonly numerKorekty: string,
  ) {
    super(`korekta ${idKorekty}: nie znaleziono faktury pierwotnej`);
  }
}

const komunikatBrakuPierwotnej = (numer: string) =>
  `Nie możemy ustalić okresu korekty ${numer}: wybrano błąd rachunkowy, ale nie znaleźliśmy faktury, której ona dotyczy. ` +
  'Nie pokazujemy niepełnych kwot. Zgłoś to w Pomocy z numerem korekty, a sprawdzimy powiązanie z fakturą pierwotną.';

const MAKS_GLEBOKOSC_LANCUCHA = 5;

interface Pierwotna {
  dzien: string;
  /** Faktura zaliczkowa; `z_importu`: zaliczka albo rozliczenie bez powiązania; `nieznana` (import bez rodzaju z pliku)
   * i `nieodczytana` (faktury pierwotnej nie da się odczytać): firma ma zaliczki, więc to może być korekta zaliczki. */
  zaliczka: 'wystawiona' | 'z_importu' | 'nieznana' | 'nieodczytana' | null;
}

/** Import z KSeF sprzed zapisu rodzaju z pliku (C0b); uzupełnianie importu tego rodzaju nie dopisuje. */
const importBezRodzaju = (w: WierszFaktury) => w.origin === 'ksef_import' && !w.import_rodzaj?.trim();

/**
 * Wspólny warunek każdego odczytu faktur do księgi: sprzedaż firmy przyjęta w KSeF. Faktury spoza KSeF nie ma w księdze
 * w żadnym roku, z okresem i bez niego; taki przychód to wpis ręczny.
 */
function przyjeteFaktury<Q>(zapytanie: Q, tenantId: string): Q {
  type Filtr = { eq(kolumna: string, wartosc: string): Filtr };
  return (zapytanie as unknown as Filtr).eq('tenant_id', tenantId).eq('direction', 'outgoing').eq('ksef_status', 'accepted') as unknown as Q;
}

/** Dokumenty firmy (faktury i korekty) po numerze KSeF, który korekta z importu podaje w pliku; import nie zapisuje `parent_invoice_id`. */
async function fakturyZPlikuKorekty(client: SupabaseClient, tenantId: string, srodowisko: KsefEnvironment, korekty: readonly WierszFaktury[], znane: readonly WierszFaktury[]): Promise<Map<string, WierszFaktury>> {
  const numery = new Map<string, string>();
  for (const k of korekty) {
    const lista = Array.isArray(k.import_korygowane) ? (k.import_korygowane as { ksefNumber?: unknown }[]) : [];
    // Korekta zbiorcza (kilka faktur) może poprawiać kilka okresów naraz, więc nie idzie za żadnym: zostaje pytanie.
    if (lista.length === 1 && typeof lista[0].ksefNumber === 'string') numery.set(k.id, kluczNumeruKsef(lista[0].ksefNumber));
  }
  const poNumerze = new Map<string, WierszFaktury>();
  const zapamietaj = (w: WierszFaktury) => {
    if (w.ksef_number) poNumerze.set(kluczNumeruKsef(w.ksef_number), w);
  };
  znane.forEach(zapamietaj);
  for (const paczka of paczki([...new Set(numery.values())].filter((n) => !poNumerze.has(n)))) {
    const wiersze = await readCompletePagesByKey<WierszFaktury>('ewidencja: faktury z korekt z importu', async ({ afterId, limit, count, head }) => {
      let q = przyjeteFaktury(client.from('invoices').select(KOLUMNY_FAKTURY, count ? { count: 'exact', head } : undefined), tenantId)
        .eq('ksef_environment', srodowisko)
        .in('ksef_number', paczka.flatMap(zapisyNumeru));
      if (afterId !== null) q = q.gt('id', afterId);
      const w = await q.order('id', { ascending: true }).limit(limit);
      return { data: w.data as WierszFaktury[] | null, count: w.count, error: w.error };
    });
    wiersze.forEach(zapamietaj);
  }
  return new Map([...numery].flatMap(([id, n]) => (poNumerze.has(n) ? [[id, poNumerze.get(n) as WierszFaktury] as const] : [])));
}

/** Faktury, które według pliku KSeF poprawia korekta z importu (Z-090). */
const poprawianeZPliku = (w: WierszFaktury) =>
  (Array.isArray(w.import_korygowane) ? (w.import_korygowane as { ksefNumber?: unknown }[]) : []).map((r) => ({ numerKsef: typeof r.ksefNumber === 'string' ? r.ksefNumber : null }));

/**
 * Dni z miesięcy, w których mógł powstać przychód z poprawianej faktury, której FaktWay nie rozpoznaje: każdy od początku modułu
 * do wystawienia korekty, a gdy firma ma usługi za okres, także następny (czynsz z góry). Data z pliku tego nie zawęża: może być datą innej korekty.
 */
function dniNieznanejFaktury(w: WierszFaktury, uslugiZaOkres: boolean): string[] {
  const ostatni = shiftMonth(w.issue_date.slice(0, 7), uslugiZaOkres ? 1 : 0);
  const dni: string[] = [];
  for (let m = `${PIERWSZY_ROK}-01`; m <= ostatni; m = shiftMonth(m, 1)) dni.push(`${m}-01`);
  return dni;
}

interface Pierwotne {
  /** Faktura pierwotna po `id` korekty; bez wpisu: nie ma jej albo nie da się odczytać. */
  faktury: Map<string, WierszFaktury>;
  dni: Map<string, Pierwotna>;
}

/**
 * Faktury pierwotne korekt: idzie po `parent_invoice_id` do pierwszej faktury, która
 * nie jest korektą (za jej okresem idzie korekta, Z-074), a przy imporcie po numerze KSeF
 * z pliku (Z-090). Numer może wskazać korektę: wtedy idzie dalej za nią, także przez inne importy i lata (`korektyFirmy`). Do tego dzień przychodu przy
 * błędzie rachunkowym, a gdy firma ma zaliczki, przy każdej korekcie także to, czy
 * koryguje zaliczkę (D36). Gdy faktury pierwotnej nie da się odczytać przy błędzie
 * rachunkowym albo omyłce, rzuca (odczyt ewidencji kończy się komunikatem, zamiast
 * włożyć korektę w zły okres); inna korekta w firmie z zaliczkami daje wtedy brak,
 * a korekta z importu, która faktury pierwotnej nie wskazuje, zależy od rodzaju
 * z pliku (`bezPowiazania`). Korekta z brzegu roku bez faktury pierwotnej do tego roku nie należy.
 */
async function dniPierwotne(
  client: SupabaseClient,
  tenantId: string,
  srodowisko: KsefEnvironment,
  wiersze: readonly WierszFaktury[],
  zBrzegow: readonly WierszFaktury[],
  korektyFirmy: readonly WierszFaktury[],
): Promise<Pierwotne> {
  const wynik: Pierwotne = { faktury: new Map(), dni: new Map() };
  const wszystkie = [...wiersze, ...zBrzegow].filter(czyKorekta);
  const ogniwa = [...korektyFirmy, ...wiersze, ...zBrzegow];
  const znane = new Map(ogniwa.map((w) => [w.id, w]));
  // Każda przyjęta korekta firmy z tego środowiska jest już w `korektyFirmy`, więc niżej po `parent_invoice_id` dochodzą tylko faktury
  // i dokumenty nieprzyjęte albo z innego środowiska: import nie zapisuje `parent_invoice_id`, a jego korekty są tu wszystkie.
  const zPliku = await fakturyZPlikuKorekty(client, tenantId, srodowisko, [...znane.values()].filter((w) => czyKorekta(w) && !w.parent_invoice_id), ogniwa);
  const poprzednia = (w: WierszFaktury) => (w.parent_invoice_id ? znane.get(w.parent_invoice_id) : zPliku.get(w.id));
  let kolejka = [...wszystkie, ...zPliku.values()].flatMap((w) => (czyKorekta(w) && w.parent_invoice_id ? [w.parent_invoice_id] : []));
  for (let g = 0; g < MAKS_GLEBOKOSC_LANCUCHA && kolejka.length > 0; g++) {
    for (const kawalek of kawalki([...new Set(kolejka)].filter((id) => !znane.has(id)))) {
      const { data, error } = await client.from('invoices').select(KOLUMNY_FAKTURY).eq('tenant_id', tenantId).in('id', kawalek);
      if (error) throw new Error(`faktury pierwotne korekt: ${error.message}`);
      for (const r of (data ?? []) as unknown as WierszFaktury[]) znane.set(r.id, r);
    }
    kolejka = kolejka.flatMap((id) => {
      const r = znane.get(id);
      return r && czyKorekta(r) && r.parent_invoice_id ? [r.parent_invoice_id] : [];
    });
  }
  for (const w of wszystkie) {
    let r = poprzednia(w);
    for (let g = 0; r && czyKorekta(r) && g < MAKS_GLEBOKOSC_LANCUCHA; g++) r = poprzednia(r);
    if (r && !czyKorekta(r)) wynik.faktury.set(w.id, r);
  }

  const zRoku = new Set(wiersze.map((w) => w.id));
  const zBledem = (w: WierszFaktury) => przyczynaKorekty(w.correction_cause) === 'blad_rachunkowy';
  const mozeZaliczki = wszystkie.some((w) => !zBledem(w)) && wszystkie.some((w) => w.parent_invoice_id || importBezRodzaju(w) || wynik.faktury.has(w.id)) && (await firmaMaZaliczki(client, tenantId, srodowisko));
  for (const w of mozeZaliczki ? wszystkie : wszystkie.filter(zBledem)) {
    const r = wynik.faktury.get(w.id);
    if (!r) {
      if (!zBledem(w)) {
        // „Nie wiem, co koryguje” to nie „zwykłą fakturę”: korekta zaliczki nie zmienia przychodu (D36).
        if (w.parent_invoice_id) wynik.dni.set(w.id, { dzien: w.issue_date, zaliczka: 'nieodczytana' });
        else if (importBezRodzaju(w)) wynik.dni.set(w.id, { dzien: w.issue_date, zaliczka: 'nieznana' });
        continue;
      }
      if (!zRoku.has(w.id)) continue;
      throw new BrakFakturyPierwotnej(w.id, (numerDokumentu(w) ?? w.ksef_number ?? w.id).trim());
    }
    wynik.dni.set(w.id, {
      dzien: dzienFaktury(r),
      zaliczka: r.invoice_kind === 'advance' ? 'wystawiona' : zaliczkaAlboRozliczenieZImportu(r) ? 'z_importu' : null,
    });
  }
  return wynik;
}

const prawda = (v: unknown) => v === true || v === 'true';

/** F11-C4: te same powody co odmowa JPK (`importedContentFlags` w `lib/exports/data-fetcher.ts`). */
function niepewnyImport(w: WierszFaktury): NiepewnyImport | null {
  const adnotacje = w.import_adnotacje;
  if (w.origin === 'ksef_import' && (adnotacje === null || adnotacje === undefined || typeof adnotacje !== 'object' || Array.isArray(adnotacje))) {
    return 'przed_odczytem';
  }
  if (prawda(w.import_daty_niejasne)) return 'daty_sprzedazy';
  if (prawda(w.import_sumy_nieznane)) return 'sumy';
  return null;
}

const czyKorekta = (w: WierszFaktury) => rodzajFaktury(w.invoice_kind, w.invoice_type) === 'korekta';
/** Dzień przychodu faktury z samych dat. */
const dzienFaktury = (w: Pick<WierszFaktury, 'sale_date' | 'issue_date'>) => kpirSaleEventDate({ saleDate: w.sale_date, issueDate: w.issue_date });
const walutaFaktury = (w: WierszFaktury) => (w.currency ?? 'PLN').trim().toUpperCase() || 'PLN';
const kwotyFaktury = (w: WierszFaktury) => ({ netto: doGroszy(w.net_total), vat: doGroszy(w.vat_total), brutto: doGroszy(w.gross_total), niepelne: w.vat_total == null || w.gross_total == null });
/** Netto pozycji według stawki ryczałtu, żeby porównać dwie faktury na te same sumy; bez własnych stawek pusty. */
const podpisStawek = (pozycje: FakturaEwidencji['pozycje'] | undefined): string => {
  const suma = new Map<string, number>();
  for (const p of pozycje ?? []) suma.set(String(p.stawkaRyczaltu ?? ''), (suma.get(String(p.stawkaRyczaltu ?? '')) ?? 0) + p.nettoGr);
  return [...suma].map(([stawka, gr]) => `${stawka}:${gr}`).sort().join('|');
};
const BEZ_ZALICZEK: ZaliczkiOkresowe = { rozliczenia: new Map(), rozliczonaDnia: new Map(), wykonanaDnia: new Map(), nieCalaCena: new Map(), przedWykonaniem: new Map() };

interface WierszPozycji {
  id: string;
  invoice_id: string;
  net_amount: number | string | null;
  ryczalt_rate: number | string | null;
}

const doGroszy = (zl: number | string | null | undefined) => Math.round(Number(zl ?? 0) * 100);

/**
 * Korekta w kolumnach `invoices`: jedno źródło dla `rodzajFaktury` i dla zapytania o korekty firmy (`WARUNEK_KOREKTY`). W obu ten sam warunek:
 * rodzaj `correction` albo typ zaczynający się od KOR, bez względu na wielkość liter.
 */
const RODZAJ_KOREKTY = 'correction';
const TYP_KOREKTY = 'KOR';
const WARUNEK_KOREKTY = `invoice_kind.eq.${RODZAJ_KOREKTY},invoice_type.ilike.${TYP_KOREKTY}*`;

/**
 * Kwoty przychodu liczy się jak w KPiR (`kpirRevenueNet`): tylko `final`
 * odejmuje rozliczone zaliczki. Typ z importu (KOR, ZAL) decyduje o dniu
 * korekty i o uwadze.
 */
export function rodzajFaktury(kind: string | null, type: string | null): RodzajFaktury {
  const typ = (type ?? '').toUpperCase();
  if (kind === RODZAJ_KOREKTY || typ.startsWith(TYP_KOREKTY)) return 'korekta';
  if (kind === 'final') return 'rozliczenie';
  if (kind === 'advance' || typ === 'ZAL') return 'zaliczka';
  return 'zwykla';
}

function zaliczkaAlboRozliczenieZImportu(w: Pick<WierszFaktury, 'invoice_kind' | 'invoice_type'>): 'zaliczka' | 'rozliczenie' | null {
  const typ = (w.invoice_type ?? '').toUpperCase();
  if (typ === 'ZAL' && w.invoice_kind !== 'advance') return 'zaliczka';
  return typ === 'ROZ' && w.invoice_kind !== 'final' ? 'rozliczenie' : null;
}

/**
 * Import zapisuje zaliczkę i fakturę rozliczającą jako zwykłą fakturę z typem
 * z pliku i bez powiązań (`normalizeInvoiceKindForInsert`), więc nie wiadomo,
 * czy zaliczka jest już przychodem ani jaka jest pełna kwota zamówienia (D36).
 */
function bezPowiazania(w: WierszFaktury, pierwotna: Pierwotna | undefined, przeszkoda: RozliczoneZaliczki['przeszkoda'], wykonana = false): BezPowiazaniaZaliczki | null {
  if (rodzajFaktury(w.invoice_kind, w.invoice_type) === 'korekta') {
    // Z-107: bez faktury rozliczającej pełną kwotę zamówienia mają same zaliczki. Dziś baza korekty zaliczki nie przyjmuje (00118).
    if (pierwotna?.zaliczka === 'wystawiona' && wykonana) return 'korekta_wykonanej';
    if (pierwotna?.zaliczka === 'nieznana') return 'korekta_nieznana';
    if (pierwotna?.zaliczka === 'nieodczytana') return 'korekta_nieodczytana';
    if (pierwotna) return pierwotna.zaliczka === 'z_importu' ? 'korekta' : null;
    // KOR_ROZ: różnica rozliczenia z importu to różnica reszty po zaliczkach, a nie zamówienia.
    return /^KOR_(ZAL|ROZ)$/i.test(w.import_rodzaj?.trim() ?? '') ? 'korekta' : null;
  }
  return zaliczkaAlboRozliczenieZImportu(w) ?? przeszkoda;
}

/** Nazwa i adres nabywcy (KPiR, K_5A i K_5B); bez danych `null`. */
export function nazwaIAdres(buyer: unknown): { nazwa: string | null; adres: string | null } {
  const b = (buyer && typeof buyer === 'object' ? buyer : {}) as BuyerDataJson;
  const nazwa = typeof b.name === 'string' ? b.name.replace(/\s+/g, ' ').trim() : '';
  const adres = formatBuyerAddress(b).replace(/\s+/g, ' ').trim();
  return { nazwa: nazwa || null, adres: adres || null };
}

/** K_6 i K_7: polski NIP albo numer VAT UE; nabywca bez identyfikatora podatkowego zostaje pusty. */
export function kontrahentJpk(buyer: unknown): FakturaEwidencji['kontrahent'] {
  const b = (buyer && typeof buyer === 'object' ? buyer : {}) as { nip?: unknown; vatUeNumber?: unknown };
  const nip = typeof b.nip === 'string' ? b.nip.replace(/\D/g, '') : '';
  if (nip.length === 10) return { kraj: 'PL', identyfikator: nip };
  const ue = typeof b.vatUeNumber === 'string' ? b.vatUeNumber.replace(/[\s.-]/g, '').toUpperCase() : '';
  const m = /^([A-Z]{2})([0-9A-Z+*]{2,48})$/.exec(ue);
  // VIES pisze Grecję jako EL, a słownik krajów MF ma GR.
  if (m) return { kraj: m[1] === 'EL' ? 'GR' : m[1], identyfikator: m[2] };
  return { kraj: null, identyfikator: null };
}

function kawalki<T>(lista: readonly T[]): T[][] {
  const wynik: T[][] = [];
  for (let i = 0; i < lista.length; i += KAWALEK) wynik.push(lista.slice(i, i + KAWALEK));
  return wynik;
}

async function pozycje(client: SupabaseClient, ids: readonly string[], tylkoZeStawka: boolean): Promise<WierszPozycji[]> {
  const wynik: WierszPozycji[] = [];
  for (const kawalek of kawalki(ids)) {
    wynik.push(
      ...(await readCompletePagesByKey<WierszPozycji>('ewidencja: pozycje faktur', ({ afterId, limit, count, head }) => {
        let q = client
          .from('invoice_line_items')
          .select('id, invoice_id, net_amount, ryczalt_rate', count ? { count: 'exact', head } : undefined)
          .in('invoice_id', kawalek);
        if (tylkoZeStawka) q = q.not('ryczalt_rate', 'is', null);
        if (afterId !== null) q = q.gt('id', afterId);
        return q.order('id', { ascending: true }).limit(limit);
      })),
    );
  }
  return wynik;
}

/**
 * Próg najmu dla ewidencji (K4) z parametrów roku. D7: sekcja ryczałtu
 * niepotwierdzona przez księgową to brak przy wierszach najmu, bo podział na
 * stawki trafia do pliku JPK_EWP. Z-018: potwierdzoną widzi na ekranie tylko
 * pracownik biura (`jawny`: on albo plik JPK_EWP, który powstaje jak dotąd).
 * Klient, z biurem czy bez, ma po podpisie ten sam ekran co przed nim: bez
 * wierszy najmu i sum. To zasada z planu, więc o biuro tu nie pytamy; podpis
 * niczego mu nie zabiera, dochodzi tylko plik.
 */
export function progNajmuZParametrow(rok: number, jawny = false): ProgNajmu {
  const brak = brakujace(rok, ['ryczalt']).find((b) => b.powod !== 'brak_liczby');
  if (brak) return { brak: brak.komunikat };
  const l = parametryRoku(rok)?.ryczalt.liczby;
  const progGr = l?.progStawki8_5.wartosc ?? null;
  const stawkaNajmuPb = l?.stawka8_5.wartosc ?? null;
  const stawkaPonadProgPb = l?.stawkaPonadProg8_5.wartosc ?? null;
  if (progGr === null || stawkaNajmuPb === null || stawkaPonadProgPb === null) {
    return { brak: `Brak progu najmu w parametrach na ${rok} r., więc stawki nie ustalimy.` };
  }
  // Po sprawdzeniu liczb: bez nich pliku też nie będzie, więc to brak, a nie zasłonięcie.
  // Tego zdania nie czyta żadna firma: strona i telefon pomijają braki z `zasloniety` i piszą `zdanieZaslonietych`,
  // takie samo z biurem i bez biura (Z-131 go nie zmienia). Dlatego jest neutralne i nie wymaga pytania o biuro.
  if (!jawny) return { brak: brakDlaKlienta('ryczalt'), zasloniety: true };
  return { progGr, stawkaNajmuPb, stawkaPonadProgPb };
}

/**
 * Pozycje tylko dla faktur, w których choć jedna pozycja ma własną stawkę.
 * Dziś żadna ścieżka wystawiania jej nie zapisuje, więc zwykle to jedno puste
 * zapytanie na 100 faktur.
 */
async function pozycjeZeStawkami(
  client: SupabaseClient,
  ids: readonly string[],
): Promise<Map<string, NonNullable<FakturaEwidencji['pozycje']>>> {
  const zeStawka = [...new Set((await pozycje(client, ids, true)).map((p) => p.invoice_id))];
  const mapa = new Map<string, NonNullable<FakturaEwidencji['pozycje']>>();
  for (const p of await pozycje(client, zeStawka, false)) {
    const lista = mapa.get(p.invoice_id) ?? [];
    lista.push({ nettoGr: doGroszy(p.net_amount), stawkaRyczaltu: p.ryczalt_rate });
    mapa.set(p.invoice_id, lista);
  }
  return mapa;
}

export async function kursy(
  faktury: readonly FakturaEwidencji[],
  rok: number,
  kurs: NonNullable<OpcjeOdczytu['kurs']>,
): Promise<Map<string, KursPrzychodu>> {
  const potrzebne = new Map<string, { waluta: string; dzien: string }>();
  for (const f of faktury) {
    const dzien = dzienPrzychodu(f);
    if (f.waluta === 'PLN' || f.korekta?.stan === 'brak' || dzien.slice(0, 4) !== String(rok)) continue;
    potrzebne.set(kluczKursu(f.waluta, dzien), { waluta: f.waluta, dzien });
  }
  const mapa = new Map<string, KursPrzychodu>();
  for (const [klucz, { waluta, dzien }] of potrzebne) {
    try {
      const wynik = await kurs(waluta, dzien);
      mapa.set(
        klucz,
        wynik.found
          ? { znaleziony: true, mid: wynik.rate.mid, tabela: wynik.rate.tableNo, dataTabeli: wynik.rate.effectiveDate }
          : { znaleziony: false },
      );
    } catch (e) {
      console.error('[ewidencja] kurs NBP', waluta, dzien, e instanceof Error ? e.message : e);
      mapa.set(klucz, { znaleziony: false });
    }
  }
  return mapa;
}

function zWierszaFaktury(
  w: WierszFaktury,
  zaliczki: ZaliczkiOkresowe,
  zeStawkami: ReadonlyMap<string, NonNullable<FakturaEwidencji['pozycje']>>,
  pierwotne: Pierwotne,
  okres: OkresFaktury | null,
  korekta: FakturaEwidencji['korekta'] = null,
): FakturaEwidencji {
  const pierwotna = pierwotne.dni.get(w.id);
  const rozliczenie = zaliczki.rozliczenia.get(w.id);
  // Zaliczka do paragonu jest w raporcie kasy ze swojego miesiąca, więc wpisany dzień jej nie przesuwa.
  const fp = isReceiptInvoiceColumns(w.fp_paragon, w.fp);
  const niepelna = zaliczki.nieCalaCena.get(w.id);
  const wpisany = fp ? null : (zaliczki.wykonanaDnia.get(w.id) ?? niepelna ?? null);
  // Dnia przed otrzymaniem zaliczki i części ceny baza nie przyjmuje (00279). Gdyby jednak były, brak stoi w dniu wykonania, nie wcześniej
  // niż dzień samej faktury: tak trafia do roku, który tę zaliczkę czyta, i nie zostaje w zamkniętym miesiącu jej otrzymania.
  const zlyWpis = wpisany === null ? null : niepelna ? 'nie_cala_cena' : wpisany < (w.sale_date ?? w.issue_date) ? 'zly_dzien' : null;
  const zDat = kpirSaleEventDate({ saleDate: w.sale_date, issueDate: w.issue_date });
  return {
    id: w.id,
    numer: numerFaktury(w),
    dataWystawienia: w.issue_date,
    dataSprzedazy: w.sale_date,
    rodzaj: rodzajFaktury(w.invoice_kind, w.invoice_type),
    przyczynaKorekty: przyczynaKorekty(w.correction_cause),
    dzienPierwotny: przyczynaKorekty(w.correction_cause) === 'blad_rachunkowy' ? (pierwotna?.dzien ?? null) : null,
    korekta,
    nettoGr: doGroszy(w.net_total),
    waluta: walutaFaktury(w),
    numerKsef: w.ksef_number,
    fp,
    niepewnyImport: niepewnyImport(w),
    kontrahent: { ...kontrahentJpk(w.buyer_data), ...nazwaIAdres(w.buyer_data) },
    rozliczoneZaliczkiGr: rozliczenie?.wPrzychodzie.kwotaGr ?? 0,
    zaliczkiPozaPrzychodem: rozliczenie?.pozaPrzychodem ?? null,
    zaliczkaRozliczonaDnia: zaliczki.rozliczonaDnia.get(w.id) ?? null,
    zaliczkaWykonanaDnia: zlyWpis && wpisany && wpisany < zDat ? zDat : wpisany,
    korektaZaliczki: pierwotna?.zaliczka === 'wystawiona',
    bezPowiazania: zlyWpis ?? bezPowiazania(w, pierwotna, rozliczenie?.przeszkoda ?? null, zaliczki.wykonanaDnia.has(pierwotne.faktury.get(w.id)?.id ?? '')),
    pozycje: zeStawkami.get(w.id) ?? null,
    okres,
  };
}

const numerFaktury = (w: WierszFaktury) => (numerDokumentu(w) ?? w.ksef_number ?? '').replace(/\s+/g, ' ').trim() || 'faktura bez numeru';

/**
 * Faktury wystawione poza rokiem, których okres może się w nim kończyć, czyli okno
 * z `miesiaceMozliwe`: z roku poprzedniego, ze sprzedażą w tym roku i ze stycznia
 * następnego (odpowiedzi spoza okna nie ma, `pozaOknem`). Są wśród nich też ich korekty. Zostają faktury z tego środowiska KSeF i bez
 * środowiska: o tych drugich decyduje wołający.
 */
async function fakturyZBrzegowRoku(client: SupabaseClient, tenantId: string, srodowisko: KsefEnvironment, rok: number, znane: ReadonlySet<string>): Promise<WierszFaktury[]> {
  const zakres = zakresFaktur(rok);
  const wynik = new Map<string, WierszFaktury>();
  const czytaj = async (warunek: (q: ZapytanieFaktur) => ZapytanieFaktur) => {
    const wiersze = await readCompletePagesByKey<WierszFaktury>('ewidencja: faktury z brzegów roku', async ({ afterId, limit, count, head }) => {
      let q = warunek(
        przyjeteFaktury(client.from('invoices').select(KOLUMNY_FAKTURY, count ? { count: 'exact', head } : undefined), tenantId) as unknown as ZapytanieFaktur,
      );
      if (afterId !== null) q = q.gt('id', afterId);
      const w = await q.order('id', { ascending: true }).limit(limit);
      return { data: w.data as WierszFaktury[] | null, count: w.count, error: w.error };
    });
    for (const w of wiersze) if (!znane.has(w.id) && (!w.ksef_environment || w.ksef_environment === srodowisko)) wynik.set(w.id, w);
  };

  // Wystawione w roku, później ze sprzedażą z roku i późne błędy rachunkowe czyta główne zapytanie (`czytajFakturyRoku`).
  await czytaj((q) => q.lt('issue_date', zakres.sprzedazOd).or(`issue_date.gte.${zakres.wystawioneOd},sale_date.gte.${zakres.sprzedazOd}`));
  if (todayInWarsaw() > zakres.sprzedazDo) await czytaj((q) => q.gt('issue_date', zakres.sprzedazDo).or(`issue_date.lte.${zakres.wystawioneDo}`));
  // Faktura sprzed zakresu (sprzedaż po latach): razem z nią wszystko, co wystawiono po niej, bo mogą to być jej korekty (`korektaRoku`).
  const najstarsza = [...wynik.values()].reduce((min, w) => (w.issue_date < min ? w.issue_date : min), zakres.wystawioneOd);
  if (najstarsza < zakres.wystawioneOd) await czytaj((q) => q.lt('issue_date', zakres.wystawioneOd).or(`issue_date.gte.${najstarsza}`));
  return [...wynik.values()];
}

/**
 * Przyjęte korekty sprzedaży firmy z tego środowiska KSeF, ze wszystkich lat: te same, które rozpoznaje `rodzajFaktury` (`WARUNEK_KOREKTY`).
 * Import „bez rodzaju” (`importBezRodzaju`) też ma w kolumnie KOR; brakuje mu tylko rodzaju z pliku w `fa3_data`.
 */
async function czytajKorektyFirmy(client: SupabaseClient, tenantId: string, srodowisko: KsefEnvironment): Promise<WierszFaktury[]> {
  const wiersze = await readCompletePagesByKey<WierszFaktury>('ewidencja: korekty sprzedaży', async ({ afterId, limit, count, head }) => {
    let q = przyjeteFaktury(client.from('invoices').select(KOLUMNY_KOREKTY, count ? { count: 'exact', head } : undefined), tenantId)
      .or(`ksef_environment.eq.${srodowisko},ksef_environment.is.null`)
      .or(WARUNEK_KOREKTY);
    if (afterId !== null) q = q.gt('id', afterId);
    const w = await q.order('id', { ascending: true }).limit(limit);
    return { data: w.data as WierszFaktury[] | null, count: w.count, error: w.error };
  });
  // Bez środowiska: liczą się tylko jako wcześniejsze (`bezOceny`).
  return wiersze.filter(czyKorekta);
}

/** Faktury, które mogą zastępować wyzerowane z błędnym NIP: ten sam dzień sprzedaży, wystawione nie przed korektą. */
async function czytajNoweFaktury(client: SupabaseClient, tenantId: string, srodowisko: KsefEnvironment, korekty: readonly KorektaFirmy[]): Promise<NowaFaktura[]> {
  const wynik = new Map<string, NowaFaktura>();
  const [od] = korekty.map((k) => k.dataWystawienia).sort();
  if (!od) return [];
  for (const dni of paczki([...new Set(korekty.flatMap((k) => k.pierwotna?.sprzedaz ?? []))])) {
    const wiersze = await readCompletePagesByKey<WierszFaktury>('ewidencja: nowe faktury po błędnym NIP', async ({ afterId, limit, count, head }) => {
      let q = przyjeteFaktury(client.from('invoices').select(KOLUMNY_FAKTURY, count ? { count: 'exact', head } : undefined), tenantId)
        .eq('ksef_environment', srodowisko)
        .gte('issue_date', od)
        .or(dni.flatMap((d) => [`sale_date.eq.${d}`, `issue_date.eq.${d}`]).join(','));
      if (afterId !== null) q = q.gt('id', afterId);
      const w = await q.order('id', { ascending: true }).limit(limit);
      return { data: w.data as WierszFaktury[] | null, count: w.count, error: w.error };
    });
    for (const w of wiersze) {
      wynik.set(w.id, {
        id: w.id, numer: numerFaktury(w), dataWystawienia: w.issue_date, sprzedaz: w.sale_date ?? w.issue_date, kwoty: kwotyFaktury(w), waluta: walutaFaktury(w),
        nip: kontrahentJpk(w.buyer_data).identyfikator,
        stawki: '',
        zwykla: rodzajFaktury(w.invoice_kind, w.invoice_type) === 'zwykla' && zaliczkaAlboRozliczenieZImportu(w) === null && !isReceiptInvoiceColumns(w.fp_paragon, w.fp) && niepewnyImport(w) === null,
      });
    }
  }
  const stawki = await pozycjeZeStawkami(client, [...wynik.keys()]);
  return [...wynik.values()].map((n) => ({ ...n, stawki: podpisStawek(stawki.get(n.id)) }));
}

/** Własny, wąski typ zapytania: łańcuch typów supabase-js przekazywany przez funkcję przepełnia pamięć `tsc`. */
interface ZapytanieFaktur extends PromiseLike<{ data: unknown[] | null; count: number | null; error: { message: string } | null }> {
  lt(kolumna: string, wartosc: string): ZapytanieFaktur;
  gt(kolumna: string, wartosc: string): ZapytanieFaktur;
  or(warunki: string): ZapytanieFaktur;
  order(kolumna: string, opcje: { ascending: boolean }): ZapytanieFaktur;
  limit(ile: number): ZapytanieFaktur;
}

function okresZPliku(w: WierszFaktury): DokumentOkresu['okresZPliku'] {
  const o = w.import_okres as { from?: unknown; to?: unknown } | null | undefined;
  return o && typeof o === 'object' && typeof o.from === 'string' && typeof o.to === 'string' ? { od: o.from, do: o.to } : null;
}

/**
 * Czy faktura ma pozycję ze stawką najmu (do progu albo ponad nim) przy najmie włączonym w ustawieniach.
 * Liczą się ustawienia z miesiąca faktury i z sąsiednich: czynsz za styczeń z fakturą z grudnia ma pytanie także wtedy,
 * gdy najem albo pierwsze ustawienia zaczynają się 1 stycznia, a czynsz z dołu, gdy najem właśnie się skończył.
 */
function maNajem(w: WierszFaktury, wersje: readonly WersjaProfilu[], pozycje: FakturaEwidencji['pozycje'] | undefined): boolean {
  const dni = miesiaceMozliwe({ dataWystawienia: w.issue_date, dataSprzedazy: w.sale_date }, 'szablon').flatMap((m) => Object.values(monthRange(m)));
  const zNajmem = new Set(dni.map((d) => wersjaNa(wersje, d)).filter((v): v is WersjaProfilu => v?.najem === true));
  if (zNajmem.size === 0) return false;
  // Czynsz ze stycznia za grudzień: parametrów nowego roku może jeszcze nie być, więc stawki z ostatniego roku, który je ma,
  // a przy fakturze sprzed pierwszego roku modułu z tego pierwszego.
  const lata = Array.from({ length: Math.max(1, Number(w.issue_date.slice(0, 4)) - PIERWSZY_ROK + 1) }, (_, i) => PIERWSZY_ROK + i).reverse();
  const liczby = lata.map((rok) => parametryRoku(rok)?.ryczalt.liczby).find((l) => l != null && l.stawka8_5.wartosc !== null);
  const stawki = [liczby?.stawka8_5.wartosc, liczby?.stawkaPonadProg8_5.wartosc].filter((x): x is number => typeof x === 'number');
  return [...zNajmem].some((v) => (pozycje ?? [{ stawkaRyczaltu: null }]).some((p) => stawki.includes(stawkaRyczaltuPozycji(p.stawkaRyczaltu, v) ?? -1)));
}

/** Czy okres faktury z brzegu może wypaść w czytanym roku: inaczej do tego roku nie należy. */
const wRokuOkresu = (o: OkresFaktury | undefined, rok: number): boolean => !!o && (o.stan === 'dzien' ? [o.dzien] : o.miesiace).some((x) => x.startsWith(String(rok)));

/** Bez czekających zaliczek pola nie ma, więc wynik księgi jest wtedy taki jak przed Z-107. */
type ZaliczkiZPoprzednichLat = { czekajaceZPoprzednichLat?: PominietaFaktura[] };

export type FakturyRoku = { ok: true; faktury: FakturaEwidencji[]; kursy: Map<string, KursPrzychodu>; pytania: Pytanie[] } & ZaliczkiZPoprzednichLat | { ok: false; komunikat: string };

/**
 * Zaliczki przyjęte w KSeF przed początkiem roku (Z-107): z dniem wykonania w tym roku są jego przychodem, a te, które dalej
 * czekają, wymienia zdanie w „Ten miesiąc” i przy pliku JPK.
 */
async function zaliczkiSprzedRoku(client: SupabaseClient, tenantId: string, srodowisko: KsefEnvironment, od: string): Promise<WierszFaktury[]> {
  return readCompletePagesByKey<WierszFaktury>('ewidencja: zaliczki z poprzednich lat', async ({ afterId, limit, count, head }) => {
    let q = przyjeteFaktury(client.from('invoices').select(KOLUMNY_FAKTURY, count ? { count: 'exact', head } : undefined), tenantId)
      .eq('ksef_environment', srodowisko)
      .eq('invoice_kind', 'advance')
      .lt('issue_date', od);
    if (afterId !== null) q = q.gt('id', afterId);
    const w = await q.order('id', { ascending: true }).limit(limit);
    return { data: w.data as WierszFaktury[] | null, count: w.count, error: w.error };
  });
}

/**
 * Faktury sprzedaży roku z kursami NBP: wspólny odczyt ewidencji przychodów
 * (K3) i KPiR (K7), z tymi samymi filtrami i kontrolą środowiska KSeF.
 */
export async function czytajFakturyRoku(
  client: SupabaseClient,
  tenantId: string,
  rok: number,
  opcje: OpcjeOdczytu = {},
): Promise<FakturyRoku> {
  const od = `${rok}-01-01`;
  const koniecRoku = `${rok}-12-31`;
  // F11-C3: faktura za sprzedaż z roku może przyjść dowolnie później
  // (spóźniona albo na żądanie nabywcy, art. 106b ust. 3 ustawy o VAT), więc
  // kontrola środowiska obejmuje wystawione do dziś, a odczyt: wystawione
  // w roku albo później za sprzedaż z roku. Rok liczy potem dzień przychodu.
  const dzis = todayInWarsaw();
  const doWystawienia = dzis > koniecRoku ? dzis : koniecRoku;

  let srodowisko;
  try {
    srodowisko = requireConfiguredKsefEnvironment();
    await assertAcceptedInvoiceEnvironmentComplete(client, {
      tenantId,
      periodStart: od,
      periodEnd: doWystawienia,
      direction: 'outgoing',
      environment: srodowisko,
    });
  } catch (e) {
    console.error('[ewidencja] środowisko KSeF', e instanceof Error ? e.message : e);
    return { ok: false, komunikat: KOMUNIKAT_SRODOWISKO };
  }

  try {
    const wiersze = await readCompletePagesByKey<WierszFaktury>('ewidencja: faktury', async ({ afterId, limit, count, head }) => {
      let q = przyjeteFaktury(client.from('invoices').select(KOLUMNY_FAKTURY, count ? { count: 'exact', head } : undefined), tenantId)
        .eq('ksef_environment', srodowisko)
        .gte('issue_date', od)
        // D35: korekta z błędu rachunkowego wystawiona później należy do okresu pierwotnego.
        .or(`issue_date.lte.${koniecRoku},sale_date.lte.${koniecRoku},correction_cause.eq.blad_rachunkowy`);
      if (afterId !== null) q = q.gt('id', afterId);
      const wynik = await q.order('id', { ascending: true }).limit(limit);
      return { data: wynik.data as WierszFaktury[] | null, count: wynik.count, error: wynik.error };
    });
    const [{ odpowiedzi, wzory, noclegi }, wersje] = await Promise.all([
      czytajPodstawyOkresu(client, tenantId),
      opcje.wersje ?? czytajWersjeProfilu(client, tenantId),
    ]);
    // Z-076: korekty ze wszystkich lat: korekta z innego roku może należeć do tego albo być ogniwem na drodze do faktury (import zna tylko numer poprzedniej).
    const [wpisaneDni, stareZaliczki, korektyFirmy, odpowiedziKorekt] = await Promise.all([
      czytajDniWykonania(client, tenantId),
      zaliczkiSprzedRoku(client, tenantId, srodowisko, od),
      czytajKorektyFirmy(client, tenantId, srodowisko),
      czytajOdpowiedziKorekt(client, tenantId),
    ]);
    // Zaliczka i rozliczenie to nie usługa za okres, więc wśród faktur dołączonych z brzegów roku ich nie ma (`okresyFaktur`).
    const zaliczki = await zaliczkiOkresowe(client, tenantId, srodowisko, [...wiersze, ...stareZaliczki], wpisaneDni);
    const wykonaneWRoku = stareZaliczki.filter((w) => (zaliczki.wykonanaDnia.get(w.id) ?? zaliczki.nieCalaCena.get(w.id))?.startsWith(String(rok)));
    const zBrzegow = await fakturyZBrzegowRoku(client, tenantId, srodowisko, rok, new Set(wiersze.map((w) => w.id)));
    const znane = new Set([...wiersze, ...zBrzegow].map((w) => w.id));
    const inneKorekty = korektyFirmy.filter((w) => !znane.has(w.id));
    // Odpowiedź o przyczynie inna niż na korekcie: brak, dopóki VAT nie liczy według tej samej odpowiedzi (D35: jedna przyczyna dla obu podatków).
    const sporna = (w: WierszFaktury) => czyKorekta(w) && sporPrzyczyn(w.correction_cause, odpowiedziKorekt.get(w.id));
    const pierwotne = await dniPierwotne(client, tenantId, srodowisko, wiersze, [...zBrzegow, ...inneKorekty], korektyFirmy);
    const poprawiane = pierwotne.faktury;
    const uslugiZaOkres = korektyFirmy.some((w) => !poprawiane.has(w.id)) && (await firmaMaUslugiZaOkres(client, tenantId, { odpowiedzi, wzory }, wersje));
    const poId = new Map([...poprawiane.values(), ...inneKorekty, ...zBrzegow, ...wiersze].map((w) => [w.id, w]));
    const wszystkie = [...poId.values()];
    const zeStawkami = await pozycjeZeStawkami(client, [...new Set([...wszystkie, ...wykonaneWRoku].map((w) => w.id))]);
    const { okresy, pytania } = await okresyFaktur(
      tenantId,
      // Rok i jego brzegi (`fakturyZBrzegowRoku`); faktur z przyszłą datą wystawienia nie ma, więc koniec zakresu jest zawsze spełniony.
      // O okres korekty nieznanej faktury nie pytamy: ma brak (`dniNieznanejFaktury`), a rozstrzyga księgowa.
      { rok, przeczytane: zakresFaktur(rok), uslugiZaOkres: false, noclegi },
      wszystkie.map((w) => ({
        id: w.id,
        numer: numerFaktury(w),
        dataWystawienia: w.issue_date,
        dataSprzedazy: w.sale_date,
        // Import z niepewną datą albo sumą też ma pytanie: okres mówi, w którym miesiącu stoi brak z `niepewnyImport`.
        rodzaj:
          isReceiptInvoiceColumns(w.fp_paragon, w.fp) || zaliczkaAlboRozliczenieZImportu(w)
            ? null
            : rodzajFaktury(w.invoice_kind, w.invoice_type) === 'zwykla' ? 'faktura' : null,
        najem: maNajem(w, wersje, zeStawkami.get(w.id)),
        szablon: w.recurring_invoice_id ?? null,
        okresCykliczny: w.recurring_period ?? null,
        okresZPliku: okresZPliku(w),
      })),
      [...poprawiane].map(([id, pierwotna]) => {
        const k = poId.get(id) as WierszFaktury;
        return { id, dataWystawienia: k.issue_date, bladRachunkowy: przyczynaKorekty(k.correction_cause) === 'blad_rachunkowy', pierwotna: pierwotna.id };
      }),
      odpowiedzi,
      wzory,
    );
    // Z-132: rozliczenie wystawione przed wykonaniem i jego zaliczki mają brak, a nie przychód; paragon jest w raporcie kasy.
    for (const w of wszystkie) {
      if (isReceiptInvoiceColumns(w.fp_paragon, w.fp)) continue;
      const rozliczenie = rodzajFaktury(w.invoice_kind, w.invoice_type) === 'rozliczenie' || zaliczkaAlboRozliczenieZImportu(w) === 'rozliczenie';
      const okres = rozliczenie ? rozliczeniePrzedWykonaniem(numerFaktury(w), w) : zaliczkaPrzedWykonaniem(zaliczki.przedWykonaniem.get(w.id), w);
      if (okres) okresy.set(w.id, okres);
    }
    // Korekta idzie za rozliczeniem, jak za zwykłą fakturą; korekta zaliczki przychodu nie zmienia w żadnym miesiącu.
    for (const [id, pierwotna] of poprawiane) {
      const rozliczenie = okresy.get(pierwotna.id);
      const k = poId.get(id);
      if (!k || rozliczenie?.stan !== 'przed_wykonaniem' || rozliczenie.dokument !== 'rozliczenie') continue;
      const okres = okresKorekty({ dataWystawienia: k.issue_date, bladRachunkowy: przyczynaKorekty(k.correction_cause) === 'blad_rachunkowy' }, rozliczenie);
      if (okres?.stan === 'przed_wykonaniem') okresy.set(id, { ...okres, dokument: 'korekta' });
    }
    const dolaczone = zBrzegow.filter((w) => wRokuOkresu(okresy.get(w.id), rok));
    if (dolaczone.some((w) => !w.ksef_environment)) return { ok: false, komunikat: KOMUNIKAT_SRODOWISKO };

    // Według szablonu albo pliku, bez odpowiedzi „nie”: firmy z biurem program o okres nie pyta, więc wie o nim tylko stąd.
    const zaOkres = (p: WierszFaktury) =>
      (okresZPliku(p) || p.recurring_invoice_id || p.recurring_period || wzory.has(p.id)) &&
      ![kluczOdpowiedzi('faktura', p.id), kluczOdpowiedzi('szablon', p.recurring_invoice_id ?? '')].some((k) => odpowiedzi.get(k)?.okres === 'nie');
    // Główne zapytanie bierze tylko faktury z tego środowiska, więc korekta bez niego to korekta sprzed roku albo z jego brzegu.
    const zZapytania = new Set(wiersze.map((w) => w.id));
    const korektaFirmy = (w: WierszFaktury): KorektaFirmy => {
      const p = pierwotne.faktury.get(w.id) ?? null;
      const zaliczka = pierwotne.dni.get(w.id);
      const okresPierwotnej = p ? (okresy.get(p.id) ?? null) : null;
      const dane = zWierszaFaktury(w, BEZ_ZALICZEK, zeStawkami, pierwotne, okresy.get(w.id) ?? null);
      return {
        id: w.id, numer: dane.numer, dataWystawienia: w.issue_date, dataSprzedazy: w.sale_date, przyjeta: w.ksef_accepted_at ?? '', kwoty: kwotyFaktury(w), waluta: dane.waluta,
        przyczyna: przyczynaKorekty(w.correction_cause), pozycje: pozycjeKorekty(w.koperta), zPliku: poprawianeZPliku(w),
        // `bezPowiazania`: korekta, która może dotyczyć zaliczki, ma własny brak (D36).
        dniNieznanej: p || dane.bezPowiazania ? [] : dniNieznanejFaktury(w, uslugiZaOkres), dzien: dzienPrzychodu(dane),
        pierwotna: p && {
          id: p.id, numerKsef: p.ksef_number, nip: kontrahentJpk(p.buyer_data).identyfikator, numer: numerFaktury(p), dataWystawienia: p.issue_date, sprzedaz: p.sale_date ?? p.issue_date,
          dzien: dzienPrzychodu(zWierszaFaktury(p, zaliczki, zeStawkami, pierwotne, okresPierwotnej)), kwoty: kwotyFaktury(p), waluta: walutaFaktury(p), stawki: podpisStawek(zeStawkami.get(p.id)),
          zaliczkowa: rodzajFaktury(p.invoice_kind, p.invoice_type) !== 'zwykla' || zaliczkaAlboRozliczenieZImportu(p) !== null,
          paragon: isReceiptInvoiceColumns(p.fp_paragon, p.fp), niepewna: niepewnyImport(p) !== null, najem: maNajem(p, wersje, zeStawkami.get(p.id)),
          // `ksiegowa`: według odpowiedzi to nie usługa za okres, tylko faktura sprzed miesiąca sprzedaży, i to jest powód braku.
          okres:
            okresPierwotnej?.stan === 'pytanie' ? 'czeka'
            : okresPierwotnej?.stan === 'dzien' && w.issue_date <= okresPierwotnej.dzien ? 'trwa'
            : (okresPierwotnej && okresPierwotnej.stan !== 'ksiegowa') || zaOkres(p) ? 'tak' : 'nie',
        },
        bezOceny: (!w.ksef_environment && !zZapytania.has(w.id)) || zaliczka?.zaliczka === 'wystawiona' || dane.bezPowiazania === 'korekta',
        sporna: sporna(w),
        niepewna: dane.niepewnyImport != null || dane.bezPowiazania != null,
      };
    };
    const { oceny, noweBezPrzychodu } = await ocenyKorekt(
      client, tenantId, korektyFirmy.map(korektaFirmy), odpowiedziKorekt, wersje,
      (k) => czytajNoweFaktury(client, tenantId, srodowisko, k),
    );
    // Spór o przyczynę to brak w każdym miesiącu, do którego korekta może należeć, a nie kwota według samej korekty.
    const zOkresu = (o: OkresFaktury | undefined) => (!o ? [] : o.stan === 'dzien' ? [o.dzien.slice(0, 7)] : o.miesiace);
    const spor = (w: WierszFaktury): FakturaEwidencji['korekta'] => {
      const p = poprawiane.get(w.id);
      const miesiace = miesiaceSporu({ dataWystawienia: w.issue_date, sprzedaz: p ? dzienFaktury(p) : null }, odpowiedziKorekt.get(w.id)!, `${PIERWSZY_ROK}-01`);
      // Przychód z poprawianej faktury może powstać innego dnia niż sprzedaż z jej dat, np. przy zaliczce w dniu wykonania zamówienia.
      const dniPrzychodu = p ? [dzienPrzychodu(zWierszaFaktury(p, zaliczki, zeStawkami, pierwotne, okresy.get(p.id) ?? null)), zaliczki.rozliczonaDnia.get(p.id)] : [];
      return brakPrzySporze({ numer: numerFaktury(w), dataWystawienia: w.issue_date }, [...miesiace, ...dniPrzychodu.flatMap((d) => (d ? [d.slice(0, 7)] : [])), ...zOkresu(okresy.get(w.id)), ...(p ? zOkresu(okresy.get(p.id)) : [])]);
    };
    const korekta = (w: WierszFaktury): FakturaEwidencji['korekta'] =>
      sporna(w) ? spor(w) : noweBezPrzychodu.has(w.id) ? { stan: 'poza', powod: noweBezPrzychodu.get(w.id)! } : (oceny.get(w.id)?.wynik ?? null);
    const oKorekty = [...oceny.values()].flatMap(({ pytanie: p }) => (p && p.miesiace.some((x) => x.startsWith(String(rok))) ? [p] : []));

    // Korekty z każdego roku: rok wybiera silnik po dniu przychodu i dniach braków.
    const wKsiedze = new Set([...wiersze, ...dolaczone].map((w) => w.id));
    const doKsiegi = [...wiersze, ...dolaczone, ...wykonaneWRoku, ...korektyFirmy.filter((w) => !wKsiedze.has(w.id) && w.ksef_environment === srodowisko)];
    // O okres nowej faktury po błędnym NIP pytamy tylko, gdy czeka na niego jej własna korekta.
    const zKorekta = new Set([...poprawiane.values()].map((f) => f.id));
    const pytaniaRoku = [...pytania.filter((p) => (!noweBezPrzychodu.has(p.dotyczyId) || zKorekta.has(p.dotyczyId)) && p.miesiace.some((x) => x.startsWith(String(rok)))), ...oKorekty];
    const doFaktury = (w: WierszFaktury) => zWierszaFaktury(w, zaliczki, zeStawkami, pierwotne, okresy.get(w.id) ?? null, korekta(w));
    // Zbiory się nie nakładają (wystawione od początku roku albo przed nim), a klucz po `id` pilnuje, żeby tak zostało.
    const bezPowtorzen = (lista: WierszFaktury[]) => [...new Map(lista.map((w) => [w.id, w])).values()];
    const faktury = bezPowtorzen(doKsiegi).map(doFaktury);
    // Zaliczka z grudnia z fakturą ze stycznia (art. 106i ust. 2 ustawy o VAT) jest w `wiersze`, ale jej dzień należy do poprzedniego roku.
    const czekajaceZPoprzednichLat = bezPowtorzen([...stareZaliczki, ...wiersze])
      .map(doFaktury)
      .filter((f) => zaliczkaCzeka(f) && dzienPrzychodu(f) < od)
      .map((f) => ({ numer: f.numer, dzien: dzienPrzychodu(f), powod: POWOD_ZALICZKA_CZEKA }))
      .sort((a, b) => a.dzien.localeCompare(b.dzien) || a.numer.localeCompare(b.numer, 'pl'));
    return { ok: true, faktury, kursy: await kursy(faktury, rok, opcje.kurs ?? nbpRateForCost), pytania: pytaniaRoku, ...(czekajaceZPoprzednichLat.length > 0 ? { czekajaceZPoprzednichLat } : {}) };
  } catch (e) {
    console.error('[ewidencja] odczyt', e instanceof Error ? e.message : e);
    if (e instanceof BrakFakturyPierwotnej) return { ok: false, komunikat: komunikatBrakuPierwotnej(e.numerKorekty) };
    return { ok: false, komunikat: KOMUNIKAT_ODCZYT };
  }
}

export async function czytajEwidencje(
  client: SupabaseClient,
  tenantId: string,
  rok: number,
  opcje: OpcjeOdczytu = {},
): Promise<WynikEwidencji> {
  const faktury = await czytajFakturyRoku(client, tenantId, rok, opcje);
  if (!faktury.ok) return faktury;
  try {
    const [wersje, wpisy] = await Promise.all([
      opcje.wersje ? [...opcje.wersje] : czytajWersjeProfilu(client, tenantId),
      czytajWpisyReczne(client, tenantId, `${rok}-01-01`, `${rok}-12-31`),
    ]);
    return {
      ok: true,
      ewidencja: {
        ...zbudujEwidencje({ rok, faktury: faktury.faktury, wpisy, wersje, kursy: faktury.kursy, najem: progNajmuZParametrow(rok, opcje.kwotyDlaBiura === true || opcje.doPliku === true) }),
        ...(faktury.czekajaceZPoprzednichLat ? { czekajaceZPoprzednichLat: faktury.czekajaceZPoprzednichLat } : {}),
      },
      wpisy,
      wersje,
      pytania: faktury.pytania,
    };
  } catch (e) {
    console.error('[ewidencja] odczyt', e instanceof Error ? e.message : e);
    return { ok: false, komunikat: KOMUNIKAT_ODCZYT };
  }
}
