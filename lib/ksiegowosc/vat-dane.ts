/**
 * Dane ekranu VAT (plan księgowości JDG, K6): sprzedaż i koszty miesiąca
 * z tego samego odczytu co eksport JPK_V7M (`fetchInvoicesForExport`), ale
 * klientem z sesji, więc przez RLS firmy. Kwoty liczy `vat.ts`.
 *
 * Sprzedaż jest w miesiącu sprzedaży, nie wystawienia (Z-072, reguły R-0019-v3
 * i R-0101-v1); miesiąc faktury wybiera jedno miejsce, `lib/exports/okres-vat.ts`.
 *
 * Nadwyżka z poprzedniej deklaracji (P_39): P_62 deklaracji za poprzedni
 * miesiąc przyjętej przez MF z FaktWay, a bez niej kwota wpisana przez
 * klienta (z deklaracji złożonej poza FaktWay; także 0 zł), a bez niej P_62
 * rozliczenia VAT za poprzedni miesiąc zatwierdzonego w „Ten miesiąc” (K7.1),
 * a bez niego P_39 z zatwierdzonego rozliczenia VAT tego miesiąca (kwota
 * wpisana przy zatwierdzeniu). Poprzedni miesiąc ma pierwszeństwo przed
 * migawką tego: jego korekta zmienia P_39, więc ten miesiąc dostaje nową
 * wersję. Gdy poprzedni miesiąc rozliczyło biuro, które potem odeszło (Z-132),
 * jego deklaracja mogła mieć inne P_62 niż dawna wersja klienta, więc ta wersja
 * się nie liczy. Zatwierdzona nadwyżka liczy się też tylko wtedy, gdy ta strona
 * dalej podaje kwotę za poprzedni miesiąc (Z-141): po zatwierdzeniu mógł dojść
 * dokument, przez który kwoty już nie ma. Bez żadnej z nich kwot nie ma
 * (fail-closed): zgadnięte 0 zł zawyżyłoby VAT do wpłaty.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { brakVatOdBiura, VAT_POLICZYLO_BIURO } from '@/lib/biuro/widok-kwot';
import { fetchInvoicesForExport, type FetchedInvoiceData } from '@/lib/exports/data-fetcher';
import { SpornaKorektaVatError } from '@/lib/exports/okres-vat';
import { exportScopeFor } from '@/lib/exports/export-scope';
import { odmowaPlikuJpkV7m } from '@/lib/exports/jpk-v7m-generator';
import { KsefExpenseCurrencyNotSupportedError } from '@/lib/expenses/ksef-currency-review';
import { PodejrzanyDubelError, ZdublowanyKosztError, type ParaKosztow } from '@/lib/expenses/jeden-koszt-dokumentu';
import { KosztBezPotwierdzonychZlotychError } from '@/lib/expenses/ocr-currency-review';
import { monthLabel, monthRange, shiftMonth } from '@/lib/expenses/month';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';
import { AcceptedInvoiceEnvironmentIncompleteError } from '@/lib/ksef/accounting-provenance';
import type { createAdminClient } from '@/lib/supabase/admin';

import { PojazdZUeError } from '@/lib/expenses/pojazd-z-ue';
import { ZakupZZagranicyError, zdanieDlaZwolnionej } from '@/lib/expenses/zakup-z-zagranicy';
import { vatMiesiaca, type VatMiesiaca } from './vat';
import { czytajWpisyKpir, czytajWpisyReczne, NAZWY_RODZAJOW_WPISU, type RodzajWpisu } from './wpisy-reczne';
import { srodowiskoMf } from './wysylka-jpk/certyfikaty';
import { czytajWysylki, nadwyzkaPrzyjetej, type Wysylka } from './wysylka-jpk/zapis';

export type ZrodloNadwyzki = 'mf' | 'klient' | 'zatwierdzone' | 'ten_miesiac';

/** Miesiąc bez kwoty VAT i zdanie strony VAT, które to mówi (z numerem dokumentu, gdy jest). */
export interface PowodNadwyzki {
  miesiac: string;
  tresc: string;
}

