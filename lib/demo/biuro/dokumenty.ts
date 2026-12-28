/**
 * Dokumenty biura demo (Z-026): faktury, koszty i stany miesiąca 60 firm, a przy
 * jednej działalności także wpłaty z wyciągu (Z-038). Pytania: `pytania.ts`.
 *
 * Treść to czysta funkcja firmy i miesiąca (`dokumentyFirmy`): kwoty, liczby
 * i dni losuje stałe ziarno z numeru firmy, a miesiąc tylko przesuwa daty.
 * Zapis (`zapiszDokumenty`) odtwarza cały zestaw od zera, więc ponowne
 * uruchomienie daje te same dokumenty, także po przerwanym.
 *
 * Wszystko jest zmyślone. Firmy demo nie mają danych logowania do KSeF, a ich
 * sprzedaż ma pochodzenie `ksef_import`, więc zadania KSeF ich nie biorą.
 */

import { createHash } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import { miesiaceDemo } from '@/lib/biuro/dane-demo';
import type { RodzajKwoty } from '@/lib/biuro/kwoty-zapis';
import { domyslnyMiesiacBiura, type StanKlienta } from '@/lib/biuro/stan-miesiaca';
import { shiftMonth } from '@/lib/expenses/month';
import { addDaysToIsoDate, todayInWarsaw, warsawMidnightIso } from '@/lib/format/warsaw-date';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { brakujace } from '@/lib/ksiegowosc/parametry';
import { NIE_O_TYTULACH_W_BAZIE } from '@/lib/ksiegowosc/skladki-pytania';
import type { InvoiceAnnotations } from '@/types/invoice';
import type { KsefEnvironment } from '@/types/ksef';

import { BIURO_ID, FIRMY_DEMO, KLIENT_ID, KONTO_ID, NR_KLIENTA, NR_SPOLKI_JPK, PROFIL_OD, pulaNip } from './dane';
import { PYTANIA_FIRM, zadajPytania, type PytanieDemo } from './pytania';

/** Tyle miesięcy przed miesiącem demo ma mniejszą historię. */
const HISTORIA = 3;
const PIERWSZY_MIESIAC = shiftMonth(PROFIL_OD.slice(0, 7), HISTORIA);
/** Starsze niż 2 godziny, bo przez tyle po weryfikacji firma „pobiera historię” (`lib/demo/tryb-danych.ts`). */
const KSEF_OD = '2026-01-02T08:00:00Z';

export function sprawdz(krok: string, error: { message: string } | null): void {
  if (error) throw new Error(`${krok}: ${error.message}`);
}

// ─── Miesiąc ────────────────────────────────────────────────────

/**
 * Miesiąc demo z `--miesiac`: zakończony, a razem z historią nie wcześniejszy niż profil podatkowy.
 * Bez opcji ten, na którym otwiera się panel, najpóźniej ostatni ze składkami (Z-172).
 */
export function miesiacDemo(raw: string | undefined, teraz: Date = new Date()): string {
  const miesiac = raw ?? miesiaceDemo(teraz)[0] ?? '';
  const ostatni = domyslnyMiesiacBiura(teraz);
  if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(miesiac) || miesiac < PIERWSZY_MIESIAC || miesiac > ostatni) {
    throw new Error(`--miesiac przyjmuje zakończony miesiąc w postaci RRRR-MM, od ${PIERWSZY_MIESIAC} do ${ostatni}.`);
  }
  return miesiac;
}

/** Początek roku, w którym zaczyna się historia: miesiąc demo jest wtedy najwyżej piętnastym z 24. */
export function poczatekPreferencyjnych(miesiac: string): string {
  return `${shiftMonth(miesiac, -HISTORIA).slice(0, 4)}-01-01`;
}

/** Środowisko, w którym firmy demo są „połączone z KSeF”: to samo, którego używa aplikacja. */
export function srodowiskoDemo(): KsefEnvironment {
  let srodowisko: KsefEnvironment;
  try {
    srodowisko = requireConfiguredKsefEnvironment();
  } catch {
    throw new Error('Ustaw KSEF_ENV na test albo demo, tak jak ma aplikacja na tej bazie (docs/runbooks/biuro-demo.md).');
  }
  if (srodowisko === 'production') throw new Error('KSEF_ENV mówi, że to produkcja. Skrypt danych demo działa tylko na bazie testowej.');
  return srodowisko;
}

// ─── Treść ──────────────────────────────────────────────────────

const PIERWSZA_SPOLKA = FIRMY_DEMO.findIndex((f) => f.rodzaj === 'spolka');
const DO_DECYZJI = [3, 12, 20, 29, 38];

/** Gotowa działalność na skali z opisu pokazu: biuro wpisało jej zdrowotną ze swojego programu (Z-103). */
export const NR_Z_KWOTA_BIURA = FIRMY_DEMO.findIndex((f, nr) => f.forma === 'skala' && stanDocelowy(nr) === 'gotowy');
if (NR_Z_KWOTA_BIURA < 0) throw new Error('Zestaw demo nie ma gotowej działalności na skali, której biuro wpisuje kwotę.');
export const KWOTA_BIURA_GR = 85_894;

