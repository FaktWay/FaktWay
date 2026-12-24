/**
 * Koszty okresu VAT (Z-078): które koszty z KSeF mają odliczenie w miesiącach pliku. Regułę trzyma `okresOdliczenia`
 * w `okres-vat.ts`, treści `lib/ksiegowosc/pytania-odliczenia.ts`; tu są odczyty. Koszty spoza KSeF i bez VAT do
 * odliczenia zostają w miesiącu wystawienia. Błąd odczytu rzuca: „nie wiem” to nie „bez pytania”.
 * Do VAT i pliku JPK_V7M podłączy je `fetchExpensesForExport` w części 2 Z-078, która jest odłożona. Do tego czasu woła je tylko test na bazie.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { klucz as numerKsef } from '@/lib/biuro/kontrola-jpk';
import { firmaMaBiuro } from '@/lib/biuro/widok-kwot';
import { monthRange, shiftMonth } from '@/lib/expenses/month';
import { todayInWarsaw, warsawMidnightIso } from '@/lib/format/warsaw-date';
import type { CorrectedInvoiceRef } from '@/lib/import/fa3-parser';
import {
  brakFakturyZKorekta,
  brakOdliczenia,
  odczytajOdpowiedzOdliczenia,
  otrzymanieZOdpowiedzi,
  pytanieRodzaju,
  RODZAJE_ODLICZENIA,
  uwagaOdliczenia,
  wplywZOdpowiedzi,
  type KosztWTresci,
  type OdpowiedzOdliczenia,
  type PytanieOdliczenia,
} from '@/lib/ksiegowosc/pytania-odliczenia';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import type { KsefEnvironment } from '@/types/ksef';

import { dniOdpowiedzi, okresOdliczenia, type KosztKsefWejscie, type OkresOdliczenia, type PytanieOOdliczenie } from './okres-vat';

export type WierszKosztu = Record<string, unknown> & { id: string; issue_date: string };

/** Pytania i uwagi miesiąca obok kwot; brak stoi przy samym koszcie (`odmowa`). */
export interface OdliczeniaOkresu {
  pytania: PytanieOdliczenia[];
  uwagi: string[];
}

interface Okres {
  periodStart: string;
  periodEnd: string;
}

/**
 * Koszty z KSeF wystawione przed okresem, których odliczenie może w nim być: z numerem nadanym od początku okresu
 * (także późniejszym, bo odpowiedź klienta cofa odliczenie) i z zapłatą w okresie albo w miesiącu przed nim (metoda
 * kasowa, przelew z końca miesiąca). To nadzbiór: dokładny wybór robi `wybierzKosztyOkresu`. Data wystawienia jest
 * z kosztu, nie z faktury: klient może ją przy koszcie poprawić, a miesiąc wystawienia liczy się wtedy z poprawionej.
 * `paid_at` to w bazie `DATE` (00177), polski dzień bez godziny, więc granice `gte` i `lte` obejmują cały okres.
 * Koszty z innego środowiska KSeF odrzuca `wybierzKosztyOkresu`.
 */