export type DaneVat =
  | {
      ok: true;
      miesiac: string;
      dane: FetchedInvoiceData;
      /** P_39 w pełnych złotych i skąd jest; null: nieznana, kwot nie ma. */
      nadwyzka: { zl: number; zrodlo: ZrodloNadwyzki } | null;
      /** Z-141: nadwyżka jest nieznana, bo miesiąc, z którego by pochodziła, nie ma już kwoty; do `brakNadwyzki`. */
      powodNadwyzki?: PowodNadwyzki;
      wynik: VatMiesiaca | null;
      /** Kwota jest, ale pliku JPK_V7M nie będzie (Z-131): powód z numerem faktury, zamiast formularza pliku i wysyłki. */
      odmowaPliku?: string;
      /** Wysyłki za ten miesiąc, od najnowszej. */
      wysylki: Wysylka[];
    }
  | {
      ok: false;
      komunikat: string;
      /** Zwolnienie podmiotowe (art. 113): VAT nie dotyczy firmy, to nie błąd odczytu. */
      zwolniona?: true;
      /** O co zapytać, gdy zatrzymuje podejrzenie dubla kosztu (Z-077). */
      paryKosztow?: readonly ParaKosztow[];
    };

export const BLAD_ODCZYTU_VAT =
  'Nie udało się odczytać faktur, kosztów albo rozliczeń miesiąca, więc nie pokazujemy kwot VAT. Strona spróbuje ponownie przy następnym otwarciu.';

/** Stały stan, nie awaria: koszt z KSeF w walucie obcej czeka na przegląd kursu (jak w KPiR). */
export const KOMUNIKAT_WALUTA_VAT =
  'Część kosztów z KSeF jest w walucie obcej i czeka na przegląd kursu, więc kwot VAT teraz nie pokazujemy. Przegląd jest w Kosztach.';
export const KOMUNIKAT_SRODOWISKO_VAT =
  'Część przyjętych faktur z tego miesiąca nie ma zapisanego środowiska KSeF, więc kwot VAT nie liczymy, ' +
  'żeby nie pomieszać faktur testowych z prawdziwymi. Sprawdzimy to po zgłoszeniu w Pomocy.';