/**
 * Składki, których program nie policzy „gotowej” działalności (Z-117), więc bez wpisu biura nie dałoby się jej zatwierdzić:
 * zdrowotna przy skali i podatku liniowym, a społeczne tylko, dopóki stawki roku nie mają podpisu księgowej.
 * Zdrowotna przy ryczałcie dochodzi tylko w roku, w którym program jej nie poda: nie ma stawek (styczeń 2027 r. przed ogłoszeniem GUS)
 * albo podpisu pod nimi. Na 2026 r. stawki zdrowotnej są i mają podpis, więc liczy ją program.
 * Obie udają kwoty przepisane z programu biura, więc stoją tu wprost, a nie z silnika FaktWay.
 */
export function kwotyBiuraDemo(nr: number, miesiac: string): { rodzaj: RodzajKwoty; kwota_gr: number }[] {
  const { rodzaj, forma } = FIRMY_DEMO[nr]!;
  if (rodzaj !== 'dzialalnosc' || stanDocelowy(nr) !== 'gotowy') return [];
  // Sama liczba bez wartości to nie brak podpisu: program podaje wtedy swoją kwotę albo swój powód.
  const bezPodpisu = brakujace(Number(miesiac.slice(0, 4)), ['zus']).some((b) => b.powod !== 'brak_liczby');
  const programPodaje = forma === 'ryczalt' && brakujace(Number(miesiac.slice(0, 4)), ['zdrowotna']).length === 0;
  return [
    ...(bezPodpisu ? [{ rodzaj: 'zus_spoleczne' as const, kwota_gr: spoleczneDemoGr(miesiac) }] : []),
    ...(programPodaje ? [] : [{ rodzaj: 'zdrowotna' as const, kwota_gr: nr === NR_Z_KWOTA_BIURA ? KWOTA_BIURA_GR : losowanie(nr)(50_000, 120_000) }]),
  ];
}

/** Etap i odpowiedzi o składkach każdej działalności demo: z nich wynika kwota niżej. */
export const profilZus = (miesiac: string) => ({
  zus_etap: 'preferencyjny' as const, zus_od: poczatekPreferencyjnych(miesiac),
  zus_inne_osoby: 'nie' as const, zus_wylaczenie_ulg: 'nie' as const, zus_wyzsza_podstawa: 'nie' as const, zus_inne_tytuly: NIE_O_TYTULACH_W_BAZIE,
});

/**
 * Społeczne z programu biura, od miesiąca do miesiąca: te same kwoty, które po podpisie stawek poda FaktWay (test liczy
 * je silnikiem). Wcześniejszych miesięcy `miesiacDemo` nie przyjmuje.
 * Miesiąc bez kwoty zatrzymuje skrypt i reset przed usuwaniem. Od kwietnia 2027 r. brakuje stawki wypadkowej.
 */
export const SPOLECZNE_DEMO: ReadonlyArray<{ od: string; do: string; kwotaGr: number }> = [
  { od: PIERWSZY_MIESIAC, do: '2026-12', kwotaGr: 42_086 },
  { od: '2027-01', do: '2027-03', kwotaGr: 43_347 },
];

function spoleczneDemoGr(miesiac: string): number {
  const kwota = SPOLECZNE_DEMO.find((k) => k.od <= miesiac && miesiac <= k.do)?.kwotaGr;
  if (kwota === undefined) throw new Error(`Składek społecznych firm demo za ${miesiac} nie da się policzyć, więc żadna działalność nie byłaby gotowa. Dokumentów nie zmieniam. Podaj wcześniejszy --miesiac.`);
  return kwota;
}

/** Stan, który firma ma mieć w miesiącu demo na „Dziś” i na tablicy (`stanFirmy`). */
export function stanDocelowy(nr: number): StanKlienta {
  if (nr >= PIERWSZA_SPOLKA) return (nr - PIERWSZA_SPOLKA) % 5 === 2 ? 'brak_dokumentow' : 'gotowy';
  if (nr in PYTANIA_FIRM) return 'czeka';
  return DO_DECYZJI.includes(nr) ? 'do_decyzji' : 'gotowy';
}

type Kontrahent = { nazwa: string; nip: string };
type Dostawca = Kontrahent & { kategoria: string; kolumna: 'col_10' | 'col_13'; nettoGr: number };
type ZrodloKosztu = Pick<Dostawca, 'nazwa' | 'nip' | 'kategoria' | 'kolumna' | 'nettoGr'>;

const DOSTAWCY_OPIS: ReadonlyArray<readonly [nazwa: string, kategoria: string, kolumna: 'col_10' | 'col_13', nettoGr: number]> = [
  ['Telefonia Słuchaweczka', 'Telekomunikacja', 'col_13', 8_900],
  ['Prądownia Iskrzyczka', 'Media', 'col_13', 34_000],
  ['Hurtownia Skrzyneczkowo', 'Towary i materiały', 'col_10', 62_000],
  ['Papiernia Spinaczyk', 'Materiały biurowe', 'col_13', 12_500],
  ['Programy Kursorek', 'Oprogramowanie', 'col_13', 14_900],
  ['Reklama Banerkowo', 'Marketing', 'col_13', 41_000],
  ['Kurier Paczuszkowiec', 'Usługi obce', 'col_13', 18_700],
  ['Lokale Kluczykowo', 'Usługi obce', 'col_13', 68_000],
];
const NOWI_OPIS = ['Szkolenia Tabliczka', 'Serwis Drukarek Tonerek', 'Mebelki Biurkowo'];
const PALIWO_OPIS = ['Stacja Paliw Kanisterek'];
const PARAGONY_OPIS = ['Elektromarket Wtyczkowo', 'Sklep Wielobranżowy Drobiażdżek'];
const KLIENCI_OPIS = [
  'Pracownia Wzorek', 'Zajazd Pod Dzwoneczkiem', 'Studio Kreseczka', 'Przychodnia Plasterkowo', 'Delikatesy Koszyczek',
  'Fundacja Latawczyk', 'Osiedle Parasolkowo', 'Klub Skakanka', 'Magazyn Półeczka', 'Wydawnictwo Zakładka',
];

