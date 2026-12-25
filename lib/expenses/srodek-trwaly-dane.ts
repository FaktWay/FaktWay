/**
 * Zakup rzeczy droższej niż 10 000 zł (Z-106, R-0093-v3; art. 22d ust. 1 i art. 22f ustawy o PIT).
 *
 * Środek trwały droższy niż próg trafia do ewidencji środków trwałych, a kosztem są odpisy. Program
 * nie odróżni go od zwykłego kosztu, więc do decyzji trzyma cenę poza KPiR, a miesiąc ma „brak”.
 * VAT do odliczenia od tej decyzji nie zależy. Decyzja stoi w `pojazdy_z_ue` (00268), a to, czy koszt
 * czeka, liczy się przy każdym odczycie z formy opodatkowania, kwoty, kolumny i kategorii.
 *
 * Ten PR (Z-106, część 1) wstrzymuje koszt w księdze modułu: KPiR, JPK_PKPIR, zaliczka PIT i składka zdrowotna. Raport i eksport
 * KPiR, Pulpit i wyjątek w „Miesiącu klienta” dokłada część 2, dlatego plik jest poza `lib/ksiegowosc`, jak `pojazd-z-ue.ts`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { czyKorekta, type RodzajDokumentu } from '@/lib/biuro/korygowane-faktury';
import { czyReprezentacja, kpirCostAmount } from '@/lib/categorization/kpir-cost';
import { isAutoCategorized } from '@/lib/categorization/methods';
import { DECYZJE, powodSrodkaTrwalego, type Decyzja, type DecyzjaPrzyKoszcie, type StanZakupu } from '@/lib/expenses/srodek-trwaly';
import { groszeZBazy } from '@/lib/import/bank/ekran';
import { czytajWersjeProfilu, wersjaNa, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { readAllById } from '@/lib/pagination/keyset';

/** Art. 22d ust. 1 ustawy o PIT: do 10 000 zł włącznie wydatek może być od razu kosztem. */
const PROG_GR = 1_000_000;
/**
 * Od kiedy program pyta. To zakres zadania Z-106, a nie przepis: próg z art. 22d ust. 1 dotyczy też kosztów z 2026 r.,
 * a te dalej wchodzą do KPiR w całości, więc droższą rzecz z 2026 r. trzeba sprawdzić poza programem.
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

/** Pozycje ze zdjęcia mają tylko brutto, więc przy różnych stawkach VAT nie wiadomo, ile z nich to netto. */
function pozycjeZdjecia(odczyt: unknown, brutto: boolean): { pozycjeGr: (number | null)[]; sumaGr: number | null } {
  const o = (typeof odczyt === 'object' && odczyt !== null ? odczyt : {}) as { line_items?: unknown; gross_amount?: unknown; vat_rate?: unknown };
  if (!Array.isArray(o.line_items) || (!brutto && o.vat_rate === 'mixed')) return { pozycjeGr: [], sumaGr: null };
  return { pozycjeGr: o.line_items.map((p: { gross?: unknown } | null) => groszeZBazy(p?.gross)), sumaGr: groszeZBazy(o.gross_amount) };
}

/**
 * Czy cena najdroższej rzeczy przekracza próg. Kwota to ta, która weszłaby do KPiR (`kpirCostAmount`): netto u czynnego
 * podatnika VAT, brutto u zwolnionego, a VAT nieodliczony (np. połowa przy samochodzie) dolicza się do ceny. Dalej liczy się jedna rzecz, nie suma faktury. Cena to udział pozycji
 * w sumie razy kwota kosztu w złotych, więc działa też po przeliczeniu waluty; porównanie na liczbach
 * całkowitych, bez zaokrągleń. Cały dokument liczy się, gdy pozycje nie składają się na jego sumę (do grosza
 * na pozycję), jest wśród nich rabat albo pozycji nie ma: koszt wpisany ręcznie i faktura ze Skrzynki KSeF,
 * z której program zapisuje tylko sumy. Kilku tańszych pozycji, które razem są jedną rzeczą (części jednego serwera),
 * program nie rozpozna: faktura na 15 000 zł z dwiema rzeczami po 7 500 zł według Z-106 nie czeka.
 */
function ponadProg(k: KosztDoProgu): boolean {
  const caloscGr = groszeZBazy(kpirCostAmount(k));
  if (caloscGr === null) return true;
  if (caloscGr <= PROG_GR) return false;
  const { pozycjeGr, sumaGr } = pozycjeZdjecia(k.ocr_extracted_data, caloscGr === groszeZBazy(k.gross_amount));
  const razem = pozycjeGr.reduce<number>((s, gr) => s + (gr ?? 0), 0);
  if (pozycjeGr.length === 0 || sumaGr === null || pozycjeGr.some((gr) => gr === null || gr <= 0) || Math.abs(razem - sumaGr) > pozycjeGr.length) return true;
  // BigInt, bo iloczyn dwóch kwot w groszach przekracza 2^53 już przy fakturze na ok. 1 mln zł.
  return pozycjeGr.some((gr) => BigInt(caloscGr) * BigInt(gr!) > BigInt(PROG_GR) * BigInt(razem));
}