export async function czytajVat(
  client: SupabaseClient,
  tenantId: string,
  miesiac: string,
  /** P_39 wpisane przez klienta (pełne złote) albo null. */
  nadwyzkaKlienta: number | null,
): Promise<DaneVat> {
  const poprzedni = shiftMonth(miesiac, -1);
  const { from, to } = monthRange(miesiac);
  // FIR-01: zakres jak eksport JPK_V7M (cała sprzedaż z korektami i koszty).
  const scope = exportScopeFor('jpk_v7m');
  let zwolnienie: string | null;
  let odczyt: FetchedInvoiceData | PojazdZUeError | ZakupZZagranicyError | PodejrzanyDubelError | SpornaKorektaVatError;
  let zdanieZwolnionej: string | null;
  let wysylki: Wysylka[];
  let zatwierdzone: NadwyzkiZatwierdzone;
  let przychodyReczne: PrzychodReczny[];
  try {
    [zwolnienie, odczyt, wysylki, zatwierdzone, przychodyReczne] = await Promise.all([
      readTenantVatExemption(client, tenantId),
      fetchInvoicesForExport(
        {
          tenantId,
          periodStart: from,
          periodEnd: to,
          direction: scope.invoiceDirection,
          includeCorrections: scope.includeCorrections,
          includeExpenses: scope.includeExpenses,
          okresVat: true,
        },
        client as unknown as ReturnType<typeof createAdminClient>,
      ).catch((e: unknown) => {
        // Z-093 i Z-101: samochód z innego kraju UE albo zakup z zagranicy; najpierw jednak zwolnienie z VAT, które rozstrzyga niżej.
        // Z-077 i Z-076: tak samo podejrzenie dubla i korekta, której miesiąca VAT nie znamy, bo zwolnionej firmy o VAT nie pytamy.
        if (e instanceof PojazdZUeError || e instanceof ZakupZZagranicyError || e instanceof PodejrzanyDubelError || e instanceof SpornaKorektaVatError) return e;
        throw e;
      }),
      czytajWysylki(client, tenantId, [`${miesiac}-01`, `${poprzedni}-01`]),
      nadwyzkiZatwierdzone(client, tenantId, poprzedni, miesiac),
      czytajPrzychodyReczne(client, tenantId, from, to),
    ]);
    zdanieZwolnionej = isSubjectiveVatExemption(zwolnienie) ? await zdanieDlaZwolnionej(client, tenantId, from, to) : null;
  } catch (e) {
    if (e instanceof KsefExpenseCurrencyNotSupportedError) return { ok: false, komunikat: KOMUNIKAT_WALUTA_VAT };
    // FZ-042: koszt w walucie bez potwierdzonych złotych (numer i wyjście w treści).
    if (e instanceof KosztBezPotwierdzonychZlotychError) return { ok: false, komunikat: e.message };
    // FZ-022: ten sam dokument kosztu dwa razy (numer i wyjście w treści).
    if (e instanceof ZdublowanyKosztError) return { ok: false, komunikat: e.message };
    if (e instanceof AcceptedInvoiceEnvironmentIncompleteError) return { ok: false, komunikat: KOMUNIKAT_SRODOWISKO_VAT };
    Sentry.captureException(e, { tags: { area: 'ksiegowosc.vat' }, extra: { tenantId, miesiac } });
    return { ok: false, komunikat: BLAD_ODCZYTU_VAT };
  }
  if (isSubjectiveVatExemption(zwolnienie)) {
    const komunikat = 'Firma korzysta ze zwolnienia z VAT (art. 113), więc nie składa JPK_V7M.';
    return { ok: false, komunikat: zdanieZwolnionej ? `${komunikat} ${zdanieZwolnionej}` : komunikat, zwolniona: true };
  }
  if (odczyt instanceof PojazdZUeError || odczyt instanceof ZakupZZagranicyError || odczyt instanceof SpornaKorektaVatError) return { ok: false, komunikat: odczyt.message };
  if (odczyt instanceof PodejrzanyDubelError) return { ok: false, komunikat: odczyt.message, paryKosztow: odczyt.pary };
  const dane = odczyt;
  // F11-A1: sprzedaż z wpisów ręcznych (raport z kasy, inny dowód) nie ma
  // stawki VAT, a JPK_V7M jej nie wykazuje, więc kwoty VAT byłyby zaniżone.
  if (przychodyReczne.length > 0) {
    return { ok: false, komunikat: komunikatPrzychodowRecznych(miesiac, przychodyReczne) };
  }

  const srodowisko = srodowiskoMf();
  const zMf = srodowisko ? nadwyzkaPrzyjetej(wysylki, `${poprzedni}-01`, srodowisko) : null;
  if (zMf === null && nadwyzkaKlienta === null && zatwierdzone.poprzedni !== null) {
    try {
      if ((await brakVatOdBiura(tenantId, poprzedni)) === VAT_POLICZYLO_BIURO) zatwierdzone = { ...zatwierdzone, poprzedni: null };
    } catch (e) {
      Sentry.captureException(e, { tags: { area: 'ksiegowosc.vat' }, extra: { tenantId, miesiac, krok: 'nadwyzka-dawne-biuro' } });
      return { ok: false, komunikat: BLAD_ODCZYTU_VAT };
    }
  }
  let nadwyzka: { zl: number; zrodlo: ZrodloNadwyzki } | null;
  let powodNadwyzki: PowodNadwyzki | null = null;
  if (zMf !== null) nadwyzka = { zl: zMf, zrodlo: 'mf' };
  else if (nadwyzkaKlienta !== null) nadwyzka = { zl: nadwyzkaKlienta, zrodlo: 'klient' };
  else {
    nadwyzka = zZatwierdzonych(zatwierdzone);
    const odKlienta = nadwyzka?.zrodlo === 'ten_miesiac' && zatwierdzone.tenMiesiacOdKlienta;
    if (zatwierdzone.poprzedni !== null && !odKlienta) {
      // Z-141: rozstrzyga ten sam odczyt, który odmawia kwoty na stronie VAT tamtego miesiąca. Cofa się tylko
      // przez kolejne zatwierdzone miesiące; kwota z MF albo od klienta kończy łańcuch.
      const tamten = await czytajVat(client, tenantId, poprzedni, null);
      if (!tamten.ok && tamten.komunikat === BLAD_ODCZYTU_VAT) return { ok: false, komunikat: BLAD_ODCZYTU_VAT };
      powodNadwyzki = powodBezKwoty(poprzedni, tamten);
      if (powodNadwyzki) {
        nadwyzka = zZatwierdzonych({ ...zatwierdzone, poprzedni: null, tenMiesiac: zatwierdzone.tenMiesiacOdKlienta ? zatwierdzone.tenMiesiac : null });
      }
    }
  }

  const wynik = nadwyzka ? vatMiesiaca({ sprzedaz: dane.issuedInvoices, koszty: dane.expenses }, nadwyzka.zl) : null;
  const odmowaPliku = wynik?.ok ? odmowaPlikuJpkV7m({ issuedInvoices: dane.issuedInvoices, expenses: dane.expenses }) : null;
  return {
    ok: true,
    miesiac,
    dane,
    nadwyzka,
    ...(powodNadwyzki && !nadwyzka ? { powodNadwyzki } : {}),
    wynik,
    ...(odmowaPliku ? { odmowaPliku } : {}),
    wysylki: wysylki.filter((w) => w.okres === `${miesiac}-01`),
  };
}