const NIPY = pulaNip(DOSTAWCY_OPIS.length + NOWI_OPIS.length + PARAGONY_OPIS.length + KLIENCI_OPIS.length + PALIWO_OPIS.length, 5001);
const zNip = (nazwy: readonly string[], od: number): Kontrahent[] => nazwy.map((nazwa, i) => ({ nazwa, nip: NIPY[od + i]! }));
const DOSTAWCY: Dostawca[] = DOSTAWCY_OPIS.map(([nazwa, kategoria, kolumna, nettoGr], i) => ({ nazwa, nip: NIPY[i]!, kategoria, kolumna, nettoGr }));
const NOWI = zNip(NOWI_OPIS, DOSTAWCY.length);
const PARAGONY = zNip(PARAGONY_OPIS, DOSTAWCY.length + NOWI.length);
const KLIENCI = zNip(KLIENCI_OPIS, DOSTAWCY.length + NOWI.length + PARAGONY.length);
const PALIWO = { ...zNip(PALIWO_OPIS, DOSTAWCY.length + NOWI.length + PARAGONY.length + KLIENCI.length)[0]!, kategoria: 'Paliwo', kolumna: 'col_13' as const };
/** Koszt, o który pytamy klienta: 231,38 zł netto i 53,22 zł VAT, razem 284,60 zł. */
const PALIWO_KLIENTA_NETTO_GR = 23_138;
/**
 * Dostawcy spółki z plikiem JPK: same zwykłe zakupy. Telefon, prąd, najem i abonament mają własną regułę
 * miesiąca (art. 19a ust. 3 i 5 ustawy o VAT), więc przy nich potwierdzenie z `ocena-jpk.ts` byłoby nieprawdą.
 */
const DOSTAWCY_SPOLKI_JPK = DOSTAWCY.filter((d) => ['Towary i materiały', 'Materiały biurowe', 'Marketing'].includes(d.kategoria));
/** Miesiąc tej spółki: 75 faktur sprzedaży i 12 zakupu, każda z numerem KSeF. */
const FAKTURY_SPOLKI_JPK = { sprzedaz: 75, zakup: 12 };
/** Rachunek firmy demo: numer rozliczeniowy 99999999 nie należy do żadnego banku. */
const RACHUNEK_KLIENTA = 'PL40999999990000000000003801';

/** Tylu stałych dostawców ma firma; każdy jest w historii, więc w miesiącu demo żaden nie jest nowy. */
const STALI = 6;

/** Kolejne liczby całkowite z [od, do] ze stałego ziarna (mulberry32). */
function losowanie(ziarno: number): (od: number, doWlacznie: number) => number {
  let a = Math.imul(ziarno + 1, 0x9e3779b1) >>> 0;
  return (od, doWlacznie) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return od + (((t ^ (t >>> 14)) >>> 0) % (doWlacznie - od + 1));
  };
}

/** Suma kontrolna numeru KSeF: CRC-8 (wielomian 0x07, start 0) z pierwszych 32 znaków. */
function crc8(tekst: string): string {
  let c = 0;
  for (const bajt of Buffer.from(tekst, 'ascii')) {
    c ^= bajt;
    for (let i = 0; i < 8; i += 1) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  }
  return c.toString(16).toUpperCase().padStart(2, '0');
}

export function numerKsef(nipSprzedawcy: string, dzien: string, czesc: string): string {
  const poczatek = `${nipSprzedawcy}-${dzien.replaceAll('-', '')}-${czesc}`;
  return `${poczatek}-${crc8(poczatek)}`;
}

/** Odczytane z pliku i puste: bez tego obiektu ewidencja uznaje import za niepełny. */
const ADNOTACJE: InvoiceAnnotations = { cashMethod: 2, selfInvoicing: 2, reverseCharge: 2, splitPayment: 2, simplifiedProcedure: 2 };

const zl = (gr: number) => gr / 100;
const vat23 = (nettoGr: number) => Math.round((nettoGr * 23) / 100);
/** Rozkłada `ile` dokumentów po dniach 1-28, żeby mieściły się w każdym miesiącu. */
const dzienSlotu = (miesiac: string, i: number, ile: number) => `${miesiac}-${String(1 + Math.floor((i * 27) / ile)).padStart(2, '0')}`;
const strona = (k: Kontrahent) => ({
  nip: k.nip, name: k.nazwa, address: { countryCode: 'PL', addressLine1: 'ul. Zmyślona 1', addressLine2: '00-000 Demowo' },
});

/** `fa3_data.parsed` z importu pliku FA(3): tyle, ile czyta kontrola JPK (`lib/biuro/kontrola-jpk-dane.ts`). */
const trescPliku = (nazwa: string, nettoGr: number) => ({
  invoiceTypeCode: 'VAT',
  lines: [{ position: 1, name: nazwa, unit: 'szt.', quantity: 1, unitPriceNet: zl(nettoGr), vatRate: '23', netAmount: zl(nettoGr) }],
});

