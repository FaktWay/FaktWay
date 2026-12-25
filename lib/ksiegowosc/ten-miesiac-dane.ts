/**
 * Odczyt „Ten miesiąc” (plan księgowości JDG, K4). Z-018: kwoty z sekcji
 * parametrów widzi tylko pracownik biura firmy (opcja `odbiorca`), a klient
 * firmy z biurem nie widzi też kwoty VAT. Odczyt: parametry sprawdzone przez
 * księgową (D7), ewidencja roku (K3), zatwierdzone rozliczenia i zapłaty
 * (`tax_settlements`, 00168), potem `tenMiesiac`. Wynik po bramce D7 przechodzi
 * przez strażnika (żelazny filtr F13, `lib/bezpieczniki/ten-miesiac.ts`):
 * pozycja z błędem spójności staje się brakiem, a operator dostaje alarm.
 * Każde policzone rozliczenie dostaje skrót kwoty i jej bezpośrednich wejść:
 * zatwierdzenie zapisuje go, a inny skrót po zmianie danych oznacza nową
 * wersję (D6).
 */

// Z-096: pilnuje `pnpm lint`; nowy warunek dostaje własną funkcję, a nie kolejną gałąź w `czytajTenMiesiac`.
// Reguła stoi tutaj, bo `eslint.config.mjs` zmienia się tylko z gałęzi `ustawienia/*`; działa tak samo.
/* eslint complexity: ["error", 25] */

