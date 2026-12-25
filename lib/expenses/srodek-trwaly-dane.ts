/**
 * Zakup rzeczy droższej niż 10 000 zł (Z-106, R-0093-v3; art. 22d ust. 1 i art. 22f ustawy o PIT).
 *
 * Środek trwały droższy niż próg trafia do ewidencji środków trwałych, a kosztem są odpisy. Program
 * nie odróżni go od zwykłego kosztu, więc do decyzji trzyma cenę poza KPiR, a miesiąc ma „brak”.
 * VAT do odliczenia od tej decyzji nie zależy. Decyzja stoi w `pojazdy_z_ue` (00268), a to, czy koszt czeka, liczy się
 * przy każdym odczycie. Do części 2 funkcja jest wyłączona (`SRODKI_TRWALE_WLACZONE`).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { czyKorekta, type RodzajDokumentu } from '@/lib/biuro/korygowane-faktury';
import { czyReprezentacja, kpirCostAmount } from '@/lib/categorization/kpir-cost';
import { isAutoCategorized } from '@/lib/categorization/methods';
import { DECYZJE, powodSrodkaTrwalego, SRODKI_TRWALE_WLACZONE, type Decyzja, type DecyzjaPrzyKoszcie, type StanZakupu } from '@/lib/expenses/srodek-trwaly';
import { filterExpensesForKsefEnvironment } from '@/lib/expenses/ksef-environment';
import { groszeZBazy } from '@/lib/import/bank/ekran';
import { grosze } from '@/lib/import/fa3-line-amounts';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { przeliczNaPln } from '@/lib/ksiegowosc/ewidencja';
import { czytajWersjeProfilu, wersjaNa, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { readAllById } from '@/lib/pagination/keyset';

/** Art. 22d ust. 1 ustawy o PIT: do 10 000 zł włącznie wydatek może być od razu kosztem. */
const PROG_GR = 1_000_000;
/**
 * Od kiedy program pyta: zakres zadania Z-106, a nie przepis. Rzecz droższa niż próg kupiona w 2026 r. dalej wchodzi
 * do KPiR w całości i trzeba ją sprawdzić poza programem.
 */
const OD_DNIA = '2027-01-01';

/** Kolumny KPiR bez środków trwałych: 10 to towary i materiały, 12 to wynagrodzenia. */
const KOLUMNY_BEZ_RZECZY = new Set(['col_10', 'col_12']);
/** Kategorie, które rzeczą nie są (nazwy z formularza kosztu i `lib/categorization/heuristics.ts`). Inna nazwa albo jej brak czeka. */
const KATEGORIE_BEZ_RZECZY = new Set([
  'paliwo', 'media', 'energia', 'telekomunikacja', 'marketing', 'podróże służbowe',
  'usługi obce', 'usługi finansowe', 'czynsz', 'wynagrodzenia',
]);

type Kwota = number | string | null;
export interface KosztDoProgu {
  id: string;
  issue_date: string;
  net_amount: Kwota;
  vat_amount: Kwota;
  gross_amount: Kwota;
  vat_deductible_amount: Kwota;
  document_type: string | null;
  kpir_column: string | null;
  category_label: string | null;
  categorization_method: string | null;
  ksef_invoice_id: string | null;
  seller_nip: string | null;
  seller_name: string | null;
  ocr_extracted_data: unknown;
}

const STAWKI = new Set(['23', '8', '5', '0', 'zw', 'oo', 'np']);
/** Pozycje dokumentu w jednej cenie (netto albo brutto) i jego suma w tej samej cenie i walucie. */
interface Pozycje {
  kwotyGr: (number | null)[];
  sumaGr: number | null;
  cena: 'netto' | 'brutto';
  /** Wszystkie pozycje mają tę samą, znaną stawkę VAT. */
  jednaStawka: boolean;
}