/** Kolumny wierszy, które skrypt wypełnia; reszta zostaje przy wartościach domyślnych bazy. */
interface WierszFaktury {
  id: string; tenant_id: string; direction: 'outgoing' | 'incoming'; origin: 'ksef_import' | 'ksef_inbox';
  internal_number: string; invoice_kind: 'regular'; invoice_type: 'VAT';
  ksef_status: 'accepted'; ksef_environment: KsefEnvironment; ksef_number: string; ksef_accepted_at: string;
  issue_date: string; sale_date: string; payment_due_date: string;
  seller_nip: string; buyer_nip: string; seller_data: object; buyer_data: { name: string };
  currency: 'PLN'; net_total: number; vat_total: number; gross_total: number; paid_amount: number; paid_at: string | null;
  fa3_data: { import: object; annotations: object; parsed: ReturnType<typeof trescPliku> }; xml_storage_path: string | null;
}
interface WierszPozycji {
  id: string; invoice_id: string; ordinal: number; name: string; unit: string; quantity: number; vat_rate: '23';
  unit_price_net: number; net_amount: number; vat_amount: number; gross_amount: number;
}
interface WierszKosztu {
  id: string; tenant_id: string; source: 'ksef_inbox' | 'ocr_photo'; ksef_invoice_id: string | null;
  seller_name: string; seller_nip: string; document_number: string; document_type: 'invoice'; issue_date: string;
  net_amount: number; vat_amount: number; gross_amount: number; vat_rate: '23'; vat_deductible_amount: number;
  kpir_column: 'col_10' | 'col_13'; category_label: string; categorization_method: 'manual' | 'ml_heuristic';
  is_reviewed: boolean; is_deductible: true;
}
interface WierszWplaty {
  id: string; tenant_id: string; invoice_id: string; amount: number; payment_date: string; payment_method: 'bank_transfer';
  bank_import_id: string; is_confirmed: true; is_auto_matched: false; match_method: 'bank_import'; match_confidence: number; created_by: string;
}
/** Wpływ z wyciągu, który klient potwierdził jako zapłatę faktury, tak jak zapisuje go `confirm_bank_operation` (00180). */
interface WierszOperacji {
  id: string; tenant_id: string; provider: 'bank_file'; file_format: 'mt940'; import_batch_id: string; imported_by: string;
  account_iban: string; transaction_id: string; transaction_date: string; booking_date: string; amount: number; currency: 'PLN';
  counterparty_name: string; title: string; is_matched: true; matched_payment_id: string; decided_at: string; decided_by: string;
}
export interface DokumentyFirmy {
  faktury: WierszFaktury[];
  pozycje: WierszPozycji[];
  koszty: WierszKosztu[];
  pytania: PytanieDemo[];
  wplaty: WierszWplaty[];
  operacje: WierszOperacji[];
}