/** Dlaczego strona VAT nie podaje kwoty za ten miesiąc; `null`: podaje. Przy nieznanej nadwyżce pierwotny powód z wcześniejszego miesiąca. */
function powodBezKwoty(miesiac: string, dane: DaneVat): PowodNadwyzki | null {
  if (!dane.ok) return { miesiac, tresc: dane.komunikat };
  if (!dane.wynik) return dane.powodNadwyzki ?? { miesiac, tresc: brakNadwyzki(miesiac) };
  return dane.wynik.ok ? null : { miesiac, tresc: dane.wynik.brak };
}

interface NadwyzkiZatwierdzone {
  /** P_62 zatwierdzonego rozliczenia VAT za poprzedni miesiąc (pełne złote). */
  poprzedni: number | null;
  /** P_39 zatwierdzonego rozliczenia VAT tego miesiąca (pełne złote). */
  tenMiesiac: number | null;
  /** Z-141: to P_39 wpisał klient, więc nie zależy od rozliczenia poprzedniego miesiąca. */
  tenMiesiacOdKlienta?: boolean;
  /** Czas zatwierdzenia (`zatwierdzone_o`) wersji, z której wzięto kwotę; brak = nieznany. */
  poprzedniO?: string | null;
  tenMiesiacO?: string | null;
}

const czas = (o: string | null | undefined) => (typeof o === 'string' ? Date.parse(o) : Number.NaN);

/**
 * F11-A6: z dwóch zatwierdzeń wygrywa nowsze. P_62 poprzedniego miesiąca
 * zatwierdzonego później to zmiana danych tamtego miesiąca; P_39 wpisane
 * przy późniejszym zatwierdzeniu tego miesiąca to nowsza wiedza klienta (np.
 * korekta deklaracji poza FaktWay). Do 11.11 P_62 wygrywało zawsze. Bez czasów
 * obu zatwierdzeń kolejność jak dotąd: najpierw poprzedni miesiąc.
 * Przyjęte, do potwierdzenia przy scalaniu.
 */