import { createHash } from 'node:crypto';

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePages } from '@/lib/accounting/read-complete-pages';
import { zglosAlarmy } from '@/lib/bezpieczniki/alarm';
import { sprawdzTenMiesiac } from '@/lib/bezpieczniki/ten-miesiac';
import { brakDlaKlienta, brakVatOdBiura, VAT_BEZ_DOSTEPU, VAT_POLICZY_BIURO, vatOdBiura, widziKwotyBiura, type OdbiorcaKwot } from '@/lib/biuro/widok-kwot';
import { monthRange } from '@/lib/expenses/month';
import { czytajEwidencje, KOMUNIKAT_ODCZYT } from '@/lib/ksiegowosc/ewidencja-dane';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import { czytajWersjeProfilu, wersjaNa, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { BLAD_ODCZYTU_VAT, brakNadwyzki, czytajVat, type DaneVat } from '@/lib/ksiegowosc/vat-dane';
import { statusObszaru } from '@/lib/ksiegowosc/wylacznik';
import { brakujace, parametryRoku, type Brak, type Liczba, type NazwaSekcji } from '@/lib/ksiegowosc/parametry';
import { BLAD_ODCZYTU_OZNACZEN, czytajPozaZdrowotna, type PozaZdrowotna } from '@/lib/ksiegowosc/sprzedaz-majatku';
import { rokZdrowotnej } from '@/lib/ksiegowosc/rok-zdrowotnej';
import {
  tenMiesiac,
  wersjaMiesiaca,
  type BrakPozycji,
  type Platnosc,
  type PozycjaDoZaplaty,
  type PozycjaMiesiaca,
  type VatWejscie,
  type RodzajRozliczenia,
  type WynikMiesiaca,
} from '@/lib/ksiegowosc/ten-miesiac';

export interface Rozliczenie {
  id: string;
  /** RRRR-MM */
  miesiac: string;
  rodzaj: RodzajRozliczenia;
  wersja: number;
  kwotaGr: number;
  termin: string;
  status: 'zatwierdzone' | 'zaplacone';
  wejsciaHash: string;
  zatwierdzoneO: string;
  zaplaconeO: string | null;
  spoleczneBezFpGr: number;
  /** Zapłata spoza wyliczenia (K7.2, `migawka.reczna`): kwota z PUE ZUS, nie z modułu. */
  reczna: boolean;
  /**
   * Z-018: podatek albo składka wyliczone przez moduł, gdy sekcja parametrów ma podpis: kwotę widzi tylko biuro. Ekrany
   * klienta pomijają taką wersję (`rozliczeniaDlaKlienta`); zadania w tle i zatwierdzanie czytają z niej stan zapłaty.
   */
  tylkoBiuro?: true;
}

export type PozycjaPoliczona = { ok: true; wejsciaHash: string } & PozycjaDoZaplaty;
export type PozycjaZeSkrotem = PozycjaPoliczona | ({ ok: false } & BrakPozycji);

export type DaneMiesiaca = {
  /**
   * Tylko dla przypomnienia o terminie (Z-071, Z-113): etap z końca miesiąca nie ma składek społecznych, a mimo to są należne albo
   * nie da się tego wykluczyć, np. ulga na start minęła albo przez część miesiąca były pełne składki. W firmie z VAT i bez. To samo
   * „tak” bez kwoty, więc nie czeka na podpis sekcji, księgi ani VAT. Przy innym etapie pola nie ma: przypomnienie zawsze je wymienia.
   */
  brakSkladekSpolecznych?: true;
  /**
   * Tylko dla karty „Odłóż na podatek” (Z-122): VAT bez kwoty i powód, który widzi odbiorca: ze strony VAT, a w miesiącu biura zdanie o biurze. Osobne pole,
   * bo przy brakach wszystkich sekcji miesiąc kończy się bez pozycji VAT. Nieznanej nadwyżki tu nie ma: kwotę daje jej wpisanie.
   */
  vatWstrzymany?: string;
} & (
  | {
      ok: true;
      wynik: WynikMiesiaca;
      pozycje: PozycjaZeSkrotem[];
      /** Skrót wartości parametrów (bez opisów), do audytu i kolumny `parametry_wersja`. */
      parametryWersja: string;
      /**
       * Z-141: VAT ma tę samą kwotę co ostatnia wersja, ale nadwyżkę, która bez wpisu klienta byłaby nieznana, właśnie wpisał klient.
       * Zatwierdza się wtedy mimo tego samego skrótu: bez nowej wersji program pytałby o nią przy każdym otwarciu i w kolejnym miesiącu.
       */
      wpisanaNadwyzkaDoZapisania?: true;
      /** Wszystkie wersje rozliczeń tego miesiąca, rosnąco. */
      rozliczenia: Rozliczenie[];
      /** Zapłaty spoza wyliczenia (K7.2): zapłacone w tym miesiącu i jeszcze bez daty zapłaty. */
      zaplatyReczne: Rozliczenie[];
      /**
       * D63 (FZ-030): styczeń, KPiR roku poprzedniego się nie odczytała (baza nie odpowiedziała), więc składka zdrowotna
       * ma brak. To błąd odczytu, nie brak z danych: crony ponawiają zadanie, a ostatnia próba idzie dalej bez kwoty.
       */
      bladOdczytuPoprzedniego?: true;
      /**
       * Tylko dla przypomnienia o terminie (Z-018): w firmie z biurem pozycja VAT w `pozycje` jest zawsze bez kwoty, a tu
       * jest pozycja sprzed zasłonięcia. Przypomnienie decyduje na niej, czy wychodzi, i samo nie podaje kwoty. `null`:
       * bez biura miesiąc nie miałby żadnej kwoty (`ok: false`). Strona i telefon tego pola nie pokazują.
       */
      vatBiura?: PozycjaZeSkrotem | null;
    }
  | {
      ok: false;
      braki: string[];
      rozliczenia: Rozliczenie[];
      zaplatyReczne: Rozliczenie[];
      /** D63 (FZ-030): przyczyną jest błąd odczytu (rozliczenia, profil, ewidencja albo KPiR), nie brak w danych klienta. */
      bladOdczytu?: true;
      /**
       * D63, RP-PRZYP-01: sam odczyt rozliczeń nie odpowiedział (`rozliczenia` puste z błędu, nie z danych), więc nie wiadomo,
       * co firma zapłaciła. Crony po ostatniej próbie nie wysyłają wtedy zdania „bez oznaczonej zapłaty”.
       */
      bladOdczytuRozliczen?: true;
    }
);

export const KOLUMNY_ROZLICZENIA =
  'id, okres, rodzaj, wersja, kwota_gr, termin, status, wejscia_hash, zatwierdzone_o, zaplacone_o, spoleczne_bez_fp:migawka->spoleczneBezFpGr, reczna:migawka->reczna';

interface WierszRozliczenia {
  id: string;
  okres: string;
  rodzaj: RodzajRozliczenia;
  wersja: number;
  kwota_gr: number | string;
  termin: string;
  status: 'zatwierdzone' | 'zaplacone';
  wejscia_hash: string;
  zatwierdzone_o: string;
  zaplacone_o: string | null;
  spoleczne_bez_fp: number | string | null;
  reczna?: boolean | null;
}

export function zWierszaRozliczenia(w: WierszRozliczenia): Rozliczenie {
  return {
    id: w.id,
    miesiac: w.okres.slice(0, 7),
    rodzaj: w.rodzaj,
    wersja: w.wersja,
    kwotaGr: Number(w.kwota_gr),
    termin: w.termin,
    status: w.status,
    wejsciaHash: w.wejscia_hash,
    zatwierdzoneO: w.zatwierdzone_o,
    zaplaconeO: w.zaplacone_o,
    spoleczneBezFpGr: Number(w.spoleczne_bez_fp ?? 0),
    reczna: w.reczna === true,
  };
}

/** JSON z kluczami po kolei: ten sam obiekt zawsze daje ten sam skrót. */
export function stabilnyJson(wartosc: unknown): string {
  if (Array.isArray(wartosc)) return `[${wartosc.map(stabilnyJson).join(',')}]`;
  if (wartosc && typeof wartosc === 'object') {
    const wpisy = Object.entries(wartosc as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${wpisy.map(([k, v]) => `${JSON.stringify(k)}:${stabilnyJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(wartosc ?? null);
}

export const skrot = (tekst: string) => createHash('sha256').update(tekst).digest('hex');

/**
 * Skrót rozliczenia (D6): kwota i jej bezpośrednie wejścia. Parametry roku nie
 * wchodzą wprost: zmiana liczby, która zmienia kwotę, zmienia skrót przez
 * kwotę, a poprawka opisu albo liczby, której pozycja nie używa, nie tworzy
 * nowej wersji.
 */
export function skrotPozycji(miesiac: string, p: Pick<PozycjaDoZaplaty, 'rodzaj' | 'kwotaGr' | 'wejscia'>): string {
  return skrot(stabilnyJson({ miesiac, rodzaj: p.rodzaj, kwotaGr: p.kwotaGr, wejscia: p.wejscia }));
}

const wartosci = (sekcja?: { liczby: Readonly<Record<string, Liczba>> }) =>
  sekcja ? Object.fromEntries(Object.entries(sekcja.liczby).map(([klucz, l]) => [klucz, l.wartosc])) : null;

function czyBrakTabeli(kod: string | undefined): boolean {
  // Przed wgraniem 00168: Postgres 42P01, PostgREST PGRST205.
  return kod === '42P01' || kod === 'PGRST205';
}

/**
 * Wersje rozliczeń miesiąca i wszystkie zapłacone wersje do tego miesiąca:
 * odliczenia liczą się po dniu zapłaty, więc liczy się też zaległa zapłata
 * za wcześniejszy okres (np. składki za listopad zapłacone w styczniu).
 */
export async function czytajRozliczenia(client: SupabaseClient, tenantId: string, miesiac: string): Promise<Rozliczenie[]> {
  const okres = `${miesiac}-01`;
  const wiersze = await readCompletePages<WierszRozliczenia>('ten miesiąc: rozliczenia', async (from, to) => {
    const wynik = await client
      .from('tax_settlements')
      .select(KOLUMNY_ROZLICZENIA, { count: 'exact' })
      .eq('tenant_id', tenantId)
      .lte('okres', okres)
      // Ten miesiąc, zapłacone (odliczenia) i zapłaty spoza wyliczenia jeszcze bez daty (K7.2: lista z wyjściem).
      .or(`okres.eq.${okres},status.eq.zaplacone,migawka->>reczna.eq.true`)
      .order('id', { ascending: true })
      .range(from, to);
    if (wynik.error && czyBrakTabeli(wynik.error.code)) return { data: [], count: 0, error: null };
    return { data: wynik.data as WierszRozliczenia[] | null, count: wynik.count, error: wynik.error };
  });
  return wiersze.map(zWierszaRozliczenia).sort((a, b) => a.miesiac.localeCompare(b.miesiac) || a.rodzaj.localeCompare(b.rodzaj) || a.wersja - b.wersja);
}

/** Rozliczeń nie udało się odczytać: wołający nie może uznać, że nic nie jest zapłacone. */
export const KPIR_WYLACZONA =
  'Rozliczenie skali podatkowej i podatku liniowego jest w FaktWay chwilowo wyłączone, więc kwot za ten miesiąc nie liczymy. ' +
  'Faktury i koszty są w raporcie w zakładce „KPiR”.';

export const BLAD_ODCZYTU_ROZLICZEN = 'Nie udało się odczytać rozliczeń, więc nie pokazujemy kwot. Strona spróbuje ponownie przy następnym otwarciu.';

export interface OpcjeMiesiaca {
  /** P_39 wpisane przez klienta na ekranie (`?nadwyzka=`, pełne złote); bez niego null. */
  nadwyzkaVat?: number | null;
  /** Kto zobaczy kwoty (Z-018); bez opcji klient. `biuro` podaje tylko panel biura, z id zalogowanego z sesji. */
  odbiorca?: OdbiorcaKwot;
  /** Tylko `ksiegowosc-terminy` (Z-018): dokłada `vatBiura` i `brakSkladekSpolecznych` (Z-071); bez opcji wynik ich nie ma. */
  dlaPrzypomnienia?: true;
  /** Tylko karta „Odłóż na podatek”: dokłada `vatWstrzymany`. */
  dlaKarty?: true;
}

export async function czytajTenMiesiac(client: SupabaseClient, tenantId: string, miesiac: string, opcje: OpcjeMiesiaca = {}): Promise<DaneMiesiaca> {
  const [odczyt, wersjeOdczyt, daneVat] = await czytajZrodla(client, tenantId, miesiac, opcje.nadwyzkaVat ?? null);
  if (!odczyt.ok) {
    console.error('[ten-miesiac] rozliczenia', trescBledu(odczyt.e));
    return { ok: false, braki: [BLAD_ODCZYTU_ROZLICZEN], rozliczenia: [], zaplatyReczne: [], bladOdczytu: true, bladOdczytuRozliczen: true };
  }
  // D7: bez sekcji potwierdzonej przez księgową nie ma kwoty tej pozycji. Liczbę
  // bez wartości (np. stopa wypadkowa ogłaszana w kwietniu) sprawdza silnik,
  // który jej używa, więc nie zabiera ona miesięcy, które jej nie potrzebują.
  const brakPodpisu: BrakPodpisu = (r, sekcja) => brakujace(r, [sekcja]).find((b) => b.powod !== 'brak_liczby') ?? null;
  // Z-018: oznaczone tu, przed każdym wyjściem niżej, więc ekran klienta nie pokaże ich także przy błędzie ksiąg czy ustawień.
  const wiersze = { rozliczenia: rozliczeniaMiesiaca(odczyt.w, miesiac, brakPodpisu), zaplatyReczne: zaplatySpozaWyliczenia(odczyt.w, miesiac) };
  if (!wersjeOdczyt.ok) {
    console.error('[ten-miesiac] profil', trescBledu(wersjeOdczyt.e));
    return { ok: false, braki: [BLAD_ODCZYTU_ROZLICZEN], ...wiersze, bladOdczytu: true };
  }
  const platnosci = zaplacone(odczyt.w);
  const policz = (zVat: VatWejscie | null, ksiegi: Ksiegi) =>
    tenMiesiac({ miesiac, ...ksiegi, vat: zVat, wersje: wersjeOdczyt.w, platnosci, parametry: parametryRoku });
  // Z-071: składki społeczne nie zależą od ksiąg ani VAT, więc silnik odpowiada bez nich, także gdy miesiąc skończy się niżej bez pozycji.
  // Etap z ostatniego dnia miesiąca (`monthRange().to` należy do miesiąca), ten sam, który czyta `przypomnijOTerminie`.
  const etap = opcje.dlaPrzypomnienia ? wersjaNa(wersjeOdczyt.w, monthRange(miesiac).to)?.zusEtap : undefined;
  const brakSkladek = (etap === 'ulga_na_start' || etap === 'etat_obok') && policz(null, {}).brakSpolecznych === true;
  const zapisane = { ...wiersze, ...(brakSkladek ? { brakSkladekSpolecznych: true as const } : {}) };
  const forma = wersjaMiesiaca(wersjeOdczyt.w, miesiac)?.forma ?? 'ryczalt';
  // Skala i liniowy (K7) za obszarem `kpir`; wołający sprawdził już globalny stop i flagę firmy.
  if (forma !== 'ryczalt' && !statusObszaru('kpir').wlaczony) return { ok: false, braki: [KPIR_WYLACZONA], ...zapisane };

  const { d7, dlaBiura, pytanieOVat, vat, powodVat, bezKsiag } = await ktoCoWidzi({ tenantId, miesiac, forma, brakPodpisu, daneVat, odbiorca: opcje.odbiorca ?? 'klient', dlaKarty: opcje.dlaKarty });
  if (bezKsiag) return { ok: false, braki: bezKsiag, ...zapisane, ...powodVat };

  const ksiegi = await czytajKsiegi(client, tenantId, miesiac, forma, wersjeOdczyt.w, dlaBiura);
  if (!ksiegi.ok) return { ok: false, braki: [ksiegi.komunikat], ...zapisane, ...powodVat, ...(ksiegi.bladOdczytu ? { bladOdczytu: true as const } : {}) };

  const wynik = policz(vat, ksiegi.wejscie);
  if (!wynik.ok) return { ok: false, braki: wynik.braki, ...zapisane, ...powodVat };

  const maskowane: PozycjaMiesiaca[] = wynik.wynik.pozycje.map((poz) => {
    const brak = d7.get(poz.rodzaj);
    return brak ? { ok: false, rodzaj: poz.rodzaj, termin: poz.termin, brak } : poz;
  });
  const bezD7 = bezKwot(wynik.wynik, new Set(d7.keys()), maskowane);
  // Strażnik (żelazny filtr F13, D-F7): ostatnia kontrola przed stroną, zatwierdzeniem,
  // cronami i „Odłóż na podatek”. Pozycja z błędem spójności to brak z komunikatem, a operator dostaje alarm.
  const kontrola = sprawdzTenMiesiac(bezD7);
  zglosAlarmy(kontrola.alarmy, { tenantId, straznik: 'ten-miesiac' });
  const sprawdzony = bezKwot(bezD7, new Set(kontrola.alarmy.map((a) => a.rodzaj)), kontrola.pozycje);

  const pozycje = kontrola.pozycje.map((poz) => zeSkrotem(miesiac, poz));

  return {
    ok: true,
    wynik: sprawdzony,
    pozycje,
    ...(await wpisanaNadwyzka(client, tenantId, miesiac, pozycje, wiersze.rozliczenia)),
    parametryWersja: skrotParametrow(miesiac, forma),
    ...zapisane,
    ...powodVat,
    ...(opcje.dlaPrzypomnienia ? polaPrzypomnienia({ tenantId, miesiac, pytanieOVat, vat, policz: (zVat) => policz(zVat, ksiegi.wejscie) }) : {}),
    ...(ksiegi.bladOdczytuPoprzedniego ? { bladOdczytuPoprzedniego: true as const } : {}),
  };
}

/**
 * Pole `wpisanaNadwyzkaDoZapisania`. Drugi odczyt VAT, bez wpisu klienta, jest tylko przy kwotach równych ostatniej wersji:
 * zwykły miesiąc ma nadwyżkę także bez wpisu, więc nic się w nim nie zmienia. Nieudany odczyt niczego nie dokłada, a kwoty
 * z wpisem klienta zostają (wpis w Sentry robi `czytajVat`).
 */
async function wpisanaNadwyzka(
  client: SupabaseClient,
  tenantId: string,
  miesiac: string,
  pozycje: readonly PozycjaZeSkrotem[],
  rozliczenia: readonly Rozliczenie[],
): Promise<{ wpisanaNadwyzkaDoZapisania?: true }> {
  const vat = pozycje.find((p) => p.rodzaj === 'vat');
  if (!vat?.ok || vat.szczegoly?.zrodloNadwyzki !== 'klient' || aktualne(rozliczenia).get('vat')?.wejsciaHash !== vat.wejsciaHash) return {};
  const bezWpisu = await czytajVat(client, tenantId, miesiac, null);
  return bezWpisu.ok && !bezWpisu.nadwyzka ? { wpisanaNadwyzkaDoZapisania: true } : {};
}

/** Dane ksiąg dla silnika: ewidencja albo KPiR, według formy, i sprzedaż poza składką zdrowotną. */
type Ksiegi = Pick<Parameters<typeof tenMiesiac>[0], 'ewidencja' | 'kpir' | 'pozaZdrowotna'>;

/** Bramka D7 podana przez `czytajTenMiesiac`: brak podpisu księgowej pod sekcją roku albo `null`. */
type BrakPodpisu = (rok: number, sekcja: NazwaSekcji) => Brak | null;

const trescBledu = (e: unknown) => (e instanceof Error ? e.message : e);

const wynikOdczytu = <T>(odczyt: Promise<T>) =>
  odczyt.then(
    (w) => ({ ok: true as const, w }),
    (e: unknown) => ({ ok: false as const, e }),
  );

/** Rozliczenia, wersje profilu i VAT czytane naraz; błąd rozliczeń i profilu rozstrzyga wołający, w tej kolejności. */
async function czytajZrodla(client: SupabaseClient, tenantId: string, miesiac: string, nadwyzkaVat: number | null) {
  // VAT (K7.1) za obszarem `vat`; wołający sprawdził już globalny stop i flagę firmy.
  const odczytVat: Promise<DaneVat | null> = statusObszaru('vat').wlaczony
    ? czytajVat(client, tenantId, miesiac, nadwyzkaVat).catch((e: unknown) => {
        // Błąd spoza obsługi w `czytajVat` (tam wpis w Sentry jest): ślad dla operatora (docs/runbooks/ksiegowosc-przypomnienia.md).
        Sentry.captureException(e, { tags: { area: 'ksiegowosc.vat' }, extra: { tenantId, miesiac, krok: 'czytaj-vat' } });
        return { ok: false as const, komunikat: BLAD_ODCZYTU_VAT };
      })
    : Promise.resolve(null);
  return Promise.all([wynikOdczytu(czytajRozliczenia(client, tenantId, miesiac)), wynikOdczytu(czytajWersjeProfilu(client, tenantId)), odczytVat]);
}

/** Wersje rozliczeń tego miesiąca, z oznaczeniem tych, których kwotę widzi tylko biuro (Z-018). */
function rozliczeniaMiesiaca(wszystkie: readonly Rozliczenie[], miesiac: string, brakPodpisu: BrakPodpisu): Rozliczenie[] {
  const rok = Number(miesiac.slice(0, 4));
  const zPodpisem = (r: number, sekcja: NazwaSekcji) => brakPodpisu(r, sekcja) === null;
  // Z-021: rok kwot zdrowotnej zależy od formy, a forma mogła się zmienić po zapisie (albo zapis jest sprzed Z-021),
  // więc zapisaną składkę za styczeń ukrywa podpis przy którymkolwiek z obu lat, jak zaliczkę PIT niżej.
  const lataZapisanejZdrowotnej = [rokZdrowotnej(miesiac, 'ryczalt'), rokZdrowotnej(miesiac, 'skala')];
  const tylkoBiuro: Record<RodzajRozliczenia, () => boolean> = {
    ryczalt: () => zPodpisem(rok, 'ryczalt'),
    pit: () => zPodpisem(rok, 'skala') || zPodpisem(rok, 'liniowy'),
    zus_spoleczne: () => zPodpisem(rok, 'zus'),
    zdrowotna: () => lataZapisanejZdrowotnej.some((r) => zPodpisem(r, 'zdrowotna')),
    vat: () => false,
  };
  return wszystkie
    .filter((r) => r.miesiac === miesiac)
    .map((r): Rozliczenie => (!r.reczna && tylkoBiuro[r.rodzaj]() ? { ...r, tylkoBiuro: true } : r));
}

/** Zapłaty spoza wyliczenia (K7.2) na liście miesiąca: zapłacone w nim i jeszcze bez daty zapłaty. */
function zaplatySpozaWyliczenia(wszystkie: readonly Rozliczenie[], miesiac: string): Rozliczenie[] {
  // FZ-036: strony sprzed pierwszego miesiąca (styczeń 2026, `miesiacZParametrow` od 2026 r.) nie ma, więc zapłata
  // z wcześniejszą datą stoi na liście pierwszego miesiąca (inaczej nie widać jej nigdzie i nie da się jej cofnąć).
  const PIERWSZY_MIESIAC_STRONY = '2026-01';
  const miesiacListy = (dzien: string) => (dzien.slice(0, 7) < PIERWSZY_MIESIAC_STRONY ? PIERWSZY_MIESIAC_STRONY : dzien.slice(0, 7));
  return wszystkie.filter((r) => r.reczna && (r.status === 'zatwierdzone' || (r.zaplaconeO !== null && miesiacListy(r.zaplaconeO) === miesiac)));
}

/** Pozycje zależne od parametrów, z rokiem i sekcją; podatek to ryczałt albo zaliczka PIT (skala, liniowy) według formy. */
function sekcjeMiesiaca(miesiac: string, forma: WersjaProfilu['forma']): [RodzajRozliczenia, number, NazwaSekcji][] {
  const rok = Number(miesiac.slice(0, 4));
  return [
    forma === 'ryczalt' ? ['ryczalt', rok, 'ryczalt'] : ['pit', rok, forma],
    ['zus_spoleczne', rok, 'zus'],
    ['zdrowotna', rokZdrowotnej(miesiac, forma), 'zdrowotna'],
  ];
}

/**
 * Co zobaczy odbiorca: braki D7 i zasady biura przy pozycjach (`d7`) oraz VAT przed zasłonięciem (`pytanieOVat`) i po nim
 * (`vat`). `bezKsiag`: żadnej pozycji nie da się pokazać, więc miesiąc kończy się na tych brakach, bez czytania ksiąg.
 */
async function ktoCoWidzi(d: { tenantId: string; miesiac: string; forma: WersjaProfilu['forma']; brakPodpisu: BrakPodpisu; daneVat: DaneVat | null; odbiorca: OdbiorcaKwot; dlaKarty?: true }) {
  const { tenantId, miesiac, odbiorca } = d;
  const sekcje = sekcjeMiesiaca(miesiac, d.forma);
  const d7 = new Map<RodzajRozliczenia, string>();
  const podpisane: [RodzajRozliczenia, NazwaSekcji][] = [];
  for (const [rodzaj, r, sekcja] of sekcje) {
    const brak = d.brakPodpisu(r, sekcja);
    if (brak) d7.set(rodzaj, brak.komunikat);
    else podpisane.push([rodzaj, sekcja]);
  }
  // Z-018: sekcję z podpisem widzi tylko sprawdzony pracownik biura; dla każdego innego to brak jak przed podpisem.
  const pytanieOVat = vatMiesiaca(d.daneVat);
  const dlaBiura = odbiorca !== 'klient' && (podpisane.length > 0 || pytanieOVat !== null) && (await widziKwotyBiura(tenantId, odbiorca.biuro));
  // Z-131: jedno pytanie o biuro dla zdania przy sekcjach i dla VAT, tylko gdy coś od niego zależy.
  // Odbiorca `biuro` bez dostępu czyta w panelu biura, więc jego zdanie zostaje.
  const vatZaleznyOdBiura = pytanieOVat !== null && (pytanieOVat.ok || pytanieOVat.brak !== BLAD_ODCZYTU_VAT);
  const brakOdBiura = odbiorca === 'klient' && (podpisane.length > 0 || vatZaleznyOdBiura) ? await brakVatKlienta(tenantId, miesiac) : null;
  if (!dlaBiura) for (const [rodzaj, sekcja] of podpisane) d7.set(rodzaj, brakDlaKlienta(sekcja, odbiorca !== 'klient' || brakOdBiura === VAT_POLICZY_BIURO));
  const vat = dlaBiura || pytanieOVat === null ? pytanieOVat : vatBezBiura(pytanieOVat, odbiorca, brakOdBiura);
  // Powód braku VAT stoi obok zasady biura: bez niego klient nie wiedziałby, że ma coś uzupełnić.
  const brakVat = podpisane.length > 0 && vat && !vat.ok ? [vat.brak] : [];
  const powodVat = d.dlaKarty && vat && !vat.ok && !vat.nadwyzkaNieznana ? { vatWstrzymany: vat.brak } : {};
  const bezKsiag = d7.size === sekcje.length && !vatNaEkranie(vat) ? [...new Set([...d7.values(), ...brakVat])] : null;
  return { d7, dlaBiura, pytanieOVat, vat, powodVat, bezKsiag };
}

/** Zapłacone rozliczenia jako płatności dla silnika (odliczenia liczą się po dniu zapłaty). */
function zaplacone(rozliczenia: readonly Rozliczenie[]): Platnosc[] {
  return rozliczenia
    .filter((r) => r.status === 'zaplacone' && r.zaplaconeO)
    .map((r) => ({
      miesiac: r.miesiac,
      rodzaj: r.rodzaj,
      wersja: r.wersja,
      kwotaGr: r.kwotaGr,
      spoleczneBezFpGr: r.spoleczneBezFpGr,
      zaplaconeO: r.zaplaconeO as string,
    }));
}

const zeSkrotem = (miesiac: string, poz: PozycjaMiesiaca): PozycjaZeSkrotem => (poz.ok ? { ...poz, wejsciaHash: skrotPozycji(miesiac, poz) } : poz);

/** Skrót wartości parametrów użytych w miesiącu (`parametryWersja`). */
function skrotParametrow(miesiac: string, forma: WersjaProfilu['forma']): string {
  const p = parametryRoku(Number(miesiac.slice(0, 4)));
  const pz = parametryRoku(rokZdrowotnej(miesiac, forma));
  const podatek = forma === 'ryczalt' ? { ryczalt: wartosci(p?.ryczalt) } : { [forma]: wartosci(p?.[forma]) };
  return skrot(stabilnyJson({ ...podatek, zus: wartosci(p?.zus), zdrowotna: wartosci(pz?.zdrowotna) })).slice(0, 16);
}

/** Pole tylko dla przypomnienia o terminie (Z-018): `vatBiura`, opis przy `DaneMiesiaca`. */
function polaPrzypomnienia(d: {
  tenantId: string;
  miesiac: string;
  /** VAT sprzed zasłonięcia i VAT dla odbiorcy. */
  pytanieOVat: VatWejscie | null;
  vat: VatWejscie | null;
  policz: (vat: VatWejscie | null) => ReturnType<typeof tenMiesiac>;
}): Pick<Extract<DaneMiesiaca, { ok: true }>, 'vatBiura'> {
  const { pytanieOVat, vat } = d;
  let vatBiura: PozycjaZeSkrotem | null | undefined;
  if (pytanieOVat && vat && !vat.ok && vatOdBiura(vat.brak)) {
    // Pozycja sprzed zasłonięcia, z tym samym strażnikiem co w `czytajTenMiesiac`.
    const jawny = pytanieOVat.ok || pytanieOVat.nadwyzkaNieznana ? d.policz(pytanieOVat) : null;
    const jawnaKontrola = jawny?.ok ? sprawdzTenMiesiac(jawny.wynik) : null;
    const jawnaPozycja = jawnaKontrola?.pozycje.find((poz) => poz.rodzaj === 'vat');
    zglosAlarmy(jawnaKontrola?.alarmy.filter((a) => a.rodzaj === 'vat') ?? [], { tenantId: d.tenantId, straznik: 'ten-miesiac' });
    vatBiura = jawnaPozycja ? zeSkrotem(d.miesiac, jawnaPozycja) : null;
  }
  return vatBiura !== undefined ? { vatBiura } : {};
}

/**
 * Wynik bez kwot pozycji z `bez`: sekcja bez podpisu księgowej (D7) albo
 * pozycja zatrzymana przez strażnika (F13). Ich kwoty nie idą dalej, także do
 * opisu odliczeń pod kaflami. VAT jak brak z innego powodu niż nadwyżka: bez
 * kwot deklaracji i bez pola nadwyżki, bo wpisana nadwyżka niczego tu nie zmieni.
 */
function bezKwot(w: WynikMiesiaca, bez: ReadonlySet<RodzajRozliczenia>, pozycje: PozycjaMiesiaca[]): WynikMiesiaca {
  return {
    ...w,
    ryczalt: bez.has('ryczalt') ? null : w.ryczalt,
    pit: bez.has('pit') ? null : w.pit,
    skladki: bez.has('zus_spoleczne') ? null : w.skladki,
    zdrowotna: bez.has('zdrowotna') ? null : w.zdrowotna,
    zdrowotnaOdDochodu: bez.has('zdrowotna') ? null : w.zdrowotnaOdDochodu,
    vat: w.vat && bez.has('vat') ? { wynik: null, nadwyzka: null, nadwyzkaNieznana: false } : w.vat,
    pozycje,
  };
}

/**
 * VAT miesiąca dla silnika (K7.1): firma zwolniona albo obszar zablokowany to
 * brak pozycji; nieznana nadwyżka to brak z wyjściem (pole na ekranie, a po
 * zatwierdzeniu kolejny miesiąc bierze P_62 z tego rozliczenia).
 */
function vatMiesiaca(d: DaneVat | null): VatWejscie | null {
  if (!d) return null;
  if (!d.ok) return d.zwolniona ? null : { ok: false, brak: d.komunikat, nadwyzkaNieznana: false };
  if (!d.nadwyzka || !d.wynik) {
    return {
      ok: false,
      brak: `${brakNadwyzki(d.miesiac, d.powodNadwyzki)} Kwotę wpisuje się przy tej pozycji; po zatwierdzeniu miesiąca kolejny bierze nadwyżkę z tego rozliczenia.`,
      nadwyzkaNieznana: true,
      ...(d.powodNadwyzki ? { powodNadwyzki: d.powodNadwyzki } : {}),
    };
  }
  if (!d.wynik.ok) return { ok: false, brak: d.wynik.brak, nadwyzkaNieznana: false };
  const { ok: _ok, ...wynik } = d.wynik;
  return { ok: true, wynik, nadwyzka: d.nadwyzka };
}

/**
 * VAT nie zależy od parametrów modułu: z kwotą albo z polem na nieznaną nadwyżkę miesiąc liczy się dalej
 * (pozostałe pozycje z brakami D7). Z-018: tak samo VAT, który policzy biuro (zostaje termin), i błąd odczytu VAT:
 * klient ma braki przy każdej innej pozycji, więc bez pozycji VAT zadanie w tle nie zobaczyłoby, że trzeba ponowić próbę.
 */
function vatNaEkranie(vat: VatWejscie | null): boolean {
  if (vat === null) return false;
  return vat.ok || vat.nadwyzkaNieznana || vatOdBiura(vat.brak) || vat.brak === VAT_BEZ_DOSTEPU || vat.brak === BLAD_ODCZYTU_VAT;
}

/** VAT, gdy odczyt nie jest dla potwierdzonego pracownika biura: klient według swoich zasad, a odmowa odbiorcy `biuro` bez kwoty. */
function vatBezBiura(vat: VatWejscie, odbiorca: OdbiorcaKwot, brakOdBiura: string | null): VatWejscie {
  if (odbiorca === 'klient') return vatKlienta(vat, brakOdBiura);
  // Odmowa odbiorcy `biuro` to brak wszystkich kwot, także VAT: nie wiadomo, kim jest, więc nie wraca do zasad klienta.
  return { ok: false, brak: VAT_BEZ_DOSTEPU, nadwyzkaNieznana: false };
}

/**
 * VAT dla klienta (Z-018): w firmie z biurem zostaje pozycja z terminem, bez
 * kwoty, bo VAT liczy biuro w swoim programie. Tak samo w miesiącu, który
 * rozliczyło biuro, zanim odeszło (Z-132). Nieudane sprawdzenie biura to
 * błąd odczytu VAT (zadanie w tle ponawia próbę), a nie „firma bez biura”.
 */
function vatKlienta(vat: VatWejscie, brakOdBiura: string | null): VatWejscie {
  if (brakOdBiura === null || (!vat.ok && vat.brak === BLAD_ODCZYTU_VAT)) return vat;
  return { ok: false, brak: brakOdBiura, nadwyzkaNieznana: false };
}

/** Zdanie w miejsce kwoty VAT klienta (`brakVatOdBiura`), a po nieudanym sprawdzeniu błąd odczytu (wpis w Sentry). `null`: VAT liczy klient. */
async function brakVatKlienta(tenantId: string, miesiac: string): Promise<string | null> {
  try {
    return await brakVatOdBiura(tenantId, miesiac);
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'biuro.widok-kwot' }, extra: { tenantId, miesiac, krok: 'vat-firma-z-biurem' } });
    return BLAD_ODCZYTU_VAT;
  }
}

/**
 * Księga miesiąca według formy: ewidencja przychodów przy ryczałcie (K3), KPiR
 * przy skali i liniowym (K7); za styczeń także KPiR roku poprzedniego, bo
 * składka zdrowotna liczy się od dochodu z grudnia. Wersje profilu są już
 * przeczytane, więc odczyty ksiąg ich nie powtarzają. Oznaczenia Z-087 idą
 * obok ksiąg; nieudany ich odczyt to błąd odczytu, bo składka wyszłaby za wysoka.
 */
async function czytajKsiegi(
  client: SupabaseClient,
  tenantId: string,
  miesiac: string,
  forma: WersjaProfilu['forma'],
  wersje: readonly WersjaProfilu[],
  kwotyDlaBiura: boolean,
): Promise<
  | { ok: true; wejscie: Ksiegi; bladOdczytuPoprzedniego?: true }
  | { ok: false; komunikat: string; bladOdczytu?: true }
> {
  const rok = Number(miesiac.slice(0, 4));
  let pozaZdrowotna: PozaZdrowotna | null;
  try {
    pozaZdrowotna = await czytajPozaZdrowotna(client, tenantId);
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'ksiegowosc.sprzedaz-majatku' }, extra: { tenantId, miesiac } });
    return { ok: false, komunikat: BLAD_ODCZYTU_OZNACZEN, bladOdczytu: true };
  }
  if (forma === 'ryczalt') {
    const e = await czytajEwidencje(client, tenantId, rok, { wersje, kwotyDlaBiura });
    return e.ok ? { ok: true, wejscie: { ewidencja: e.ewidencja, pozaZdrowotna } } : { ...e, ...(e.komunikat === KOMUNIKAT_ODCZYT ? { bladOdczytu: true as const } : {}) };
  }
  const [biezacy, poprzedni] = await Promise.all([
    czytajKpir(client, tenantId, rok, { wersje }),
    miesiac.endsWith('-01') ? czytajKpir(client, tenantId, rok - 1, { wersje }) : null,
  ]);
  if (!biezacy.ok) return { ...biezacy, ...(biezacy.komunikat === KOMUNIKAT_ODCZYT ? { bladOdczytu: true as const } : {}) };
  return {
    ok: true,
    ...(poprzedni && !poprzedni.ok && poprzedni.komunikat === KOMUNIKAT_ODCZYT ? { bladOdczytuPoprzedniego: true as const } : {}),
    wejscie: {
      pozaZdrowotna,
      kpir: {
        rok: biezacy.kpir,
        poprzedni: poprzedni?.ok ? poprzedni.kpir : null,
        ...(poprzedni && !poprzedni.ok ? { brakPoprzedniego: poprzedni.komunikat } : {}),
      },
    },
  };
}

/** Najnowsza wersja każdego rodzaju (aktualne rozliczenie). */
export function aktualne(rozliczenia: readonly Rozliczenie[]): Map<RodzajRozliczenia, Rozliczenie> {
  const mapa = new Map<RodzajRozliczenia, Rozliczenie>();
  for (const r of rozliczenia) {
    const obecne = mapa.get(r.rodzaj);
    if (!obecne || r.wersja > obecne.wersja) mapa.set(r.rodzaj, r);
  }
  return mapa;
}

export const PO_KONCU_MIESIACA = 'Miesiąc zatwierdza się po jego zakończeniu, gdy są już wszystkie przychody.';

/** Czy miesiąc już się skończył (zatwierdza się dopiero wtedy). */
export const miesiacZakonczony = (miesiac: string, dzis: string) => monthRange(miesiac).to < dzis;

/** Rozliczenia do zatwierdzenia: policzone pozycje ze skrótem innym niż ostatnia wersja i VAT z `wpisanaNadwyzkaDoZapisania`. */
export function doZatwierdzenia(dane: Extract<DaneMiesiaca, { ok: true }>): PozycjaPoliczona[] {
  const ostatnie = aktualne(dane.rozliczenia);
  return dane.pozycje.filter(
    (p): p is PozycjaPoliczona =>
      p.ok && (ostatnie.get(p.rodzaj)?.wejsciaHash !== p.wejsciaHash || (p.rodzaj === 'vat' && dane.wpisanaNadwyzkaDoZapisania === true)),
  );
}

/**
 * Ile z rozliczenia jest już zapłacone: najwyższa zapłacona wersja, tak jak
 * liczy dopłaty `przyrostyZaplat`; do dopłaty zostaje kwota ponad nią.
 */
export function zaplacono(rozliczenia: readonly Rozliczenie[], rodzaj: RodzajRozliczenia): number {
  return rozliczenia.filter((r) => r.rodzaj === rodzaj && r.status === 'zaplacone').reduce((m, r) => Math.max(m, r.kwotaGr), 0);
}