/** Zdjęcie ma tylko brutto pozycji i jedną stawkę dla całego dokumentu. */
function pozycjeZdjecia(odczyt: unknown): Pozycje | null {
  const o = (typeof odczyt === 'object' && odczyt !== null ? odczyt : {}) as { line_items?: unknown; gross_amount?: unknown; vat_rate?: unknown };
  if (!Array.isArray(o.line_items)) return null;
  return { kwotyGr: o.line_items.map((p: { gross?: unknown } | null) => groszeZBazy(p?.gross)), sumaGr: groszeZBazy(o.gross_amount), cena: 'brutto', jednaStawka: STAWKI.has(String(o.vat_rate)) };
}

interface FakturaZPozycjami { id: string; net_total: Kwota; gross_total: Kwota; lines: unknown }
/** Pozycje z pliku FA(3): wartość netto (P_11) albo, przy cenach brutto, P_11A. Faktura zapisana bez kwot pozycji nie ma ich tu wcale. */
function pozycjeFaktury(f: FakturaZPozycjami): Pozycje | null {
  const wiersze = (Array.isArray(f.lines) ? f.lines : []) as { vatRate?: string; net?: string; gross?: string }[];
  const cena = (['net', 'gross'] as const).find((c) => wiersze.length > 0 && wiersze.every((w) => typeof w?.[c] === 'string'));
  if (!cena) return null;
  return {
    kwotyGr: wiersze.map((w) => grosze(w[cena]!)),
    sumaGr: groszeZBazy(cena === 'net' ? f.net_total : f.gross_total),
    cena: cena === 'net' ? 'netto' : 'brutto',
    jednaStawka: STAWKI.has(String(wiersze[0]!.vatRate)) && wiersze.every((w) => w.vatRate === wiersze[0]!.vatRate),
  };
}