/** Pusty zestaw jednej firmy i funkcje, które dopisują do niego faktury i koszty. Numery wierszy zaczynają się za `od`. */
function arkusz(nr: number, miesiac: string, srodowisko: KsefEnvironment, od = 0) {
  const faktury: WierszFaktury[] = [];
  const pozycje: WierszPozycji[] = [];
  const koszty: WierszKosztu[] = [];
  const firma = FIRMY_DEMO[nr]!;
  /** Stały identyfikator: rodzaj wiersza, numer firmy i kolejny numer w firmie. */
  const id = (rodzaj: 'a' | 'b' | 'c' | 'd' | 'e' | 'f', kolejny: number) =>
    `0de0000${rodzaj}-0000-4000-8000-${String(nr + 1).padStart(4, '0')}${String(kolejny).padStart(8, '0')}`;

  const faktura = (kierunek: 'outgoing' | 'incoming', dzien: string, numer: string, obcy: Kontrahent, nettoGr: number, nazwaPozycji: string): WierszFaktury => {
    const kolejny = od + faktury.length + 1;
    const wlasna = { nazwa: firma.nazwa, nip: firma.nip };
    const [sprzedawca, nabywca] = kierunek === 'outgoing' ? [wlasna, obcy] : [obcy, wlasna];
    const vatGr = vat23(nettoGr);
    const ksef = numerKsef(sprzedawca.nip, dzien, `DE${String(nr + 1).padStart(4, '0')}${String(kolejny).padStart(6, '0')}`);
    // Sprzedaż z pierwszej połowy miesiąca i cała historia są zapłacone w dniu wystawienia, reszta czeka na wpłatę.
    const zaplacona = kierunek === 'outgoing' && (!dzien.startsWith(miesiac) || Number(dzien.slice(8)) <= 15);
    const wiersz: WierszFaktury = {
      id: id('a', kolejny),
      tenant_id: firma.id,
      direction: kierunek,
      origin: kierunek === 'outgoing' ? 'ksef_import' : 'ksef_inbox',
      internal_number: numer,
      invoice_kind: 'regular',
      invoice_type: 'VAT',
      ksef_status: 'accepted',
      ksef_environment: srodowisko,
      ksef_number: ksef,
      ksef_accepted_at: `${dzien}T10:00:00Z`,
      issue_date: dzien,
      sale_date: dzien,
      payment_due_date: `${shiftMonth(dzien.slice(0, 7), 1)}-${dzien.slice(8)}`,
      seller_nip: sprzedawca.nip,
      buyer_nip: nabywca.nip,
      seller_data: strona(sprzedawca),
      buyer_data: strona(nabywca),
      currency: 'PLN',
      net_total: zl(nettoGr),
      vat_total: zl(vatGr),
      gross_total: zl(nettoGr + vatGr),
      paid_amount: zaplacona ? zl(nettoGr + vatGr) : 0,
      paid_at: zaplacona ? `${dzien}T12:00:00Z` : null,
      fa3_data: { import: { source: 'biuro-demo' }, parsed: trescPliku(nazwaPozycji, nettoGr), annotations: ADNOTACJE },
      // Pliku pod tą ścieżką nie ma; bez niej przyjęta sprzedaż to naruszenie I3 (00221).
      xml_storage_path: kierunek === 'outgoing' ? `${firma.id}/demo/${ksef}.xml` : null,
    };
    faktury.push(wiersz);
    pozycje.push({
      id: id('b', kolejny), invoice_id: wiersz.id, ordinal: 1, name: nazwaPozycji, unit: 'szt.', quantity: 1, vat_rate: '23',
      unit_price_net: wiersz.net_total, net_amount: wiersz.net_total, vat_amount: wiersz.vat_total, gross_amount: wiersz.gross_total,
    });
    return wiersz;
  };

  const koszt = (dzien: string, zrodlo: ZrodloKosztu, zKsef: boolean, opisany: boolean): WierszKosztu => {
    const kolejny = od + koszty.length + 1;
    const numer = `${dzien.slice(0, 4)}/${dzien.slice(5, 7)}/${String(nr + 1).padStart(2, '0')}${String(kolejny).padStart(3, '0')}`;
    const vatGr = vat23(zrodlo.nettoGr);
    const wiersz: WierszKosztu = {
      id: id('c', kolejny),
      tenant_id: firma.id,
      source: zKsef ? 'ksef_inbox' : 'ocr_photo',
      ksef_invoice_id: zKsef ? faktura('incoming', dzien, numer, zrodlo, zrodlo.nettoGr, zrodlo.kategoria).id : null,
      seller_name: zrodlo.nazwa,
      seller_nip: zrodlo.nip,
      document_number: numer,
      document_type: 'invoice',
      issue_date: dzien,
      net_amount: zl(zrodlo.nettoGr),
      vat_amount: zl(vatGr),
      gross_amount: zl(zrodlo.nettoGr + vatGr),
      vat_rate: '23',
      vat_deductible_amount: zl(vatGr),
      kpir_column: zrodlo.kolumna,
      category_label: zrodlo.kategoria,
      categorization_method: opisany ? 'manual' : 'ml_heuristic',
      is_reviewed: opisany,
      is_deductible: true,
    };
    koszty.push(wiersz);
    return wiersz;
  };

  return { firma, faktury, pozycje, koszty, id, faktura, koszt };
}

/** Stały dostawca firmy, od 0 do `STALI` - 1. */
const stalyDostawca = (nr: number, k: number): Dostawca =>
  nr === NR_SPOLKI_JPK ? DOSTAWCY_SPOLKI_JPK[k % DOSTAWCY_SPOLKI_JPK.length]! : DOSTAWCY[(nr + (k % STALI)) % DOSTAWCY.length]!;