export async function kosztyKsefSprzedOkresu<T extends WierszKosztu>(
  supabase: SupabaseClient,
  tenantId: string,
  environment: KsefEnvironment,
  { periodStart, periodEnd }: Okres,
  kolumny: string,
): Promise<T[]> {
  const poczatek = warsawMidnightIso(periodStart).replace('.000Z', 'Z');
  const faktury = await readCompletePagesByKey<{ id: string }>('faktury z późniejszym numerem KSeF', ({ afterId, limit, count, head }) => {
    let q = supabase
      .from('invoices')
      .select('id', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('direction', 'incoming')
      .eq('ksef_status', 'accepted')
      .eq('ksef_environment', environment)
      // Bez zapisanej chwili dzień jest z numeru KSeF, więc taka faktura wchodzi zawsze.
      .or(`ksef_accepted_at.gte.${poczatek},ksef_accepted_at.is.null`);
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const zNumerem = await readAllByIdInList<T>('koszty z późniejszym numerem KSeF', faktury.map((f) => f.id), (values, afterId, limit) => {
    let q = supabase.from('expenses').select(kolumny).eq('tenant_id', tenantId).eq('is_deductible', true).lt('issue_date', periodStart).in('ksef_invoice_id', values);
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit) as unknown as PromiseLike<{ data: T[] | null; error: { message: string } | null }>;
  });
  const zZaplata = await readCompletePagesByKey<T>('koszty z KSeF zapłacone w okresie', ({ afterId, limit, count, head }) => {
    let q = supabase
      .from('expenses')
      .select(kolumny, count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('is_deductible', true)
      .not('ksef_invoice_id', 'is', null)
      .lt('issue_date', periodStart)
      .gte('paid_at', monthRange(shiftMonth(periodStart.slice(0, 7), -1)).from)
      .lte('paid_at', periodEnd);
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit) as unknown as PromiseLike<{ data: T[] | null; count: number | null; error: { message: string } | null }>;
  });
  return [...new Map([...zNumerem, ...zZaplata].map((w) => [w.id, w])).values()];
}

interface FakturaKosztu {
  id: string;
  ksef_number: string | null;
  ksef_accepted_at: string | null;
  ksef_environment: string | null;
  issue_date: string;
  seller_nip: string | null;
  /** Adnotacje z oryginału: import historii trzyma je na wierzchu `fa3_data`, skrzynka w `inboxContent` (Z-090). */
  adnotacje: unknown;
  adnotacje_skrzynki: unknown;
  /** Faktury, które poprawia korekta (Z-090), z tych samych dwóch miejsc. */
  poprawiane: unknown;
  poprawiane_skrzynki: unknown;
}

/**
 * Możliwe polskie dni nadania numeru. Bez zapisanej chwili dzień jest z numeru KSeF (NIP-RRRRMMDD-…), ale numer nie mówi,
 * w jakiej strefie jest ta data, więc przy ostatnim dniu miesiąca mógł to już być pierwszy dzień następnego. Pusto: nie wiadomo.
 */
function dniNumeru(f: FakturaKosztu): string[] {
  const chwila = f.ksef_accepted_at ? new Date(f.ksef_accepted_at) : null;
  if (chwila && !Number.isNaN(chwila.getTime())) return [todayInWarsaw(chwila)];
  const z = /^\d{10}-(\d{4})(\d{2})(\d{2})-/.exec(f.ksef_number ?? '');
  if (!z) return [];
  const miesiac = `${z[1]}-${z[2]}`;
  const dzien = `${miesiac}-${z[3]}`;
  return dzien === monthRange(miesiac).to ? [dzien, monthRange(shiftMonth(miesiac, 1)).from] : [dzien];
}

/** Miesiąc z samych danych, bez odpowiedzi. Dwa możliwe dni numeru dają kwotę tylko wtedy, gdy miesiąc wychodzi ten sam. */
function okresZDanych(wejscie: KosztKsefWejscie, dni: readonly string[]): OkresOdliczenia {
  const [pierwszy, drugi] = (dni.length > 0 ? dni : [null]).map((dzienNumeru) => okresOdliczenia({ ...wejscie, dzienNumeru }));
  if (!drugi || JSON.stringify(pierwszy) === JSON.stringify(drugi) || (pierwszy!.stan === 'bez_zaplaty' && drugi.stan === 'bez_zaplaty')) return pierwszy!;
  const miesiace = [pierwszy!, drugi].flatMap((o) => (o.stan === 'brak' ? o.miesiace : [o.miesiac]));
  return { stan: 'brak', powod: 'dzien_numeru', pytania: [], miesiace: [...new Set(miesiace)].sort() };
}

/** P_16: 1 metoda kasowa, 2 nie; wszystko inne (brak oryginału, zły zapis) to „nie wiadomo”. */
function metodaKasowa(f: FakturaKosztu): boolean | null {
  for (const a of [f.adnotacje, f.adnotacje_skrzynki]) {
    const p16 = a && typeof a === 'object' ? (a as { cashMethod?: unknown }).cashMethod : undefined;
    if (p16 === 1 || p16 === 2) return p16 === 1;
  }
  return null;
}

async function fakturyKosztow(supabase: SupabaseClient, tenantId: string, ids: readonly string[]): Promise<Map<string, FakturaKosztu>> {
  const wiersze = await readAllByIdInList<FakturaKosztu>('faktury KSeF kosztów', ids, (values, afterId, limit) => {
    let q = supabase
      .from('invoices')
      .select(
        'id, ksef_number, ksef_accepted_at, ksef_environment, issue_date, seller_nip, adnotacje:fa3_data->annotations, adnotacje_skrzynki:fa3_data->inboxContent->annotations, ' +
          'poprawiane:fa3_data->parsed->correctedInvoices, poprawiane_skrzynki:fa3_data->inboxContent->correctedInvoices',
      )
      .eq('tenant_id', tenantId)
      .in('id', values);
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit) as unknown as PromiseLike<{ data: FakturaKosztu[] | null; error: { message: string } | null }>;
  });
  return new Map(wiersze.map((f) => [f.id, f]));
}

interface KorektaKasowa {
  numer: string;
  /** Miesiąc numeru KSeF, czyli otrzymania; przy dwóch możliwych wcześniejszy. */
  miesiac: string;
  f: FakturaKosztu;
  poprawiane: CorrectedInvoiceRef[];
}

/** Czy korekta poprawia tę fakturę. Bez numeru KSeF na liście nie wiadomo, więc może to być każda faktura tego sprzedawcy, której nie wykluczają daty. */
function poprawia(k: KorektaKasowa, f: FakturaKosztu): boolean {
  if (k.f.seller_nip !== f.seller_nip || k.f.ksef_environment !== f.ksef_environment) return false;
  const mozeByc = (wystawiona?: string) => f.issue_date <= k.f.issue_date && (!wystawiona || wystawiona === f.issue_date);
  if (k.poprawiane.length === 0) return mozeByc();
  return k.poprawiane.some((r) => {
    if (r.ksefNumber) return f.ksef_number !== null && numerKsef(r.ksefNumber) === numerKsef(f.ksef_number);
    // Plik mówi, że poprawiana faktura numeru KSeF nie miała, więc nie jest to żaden koszt z KSeF.
    return !r.withoutKsefNumber && mozeByc(r.issueDate);
  });
}

/**
 * Korekty zmniejszające od sprzedawców z metodą kasową (także z nieznanym P_16), które mają już numer. Zmniejszenie idzie do okresu, w którym
 * odlicza się VAT z poprawianej faktury (art. 86 ust. 19a zdanie drugie), więc gdy ta jest zapłacona później niż przyszła
 * korekta, jej miesiąc też nie ma kwoty: bez tego odliczenie wyszłoby za wysokie.
 */
async function korektyKasowe(supabase: SupabaseClient, tenantId: string): Promise<KorektaKasowa[]> {
  type Wiersz = { id: string; document_number: string | null; ksef_invoice_id: string };
  const zmniejszajace = await readCompletePagesByKey<Wiersz>('korekty zmniejszające z KSeF', ({ afterId, limit, count, head }) => {
    let q = supabase
      .from('expenses')
      .select('id, document_number, ksef_invoice_id', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('is_deductible', true)
      .not('ksef_invoice_id', 'is', null)
      .lt('vat_deductible_amount', 0);
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const faktury = await fakturyKosztow(supabase, tenantId, zmniejszajace.map((k) => k.ksef_invoice_id));
  return zmniejszajace.flatMap((k) => {
    const f = faktury.get(k.ksef_invoice_id);
    // Z dwóch możliwych dni wcześniejszy: zatrzymuje o miesiąc więcej, nigdy mniej.
    const dzien = f ? dniNumeru(f)[0] : undefined;
    // Nieznane P_16 też się liczy: to może być korekta faktury z metodą kasową.
    if (!f || !dzien || metodaKasowa(f) === false) return [];
    const lista = [f.poprawiane, f.poprawiane_skrzynki].find((l) => Array.isArray(l) && l.length > 0) as CorrectedInvoiceRef[] | undefined;
    return [{ numer: k.document_number?.trim() || f.ksef_number || 'bez numeru', miesiac: dzien.slice(0, 7), f, poprawiane: lista ?? [] }];
  });
}

type Odpowiedzi = ReadonlyMap<string, unknown>;
const klucz = (pytanie: PytanieOOdliczenie, kosztId: string) => `${pytanie}:${kosztId}`;

async function czytajOdpowiedzi(supabase: SupabaseClient, tenantId: string, kosztIds: readonly string[]): Promise<Odpowiedzi> {
  type Wiersz = { id: string; rodzaj: string; dotyczy_id: string; odpowiedz: unknown };
  // `odpowiedzi_ksiegowe` dojdzie do types/database.ts po wgraniu 00260 (typy z produkcji).
  const wiersze = await readAllByIdInList<Wiersz>('odpowiedzi o odliczenie VAT', kosztIds, (values, afterId, limit) => {
    let q = supabase
      .from('odpowiedzi_ksiegowe')
      .select('id, rodzaj, dotyczy_id, odpowiedz')
      .eq('tenant_id', tenantId)
      .eq('dotyczy', 'koszt')
      .in('rodzaj', Object.values(RODZAJE_ODLICZENIA))
      .in('dotyczy_id', values);
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit) as unknown as PromiseLike<{ data: Wiersz[] | null; error: { message: string } | null }>;
  });
  return new Map(wiersze.flatMap((w) => {
    const pytanie = pytanieRodzaju(w.rodzaj);
    return pytanie ? [[klucz(pytanie, w.dotyczy_id), w.odpowiedz] as const] : [];
  }));
}

const dzien = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

/** Koszty okresu z powodem odmowy (gdy miesiąca nie wiadomo), pytania i uwagi. `koszty`: wystawione w okresie i dobrane sprzed niego. */
export async function wybierzKosztyOkresu<T extends WierszKosztu>(
  supabase: SupabaseClient,
  tenantId: string,
  environment: KsefEnvironment,
  { periodStart, periodEnd }: Okres,
  koszty: readonly T[],
): Promise<OdliczeniaOkresu & { koszty: { wiersz: T; odmowa: string | null }[] }> {
  const [od, doMiesiaca] = [periodStart.slice(0, 7), periodEnd.slice(0, 7)];
  const wOkresie = (miesiac: string) => miesiac >= od && miesiac <= doMiesiaca;
  const zKsef = koszty.filter((k) => typeof k.ksef_invoice_id === 'string' && Number(k.vat_deductible_amount ?? 0) !== 0);
  const faktury = await fakturyKosztow(supabase, tenantId, zKsef.map((k) => k.ksef_invoice_id as string));

  const obce = new Set<string>();
  const opisane = zKsef.flatMap((k) => {
    const f = faktury.get(k.ksef_invoice_id as string);
    if (!f) throw new Error(`koszt ${k.id}: nie ma faktury KSeF, z której powstał`);
    // Faktura ze środowiska testowego nie daje odliczenia na produkcji (i odwrotnie).
    if (f.ksef_environment !== environment) {
      obce.add(k.id);
      return [];
    }
    const dni = dniNumeru(f);
    const tresc: KosztWTresci = {
      id: k.id,
      numer: (typeof k.document_number === 'string' && k.document_number.trim()) || f.ksef_number || 'bez numeru',
      wystawienie: k.issue_date.slice(0, 10),
      dzienNumeru: dni[0] ?? null,
      zaplacono: dzien(k.paid_at),
    };
    const wejscie: KosztKsefWejscie = { ...tresc, metodaKasowa: metodaKasowa(f), zmniejsza: Number(k.vat_deductible_amount) < 0, wplyw: null, otrzymanie: null };
    return [{ k, f, tresc, wejscie, okres: okresZDanych(wejscie, dni) }];
  });

  const doPytania = opisane.filter(({ okres }) => okres.stan === 'brak' && okres.pytania.length > 0 && okres.miesiace.some(wOkresie));
  const zBiurem = doPytania.length > 0 && (await firmaMaBiuro(tenantId));
  const odpowiedzi: Odpowiedzi = doPytania.length > 0 && !zBiurem ? await czytajOdpowiedzi(supabase, tenantId, doPytania.map(({ k }) => k.id)) : new Map();

  const wynik: OdliczeniaOkresu & { koszty: { wiersz: T; odmowa: string | null }[] } = { koszty: [], pytania: [], uwagi: [] };
  const poId = new Map(opisane.map((o) => [o.k.id, o]));
  const kasowe: { indeks: number; f: FakturaKosztu; tresc: KosztWTresci; miesiac: string }[] = [];
  for (const wiersz of koszty) {
    if (obce.has(wiersz.id)) continue;
    const o = poId.get(wiersz.id);
    if (!o) {
      if (wiersz.issue_date >= periodStart && wiersz.issue_date <= periodEnd) wynik.koszty.push({ wiersz, odmowa: null });
      continue;
    }
    const { tresc } = o;
    let { okres, wejscie } = o;
    const zDat = okres;
    if (zDat.stan === 'brak' && zDat.pytania.length > 0 && zDat.miesiace.some(wOkresie) && !zBiurem) {
      const odczytaj = (p: PytanieOOdliczenie): OdpowiedzOdliczenia | null => {
        const w = dniOdpowiedzi(tresc, p) ? odczytajOdpowiedzOdliczenia(p, tresc, odpowiedzi.get(klucz(p, wiersz.id))) : null;
        return w?.ok ? w.odpowiedz : null;
      };
      const [wplyw, otrzymanie] = [odczytaj('wplyw'), odczytaj('otrzymanie')];
      wejscie = { ...wejscie, wplyw: wplywZOdpowiedzi(wplyw), otrzymanie: otrzymanieZOdpowiedzi(otrzymanie) };
      okres = okresOdliczenia(wejscie);
      // Pytanie z samych danych stoi także po odpowiedzi, przy miesiącu wyniku i numeru albo przelewu, żeby dało się ją zmienić.
      const zrodlo = { wplyw: tresc.zaplacono, otrzymanie: tresc.dzienNumeru };
      for (const pytanie of zDat.pytania) {
        const odpowiedz = pytanie === 'wplyw' ? wplyw : otrzymanie;
        // Druga odpowiedź rozstrzygnęła miesiąc: to pytanie niczego już nie zmienia.
        if (!odpowiedz && !(okres.stan === 'brak' && okres.pytania.includes(pytanie))) continue;
        const miesiace = okres.stan === 'brak' ? okres.miesiace : [okres.miesiac, zrodlo[pytanie]!.slice(0, 7)];
        if (miesiace.some(wOkresie)) wynik.pytania.push({ pytanie, koszt: tresc, odpowiedz, miesiace });
      }
    }
    if (okres.stan === 'brak') {
      if (okres.miesiace.some(wOkresie)) wynik.koszty.push({ wiersz, odmowa: brakOdliczenia(tresc, okres, zBiurem) });
      continue;
    }
    if (okres.stan === 'miesiac' && wOkresie(okres.miesiac)) {
      if (wejscie.metodaKasowa && !wejscie.zmniejsza) kasowe.push({ indeks: wynik.koszty.length, f: o.f, tresc, miesiac: okres.miesiac });
      wynik.koszty.push({ wiersz, odmowa: null });
    }
    const uwaga = uwagaOdliczenia(tresc, okres, wejscie);
    if (uwaga && [okres.miesiac, ...(okres.stan === 'miesiac' ? [tresc.dzienNumeru!.slice(0, 7)] : [])].some(wOkresie)) wynik.uwagi.push(uwaga);
  }
  if (kasowe.length > 0) {
    const korekty = await korektyKasowe(supabase, tenantId);
    for (const { indeks, f, tresc, miesiac } of kasowe) {
      const korekta = korekty.find((x) => x.miesiac < miesiac && poprawia(x, f));
      if (korekta) wynik.koszty[indeks]!.odmowa = brakFakturyZKorekta(tresc, korekta.numer);
    }
  }
  // Bez odpowiedzi stoją pierwsze, potem według daty wystawienia.
  wynik.pytania.sort((a, b) => Number(a.odpowiedz !== null) - Number(b.odpowiedz !== null) || a.koszt.wystawienie.localeCompare(b.koszt.wystawienie) || a.koszt.id.localeCompare(b.koszt.id));
  return wynik;
}