function zZatwierdzonych(z: NadwyzkiZatwierdzone): { zl: number; zrodlo: ZrodloNadwyzki } | null {
  if (z.poprzedni !== null && z.tenMiesiac !== null && czas(z.tenMiesiacO) > czas(z.poprzedniO)) {
    return { zl: z.tenMiesiac, zrodlo: 'ten_miesiac' };
  }
  if (z.poprzedni !== null) return { zl: z.poprzedni, zrodlo: 'zatwierdzone' };
  if (z.tenMiesiac !== null) return { zl: z.tenMiesiac, zrodlo: 'ten_miesiac' };
  return null;
}

/** Grosze z migawki na pełne złote; kwota z groszami albo ujemna to brak (bez zgadywania). */
const pelneZlote = (gr: unknown) => (typeof gr === 'number' && Number.isInteger(gr) && gr >= 0 && gr % 100 === 0 ? gr / 100 : null);

/**
 * Kwoty z zatwierdzonych rozliczeń VAT (K7.1, najwyższa wersja każdego
 * miesiąca), jednym zapytaniem o poprzedni i ten miesiąc. Przed 00168 tabeli
 * nie ma: to brak, nie awaria.
 */
async function nadwyzkiZatwierdzone(client: SupabaseClient, tenantId: string, poprzedni: string, miesiac: string): Promise<NadwyzkiZatwierdzone> {
  const { data, error } = await client
    .from('tax_settlements')
    .select('okres, wersja, migawka, zatwierdzone_o')
    .eq('tenant_id', tenantId)
    .eq('rodzaj', 'vat')
    .in('okres', [`${poprzedni}-01`, `${miesiac}-01`])
    .order('wersja', { ascending: false });
  if (error) {
    // Przed wgraniem 00168: Postgres 42P01, PostgREST PGRST205.
    if (error.code === '42P01' || error.code === 'PGRST205') return { poprzedni: null, tenMiesiac: null };
    throw new Error(`Nie można odczytać rozliczeń VAT: ${error.message}`);
  }
  type Wiersz = {
    okres: string;
    zatwierdzone_o?: string | null;
    migawka?: {
      wejscia?: { nadwyzkaNaNastepnyGr?: unknown; nadwyzkaPoprzedniaGr?: unknown };
      szczegoly?: { zrodloNadwyzki?: unknown } | null;
    } | null;
  };
  const wiersze = (data ?? []) as Wiersz[];
  const najnowsza = (okres: string) => wiersze.find((w) => w.okres === okres);
  const wPoprzednim = najnowsza(`${poprzedni}-01`);
  const wTym = najnowsza(`${miesiac}-01`);
  // Wersja zatwierdzona z kwotą `ten_miesiac` wzięła ją z poprzedniej wersji tego miesiąca, więc o autorze mówi
  // dopiero pierwsza wersja z innym źródłem. Migawka bez źródła: autor nieznany, czyli nie klient.
  const wpisana = wiersze.find((w) => w.okres === `${miesiac}-01` && w.migawka?.szczegoly?.zrodloNadwyzki !== 'ten_miesiac');
  const p39 = (w: Wiersz | undefined) => pelneZlote(w?.migawka?.wejscia?.nadwyzkaPoprzedniaGr);
  return {
    poprzedni: pelneZlote(wPoprzednim?.migawka?.wejscia?.nadwyzkaNaNastepnyGr),
    tenMiesiac: p39(wTym),
    tenMiesiacOdKlienta: wpisana?.migawka?.szczegoly?.zrodloNadwyzki === 'klient' && p39(wpisana) === p39(wTym),
    poprzedniO: wPoprzednim?.zatwierdzone_o ?? null,
    tenMiesiacO: wTym?.zatwierdzone_o ?? null,
  };
}