export function dokumentyFirmy(nr: number, miesiac: string, srodowisko: KsefEnvironment): DokumentyFirmy {
  const { firma, faktury, pozycje, koszty, id, faktura, koszt } = arkusz(nr, miesiac, srodowisko);
  const pytania: PytanieDemo[] = [];
  const losuj = losowanie(nr);
  const stan = stanDocelowy(nr);
  const staly = (k: number) => stalyDostawca(nr, k);
  /** Obie firmy z plikiem JPK mają w miesiącu demo same koszty z KSeF: koszt bez numeru byłby w pliku wierszem do sprawdzenia. */
  const wszystkieZKsef = nr === NR_SPOLKI_JPK || nr === NR_KLIENTA;
  /** Kwota zwykłego kosztu waha się o 15 %, więc żaden nie wygląda na nietypowy. */
  const zwykly = (dzien: string, k: number, zKsef = k % 3 !== 2) => {
    const d = staly(k);
    koszt(dzien, { ...d, nettoGr: Math.round((d.nettoGr * losuj(85, 115)) / 100) }, zKsef, true);
  };
  /** Suma sprzedaży wynika z kosztów miesiąca, więc żaden miesiąc nie kończy się stratą. */
  const sprzedaz = (m: string, ile: number) => {
    const kosztyGr = koszty.filter((k) => k.issue_date.startsWith(m)).reduce((s, k) => s + Math.round(k.net_amount * 100), 0);
    const cel = Math.max(Math.round(kosztyGr * 1.5) + 400_000, ile * 90_000);
    for (let i = 0; i < ile; i += 1) {
      const nettoGr = Math.ceil(((cel / ile) * losuj(100, 140)) / 100 / 1000) * 1000;
      const numer = `FV/${i + 1}/${m.slice(5)}/${m.slice(0, 4)}`;
      faktura('outgoing', dzienSlotu(m, i, ile), numer, KLIENCI[losuj(0, KLIENCI.length - 1)]!, nettoGr, 'Usługa według zamówienia');
    }
  };

  const wzory = PYTANIA_FIRM[nr] ?? [];
  const tankuje = wzory.some((p) => p.rodzaj === 'expense.vehicle');

  for (let h = HISTORIA; h >= 1; h -= 1) {
    const m = shiftMonth(miesiac, -h);
    // Dzięki temu w miesiącu demo stacja paliw nie jest nowym dostawcą.
    // To myjnia, nie paliwo: o paliwo z niezatwierdzonych miesięcy poranny przebieg dołożyłby pytania (Z-137).
    if (tankuje) koszt(`${m}-12`, { ...PALIWO, kategoria: 'Pozostałe wydatki', nettoGr: losuj(180, 320) * 100 }, true, true);
    // Po trzy koszty: w trzech miesiącach pojawia się każdy z sześciu stałych dostawców.
    for (let i = 0; i < 3; i += 1) zwykly(dzienSlotu(m, i, 3), (HISTORIA - h) * 2 + i);
    sprzedaz(m, firma.rodzaj === 'spolka' ? 4 : 2);
  }

  const ileKosztow = nr === NR_SPOLKI_JPK ? FAKTURY_SPOLKI_JPK.zakup : firma.rodzaj === 'spolka' ? losuj(4, 12) : losuj(5, 13);
  for (let i = 0; i < ileKosztow; i += 1) zwykly(dzienSlotu(miesiac, i, ileKosztow), i, wszystkieZKsef || undefined);
  if (stan === 'do_decyzji') {
    const n = DO_DECYZJI.indexOf(nr);
    const { kategoria, kolumna } = DOSTAWCY[3]!;
    if (n % 3 !== 1) koszt(`${miesiac}-17`, { ...NOWI[n % NOWI.length]!, kategoria, kolumna, nettoGr: losuj(300, 700) * 100 }, true, false);
    if (n % 3 !== 2) koszt(`${miesiac}-21`, { ...staly(0), nettoGr: losuj(4200, 5800) * 100 }, true, false);
  }
  if (nr === NR_KLIENTA) {
    // Dwa opisane koszty do obejrzenia: po jednym na każdy powód wyjątku z `lib/biuro/wyjatki.ts`.
    const material = DOSTAWCY[2]!;
    koszt(`${miesiac}-17`, { ...NOWI[1]!, kategoria: material.kategoria, kolumna: material.kolumna, nettoGr: losuj(300, 700) * 100 }, true, true);
    koszt(`${miesiac}-21`, { ...material, nettoGr: losuj(4200, 5800) * 100 }, true, true);
  }
  let doOpisania = 0;
  wzory.forEach((wzor, i) => {
    if (wzor.rodzaj === 'expense.review') {
      const { kategoria, kolumna } = DOSTAWCY[3]!;
      const paragon = PARAGONY[(nr + doOpisania) % PARAGONY.length]!;
      const k = koszt(`${miesiac}-${19 + doOpisania * 4}`, { ...paragon, kategoria, kolumna, nettoGr: losuj(450, 780) * 100 }, false, false);
      pytania.push({ rodzaj: wzor.rodzaj, kosztId: k.id, pewnosc: wzor.pewnosc });
      doOpisania += 1;
    } else if (wzor.rodzaj === 'expense.vehicle') {
      const nettoGr = nr === NR_KLIENTA ? PALIWO_KLIENTA_NETTO_GR : losuj(180, 320) * 100;
      const k = koszt(`${miesiac}-12`, { ...PALIWO, nettoGr }, true, true);
      pytania.push({ rodzaj: wzor.rodzaj, kosztId: k.id, pojazdy: wzor.pojazdy });
    } else if (wzor.rodzaj === 'expense.rule') {
      pytania.push({ rodzaj: wzor.rodzaj, dostawcaNip: staly(0).nip });
    } else {
      pytania.push({ rodzaj: wzor.rodzaj, operacjaId: id('f', i + 1), kwotaGr: wzor.kwotaGr, odbiorca: wzor.odbiorca, data: `${miesiac}-14` });
    }
  });
  sprzedaz(miesiac, nr === NR_SPOLKI_JPK ? FAKTURY_SPOLKI_JPK.sprzedaz : firma.rodzaj === 'spolka' ? losuj(10, 18) : losuj(3, 8));

  const wplaty: WierszWplaty[] = [];
  const operacje: WierszOperacji[] = [];
  // Tylko sprzedaż: zapłata za zakup byłaby wypływem. `paid_amount` faktury po wpłacie liczy baza jako sumę wpłat (00176), więc zostaje takie samo.
  const zaplacone = nr === NR_KLIENTA ? faktury.filter((f) => f.direction === 'outgoing' && f.paid_amount > 0) : [];
  zaplacone.forEach((f, i) => {
    const [wplata, operacja, dzien] = [id('d', i + 1), id('e', i + 1), f.issue_date];
    wplaty.push({
      id: wplata, tenant_id: firma.id, invoice_id: f.id, amount: f.paid_amount, payment_date: dzien, payment_method: 'bank_transfer',
      bank_import_id: operacja, is_confirmed: true, is_auto_matched: false, match_method: 'bank_import', match_confidence: 0.9, created_by: KLIENT_ID,
    });
    operacje.push({
      id: operacja, tenant_id: firma.id, provider: 'bank_file', file_format: 'mt940', import_batch_id: id('f', 1000 + Number(dzien.slice(5, 7))),
      imported_by: KLIENT_ID, account_iban: RACHUNEK_KLIENTA, transaction_id: `v1:${createHash('sha256').update(operacja).digest('hex')}`,
      transaction_date: dzien, booking_date: dzien, amount: f.paid_amount, currency: 'PLN', counterparty_name: f.buyer_data.name,
      title: `Zapłata za ${f.internal_number}`, is_matched: true, matched_payment_id: wplata, decided_at: `${dzien}T12:00:00Z`, decided_by: KLIENT_ID,
    });
  });

  return { faktury, pozycje, koszty, pytania, wplaty, operacje };
}

