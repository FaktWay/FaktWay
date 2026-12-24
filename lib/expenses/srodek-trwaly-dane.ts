/**
 * Zakup rzeczy droższej niż 10 000 zł (Z-106, R-0093-v3; art. 22d ust. 1 i art. 22f ustawy o PIT).
 *
 * Środek trwały droższy niż próg trafia do ewidencji środków trwałych, a kosztem są odpisy. Program
 * nie odróżni go od zwykłego kosztu, więc do decyzji trzyma cenę poza KPiR, a miesiąc ma „brak”.
 * VAT do odliczenia od tej decyzji nie zależy. Decyzja stoi w `pojazdy_z_ue` (00268), a to, czy koszt
 * czeka, liczy się przy każdym odczycie z formy opodatkowania, kwoty, kolumny i kategorii.
 *
 * Poza `lib/ksiegowosc`, jak `pojazd-z-ue.ts`: korzystają z tego też raport KPiR, eksport i Pulpit.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { DECYZJE, powodSrodkaTrwalego, type Decyzja, type DecyzjaPrzyKoszcie, type StanZakupu } from '@/lib/expenses/srodek-trwaly';
import { groszeZBazy } from '@/lib/import/bank/ekran';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';
import { czytajWersjeProfilu, wersjaNa, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { readAllById } from '@/lib/pagination/keyset';

/** Art. 22d ust. 1 ustawy o PIT: do 10 000 zł włącznie wydatek może być od razu kosztem. */
const PROG_GR = 1_000_000;
/** Koszty wystawione wcześniej liczą się jak dotąd (zakres zadania Z-106). */
const OD_DNIA = '2027-01-01';

/** Kolumny KPiR bez środków trwałych: 10 to towary i materiały, 12 to wynagrodzenia. */
const KOLUMNY_BEZ_RZECZY = new Set(['col_10', 'col_12']);
/** Kategorie, które rzeczą nie są (nazwy z formularza kosztu i `lib/categorization/heuristics.ts`). Inna nazwa albo jej brak czeka. */
const KATEGORIE_BEZ_RZECZY = new Set([
  'paliwo', 'media', 'energia', 'telekomunikacja', 'marketing', 'podróże służbowe', 'reprezentacja',
  'usługi obce', 'usługi finansowe', 'czynsz', 'wynagrodzenia',
]);

type Kwota = number | string | null;
export interface KosztDoProgu {
  id: string;
  issue_date: string;
  net_amount: Kwota;
  gross_amount: Kwota;
  kpir_column: string | null;
  category_label: string | null;
  ksef_invoice_id: string | null;
  ocr_extracted_data: unknown;
}
interface PozycjaKsef {
  id: string;
  invoice_id: string;
  net_amount: Kwota;
  vat_amount: Kwota;
  gross_amount: Kwota;
  quantity: Kwota;
  unit: string | null;
}
/** Wartość pozycji w groszach (`null`: nieczytelna) i liczba sztuk, na którą się dzieli. */
type Pozycja = { gr: number | null; sztuk: number };

/** Sztuki tylko z jednostki, która liczy rzeczy: 100 m² podłogi to nie sto rzeczy. */
function sztuk(p: PozycjaKsef): number {
  const ile = Number(p.quantity ?? 1);
  return /^(szt|pcs|kpl)/i.test(p.unit?.trim() ?? '') && Number.isInteger(ile) && ile > 1 ? ile : 1;
}

function pozycjaKsef(p: PozycjaKsef, brutto: boolean): Pozycja {
  const netto = groszeZBazy(p.net_amount);
  if (!brutto) return { gr: netto, sztuk: sztuk(p) };
  const vat = groszeZBazy(p.vat_amount);
  return { gr: groszeZBazy(p.gross_amount) ?? (netto === null || vat === null ? null : netto + vat), sztuk: sztuk(p) };
}