/**
 * Koszt, który rzeczą nie jest, nie czeka, ale tylko gdy powiedział to człowiek. Automat bierze kategorię ze słów na
 * fakturze, więc panele fotowoltaiczne bywają „Energią”, a sprzęt towarem. „Zgadza się” i opisanie kosztu bez zmiany
 * kategorii sprawy nie zamykają (kryterium Z-106), więc `is_reviewed` się nie liczy. Reguła firmy (`learned`) jest po
 * sprzedawcy, a nie po rzeczy, więc zwalnia tylko towary (kolumna 10, np. hurtownia) i wynagrodzenia (kolumna 12).
 * Reprezentacji KPiR nie bierze w ogóle, więc o nią nie pytamy.
 * Zakup samochodu z odczytu zdjęcia czeka mimo kategorii.
 */
function czyRzecz(k: KosztDoProgu): boolean {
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
  'is_deductible, ksef_invoice_id, seller_nip, seller_name, ocr_extracted_data';

/** Zakupy firmy powyżej progu bez względu na okres: korekta bywa w innym miesiącu albo roku niż zakup. */
async function drogieZakupyFirmy(client: SupabaseClient, tenantId: string): Promise<(KosztDoProgu & { is_deductible: boolean })[]> {
  return readAllById('zakupy powyżej 10 000 zł', (afterId, limit) => {
    let q = client.from('expenses').select(KOLUMNY_ZAKUPU).eq('tenant_id', tenantId).gte('issue_date', OD_DNIA).gt('gross_amount', PROG_GR / 100);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit) as unknown as PromiseLike<{ data: (KosztDoProgu & { is_deductible: boolean })[] | null; error: { message: string } | null }>;
  });
}

/** Po czym poznać tego samego sprzedawcę: NIP albo nazwa, bo zdjęcie bywa bez NIP. */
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
 * tej listy cena weszłaby w koszty. „Zwykły koszt” dotyczy kwoty, którą widziała decydująca osoba; po jej
 * zmianie koszt czeka od nowa. „Środek trwały” zostaje do zmiany decyzji.
 *
 * Korekta ceny jest osobnym kosztem, więc ma osobną decyzję. Czeka, gdy jest ujemna albo KSeF mówi, że to korekta,
 * a od tego sprzedawcy jest wcześniejszy zakup, który czeka albo jest środkiem trwałym. Późniejsza, inna decyzja przy
 * takim zakupie unieważnia decyzję przy korekcie, żeby jedna część ceny nie została w kosztach bez drugiej. Której faktury dotyczy,
 * program nie zgaduje: przy innej odpowiedzią jest „zwykły koszt”. Korekty podnoszącej cenę spoza KSeF (zdjęcie, wpis ręczny)
 * nie odróżnia od zwykłej faktury, bo koszt nie ma takiego rodzaju dokumentu.
 */