/** Pozycje faktur zakupu z KSeF, które skrzynka zapisała z oryginału (`lib/ksef/inbox-content.ts`). */
async function pozycjeKsef(client: SupabaseClient, tenantId: string, ids: readonly string[]): Promise<ReadonlyMap<string, Pozycje | null>> {
  const wiersze = await readAllByIdInList<FakturaZPozycjami>('pozycje faktur zakupu z KSeF', ids, (paczka, afterId, limit) => {
    let q = client.from('invoices').select('id, net_total, gross_total, lines:fa3_data->inboxContent->lines').eq('tenant_id', tenantId).in('id', paczka);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Map(wiersze.map((w) => [w.id, pozycjeFaktury(w)]));
}

/**
 * Czy koszt to dalej cały dokument. Kwoty kosztu można poprawić, np. gdy z dwóch maszyn na fakturze firmowa jest jedna:
 * udział pozycji w całej fakturze nic wtedy nie mówi. Przy walucie sumę dokumentu przeliczamy zapisanym kursem; złote
 * wpisane przez klienta bez kursu nie mają z czym się zgadzać.
 */
function calyDokument(k: KosztDoProgu, { sumaGr, cena }: Pozycje): boolean {
  const slad = (k.ocr_extracted_data ?? {}) as { currency?: unknown; fx?: { mid?: unknown } | null };
  const mid = slad.fx?.mid;
  const wWalucie = typeof slad.currency === 'string' && slad.currency.trim().toUpperCase() !== 'PLN';
  const kosztGr = groszeZBazy(cena === 'netto' ? k.net_amount : k.gross_amount);
  if (sumaGr === null || kosztGr === null || (wWalucie && typeof mid !== 'number')) return false;
  return Math.abs(kosztGr - (wWalucie ? przeliczNaPln(sumaGr, mid as number) : sumaGr)) <= 1;
}

/**
 * Czy cena najdroższej rzeczy przekracza próg. Kwota to ta, która weszłaby do KPiR (`kpirCostAmount`): netto u czynnego
 * podatnika VAT, brutto u zwolnionego, a VAT nieodliczony (np. połowa przy samochodzie) dolicza się do ceny. Liczy się
 * jedna rzecz, nie suma faktury: udział pozycji w sumie razy kwota kosztu w złotych, do grosza. Udział netto i brutto to
 * ten sam ułamek tylko przy jednej stawce VAT, więc przy różnych stawkach cena pozycji musi być ta sama co w KPiR. Cały
 * dokument liczy się, gdy kwotę kosztu zmieniono, pozycje nie składają się na sumę (do grosza na pozycję), jest wśród
 * nich rabat albo pozycji nie ma: koszt wpisany ręcznie, zaliczka i faktura z KSeF bez zapisanych kwot pozycji.
 * Pozycja „5 laptopów” to jedna kwota, więc też liczy się cała. Kilku tańszych pozycji, które razem są jedną rzeczą
 * (części jednego serwera), program nie rozpozna: dwie rzeczy po 7 500 zł w osobnych pozycjach według Z-106 nie czekają.
 */
function ponadProg(k: KosztDoProgu, pozycje: Pozycje | null): boolean {
  const caloscGr = groszeZBazy(kpirCostAmount(k));
  if (caloscGr === null) return true;
  if (caloscGr <= PROG_GR) return false;
  if (!pozycje || !calyDokument(k, pozycje) || (!pozycje.jednaStawka && caloscGr !== groszeZBazy(pozycje.cena === 'netto' ? k.net_amount : k.gross_amount))) return true;
  const { kwotyGr, sumaGr } = pozycje;
  const razem = kwotyGr.reduce<number>((s, gr) => s + (gr ?? 0), 0);
  if (kwotyGr.length === 0 || sumaGr === null || kwotyGr.some((gr) => gr === null || gr <= 0) || Math.abs(razem - sumaGr) > kwotyGr.length) return true;
  // BigInt, bo iloczyn dwóch kwot w groszach przekracza 2^53 już przy fakturze na ok. 1 mln zł. Zaokrąglenie do grosza, połówka w górę.
  const mianownik = BigInt(razem) * BigInt(2);
  return kwotyGr.some((gr) => (BigInt(caloscGr) * BigInt(gr!) * BigInt(2) + BigInt(razem)) / mianownik > BigInt(PROG_GR));
}

/**
 * Koszt, który rzeczą nie jest, nie czeka, ale tylko gdy kategorię wybrał człowiek. Automat bierze ją ze słów na
 * fakturze, więc panele fotowoltaiczne bywają „Energią”. „Zgadza się” i opisanie bez zmiany kategorii sprawy nie
 * zamykają (kryterium Z-106). `manual` to wpis ręczny albo zapis ze zmianą: formularz pokazuje i zapisuje kategorię razem
 * z kolumną, więc człowiek potwierdza obie. Reguła firmy (`learned`) jest po sprzedawcy, a wyuczyć ją może każdy na małym koszcie,
 * więc zwalnia tylko kolumny 10 i 12 i tylko po decyzji „zwykły koszt” przy innym zakupie powyżej progu z tej kolumny od tego
 * sprzedawcy (`srodkiTrwale`): hurtownia pyta raz, a nie o każdą dostawę. Późniejszej maszyny od niej program nie złapie.
 * Przy koszcie powyżej progu wybiera ją tylko osoba, która decyduje (`odmowaZmianyKosztu`), chyba że koszt od razu wpisano ręcznie.
 * Reprezentacji KPiR nie bierze w ogóle. Zakup samochodu z odczytu zdjęcia czeka mimo kategorii.
 */
function czyRzecz(k: Pick<KosztDoProgu, 'category_label' | 'categorization_method' | 'kpir_column' | 'ocr_extracted_data'>): boolean {
  if (czyReprezentacja(k.category_label)) return false;
  if (isAutoCategorized(k.categorization_method)) return true;
  if (KOLUMNY_BEZ_RZECZY.has(k.kpir_column ?? '')) return false;
  const samochod = (k.ocr_extracted_data as { vehicle_purchase?: unknown } | null)?.vehicle_purchase === true;
  return samochod || k.categorization_method === 'learned' || !KATEGORIE_BEZ_RZECZY.has((k.category_label ?? '').trim().toLowerCase());
}

/** Forma opodatkowania to dane modułu księgowości, więc bez włączonego modułu jej nie znamy (NZ-WYL-01). */
async function wersjeFirmy(client: SupabaseClient, tenantId: string): Promise<readonly WersjaProfilu[]> {
  const { wlaczony } = await czyKsiegowoscWlaczona(client, tenantId, 'kpir');
  return wlaczony ? czytajWersjeProfilu(client, tenantId) : [];
}

interface WierszDecyzji {
  id: string;
  expense_id: string;
  srodek_trwaly: Decyzja;
  srodek_trwaly_brutto: Kwota;
  srodek_trwaly_o: string | null;
}

const KOLUMNY_ZAKUPU =
  'id, issue_date, net_amount, vat_amount, gross_amount, vat_deductible_amount, document_type, kpir_column, category_label, categorization_method, ' +
  'is_deductible, source, ksef_invoice_id, seller_nip, seller_name, ocr_extracted_data';

type ZakupFirmy = KosztDoProgu & { is_deductible: boolean; source: string };
/**
 * Zakupy firmy powyżej progu bez względu na okres: korekta bywa w innym miesiącu albo roku niż zakup. Są tu też samochody
 * z innego kraju UE: ceny takiego samochodu nie ma w KPiR, więc o korektę od jego sprzedawcy też trzeba zapytać.
 */
// Połowa progu dla netta: VAT nie jest wyższy niż netto, więc nic powyżej progu nie wypadnie, a resztę odrzuca `drogi`.
async function drogieZakupyFirmy(client: SupabaseClient, tenantId: string): Promise<ZakupFirmy[]> {
  return readAllById<ZakupFirmy>('zakupy powyżej 10 000 zł', (afterId, limit) => {
    let q = client.from('expenses').select(KOLUMNY_ZAKUPU).eq('tenant_id', tenantId).gte('issue_date', OD_DNIA).or(`gross_amount.gt.${PROG_GR / 100},net_amount.gt.${PROG_GR / 200}`);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit) as unknown as PromiseLike<{ data: ZakupFirmy[] | null; error: { message: string } | null }>;
  });
}

/** Czy koszt w ogóle może przekroczyć próg. Większa z kwot, bo netto, VAT i brutto da się wpisać niezgodnie, a do KPiR idzie netto. */
function kwotaPonadProg(k: KosztDoProgu): boolean {
  const [netto, vat, brutto] = [k.net_amount, k.vat_amount ?? 0, k.gross_amount].map((x) => groszeZBazy(x));
  return netto === null || vat === null || brutto === null || Math.max(brutto!, netto! + vat!) > PROG_GR;
}

/** Po czym poznać tego samego sprzedawcę: NIP albo nazwa, bo zdjęcie bywa bez NIP (inaczej zapisanej nazwy nie połączy). */
function sprzedawca(k: KosztDoProgu): string[] {
  const nip = (k.seller_nip ?? '').replace(/\D/g, '');
  const nazwa = (k.seller_name ?? '').trim().toLowerCase();
  return [...(nip.length === 10 ? [`nip:${nip}`] : []), ...(nazwa ? [`nazwa:${nazwa}`] : [])];
}

/** Które z faktur KSeF to korekty (`invoice_type` ze Skrzynki to zawsze VAT, rodzaj jest w metadanych i w pliku). */
async function korektyKsef(client: SupabaseClient, tenantId: string, ids: readonly string[]): Promise<ReadonlySet<string>> {
  const wiersze = await readAllByIdInList<RodzajDokumentu & { id: string }>('rodzaj faktur zakupu z KSeF', ids, (paczka, afterId, limit) => {
    let q = client
      .from('invoices')
      .select('id, invoice_kind, invoice_type, file_type:fa3_data->inboxContent->>invoiceTypeCode, metadata_type:fa3_data->>invoiceType')
      .eq('tenant_id', tenantId)
      .in('id', paczka);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Set(wiersze.filter(czyKorekta).map((w) => w.id));
}

/**
 * Koszty, których dotyczy próg: czekające i rozstrzygnięte. Reszta liczy się jak zawsze. Podaj koszty z KPiR
 * (`is_deductible`) bez samochodów z innego kraju UE; wołaj po ich odczycie. Błąd odczytu rzuca, bo bez
 * tej listy cena weszłaby w koszty. Decyzja dotyczy kwoty, którą widziała decydująca osoba; po jej
 * zmianie koszt czeka od nowa albo, gdy jest już poniżej progu, liczy się jak każdy inny.
 *
 * Korekta ceny jest osobnym kosztem, więc ma osobną decyzję. Czeka, gdy jest ujemna albo KSeF mówi, że to korekta,
 * a od tego sprzedawcy jest wcześniejszy zakup, który czeka albo jest środkiem trwałym. Późniejsza, inna decyzja przy
 * takim zakupie unieważnia decyzję przy korekcie. Której faktury dotyczy, program nie zgaduje: przy innej
 * odpowiedzią jest „zwykły koszt”. Korekta podnosząca cenę spoza KSeF wygląda jak zwykła faktura.
 */
export async function srodkiTrwale(
  baza: unknown,
  tenantId: string,
  koszty: readonly KosztDoProgu[],
  wersje?: readonly WersjaProfilu[],
): Promise<ReadonlyMap<string, { stan: StanZakupu; korekta: boolean }>> {
  const client = baza as SupabaseClient;
  const nowe = koszty.filter((k) => k.issue_date >= OD_DNIA);
  if (!SRODKI_TRWALE_WLACZONE || nowe.length === 0) return new Map();
  const zapisane = await readAllById<WierszDecyzji>('decyzje o środkach trwałych', (afterId, limit) => {
    // Nazwa tabeli bez typu: typy bazy przychodzą z produkcji po wgraniu 00268.
    let q = client.from('pojazdy_z_ue' as string).select('id, expense_id, srodek_trwaly, srodek_trwaly_brutto, srodek_trwaly_o').eq('tenant_id', tenantId).in('srodek_trwaly', DECYZJE);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const decyzje = new Map(zapisane.map((d) => [d.expense_id, d]));
  // „Środek trwały” nie zależy od kategorii: zmiana kategorii po decyzji nie wpisuje ceny z powrotem w koszty.
  const srodek = (k: KosztDoProgu) => decyzje.get(k.id)?.srodek_trwaly === 'srodek_trwaly';
  const zReguly = (k: KosztDoProgu) => k.categorization_method === 'learned' && KOLUMNY_BEZ_RZECZY.has(k.kpir_column ?? '') && !czyReprezentacja(k.category_label);
  const mozeRzecz = (k: KosztDoProgu) => srodek(k) || czyRzecz(k) || zReguly(k);
  const potrzebne = nowe.some((k) => mozeRzecz(k) && (ujemny(k) || k.ksef_invoice_id !== null || (zReguly(k) && kwotaPonadProg(k))));
  const zakupyFirmy = potrzebne ? await drogieZakupyFirmy(client, tenantId) : [];
  // Bez kategorii od automatu, bo tylko przy pozostałych sprzedawcy pilnuje `odmowaZmianyKosztu`.
  const zwykleZDecyzji = zakupyFirmy.filter((z) => decyzje.get(z.id)?.srodek_trwaly === 'zwykly_koszt' && kwotaPonadProg(z) && !isAutoCategorized(z.categorization_method));
  const regulaPotwierdzona = (k: KosztDoProgu) => {
    const tenSam = new Set(sprzedawca(k));
    return zwykleZDecyzji.some((z) => z.id !== k.id && z.kpir_column === k.kpir_column && sprzedawca(z).some((s) => tenSam.has(s)));
  };
  const rzecz = (k: KosztDoProgu) => srodek(k) || czyRzecz(k) || (zReguly(k) && !regulaPotwierdzona(k));
  const drogi = (k: KosztDoProgu) => rzecz(k) && kwotaPonadProg(k);
  const drogie = nowe.filter(drogi);
  const mozeKorekta = nowe.filter((k) => rzecz(k) && (ujemny(k) || k.ksef_invoice_id !== null));
  const odKorekt = new Set(mozeKorekta.flatMap(sprzedawca));
  const wszystkie = zakupyFirmy.filter((k) => sprzedawca(k).some((s) => odKorekt.has(s)) && drogi(k) && (k.is_deductible || srodek(k)));
  if (drogie.length === 0 && wszystkie.length === 0) return new Map();

  const profil = wersje ?? (await wersjeFirmy(client, tenantId));
  // Bez KPiR w programie i bez decyzji „środek trwały” nic nie czeka. Koniec przed sprawdzeniem środowiska KSeF: rzuca ono
  // przy fakturze bez środowiska, więc zakup z innego miesiąca zatrzymałby okres firmie, której próg nie dotyczy.
  if (!profil.some((w) => ['skala', 'liniowy'].includes(w.forma)) && !zapisane.some((d) => d.srodek_trwaly === 'srodek_trwaly')) return new Map();
  const zakupy = wszystkie.length === 0 ? [] : await filterExpensesForKsefEnvironment(client, tenantId, requireConfiguredKsefEnvironment(), wszystkie);

  const wczesniejszeTegoSprzedawcy = (k: KosztDoProgu) => {
    const tenSam = new Set(sprzedawca(k));
    return zakupy.filter((z) => z.id !== k.id && z.issue_date <= k.issue_date && sprzedawca(z).some((s) => tenSam.has(s)));
  };
  const mozeZKsef = [...mozeKorekta, ...zakupy].filter((k) => !ujemny(k) && k.ksef_invoice_id !== null && wczesniejszeTegoSprzedawcy(k).length > 0);
  const zKsef = mozeZKsef.length === 0 ? new Set<string>() : await korektyKsef(client, tenantId, [...new Set(mozeZKsef.map((k) => k.ksef_invoice_id!))]);
  const jestKorekta = (k: KosztDoProgu) => ujemny(k) || zKsef.has(k.ksef_invoice_id ?? '');
  // Czasy z bazy mają jeden format i strefę, a „+” i „.” są przed cyframi, więc porównuje się je jak napisy.
  const nieaktualna = (k: KosztDoProgu, d: WierszDecyzji) =>
    jestKorekta(k) &&
    wczesniejszeTegoSprzedawcy(k).some((z) => {
      const przyZakupie = decyzje.get(z.id);
      return przyZakupie !== undefined && przyZakupie.srodek_trwaly !== d.srodek_trwaly && (przyZakupie.srodek_trwaly_o ?? '') > (d.srodek_trwaly_o ?? '');
    });
  const zKpir = (k: KosztDoProgu) => ['skala', 'liniowy'].includes(wersjaNa(profil, k.issue_date)?.forma ?? '');
  /** Decyzja, jeśli dalej obowiązuje; inaczej koszt czeka. Wołaj tylko dla kosztu, którego próg dotyczy. */
  const zDecyzji = (k: KosztDoProgu): StanZakupu => {
    const d = decyzje.get(k.id);
    return d && !nieaktualna(k, d) && groszeZBazy(d.srodek_trwaly_brutto) === groszeZBazy(k.gross_amount) ? d.srodek_trwaly : 'czeka';
  };
  const zPozycjami = [...new Set([...drogie, ...zakupy].flatMap((k) => k.ksef_invoice_id ?? []))];
  const pozycje = zPozycjami.length === 0 ? new Map<string, never>() : await pozycjeKsef(client, tenantId, zPozycjami);
  const powyzejProgu = (k: KosztDoProgu) => rzecz(k) && ponadProg(k, k.ksef_invoice_id === null ? pozycjeZdjecia(k.ocr_extracted_data) : pozycje.get(k.ksef_invoice_id) ?? null);
  /**
   * Bez formy (moduł wyłączony, brak ustawień) nowego kosztu nie wstrzymujemy, ale zapisana decyzja „środek trwały” zostaje:
   * inaczej wyłączenie modułu po cichu wpisałoby cenę z powrotem w koszty. Korekta takiego zakupu bez własnej decyzji idzie za nim.
   */
  const stan = (k: KosztDoProgu): StanZakupu | null => {
    if (!wersjaNa(profil, k.issue_date)) return decyzje.get(k.id)?.srodek_trwaly === 'srodek_trwaly' ? 'srodek_trwaly' : null;
    return zKpir(k) ? zDecyzji(k) : null;
  };
  const wstrzymany = (z: KosztDoProgu) => powyzejProgu(z) && ['czeka', 'srodek_trwaly'].includes(stan(z) ?? '');
  // Decyzja przy koszcie, który nie jest ani zakupem powyżej progu, ani korektą wstrzymanego zakupu, nic nie zmienia.
  const wynik = new Map<string, { stan: StanZakupu; korekta: boolean }>();
  for (const k of new Set([...drogie, ...mozeKorekta])) {
    const korekta = jestKorekta(k) && wczesniejszeTegoSprzedawcy(k).some(wstrzymany);
    const s = stan(k) ?? (korekta && !wersjaNa(profil, k.issue_date) && !decyzje.has(k.id) ? 'srodek_trwaly' : null);
    if (!s) continue;
    if (korekta || powyzejProgu(k)) wynik.set(k.id, { stan: s, korekta });
  }
  return wynik;
}

const ujemny = (k: KosztDoProgu) => (groszeZBazy(k.gross_amount) ?? 0) < 0;

/** Czy decyduje biuro: ta sama funkcja co przy samochodzie z UE (00258), bo to samo biuro ma dostęp do firmy. */
async function decydujeBiuro(client: unknown, tenantId: string): Promise<boolean> {
  const { data, error } = await (client as { rpc(n: string, a: object): PromiseLike<{ data: unknown; error: { message: string } | null }> }).rpc('pojazd_z_ue_zamyka_biuro', { p_tenant: tenantId });
  if (error || typeof data !== 'boolean') throw new Error(`Nie można odczytać biura firmy: ${error?.message ?? 'zła odpowiedź'}`);
  return data;
}

/** Koszty do KPiR bez czekających i bez środków trwałych, a czekające osobno, każdy z powodem. */
export async function kosztyBezSrodkow<T extends KosztDoProgu & { document_number: string | null }>(
  client: unknown,
  tenantId: string,
  koszty: readonly T[],
  wersje?: readonly WersjaProfilu[],
): Promise<{ koszty: T[]; braki: { dzien: string; dokument: string; komunikat: string }[] }> {
  const stany = await srodkiTrwale(client, tenantId, koszty, wersje);
  const czekaja = koszty.filter((k) => stany.get(k.id)?.stan === 'czeka');
  const zBiurem = czekaja.length > 0 && (await decydujeBiuro(client, tenantId));
  return {
    koszty: koszty.filter((k) => (stany.get(k.id)?.stan ?? 'zwykly_koszt') === 'zwykly_koszt'),
    braki: czekaja.map((k) => {
      const dokument = k.document_number?.trim() || 'bez numeru';
      return { dzien: k.issue_date, dokument, komunikat: powodSrodkaTrwalego({ data: k.issue_date, dokument, korekta: stany.get(k.id)?.korekta }, zBiurem) };
    }),
  };
}

/** Kto decyduje o tym koszcie: `srodek_trwaly_prawo` (00268), ta sama reguła co przy zapisie decyzji. */
async function czytajPrawo(client: unknown, expenseId: string): Promise<{ ma_biuro: boolean; moze: boolean }> {
  const { data, error } = await (client as { rpc(n: string, a: object): PromiseLike<{ data: unknown; error: { message: string } | null }> }).rpc('srodek_trwaly_prawo', { p_expense_id: expenseId });
  const prawo = Array.isArray(data) ? (data[0] as { ma_biuro: boolean; moze: boolean } | undefined) : undefined;
  if (error || !prawo) throw new Error(error?.message ?? 'zła odpowiedź');
  return prawo;
}

/** Karta przy jednym koszcie; `null`: próg go nie dotyczy. `blad`: nie wiadomo, więc ekran to mówi. */
export async function czytajDecyzjePrzyKoszcie(client: unknown, tenantId: string, koszt: KosztDoProgu & { is_deductible: boolean }): Promise<DecyzjaPrzyKoszcie | 'blad' | null> {
  if (!koszt.is_deductible) return null;
  try {
    const wynik = (await srodkiTrwale(client, tenantId, [koszt])).get(koszt.id);
    if (!wynik) return null;
    const prawo = await czytajPrawo(client, koszt.id);
    return { ...wynik, brutto: Number(koszt.gross_amount), maBiuro: prawo.ma_biuro, moze: prawo.moze };
  } catch (e) {
    console.error('[koszty] środek trwały:', e instanceof Error ? e.message : e);
    return 'blad';
  }
}

type KosztPrzyZapisie = KosztDoProgu & { is_deductible: boolean };
const zmienionoKategorie = (a: KosztPrzyZapisie, b: KosztPrzyZapisie) => (['category_label', 'kpir_column', 'categorization_method'] as const).some((p) => a[p] !== b[p]) ||
  (['seller_name', 'seller_nip'] as const).some((p) => (a[p] ?? '').trim() !== (b[p] ?? '').trim()); // reguła firmy jest po sprzedawcy
const zmienionoKwoty = (a: KosztPrzyZapisie, b: KosztPrzyZapisie) =>
  (['net_amount', 'vat_amount', 'gross_amount', 'vat_deductible_amount'] as const).some((p) => groszeZBazy(a[p]) !== groszeZBazy(b[p])) ||
  a.document_type !== b.document_type || a.issue_date !== b.issue_date || JSON.stringify(a.ocr_extracted_data) !== JSON.stringify(b.ocr_extracted_data);

/** Kwoty dalej w walucie dokumentu: bez kursu i bez złotych potwierdzonych przez klienta. */
function bezZlotych(k: KosztDoProgu): boolean {
  const slad = (k.ocr_extracted_data ?? {}) as { currency?: unknown; fx?: unknown; pln_confirmation?: unknown };
  return typeof slad.currency === 'string' && slad.currency.trim().toUpperCase() !== 'PLN' && !slad.fx && !slad.pln_confirmation;
}

/**
 * Kategoria wybrana przez człowieka zwalnia koszt z pytania, a niższa kwota albo data z 2026 r. wyprowadza go spod progu. Dlatego
 * kategorię, datę i kwoty kosztu powyżej progu zmienia tylko osoba, która o nim decyduje; liczy się koszt przed zapisem i po nim.
 * Oddaje zdanie odmowy albo `null`. Tę samą regułę ma baza (`guard_fixed_asset_expense`, 00289), ale koszt z KSeF zapisuje się
 * kluczem serwera, więc baza nie widzi, kto go zmienia. Kategoria od automatu nikogo nie zwalnia. Usunięcia
 * pilnuje sama baza, bo kosztu z KSeF nie usuwa nikt. Nieudany odczyt odmawia. Bez włączonego modułu reguły nie ma (tu i w bazie), a przełącznik
 * `SRODKI_TRWALE_WLACZONE` jej nie dotyczy: kategoria zmieniona przed włączeniem funkcji zwalniałaby koszt także po nim.
 */
export async function odmowaZmianyKosztu(baza: unknown, tenantId: string, przed: KosztPrzyZapisie, po: KosztPrzyZapisie): Promise<string | null> {
  const powyzej = (k: KosztDoProgu) => k.issue_date >= OD_DNIA && kwotaPonadProg(k) && !bezZlotych(k);
  const kwoty = powyzej(przed) && zmienionoKwoty(przed, po);
  const kategoria =
    powyzej(po) && !isAutoCategorized(po.categorization_method) && (zmienionoKategorie(przed, po) || zmienionoKwoty(przed, po) || (po.is_deductible && !przed.is_deductible));
  if (!kwoty && !kategoria) return null;
  try {
    const profil = await wersjeFirmy(baza as SupabaseClient, tenantId);
    if (![przed, po].some((k) => ['skala', 'liniowy'].includes(wersjaNa(profil, k.issue_date)?.forma ?? ''))) return null;
    const { ma_biuro, moze } = await czytajPrawo(baza, po.id);
    return moze ? null : `Kategorię, datę i kwoty kosztu powyżej 10 000 zł zmienia ${ma_biuro ? 'biuro rachunkowe' : 'właściciel albo administrator firmy'}, bo od tego może zależeć, czy to środek trwały.`;
  } catch (e) {
    console.error('[koszty] prawo do zmiany kosztu:', e instanceof Error ? e.message : e);
    return 'Nie udało się sprawdzić, kto zmienia koszt powyżej 10 000 zł. Spróbuj ponownie za chwilę.';
  }
}
