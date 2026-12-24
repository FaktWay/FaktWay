/**
 * Dokumenty biura demo (Z-026): faktury, koszty, pytania i stany miesiąca 60 firm.
 *
 * Treść to czysta funkcja firmy i miesiąca (`dokumentyFirmy`): kwoty, liczby
 * i dni losuje stałe ziarno z numeru firmy, a miesiąc tylko przesuwa daty.
 * Zapis (`zapiszDokumenty`) odtwarza cały zestaw od zera, więc ponowne
 * uruchomienie daje te same dokumenty, także po przerwanym.
 *
 * Wszystko jest zmyślone. Firmy demo nie mają danych logowania do KSeF, a ich
 * sprzedaż ma pochodzenie `ksef_import`, więc zadania KSeF ich nie biorą.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { domyslnyMiesiacBiura, type StanKlienta } from '../../lib/biuro/stan-miesiaca';
import { shiftMonth } from '../../lib/expenses/month';
import type { FloDbClient } from '../../lib/flo/db-types';
import { buildExpenseReviewProposal } from '../../lib/flo/functions/expense-review';
import { setKindForTenant } from '../../lib/flo/kind-switch';
import { createProposal } from '../../lib/flo/proposals';
import { requireConfiguredKsefEnvironment } from '../../lib/ksef/claim-environment';
import type { InvoiceAnnotations } from '../../types/invoice';
import type { KsefEnvironment } from '../../types/ksef';

import { BIURO_ID, FIRMY_DEMO, KONTO_ID, PROFIL_OD, pulaNip } from './biuro-demo-dane';

export const MIESIAC_DOMYSLNY = '2026-11';
/** Tyle miesięcy przed miesiącem demo ma mniejszą historię. */
const HISTORIA = 3;
const PIERWSZY_MIESIAC = shiftMonth(PROFIL_OD.slice(0, 7), HISTORIA);
/** Starsze niż 2 godziny, bo przez tyle po weryfikacji firma „pobiera historię” (`lib/demo/tryb-danych.ts`). */
const KSEF_OD = '2026-01-02T08:00:00Z';
/** Karta kosztu żyje zwykle 30 dni; pokaz ma działać dłużej bez ponownego uruchamiania skryptu. */
const WAZNOSC_PYTANIA_MS = 365 * 86_400_000;

export function sprawdz(krok: string, error: { message: string } | null): void {
  if (error) throw new Error(`${krok}: ${error.message}`);
}

// ─── Miesiąc ────────────────────────────────────────────────────