/** Pozycje ze zdjęcia mają tylko brutto, więc przy różnych stawkach VAT nie wiadomo, ile z nich to netto. Jednostki nie ma, więc sztuk też nie. */
function pozycjeZdjecia(odczyt: unknown, brutto: boolean): { pozycje: Pozycja[]; sumaGr: number | null } {
  const o = (typeof odczyt === 'object' && odczyt !== null ? odczyt : {}) as { line_items?: unknown; gross_amount?: unknown; vat_rate?: unknown };
  if (!Array.isArray(o.line_items) || (!brutto && o.vat_rate === 'mixed')) return { pozycje: [], sumaGr: null };
  return { pozycje: o.line_items.map((p: { gross?: unknown } | null) => ({ gr: groszeZBazy(p?.gross), sztuk: 1 })), sumaGr: groszeZBazy(o.gross_amount) };
}

/**
 * Czy cena najdroższej rzeczy przekracza próg: liczy się jedna rzecz, nie suma faktury. Cena to udział pozycji
 * w sumie razy kwota kosztu w złotych, więc działa też po przeliczeniu waluty; porównanie na liczbach
 * całkowitych, bez zaokrągleń. Gdy pozycje nie składają się na sumę dokumentu (do grosza na pozycję) albo jest
 * wśród nich rabat, liczy się cały dokument: lepiej zapytać niż wpisać cenę w koszty.
 */
function ponadProg(k: KosztDoProgu, brutto: boolean, zKsef: readonly PozycjaKsef[]): boolean {
  const caloscGr = groszeZBazy(brutto ? k.gross_amount : k.net_amount);
  if (caloscGr === null) return true;
  if (caloscGr <= PROG_GR) return false;
  const { pozycje, sumaGr } = k.ksef_invoice_id ? { pozycje: zKsef.map((p) => pozycjaKsef(p, brutto)), sumaGr: caloscGr } : pozycjeZdjecia(k.ocr_extracted_data, brutto);
  const razem = pozycje.reduce((s, p) => s + (p.gr ?? 0), 0);
  if (pozycje.length === 0 || sumaGr === null || pozycje.some((p) => p.gr === null || p.gr <= 0) || Math.abs(razem - sumaGr) > pozycje.length) return true;
  return pozycje.some((p) => caloscGr * p.gr! > PROG_GR * razem * p.sztuk);
}

const czyRzecz = (k: KosztDoProgu) =>
  !KOLUMNY_BEZ_RZECZY.has(k.kpir_column ?? '') && !KATEGORIE_BEZ_RZECZY.has((k.category_label ?? '').trim().toLowerCase());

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
 * zmianie koszt czeka od nowa. „Środek trwały” zostaje do zmiany decyzji.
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
  const dotyczy = drogie.filter((k) => ['skala', 'liniowy'].includes(wersjaNa(profil, k.issue_date)?.forma ?? ''));
  const wynik = new Map<string, StanZakupu>();
  const otwarte: KosztDoProgu[] = [];
  for (const k of dotyczy) {
    const d = decyzje.get(k.id);
    if (d && (d.srodek_trwaly === 'srodek_trwaly' || groszeZBazy(d.srodek_trwaly_brutto) === groszeZBazy(k.gross_amount))) wynik.set(k.id, d.srodek_trwaly);
    else if (czyRzecz(k)) otwarte.push(k);
  }
  if (otwarte.length === 0) return wynik;

  const [podstawa, pozycje] = await Promise.all([
    readTenantVatExemption(client, tenantId),
    readAllByIdInList<PozycjaKsef>('pozycje faktur zakupu', otwarte.flatMap((k) => k.ksef_invoice_id ?? []), (ids, afterId, limit) => {
      let q = client.from('invoice_line_items').select('id, invoice_id, net_amount, vat_amount, gross_amount, quantity, unit').in('invoice_id', ids);
      if (afterId) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    }),
  ]);
  const brutto = isSubjectiveVatExemption(podstawa);
  for (const k of otwarte) {
    if (ponadProg(k, brutto, pozycje.filter((p) => p.invoice_id === k.ksef_invoice_id))) wynik.set(k.id, 'czeka');
  }
  return wynik;
}

/** Odmowa raportu i eksportu KPiR; powód jest w treści. */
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
    return { stan, maBiuro: prawo.ma_biuro, moze: prawo.moze };
  } catch (e) {
    console.error('[koszty] środek trwały:', e instanceof Error ? e.message : e);
    return 'blad';
  }
}