/** P_39 z adresu strony (`?nadwyzka=`): pełne złote, bez znaku; inaczej null. */
export function nadwyzkaZAdresu(wartosc: string | undefined): number | null {
  return wartosc !== undefined && /^\d{1,13}$/.test(wartosc) ? Number(wartosc) : null;
}

/** Komunikat, gdy nadwyżka z poprzedniej deklaracji jest nieznana. */
export function brakNadwyzki(miesiac: string, powod?: PowodNadwyzki): string {
  const poprzedni = monthLabel(shiftMonth(miesiac, -1));
  const brak =
    `Do wyliczenia VAT za ${monthLabel(miesiac)} potrzebna jest nadwyżka z deklaracji za ${poprzedni} ` +
    '(pole P_62 tamtej deklaracji, także 0 zł), więc bez niej VAT nie liczymy.';
  if (!powod) return brak;
  return `${brak} Nadwyżki z zatwierdzonego rozliczenia za ${poprzedni} nie odejmujemy, bo za ${monthLabel(powod.miesiac)} nie ma teraz kwoty VAT. Powód: ${powod.tresc}`;
}

interface PrzychodReczny {
  rodzaj: RodzajWpisu;
  dokument: string;
}

/**
 * Wpisy ręczne przychodu z dniem w [od, do]: ewidencja ryczałtu (wpisy ze
 * stawką) i KPiR (kolumny 7 i 8). Koszty z wpisów KPiR nie zaniżają podatku
 * należnego, więc tu ich nie ma. Brak tabeli albo kolumny przed migracjami
 * 00167 i 00171 to brak wpisów (tak czytają `czytajWpisy*`); inny błąd rzuca.
 */
async function czytajPrzychodyReczne(client: SupabaseClient, tenantId: string, od: string, doDnia: string): Promise<PrzychodReczny[]> {
  const [ewidencja, kpir] = await Promise.all([
    czytajWpisyReczne(client, tenantId, od, doDnia),
    czytajWpisyKpir(client, tenantId, od, doDnia),
  ]);
  return [
    ...ewidencja.map((w) => ({ rodzaj: w.rodzaj, dokument: w.dokument })),
    ...kpir.filter((w) => w.kolumna === 'k7' || w.kolumna === 'k8').map((w) => ({ rodzaj: w.rodzaj, dokument: w.dokument })),
  ];
}

/**
 * Brak VAT przy wpisach ręcznych przychodu (F11-A1): nazwy pierwszych trzech
 * wpisów i co dalej (bez trybu rozkazującego, D8). Takiej sprzedaży FaktWay nie wykazuje w JPK_V7M, a bez
 * niej podatek należny byłby zaniżony.
 */
export function komunikatPrzychodowRecznych(miesiac: string, wpisy: readonly PrzychodReczny[]): string {
  const lista = wpisy
    .slice(0, 3)
    .map((w) => `„${NAZWY_RODZAJOW_WPISU[w.rodzaj]} ${w.dokument}”`)
    .join(', ');
  const reszta = wpisy.length > 3 ? ` i ${wpisy.length - 3} kolejne` : '';
  return (
    `W ewidencji za ${monthLabel(miesiac)} są wpisy ręczne przychodu: ${lista}${reszta}. ` +
    'Sprzedaży spoza faktur (np. z kasy rejestrującej) FaktWay nie wykazuje w JPK_V7M, więc nie pokazujemy kwot VAT, żeby nie zaniżyć podatku należnego. ' +
    'JPK_V7M za ten miesiąc powstaje wtedy poza FaktWay, np. u księgowej. Wpis, który nie jest sprzedażą opodatkowaną VAT, sprawdzimy po zgłoszeniu w Pomocy.'
  );
}