/** Numery wierszy bieżącego miesiąca zaczynają się za tym, więc nie spotkają się z miesiącem demo i historią. */
const NUMERY_BIEZACE = 900;
/** Co klient demo ma w bieżącym miesiącu, w kolejności dni: sprzedaż (kwota netto w groszach) albo koszt od stałego dostawcy. */
const BIEZACE: ReadonlyArray<{ sprzedazGr: number } | { dostawca: number }> = [
  { sprzedazGr: 420_000 }, { dostawca: 4 }, { dostawca: 0 }, { sprzedazGr: 365_000 }, { dostawca: 2 },
];

/**
 * Bieżący miesiąc firmy z kontem klienta (Z-172). Pulpit aplikacji liczy właśnie ten miesiąc, a miesiąc demo jest zakończony,
 * więc bez tych dokumentów pokaz zaczyna się od 0,00 zł. To skończone sprawy: sprzedaż zapłacona, koszty opisane, od stałych
 * dostawców, w zwykłych kwotach i bez paliwa. Nie ma w nich o co pytać klienta ani czego oglądać w panelu.
 * Dni rozkładają się od 1. do dziś, a 1. dnia miesiąca wszystkie dokumenty mają tę samą datę.
 */
export function dokumentyBiezace(miesiac: string, srodowisko: KsefEnvironment, teraz: Date): Pick<DokumentyFirmy, 'faktury' | 'pozycje' | 'koszty'> {
  const dzis = todayInWarsaw(teraz);
  const { faktury, pozycje, koszty, faktura, koszt } = arkusz(NR_KLIENTA, miesiac, srodowisko, NUMERY_BIEZACE);
  let sprzedazy = 0;
  BIEZACE.forEach((d, i) => {
    const dzien = `${dzis.slice(0, 8)}${String(1 + Math.floor((i * (Number(dzis.slice(8)) - 1)) / (BIEZACE.length - 1))).padStart(2, '0')}`;
    if ('dostawca' in d) {
      koszt(dzien, stalyDostawca(NR_KLIENTA, d.dostawca), true, true);
      return;
    }
    sprzedazy += 1;
    const f = faktura('outgoing', dzien, `FV/${sprzedazy}/${dzis.slice(5, 7)}/${dzis.slice(0, 4)}`, KLIENCI[sprzedazy]!, d.sprzedazGr, 'Usługa według zamówienia');
    f.paid_amount = f.gross_total;
  });
  // Godziny z `faktura` mogłyby być dziś jeszcze przed nami, a ten sam dzień za miesiąc może nie istnieć (31 stycznia).
  for (const f of faktury) {
    f.ksef_accepted_at = warsawMidnightIso(f.issue_date);
    f.paid_at = f.direction === 'outgoing' ? f.ksef_accepted_at : null;
    f.payment_due_date = addDaysToIsoDate(f.issue_date, 14)!;
  }
  return { faktury, pozycje, koszty };
}

// ─── Zapis ──────────────────────────────────────────────────────

const PACZKA = 500;
const FIRMY = FIRMY_DEMO.map((f) => f.id);

async function wstaw(admin: SupabaseClient, tabela: string, wiersze: readonly object[]): Promise<void> {
  for (let i = 0; i < wiersze.length; i += PACZKA) {
    const { error } = await admin.from(tabela).insert(wiersze.slice(i, i + PACZKA));
    sprawdz(`Zapis do ${tabela}`, error);
  }
}

/** Takiej faktury baza nie usunie (00224), więc mówimy o niej, zanim cokolwiek zniknie. */
async function odmowPrzyFakturzeWWysylce(admin: SupabaseClient): Promise<void> {
  const { data, error } = await admin
    .from('invoices')
    .select('internal_number, tenant_id')
    .in('tenant_id', FIRMY)
    .or('ksef_status.in.(queued,offline_queued,sending),submitted_to_ksef_at.not.is.null,offline_idempotency_key.not.is.null')
    .limit(1);
  sprawdz('Odczyt faktur w wysyłce', error);
  const [f] = data ?? [];
  if (!f) return;
  const firma = FIRMY_DEMO.find((x) => x.id === f.tenant_id)?.nazwa;
  throw new Error(`Firma „${firma}” ma fakturę ${f.internal_number ?? 'bez numeru'} wysłaną albo czekającą na wysyłkę do KSeF. Baza nie pozwala jej usunąć, więc dokumentów nie zmieniam (docs/runbooks/biuro-demo.md).`);
}

/**
 * Odtwarza dokumenty, pytania i stany 60 firm demo. Najpierw usuwa z tych firm
 * wszystko, od czego zależy stan miesiąca, także rzeczy dodane ręcznie: inaczej
 * wczorajszy pokaz zmieniłby dzisiejszy. Firm spoza listy nie dotyka.
 */
