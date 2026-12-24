/**
 * Zakup rzeczy droższej niż 10 000 zł (Z-106, R-0093-v3; art. 22d ust. 1 i art. 22f ustawy o PIT).
 *
 * Środek trwały droższy niż próg trafia do ewidencji środków trwałych, a kosztem są odpisy. Program
 * nie odróżni go od zwykłego kosztu, więc do decyzji trzyma cenę poza KPiR, a miesiąc ma „brak”.
 * VAT do odliczenia od tej decyzji nie zależy. Decyzja stoi w `pojazdy_z_ue` (00268), a to, czy koszt
 * czeka, liczy się przy każdym odczycie z formy opodatkowania, kwoty, kolumny i kategorii.
 *
 * Poza `lib/ksiegowosc`, jak `pojazd-z-ue.ts`: korzystają z tego też raport i eksport KPiR, Pulpit i „Miesiąc klienta”.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { kpirCostAmount } from '@/lib/categorization/kpir-cost';
import { DECYZJE, powodSrodkaTrwalego, type Decyzja, type DecyzjaPrzyKoszcie, type StanZakupu } from '@/lib/expenses/srodek-trwaly';
import { groszeZBazy } from '@/lib/import/bank/ekran';
import { czytajWersjeProfilu, wersjaNa, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { readAllById } from '@/lib/pagination/keyset';

/** Art. 22d ust. 1 ustawy o PIT: do 10 000 zł włącznie wydatek może być od razu kosztem. */
const PROG_GR = 1_000_000;
/** Koszty wystawione wcześniej liczą się jak dotąd (zakres zadania Z-106). */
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
 * z której program zapisuje tylko sumy. Lepiej zapytać niż wpisać cenę w koszty.
 */
function ponadProg(k: KosztDoProgu): boolean {
  const caloscGr = groszeZBazy(kpirCostAmount(k));
  if (caloscGr === null) return true;
  if (caloscGr <= PROG_GR) return false;
  const { pozycjeGr, sumaGr } = pozycjeZdjecia(k.ocr_extracted_data, caloscGr === groszeZBazy(k.gross_amount));
  const razem = pozycjeGr.reduce<number>((s, gr) => s + (gr ?? 0), 0);
  if (pozycjeGr.length === 0 || sumaGr === null || pozycjeGr.some((gr) => gr === null || gr <= 0) || Math.abs(razem - sumaGr) > pozycjeGr.length) return true;
  return pozycjeGr.some((gr) => caloscGr * gr! > PROG_GR * razem);
}

/** Kategorię nadaje też automat (słowo „diesel” na fakturze za samochód to „Paliwo”), więc zakup samochodu z odczytu zdjęcia czeka mimo niej. */
function czyRzecz(k: KosztDoProgu): boolean {
  if (KOLUMNY_BEZ_RZECZY.has(k.kpir_column ?? '')) return false;
  const samochod = (k.ocr_extracted_data as { vehicle_purchase?: unknown } | null)?.vehicle_purchase === true;
  const kategoria = (k.category_label ?? '').trim().toLowerCase();
  // Od „reprezentacj” zaczyna się każda kategoria, którą księga i tak pomija (`czyReprezentacja` w kpir-dane.ts).
  return samochod || !(KATEGORIE_BEZ_RZECZY.has(kategoria) || kategoria.startsWith('reprezentacj'));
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
}

/**
 * Koszty, których dotyczy próg: czekające i rozstrzygnięte. Reszta liczy się jak zawsze. Podaj koszty z KPiR
 * (`is_deductible`) bez samochodów z innego kraju UE; wołaj po ich odczycie. Błąd odczytu rzuca, bo bez
 * tej listy cena weszłaby w koszty. „Zwykły koszt” dotyczy kwoty, którą widziała decydująca osoba; po jej
 * zmianie koszt czeka od nowa. „Środek trwały” zostaje do zmiany decyzji. Korekta zmniejszająca cenę jest osobnym,
 * ujemnym kosztem i liczy się jak dotąd: czy ma iść za decyzją o środku trwałym, rozstrzyga planista (postęp Z-106).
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
    let q = client.from('pojazdy_z_ue' as string).select('id, expense_id, srodek_trwaly, srodek_trwaly_brutto').eq('tenant_id', tenantId).in('srodek_trwaly', DECYZJE);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const decyzje = new Map(zapisane.map((d) => [d.expense_id, d]));
  const drogie = nowe.filter((k) => decyzje.has(k.id) || (czyRzecz(k) && (groszeZBazy(k.gross_amount) ?? Infinity) > PROG_GR));
  if (drogie.length === 0) return new Map();

  const profil = wersje ?? (await wersjeFirmy(client, tenantId));
  // Bez formy (moduł wyłączony, brak ustawień) nowego kosztu nie wstrzymujemy, ale zapisana decyzja „środek trwały” zostaje:
  // inaczej wyłączenie modułu po cichu wpisałoby cenę z powrotem w koszty.
  const dotyczy = drogie.filter((k) => {
    const forma = wersjaNa(profil, k.issue_date)?.forma;
    return forma === undefined ? decyzje.get(k.id)?.srodek_trwaly === 'srodek_trwaly' : forma !== 'ryczalt';
  });
  const wynik = new Map<string, StanZakupu>();
  const otwarte: KosztDoProgu[] = [];
  for (const k of dotyczy) {
    const d = decyzje.get(k.id);
    if (d && (d.srodek_trwaly === 'srodek_trwaly' || groszeZBazy(d.srodek_trwaly_brutto) === groszeZBazy(k.gross_amount))) wynik.set(k.id, d.srodek_trwaly);
    else if (czyRzecz(k)) otwarte.push(k);
  }
  for (const k of otwarte) if (ponadProg(k)) wynik.set(k.id, 'czeka');
  return wynik;
}

/** Odmowa eksportu KPiR; powód jest w treści. */
export class SrodekTrwalyError extends Error {
  constructor(powod: string) {
    super(powod);
    this.name = 'SrodekTrwalyError';
  }
}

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
      return { dzien: k.issue_date, dokument, komunikat: powodSrodkaTrwalego({ data: k.issue_date, dokument }, zBiurem) };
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
    return { stan, brutto: Number(koszt.gross_amount), maBiuro: prawo.ma_biuro, moze: prawo.moze };
  } catch (e) {
    console.error('[koszty] środek trwały:', e instanceof Error ? e.message : e);
    return 'blad';
  }
}