export async function srodkiTrwale(
  baza: unknown,
  tenantId: string,
  koszty: readonly KosztDoProgu[],
  wersje?: readonly WersjaProfilu[],
): Promise<ReadonlyMap<string, StanZakupu>> {
  const client = baza as SupabaseClient;
  const nowe = koszty.filter((k) => k.issue_date >= OD_DNIA);
  if (nowe.length === 0) return new Map();
  const zapisane = await readAllById<WierszDecyzji>('decyzje o środkach trwałych', (afterId, limit) => {
    // Nazwa tabeli bez typu: typy bazy przychodzą z produkcji po wgraniu 00268.
    let q = client.from('pojazdy_z_ue' as string).select('id, expense_id, srodek_trwaly, srodek_trwaly_brutto, srodek_trwaly_o').eq('tenant_id', tenantId).in('srodek_trwaly', DECYZJE);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const decyzje = new Map(zapisane.map((d) => [d.expense_id, d]));
  const doOceny = (k: KosztDoProgu) => decyzje.has(k.id) || (czyRzecz(k) && (groszeZBazy(k.gross_amount) ?? Infinity) > PROG_GR);
  const drogie = nowe.filter(doOceny);
  const mozeKorekta = nowe.filter((k) => czyRzecz(k) && (ujemny(k) || k.ksef_invoice_id !== null));
  const zakupy = mozeKorekta.length === 0 ? [] : (await drogieZakupyFirmy(client, tenantId)).filter((k) => doOceny(k) && (k.is_deductible || decyzje.get(k.id)?.srodek_trwaly === 'srodek_trwaly'));
  if (drogie.length === 0 && zakupy.length === 0) return new Map();

  const profil = wersje ?? (await wersjeFirmy(client, tenantId));
  const wczesniejszeTegoSprzedawcy = (k: KosztDoProgu) => {
    const tenSam = new Set(sprzedawca(k));
    return zakupy.filter((z) => z.id !== k.id && z.issue_date <= k.issue_date && sprzedawca(z).some((s) => tenSam.has(s)));
  };
  // Czasy z bazy mają jeden format i strefę, więc porównuje się je jak napisy.
  const nieaktualna = (k: KosztDoProgu, d: WierszDecyzji) =>
    korektaCeny(k) &&
    wczesniejszeTegoSprzedawcy(k).some((z) => {
      const przyZakupie = decyzje.get(z.id);
      return przyZakupie !== undefined && przyZakupie.srodek_trwaly !== d.srodek_trwaly && (przyZakupie.srodek_trwaly_o ?? '') > (d.srodek_trwaly_o ?? '');
    });
  const zKpir = (k: KosztDoProgu) => ['skala', 'liniowy'].includes(wersjaNa(profil, k.issue_date)?.forma ?? '');
  const stan = (k: KosztDoProgu): StanZakupu | null => {
    if (!zKpir(k)) return null;
    const d = decyzje.get(k.id);
    if (d && !nieaktualna(k, d) && (d.srodek_trwaly === 'srodek_trwaly' || groszeZBazy(d.srodek_trwaly_brutto) === groszeZBazy(k.gross_amount))) return d.srodek_trwaly;
    return czyRzecz(k) && ponadProg(k) ? 'czeka' : null;
  };
  const wynik = new Map<string, StanZakupu>();
  for (const k of drogie) {
    const s = stan(k);
    if (s) wynik.set(k.id, s);
  }

  const podejrzane = mozeKorekta.filter(
    (k) => !wynik.has(k.id) && zKpir(k) && wczesniejszeTegoSprzedawcy(k).some((z) => ['czeka', 'srodek_trwaly'].includes(stan(z) ?? '')),
  );
  const doSprawdzenia = podejrzane.flatMap((k) => (!ujemny(k) && k.ksef_invoice_id ? [k.ksef_invoice_id] : []));
  const korekty = doSprawdzenia.length === 0 ? new Set<string>() : await korektyKsef(client, tenantId, doSprawdzenia);
  for (const k of podejrzane) if (ujemny(k) || korekty.has(k.ksef_invoice_id ?? '')) wynik.set(k.id, 'czeka');
  return wynik;
}

const ujemny = (k: KosztDoProgu) => (groszeZBazy(k.gross_amount) ?? 0) < 0;
/** Sam zakup czeka tylko powyżej progu, więc czekający koszt do 10 000 zł brutto to korekta. */
const korektaCeny = (k: KosztDoProgu) => (groszeZBazy(k.gross_amount) ?? Infinity) <= PROG_GR;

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
  const czekaja = koszty.filter((k) => stany.get(k.id) === 'czeka');
  const zBiurem = czekaja.length > 0 && (await decydujeBiuro(client, tenantId));
  return {
    koszty: koszty.filter((k) => (stany.get(k.id) ?? 'zwykly_koszt') === 'zwykly_koszt'),
    braki: czekaja.map((k) => {
      const dokument = k.document_number?.trim() || 'bez numeru';
      return { dzien: k.issue_date, dokument, komunikat: powodSrodkaTrwalego({ data: k.issue_date, dokument, korekta: korektaCeny(k) }, zBiurem) };
    }),
  };
}

/** Karta przy jednym koszcie; `null`: próg go nie dotyczy. `blad`: nie wiadomo, więc ekran to mówi. */
export async function czytajDecyzjePrzyKoszcie(client: unknown, tenantId: string, koszt: KosztDoProgu & { is_deductible: boolean }): Promise<DecyzjaPrzyKoszcie | 'blad' | null> {
  if (!koszt.is_deductible) return null;
  try {
    const stan = (await srodkiTrwale(client, tenantId, [koszt])).get(koszt.id);
    if (!stan) return null;
    const { data, error } = await (client as { rpc(n: string, a: object): PromiseLike<{ data: unknown; error: { message: string } | null }> }).rpc('srodek_trwaly_prawo', { p_expense_id: koszt.id });
    const prawo = Array.isArray(data) ? (data[0] as { ma_biuro: boolean; moze: boolean } | undefined) : undefined;
    if (error || !prawo) throw new Error(error?.message ?? 'zła odpowiedź');
    return { stan, korekta: korektaCeny(koszt), brutto: Number(koszt.gross_amount), maBiuro: prawo.ma_biuro, moze: prawo.moze };
  } catch (e) {
    console.error('[koszty] środek trwały:', e instanceof Error ? e.message : e);
    return 'blad';
  }
}