/** Miesiąc demo z `--miesiac`: zakończony, a razem z historią nie wcześniejszy niż profil podatkowy. */
export function miesiacDemo(raw: string | undefined, teraz: Date = new Date()): string {
  const miesiac = raw ?? MIESIAC_DOMYSLNY;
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

/** Stan, który firma ma mieć w miesiącu demo według `stanKlienta`. */
export function stanDocelowy(nr: number): StanKlienta {
  if (nr >= PIERWSZA_SPOLKA) return (nr - PIERWSZA_SPOLKA) % 5 === 2 ? 'brak_dokumentow' : 'gotowy';
  if (nr % 5 === 1) return 'czeka';
  return DO_DECYZJI.includes(nr) ? 'do_decyzji' : 'gotowy';
}

type Kontrahent = { nazwa: string; nip: string };
type Dostawca = Kontrahent & { kategoria: string; kolumna: 'col_10' | 'col_13'; nettoGr: number };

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
const PARAGONY_OPIS = ['Elektromarket Wtyczkowo', 'Sklep Wielobranżowy Drobiażdżek'];
const KLIENCI_OPIS = [
  'Pracownia Wzorek', 'Zajazd Pod Dzwoneczkiem', 'Studio Kreseczka', 'Przychodnia Plasterkowo', 'Delikatesy Koszyczek',
  'Fundacja Latawczyk', 'Osiedle Parasolkowo', 'Klub Skakanka', 'Magazyn Półeczka', 'Wydawnictwo Zakładka',
];

const NIPY = pulaNip(DOSTAWCY_OPIS.length + NOWI_OPIS.length + PARAGONY_OPIS.length + KLIENCI_OPIS.length, 5001);
const zNip = (nazwy: readonly string[], od: number): Kontrahent[] => nazwy.map((nazwa, i) => ({ nazwa, nip: NIPY[od + i]! }));
const DOSTAWCY: Dostawca[] = DOSTAWCY_OPIS.map(([nazwa, kategoria, kolumna, nettoGr], i) => ({ nazwa, nip: NIPY[i]!, kategoria, kolumna, nettoGr }));
const NOWI = zNip(NOWI_OPIS, DOSTAWCY.length);
const PARAGONY = zNip(PARAGONY_OPIS, DOSTAWCY.length + NOWI.length);
const KLIENCI = zNip(KLIENCI_OPIS, DOSTAWCY.length + NOWI.length + PARAGONY.length);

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

export interface Pytanie {
  kosztId: string;
  /** Pewność odczytu zdjęcia: niska daje kartę „słabo czytelne”, wysoka pytanie o nieznanego sprzedawcę. */
  pewnosc: number;
}
/** Kolumny wierszy, które skrypt wypełnia; reszta zostaje przy wartościach domyślnych bazy. */
interface WierszFaktury {
  id: string; tenant_id: string; direction: 'outgoing' | 'incoming'; origin: 'ksef_import' | 'ksef_inbox';
  internal_number: string; invoice_kind: 'regular'; invoice_type: 'VAT';
  ksef_status: 'accepted'; ksef_environment: KsefEnvironment; ksef_number: string; ksef_accepted_at: string;
  issue_date: string; sale_date: string; payment_due_date: string;
  seller_nip: string; buyer_nip: string; seller_data: object; buyer_data: object;
  currency: 'PLN'; net_total: number; vat_total: number; gross_total: number; paid_amount: number; paid_at: string | null;
  fa3_data: object; xml_storage_path: string | null;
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
export interface DokumentyFirmy {
  faktury: WierszFaktury[];
  pozycje: WierszPozycji[];
  koszty: WierszKosztu[];
  pytania: Pytanie[];
}

export function dokumentyFirmy(nr: number, miesiac: string, srodowisko: KsefEnvironment): DokumentyFirmy {
  const faktury: WierszFaktury[] = [];
  const pozycje: WierszPozycji[] = [];
  const koszty: WierszKosztu[] = [];
  const pytania: Pytanie[] = [];
  const firma = FIRMY_DEMO[nr]!;
  const losuj = losowanie(nr);
  const stan = stanDocelowy(nr);
  /** Stały identyfikator: rodzaj wiersza, numer firmy i kolejny numer w firmie. */
  const id = (rodzaj: 'a' | 'b' | 'c', kolejny: number) =>
    `0de0000${rodzaj}-0000-4000-8000-${String(nr + 1).padStart(4, '0')}${String(kolejny).padStart(8, '0')}`;

  const faktura = (kierunek: 'outgoing' | 'incoming', dzien: string, numer: string, obcy: Kontrahent, nettoGr: number, nazwaPozycji: string): WierszFaktury => {
    const kolejny = faktury.length + 1;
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
      fa3_data: { import: { source: 'biuro-demo' }, annotations: ADNOTACJE },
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

  const koszt = (dzien: string, od: Pick<Dostawca, 'nazwa' | 'nip' | 'kategoria' | 'kolumna' | 'nettoGr'>, zKsef: boolean, opisany: boolean): WierszKosztu => {
    const kolejny = koszty.length + 1;
    const numer = `${dzien.slice(0, 4)}/${dzien.slice(5, 7)}/${String(nr + 1).padStart(2, '0')}${String(kolejny).padStart(3, '0')}`;
    const vatGr = vat23(od.nettoGr);
    const wiersz: WierszKosztu = {
      id: id('c', kolejny),
      tenant_id: firma.id,
      source: zKsef ? 'ksef_inbox' : 'ocr_photo',
      ksef_invoice_id: zKsef ? faktura('incoming', dzien, numer, od, od.nettoGr, od.kategoria).id : null,
      seller_name: od.nazwa,
      seller_nip: od.nip,
      document_number: numer,
      document_type: 'invoice',
      issue_date: dzien,
      net_amount: zl(od.nettoGr),
      vat_amount: zl(vatGr),
      gross_amount: zl(od.nettoGr + vatGr),
      vat_rate: '23',
      vat_deductible_amount: zl(vatGr),
      kpir_column: od.kolumna,
      category_label: od.kategoria,
      categorization_method: opisany ? 'manual' : 'ml_heuristic',
      is_reviewed: opisany,
      is_deductible: true,
    };
    koszty.push(wiersz);
    return wiersz;
  };

  const staly = (k: number): Dostawca => DOSTAWCY[(nr + (k % STALI)) % DOSTAWCY.length]!;
  /** Kwota zwykłego kosztu waha się o 15 %, więc żaden nie wygląda na nietypowy. */
  const zwykly = (dzien: string, k: number) => {
    const d = staly(k);
    koszt(dzien, { ...d, nettoGr: Math.round((d.nettoGr * losuj(85, 115)) / 100) }, k % 3 !== 2, true);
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

  for (let h = HISTORIA; h >= 1; h -= 1) {
    const m = shiftMonth(miesiac, -h);
    // Po trzy koszty: w trzech miesiącach pojawia się każdy z sześciu stałych dostawców.
    for (let i = 0; i < 3; i += 1) zwykly(dzienSlotu(m, i, 3), (HISTORIA - h) * 2 + i);
    sprzedaz(m, firma.rodzaj === 'spolka' ? 4 : 2);
  }

  const ileKosztow = firma.rodzaj === 'spolka' ? losuj(4, 12) : losuj(5, 13);
  for (let i = 0; i < ileKosztow; i += 1) zwykly(dzienSlotu(miesiac, i, ileKosztow), i);
  if (stan === 'do_decyzji') {
    const n = DO_DECYZJI.indexOf(nr);
    const { kategoria, kolumna } = DOSTAWCY[3]!;
    if (n % 3 !== 1) koszt(`${miesiac}-17`, { ...NOWI[n % NOWI.length]!, kategoria, kolumna, nettoGr: losuj(300, 700) * 100 }, true, false);
    if (n % 3 !== 2) koszt(`${miesiac}-21`, { ...staly(0), nettoGr: losuj(4200, 5800) * 100 }, true, false);
  }
  if (stan === 'czeka') {
    const ile = nr % 3 === 0 ? 2 : 1;
    for (let i = 0; i < ile; i += 1) {
      const { kategoria, kolumna } = DOSTAWCY[3]!;
      const k = koszt(`${miesiac}-${19 + i * 4}`, { ...PARAGONY[(nr + i) % PARAGONY.length]!, kategoria, kolumna, nettoGr: losuj(450, 780) * 100 }, false, false);
      pytania.push({ kosztId: k.id, pewnosc: i === 0 ? 0.93 : 0.52 });
    }
  }
  sprzedaz(miesiac, firma.rodzaj === 'spolka' ? losuj(10, 18) : losuj(3, 8));

  return { faktury, pozycje, koszty, pytania };
}

// ─── Zapis ──────────────────────────────────────────────────────

const PACZKA = 500;
const NARAZ = 10;
const FIRMY = FIRMY_DEMO.map((f) => f.id);

async function wstaw(admin: SupabaseClient, tabela: string, wiersze: readonly object[]): Promise<void> {
  for (let i = 0; i < wiersze.length; i += PACZKA) {
    const { error } = await admin.from(tabela).insert(wiersze.slice(i, i + PACZKA));
    sprawdz(`Zapis do ${tabela}`, error);
  }
}

async function poKilka<T>(lista: readonly T[], praca: (x: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < lista.length; i += NARAZ) await Promise.all(lista.slice(i, i + NARAZ).map(praca));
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
export async function zapiszDokumenty(admin: SupabaseClient, miesiac: string, srodowisko: KsefEnvironment): Promise<{ faktury: number; koszty: number; pytania: number }> {
  await odmowPrzyFakturzeWWysylce(admin);
  if (await agentZatrzymany(admin)) {
    throw new Error('Wyłącznik killFloAgent jest włączony, więc pytania o koszty nie powstaną. Dokumentów nie zmieniam. Wyłącz go w /admin i uruchom skrypt ponownie.');
  }
  // Koszty przed fakturami, bo na nie wskazują.
  for (const tabela of [
    'flo_proposals', 'flo_decisions', 'flo_kind_flags', 'tenant_feature_flags', 'tax_profiles',
    'biuro_kwoty', 'biuro_miesiace', 'tax_settlements', 'expenses', 'invoices',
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
      zus_etap: 'preferencyjny', zus_od: poczatekPreferencyjnych(miesiac),
      zus_inne_osoby: 'nie', zus_wylaczenie_ulg: 'nie',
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
  const faktury = zestawy.flatMap((z) => z.faktury);
  const koszty = zestawy.flatMap((z) => z.koszty);
  const pytania = zestawy.flatMap((z) => z.pytania);
  await wstaw(admin, 'invoices', faktury);
  await wstaw(admin, 'invoice_line_items', zestawy.flatMap((z) => z.pozycje));
  await wstaw(admin, 'expenses', koszty);
  await wstaw(admin, 'biuro_miesiace', FIRMY_DEMO.filter((f, nr) => f.rodzaj === 'spolka' && stanDocelowy(nr) === 'gotowy').map((f) => ({
    biuro_id: BIURO_ID, tenant_id: f.id, miesiac: `${miesiac}-01`,
    dokumenty_komplet_o: `${miesiac}-28T15:00:00Z`, dokumenty_komplet_kto: KONTO_ID,
  })));

  const db = admin as unknown as FloDbClient;
  await poKilka(FIRMY, (tenantId) => setKindForTenant({ tenantId, kind: 'expense.review', enabled: true, reason: 'Biuro demo: pytania o koszty' }, db));
  // Stali dostawcy demo spełniają regułę brakującej faktury. Jej karta też jest pytaniem (00244) i zmieniłaby stan „gotowy”.
  await poKilka(FIRMY, (tenantId) => setKindForTenant({ tenantId, kind: 'expense.missing', enabled: false, reason: 'Biuro demo: stałe stany miesiąca' }, db));
  await poKilka(pytania, async ({ kosztId, pewnosc }) => {
    const k = koszty.find((x) => x.id === kosztId)!;
    const karta = buildExpenseReviewProposal({
      tenantId: k.tenant_id,
      expenseId: k.id,
      facts: {
        sellerName: k.seller_name, sellerNip: k.seller_nip, netAmount: k.net_amount, vatAmount: k.vat_amount, grossAmount: k.gross_amount,
        issueDate: k.issue_date, confidence: pewnosc, categoryLabel: k.category_label, amountCurrency: 'PLN',
      },
      history: { count: 0, medianGross: 0 },
      applied: { kpirColumn: k.kpir_column, categoryLabel: k.category_label },
    });
    const { status } = await createProposal({ ...karta, expiresAt: new Date(Date.now() + WAZNOSC_PYTANIA_MS) }, db, () => agentZatrzymany(admin));
    if (status !== 'created' && status !== 'updated') {
      throw new Error(`Pytanie o koszt ${k.document_number} nie powstało (${status}). Uruchom skrypt ponownie.`);
    }
  });
  return { faktury: faktury.length, koszty: koszty.length, pytania: pytania.length };
}

/** Prosto z bazy: `getGlobalFlag` czyta przez Redis, a skrypt nie łączy się z niczym poza bazą. */
async function agentZatrzymany(admin: SupabaseClient): Promise<boolean> {
  const { data, error } = await admin.from('global_feature_flags').select('enabled').eq('flag', 'killFloAgent').maybeSingle();
  sprawdz('Odczyt wyłącznika agenta', error);
  return data?.enabled === true;
}