export async function zapiszDokumenty(admin: SupabaseClient, miesiac: string, srodowisko: KsefEnvironment, teraz: Date = new Date()): Promise<{ faktury: number; koszty: number; pytania: number }> {
  await odmowPrzyFakturzeWWysylce(admin);
  if (await agentZatrzymany(admin)) {
    throw new Error('Wyłącznik killFloAgent jest włączony, więc pytania o koszty nie powstaną. Dokumentów nie zmieniam. Wyłącz go w /admin i uruchom skrypt ponownie.');
  }
  // Przed usuwaniem: miesiąc bez stawek zatrzymuje skrypt, zanim cokolwiek zniknie.
  const kwotyBiura = FIRMY.flatMap((tenant_id, nr) => kwotyBiuraDemo(nr, miesiac).map((kwota) => ({
    biuro_id: BIURO_ID, tenant_id, miesiac: `${miesiac}-01`, ...kwota, wpisal: KONTO_ID, wpisano_o: `${miesiac}-28T15:00:00Z`,
  })));
  // Operacje przed wpłatami, a koszty i wpłaty przed fakturami, bo na nie wskazują. Reguły kosztów i powiadomienia
  // usuwamy, bo reguła z odpowiedzi na pokazie zmieniłaby następne pytania, a powiadomienie jest jedno dziennie.
  // Odpowiedzi klienta też: odtworzone dokumenty mają te same identyfikatory, więc odpowiedź z pokazu dalej by do nich pasowała.
  for (const tabela of [
    'payment_imports', 'payments', 'categorization_rules', 'app_notifications', 'flo_proposals', 'flo_decisions', 'flo_kind_flags', 'tenant_feature_flags', 'tax_profiles',
    'odpowiedzi_ksiegowe', 'biuro_kwoty', 'biuro_kwoty_wpisane', 'biuro_kontrole_jpk', 'biuro_miesiace', 'tax_settlements', 'expenses', 'invoices',
  ]) {
    const { error } = await admin.from(tabela).delete().in('tenant_id', FIRMY);
    sprawdz(`Usunięcie z ${tabela}`, error);
  }

  // Bez danych logowania żadne zadanie KSeF nie wybierze firmy, także po podłączeniu jej na pokazie.
  const ksef = await admin.from('tenants').update({
    ksef_verified_at: KSEF_OD, ksef_verified_environment: srodowisko, ksef_credentials_encrypted: null, ksef_certificate_expiry: null,
  }).in('id', FIRMY);
  sprawdz('Połączenie firm z KSeF', ksef.error);
  const dzialalnosci = FIRMY_DEMO.filter((f) => f.rodzaj === 'dzialalnosc');
  const profile = await admin.from('tax_profiles').upsert(
    dzialalnosci.map((f) => ({
      tenant_id: f.id, valid_from: PROFIL_OD, forma: f.forma, stawka_domyslna: f.stawka,
      ...profilZus(miesiac),
    })),
    { onConflict: 'tenant_id,valid_from' },
  );
  sprawdz('Zapis do tax_profiles', profile.error);
  const flagi = await admin.from('tenant_feature_flags').upsert(
    dzialalnosci.map((f) => ({ tenant_id: f.id, ksiegowosc_enabled: true })),
    { onConflict: 'tenant_id' },
  );
  sprawdz('Włączenie księgowości', flagi.error);

  const zestawy = FIRMY_DEMO.map((_, nr) => dokumentyFirmy(nr, miesiac, srodowisko));
  const biezace = dokumentyBiezace(miesiac, srodowisko, teraz);
  const zBiezacymi = [...zestawy, biezace];
  const faktury = zBiezacymi.flatMap((z) => z.faktury);
  const koszty = zBiezacymi.flatMap((z) => z.koszty);
  await wstaw(admin, 'invoices', faktury);
  await wstaw(admin, 'invoice_line_items', zBiezacymi.flatMap((z) => z.pozycje));
  await wstaw(admin, 'expenses', koszty);
  await wstaw(admin, 'biuro_miesiace', FIRMY_DEMO.filter((f, nr) => f.rodzaj === 'spolka' && stanDocelowy(nr) === 'gotowy').map((f) => ({
    biuro_id: BIURO_ID, tenant_id: f.id, miesiac: `${miesiac}-01`,
    dokumenty_komplet_o: `${miesiac}-28T15:00:00Z`, dokumenty_komplet_kto: KONTO_ID,
  })));

  await wstaw(admin, 'biuro_kwoty_wpisane', kwotyBiura);

  await wstaw(admin, 'payments', zestawy.flatMap((z) => z.wplaty));
  await wstaw(admin, 'payment_imports', zestawy.flatMap((z) => z.operacje));

  await zadajPytania(admin, zestawy, () => agentZatrzymany(admin));
  return { faktury: faktury.length, koszty: koszty.length, pytania: zestawy.flatMap((z) => z.pytania).length };
}

/** Prosto z bazy: `getGlobalFlag` czyta przez Redis, a skrypt nie łączy się z niczym poza bazą. */
async function agentZatrzymany(admin: SupabaseClient): Promise<boolean> {
  const { data, error } = await admin.from('global_feature_flags').select('enabled').eq('flag', 'killFloAgent').maybeSingle();
  sprawdz('Odczyt wyłącznika agenta', error);
  return data?.enabled === true;
}
