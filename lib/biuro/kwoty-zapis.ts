/**
 * Kwoty zatwierdzone przez biuro (Z-025, migracja 00245; Z-046, 00250): zatwierdzenie,
 * wysłanie, „zapłacone” i odczyt.
 *
 * Wszystko klientem z sesji użytkownika (poza `potwierdzKwotyProgramu`): o tym, kto może,
 * decyduje baza z `auth.uid()`. Odmowa i błąd to `{ ok: false }` z powodem, nigdy pusta lista.
 *
 * Typy ręcznie, bo `types/database.ts` powstaje z produkcji dopiero po wgraniu
 * migracji (docs/runbooks/wgrywanie-migracji.md); wzór: `lib/flo/db-types.ts`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { DokumentyDoZapisu } from '@/lib/biuro/dokumenty-po-zatwierdzeniu';
import { partiami } from '@/lib/biuro/partiami';
import { POSTGREST_MAX_ROWS, readAllById } from '@/lib/pagination/keyset';

/** Rodzaje z CHECK w 00245. Podatek dochodowy i VAT liczy biuro w swoim programie. */
export const RODZAJE_KWOT = ['zus_spoleczne', 'zdrowotna'] as const;
export type RodzajKwoty = (typeof RODZAJE_KWOT)[number];

/** `program`: policzył FaktWay; `biuro`: wpisana z programu biura (Z-103). */
export type ZrodloKwoty = 'program' | 'biuro';

/** Wiersz tabeli `biuro_kwoty`. */
export interface BiuroKwotaRow {
  id: string;
  /** Biuro, które zatwierdziło; null, gdy je usunięto. */
  biuro_id: string | null;
  tenant_id: string;
  /** `RRRR-MM-01`. */
  miesiac: string;
  wersja: number;
  rodzaj: RodzajKwoty;
  kwota_gr: number;
  /** `RRRR-MM-DD`. */
  termin: string;
  zatwierdzil: string | null;
  zatwierdzono_o: string;
  wyslano_o: string | null;
  zaplacono_o: string | null;
  zaplacil: string | null;
  /** Skąd biuro ma kwotę (00271). To nie tajemnica, ale trasa telefonu układa odpowiedź z wybranych pól i tego nie podaje. */
  zrodlo: ZrodloKwoty;
}

/** Wynik `moje_poprzednio_zaplacone` (00250). */
export interface PoprzedniaZaplataRow {
  rodzaj: RodzajKwoty;
  kwota_gr: number;
  zaplacono_o: string;
}

/** Wynik `moje_wczesniej_wyslane` (00288). */
export interface WczesniejWyslanaRow {
  rodzaj: RodzajKwoty;
  kwota_gr: number;
  wyslano_o: string;
  zaplacono_o: string | null;
}

/**
 * Jedna kwota do zatwierdzenia; te same nazwy pól czyta `biuro_zatwierdz_miesiac`. Źródło zapisuje baza ze
 * swoich danych; podane tutaj sprawdza, czy ekran i baza mówią o tej samej kwocie.
 */
export type KwotaDoZatwierdzenia = Pick<BiuroKwotaRow, 'rodzaj' | 'kwota_gr' | 'termin'> & Partial<Pick<BiuroKwotaRow, 'zrodlo'>> & {
  /** Numer zapisu z `potwierdzKwotyProgramu`; tylko przy kwocie programu. */
  potwierdzenie?: string;
};

export type WynikWysylki = 'wyslano' | 'niezatwierdzony' | 'brak_dostepu';
const WYNIKI_WYSYLKI: ReadonlySet<unknown> = new Set<WynikWysylki>(['wyslano', 'niezatwierdzony', 'brak_dostepu']);

/** Tyle firm przyjmuje jedno wywołanie `biuro_wyslij_kwoty`; PostgREST więcej wierszy by uciął. */
const LIMIT_FIRM = 1000;

/**
 * `nowsza_wersja`: biuro wysłało już poprawione kwoty, ekran trzeba odświeżyć.
 * `odrzucone`: baza nie przyjęła wartości. `blad`: nie wiadomo, co się stało.
 */
export type PowodOdmowy = 'brak_dostepu' | 'odrzucone' | 'nowsza_wersja' | 'blad';
export type Odmowa = { ok: false; powod: PowodOdmowy };
/** Tylko przy zatwierdzaniu: ktoś właśnie wpisał albo wycofał kwotę z programu biura (00271). Obsługuje ją `zatwierdzMiesiacAction`. */
export type KwotyZmienione = { ok: false; powod: 'zmienione' };

/** 22P02 to zły identyfikator, 22023 i 22008 z funkcji i rzutowania daty, 23502, 23505 i 23514 z więzów tabeli. */
const KODY_ODRZUCENIA: ReadonlySet<string> = new Set(['22P02', '22023', '22007', '22008', '23502', '23505', '23514']);

export function odmowa(gdzie: string, error: { code?: string; message: string }): Odmowa {
  if (error.code === '42501') return { ok: false, powod: 'brak_dostepu' };
  if (error.message === 'newer_version_sent') return { ok: false, powod: 'nowsza_wersja' };
  console.error(`[biuro] ${gdzie}:`, error.code, error.message);
  return { ok: false, powod: KODY_ODRZUCENIA.has(error.code ?? '') ? 'odrzucone' : 'blad' };
}

export function wyjatek(gdzie: string, e: unknown): Odmowa {
  console.error(`[biuro] ${gdzie}:`, e instanceof Error ? e.message : e);
  return { ok: false, powod: 'blad' };
}

// ─── Zapis ──────────────────────────────────────────────────────

/**
 * Zapisuje kluczem serwera kwoty programu, które serwer właśnie policzył, i oddaje listę z ich numerami (00296).
 * Baza porównuje z tym zapisem zatwierdzaną kwotę. Zapis dotyczy jednej osoby, firmy i miesiąca, jest ważny
 * 5 minut i działa raz, więc woła się to tuż przed `zatwierdzMiesiacKlienta`, przy każdym zatwierdzeniu od nowa.
 * O dostępie do firmy dalej decyduje sesja w `zatwierdzMiesiacKlienta`. Kwot biura baza ma już wpisane.
 */
export async function potwierdzKwotyProgramu(
  serwer: SupabaseClient,
  { userId, tenantId, miesiac }: { userId: string; tenantId: string; miesiac: string },
  kwoty: readonly KwotaDoZatwierdzenia[],
): Promise<{ ok: true; kwoty: KwotaDoZatwierdzenia[] } | Odmowa> {
  const zNumerami = kwoty.map((k) => (k.zrodlo === 'biuro' ? k : { ...k, potwierdzenie: crypto.randomUUID() }));
  const wiersze = zNumerami.flatMap(({ potwierdzenie, rodzaj, kwota_gr }) =>
    potwierdzenie ? [{ id: potwierdzenie, user_id: userId, tenant_id: tenantId, miesiac: `${miesiac}-01`, rodzaj, kwota_gr }] : []);
  if (wiersze.length === 0) return { ok: true, kwoty: zNumerami };
  try {
    const { error } = await serwer.from('biuro_kwoty_policzone').insert(wiersze);
    return error ? odmowa('zapis policzonych kwot', error) : { ok: true, kwoty: zNumerami };
  } catch (e) {
    return wyjatek('zapis policzonych kwot', e);
  }
}

/**
 * Zapisuje nową wersję obu składek zakończonego miesiąca `RRRR-MM` i zatwierdza go.
 * Zmienione kwoty to kolejna wersja, która czeka na wysłanie. Te same kwoty
 * (drugie kliknięcie, ponowienie) oddają numer dotychczasowej i nie cofają wysłania.
 * Dokumenty z ekranu zapisują się w tej samej transakcji (00287).
 * `sprawdzone`: klucze z odczytu, na których opiera się zatwierdzenie. Gdy któryś cofnięto przed zapisem, baza odmawia jak przy zmienionej kwocie (00292).
 */
export async function zatwierdzMiesiacKlienta(
  client: SupabaseClient,
  tenantId: string,
  miesiac: string,
  kwoty: readonly KwotaDoZatwierdzenia[],
  dokumenty: DokumentyDoZapisu,
  sprawdzone: readonly string[] = [],
): Promise<{ ok: true; wersja: number } | Odmowa | KwotyZmienione> {
  try {
    const { data, error } = await client.rpc('biuro_zatwierdz_miesiac_sprawdzony', {
      p_tenant: tenantId,
      p_miesiac: `${miesiac}-01`,
      p_kwoty: kwoty.map(({ rodzaj, kwota_gr, termin, zrodlo, potwierdzenie }) => ({ rodzaj, kwota_gr, termin, ...(zrodlo && { zrodlo }), ...(potwierdzenie && { potwierdzenie }) })),
      p_dokumenty: dokumenty,
      p_sprawdzone: sprawdzone,
    });
    if (error?.message === 'amounts_changed') return { ok: false, powod: 'zmienione' };
    if (error) return odmowa('zatwierdzenie miesiąca', error);
    if (!Number.isSafeInteger(data) || data < 1) throw new Error('odpowiedź funkcji nie jest numerem wersji');
    return { ok: true, wersja: data as number };
  } catch (e) {
    return wyjatek('zatwierdzenie miesiąca', e);
  }
}

/**
 * Wysyła klientom ostatnią zatwierdzoną wersję. Wynik ma każda firma z listy;
 * `wyslano` także wtedy, gdy ta wersja poszła już wcześniej (data zostaje).
 */
export async function wyslijKwotyKlientom(
  client: SupabaseClient,
  tenantIds: readonly string[],
  miesiac: string,
): Promise<{ ok: true; wyniki: Map<string, WynikWysylki> } | Odmowa> {
  const firmy = [...new Set(tenantIds.map((id) => id.toLowerCase()))];
  const wyniki = new Map<string, WynikWysylki>();
  if (firmy.length === 0) return { ok: true, wyniki };
  if (firmy.length > LIMIT_FIRM) return { ok: false, powod: 'odrzucone' };
  try {
    const { data, error } = await client.rpc('biuro_wyslij_kwoty', { p_tenants: firmy, p_miesiac: `${miesiac}-01` });
    if (error) return odmowa('wysłanie kwot', error);
    if (!Array.isArray(data)) throw new Error('odpowiedź funkcji nie jest listą');
    for (const w of data as { tenant_id: string; wynik: WynikWysylki }[]) {
      if (!WYNIKI_WYSYLKI.has(w.wynik)) throw new Error('nieznany wynik wysłania');
      wyniki.set(w.tenant_id, w.wynik);
    }
    if (wyniki.size !== firmy.length || !firmy.every((id) => wyniki.has(id))) throw new Error('brak wyniku dla części firm');
    return { ok: true, wyniki };
  } catch (e) {
    return wyjatek('wysłanie kwot', e);
  }
}

/** Klient (owner albo admin firmy) oznacza widoczną kwotę jako zapłaconą albo to cofa. */
export async function oznaczKwoteZaplacona(
  client: SupabaseClient,
  kwotaId: string,
  zaplacone: boolean,
): Promise<{ ok: true } | Odmowa> {
  try {
    const { error } = await client.rpc('klient_oznacz_zaplacone', { p_id: kwotaId, p_zaplacone: zaplacone });
    return error ? odmowa('oznaczenie zapłaty', error) : { ok: true };
  } catch (e) {
    return wyjatek('oznaczenie zapłaty', e);
  }
}

// ─── Odczyt ─────────────────────────────────────────────────────

const TEKSTY = ['id', 'tenant_id', 'miesiac', 'termin', 'zatwierdzono_o'] as const;
const TEKSTY_LUB_NULL = ['biuro_id', 'zatwierdzil', 'wyslano_o', 'zaplacono_o', 'zaplacil'] as const;

function poprawnaKwota(w: unknown): w is BiuroKwotaRow {
  if (typeof w !== 'object' || w === null) return false;
  const r = w as Record<string, unknown>;
  return (
    TEKSTY.every((k) => typeof r[k] === 'string') &&
    TEKSTY_LUB_NULL.every((k) => r[k] === null || typeof r[k] === 'string') &&
    Number.isSafeInteger(r.wersja) &&
    Number.isSafeInteger(r.kwota_gr) && (r.kwota_gr as number) >= 0 &&
    (RODZAJE_KWOT as readonly unknown[]).includes(r.rodzaj)
  );
}

export type WynikKwot = { ok: true; kwoty: BiuroKwotaRow[] } | Odmowa;

/** Jedna wersja jednego miesiąca, najnowsza pasująca; składki społeczne przed zdrowotną. */
async function najnowszaWersja(
  client: SupabaseClient,
  tenantId: string,
  miesiac: string | undefined,
  tylkoWyslane: boolean,
  przedWersja?: number,
): Promise<WynikKwot> {
  try {
    let zapytanie = client.from('biuro_kwoty').select('*').eq('tenant_id', tenantId);
    if (miesiac !== undefined) zapytanie = zapytanie.eq('miesiac', `${miesiac}-01`);
    if (tylkoWyslane) zapytanie = zapytanie.not('wyslano_o', 'is', null);
    if (przedWersja !== undefined) zapytanie = zapytanie.lt('wersja', przedWersja);
    // Wersja ma najwyżej jeden wiersz na rodzaj, więc pierwsze wiersze to cała najnowsza.
    const { data, error } = await zapytanie
      .order('miesiac', { ascending: false })
      .order('wersja', { ascending: false })
      .order('rodzaj', { ascending: false })
      .limit(RODZAJE_KWOT.length);
    if (error) return odmowa('odczyt kwot', error);
    if (!Array.isArray(data) || !data.every(poprawnaKwota)) throw new Error('wiersz poza kształtem z 00245');
    return { ok: true, kwoty: data.filter((k) => k.miesiac === data[0].miesiac && k.wersja === data[0].wersja) };
  } catch (e) {
    return wyjatek('odczyt kwot', e);
  }
}

/**
 * Co widzi klient: ostatnia wysłana wersja miesiąca `RRRR-MM`, a bez miesiąca
 * ostatniego miesiąca z wysłanymi kwotami. Pusta lista: biuro nic nie wysłało.
 * Klient bazy musi mieć nagłówek aktywnej firmy.
 */
export function czytajWyslaneKwoty(client: SupabaseClient, tenantId: string, miesiac?: string): Promise<WynikKwot> {
  return najnowszaWersja(client, tenantId, miesiac, true);
}

/**
 * Wszystkie wysłane wersje miesiąca `RRRR-MM`, dla przypomnienia o terminie (Z-161): `kwoty` z ostatniej, czyli to samo co
 * `czytajWyslaneKwoty`, i `wczesniejsze`, od najnowszej. Zadanie w tle nie ma zalogowanego, więc nie zapyta
 * `moje_poprzednio_zaplacone` (00250) ani `moje_wczesniej_wyslane` (00288). Jedno zapytanie, więc wersje do siebie pasują.
 */
export async function czytajWyslaneWersje(
  client: SupabaseClient,
  tenantId: string,
  miesiac: string,
): Promise<{ ok: true; kwoty: BiuroKwotaRow[]; wczesniejsze: BiuroKwotaRow[] } | Odmowa> {
  try {
    const { data, error } = await client
      .from('biuro_kwoty')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('miesiac', `${miesiac}-01`)
      .not('wyslano_o', 'is', null)
      .order('wersja', { ascending: false })
      .order('rodzaj', { ascending: false })
      .limit(POSTGREST_MAX_ROWS);
    if (error) return odmowa('wysłane wersje kwot', error);
    if (!Array.isArray(data) || !data.every(poprawnaKwota)) throw new Error('wiersz poza kształtem z 00245');
    // Miesiąc ma kilka wersji; pełna odpowiedź mogłaby być ucięta.
    if (data.length >= POSTGREST_MAX_ROWS) throw new Error('za dużo wersji kwot na jedno zapytanie');
    const ostatnia = data[0]?.wersja;
    return { ok: true, kwoty: data.filter((k) => k.wersja === ostatnia), wczesniejsze: data.filter((k) => k.wersja !== ostatnia) };
  } catch (e) {
    return wyjatek('wysłane wersje kwot', e);
  }
}

/** Kwoty i terminy bez źródła i biura: po tym poznajemy, czy dla klienta coś się zmienia. */
export const kluczKwot = (kwoty: readonly KwotaDoZatwierdzenia[]): string => kwoty.map((k) => `${k.rodzaj}:${k.kwota_gr}:${k.termin}`).sort().join();

/**
 * Czy ta wersja poprawia kwoty, które klient już dostał (Z-145): przed nią wysłano inną kwotę albo termin. Sam numer tego
 * nie mówi: wersja 2 bywa pierwszą wysłaną, a nowe biuro wysyła czasem te same kwoty co poprzednie.
 * Biuro widzi w RLS wszystkie wersje swojego klienta, także wysłane przez poprzednie biuro (00245). `null`: nie wiadomo.
 */
export async function czyPoprawka(client: SupabaseClient, kwoty: readonly BiuroKwotaRow[]): Promise<boolean | null> {
  const [ta] = kwoty;
  if (!ta) return null;
  if (ta.wersja === 1) return false;
  const wczesniej = await najnowszaWersja(client, ta.tenant_id, ta.miesiac.slice(0, 7), true, ta.wersja);
  if (!wczesniej.ok) return null;
  return wczesniej.kwoty.length > 0 && kluczKwot(wczesniej.kwoty) !== kluczKwot(kwoty);
}

/**
 * Ostatnia wysłana wersja każdego miesiąca od `od` (włącznie) do `przed` (bez niego), od najstarszego.
 * Pracownik biura widzi w bazie wszystkie wersje, więc wybór ostatniej wysłanej jest tutaj, a nie tylko w RLS.
 */
export async function czytajWyslaneMiesiace(
  client: SupabaseClient,
  tenantId: string,
  od: string,
  przed: string,
): Promise<{ ok: true; miesiace: BiuroKwotaRow[][] } | Odmowa> {
  try {
    // Jedno zapytanie, nie strony: poprawka wysłana między stronami dałaby połowę wersji, czyli za małą kwotę.
    const { data, error } = await client
      .from('biuro_kwoty')
      .select('*')
      .eq('tenant_id', tenantId)
      .gte('miesiac', `${od}-01`)
      .lt('miesiac', `${przed}-01`)
      .not('wyslano_o', 'is', null)
      .limit(POSTGREST_MAX_ROWS);
    if (error) return odmowa('wcześniejsze miesiące', error);
    if (!Array.isArray(data) || !data.every(poprawnaKwota)) throw new Error('wiersz poza kształtem z 00245');
    // Rok jednej firmy to kilkadziesiąt wierszy; pełna odpowiedź mogłaby być ucięta.
    if (data.length >= POSTGREST_MAX_ROWS) throw new Error('za dużo wersji kwot na jedno zapytanie');
    const miesiace = new Map<string, BiuroKwotaRow[]>();
    for (const w of data) {
      const dotad = miesiace.get(w.miesiac) ?? [];
      const wersja = dotad[0]?.wersja ?? 0;
      if (w.wersja > wersja) miesiace.set(w.miesiac, [w]);
      else if (w.wersja === wersja) dotad.push(w);
    }
    return { ok: true, miesiace: [...miesiace].sort(([a], [b]) => a.localeCompare(b)).map(([, kwoty]) => kwoty) };
  } catch (e) {
    return wyjatek('wcześniejsze miesiące', e);
  }
}

/** Jedna kwota firmy, jeśli ta osoba ją widzi (RLS): klient nie dostaje cudzej, niewysłanej ani zastąpionej nowszą. */
export async function czytajKwote(client: SupabaseClient, tenantId: string, kwotaId: string): Promise<{ ok: true; kwota: BiuroKwotaRow | null } | Odmowa> {
  try {
    const { data, error } = await client.from('biuro_kwoty').select('*').eq('tenant_id', tenantId).eq('id', kwotaId).maybeSingle();
    if (error) return odmowa('odczyt kwoty', error);
    if (data !== null && !poprawnaKwota(data)) throw new Error('wiersz poza kształtem z 00245');
    return { ok: true, kwota: data };
  } catch (e) {
    return wyjatek('odczyt kwoty', e);
  }
}

/**
 * Kwoty, które klient zapłacił, zanim biuro wysłało inną w wersji `wersja`:
 * najwyżej jedna na rodzaj, bez rodzajów z tą samą kwotą. Firma z nagłówka
 * aktywnej firmy klienta bazy.
 */
export async function czytajPoprzednioZaplacone(
  client: SupabaseClient,
  miesiac: string,
  wersja: number,
): Promise<{ ok: true; zaplaty: PoprzedniaZaplataRow[] } | Odmowa> {
  try {
    const { data, error } = await client.rpc('moje_poprzednio_zaplacone', { p_miesiac: `${miesiac}-01`, p_wersja: wersja });
    if (error) return odmowa('poprzednie zapłaty', error);
    const poprawna = (w: Partial<PoprzedniaZaplataRow> | null) =>
      (RODZAJE_KWOT as readonly unknown[]).includes(w?.rodzaj) && Number.isSafeInteger(w?.kwota_gr) && typeof w?.zaplacono_o === 'string';
    if (!Array.isArray(data) || !data.every(poprawna)) throw new Error('wiersz poza kształtem z 00250');
    return { ok: true, zaplaty: data as PoprzedniaZaplataRow[] };
  } catch (e) {
    return wyjatek('poprzednie zapłaty', e);
  }
}

/**
 * Kwoty wysłane przed wersją `wersja` i od niej inne, także bez oznaczonej zapłaty (Z-139):
 * najwyżej jedna, ostatnia, na rodzaj. Firma z nagłówka aktywnej firmy klienta bazy.
 */
export async function czytajWczesniejWyslane(
  client: SupabaseClient,
  miesiac: string,
  wersja: number,
): Promise<{ ok: true; kwoty: WczesniejWyslanaRow[] } | Odmowa> {
  try {
    const { data, error } = await client.rpc('moje_wczesniej_wyslane', { p_miesiac: `${miesiac}-01`, p_wersja: wersja });
    if (error) return odmowa('wcześniej wysłane kwoty', error);
    const poprawna = (w: Partial<WczesniejWyslanaRow> | null) =>
      (RODZAJE_KWOT as readonly unknown[]).includes(w?.rodzaj) && Number.isSafeInteger(w?.kwota_gr) && typeof w?.wyslano_o === 'string' &&
      (w.zaplacono_o === null || typeof w.zaplacono_o === 'string');
    if (!Array.isArray(data) || !data.every(poprawna)) throw new Error('wiersz poza kształtem z 00288');
    return { ok: true, kwoty: data as WczesniejWyslanaRow[] };
  } catch (e) {
    return wyjatek('wcześniej wysłane kwoty', e);
  }
}

/**
 * Ten sam warunek co w `klient_oznacz_zaplacone` (00245): owner albo admin firmy,
 * ale nie pracownik biura, które ją prowadzi. Decyduje i tak baza; to jest dla
 * ekranu, żeby nie pokazywał przycisku, który odmówi.
 */
export async function czyMozeOznaczycZaplate(client: SupabaseClient, tenantId: string, rola: string): Promise<{ ok: true; moze: boolean } | Odmowa> {
  if (rola !== 'owner' && rola !== 'admin') return { ok: true, moze: false };
  try {
    // Filtr w bazie: bez niego długa lista klientów biura byłaby ucięta przez PostgREST.
    const { data, error } = await client.rpc('moi_klienci_biura').select('tenant_id').eq('tenant_id', tenantId);
    if (error) return odmowa('prawo do oznaczenia zapłaty', error);
    if (!Array.isArray(data)) throw new Error('odpowiedź funkcji nie jest listą');
    return { ok: true, moze: data.length === 0 };
  } catch (e) {
    return wyjatek('prawo do oznaczenia zapłaty', e);
  }
}

/** Dla panelu biura: ostatnia zatwierdzona wersja, także niewysłana (`wyslano_o` puste). */
export function czytajZatwierdzoneKwoty(client: SupabaseClient, tenantId: string, miesiac: string): Promise<WynikKwot> {
  return najnowszaWersja(client, tenantId, miesiac, false);
}

/** Z wiersza tyle, ile potrzebuje zdanie na tablicy klientów (Z-126). */
export type WyslanaKwota = Pick<BiuroKwotaRow, 'id' | 'tenant_id' | 'wersja' | 'kwota_gr' | 'termin' | 'wyslano_o' | 'zaplacono_o'>;

/**
 * Dla tablicy biura: co ma teraz każdy klient, czyli ostatnia wysłana wersja miesiąca, według firmy.
 * Firmy wybiera RLS (`moi_klienci_biura`). Jedno zapytanie dla wszystkich; następne dopiero, gdy strona jest pełna.
 * Niepełna strona znaczy tu koniec, bo prosimy o najwyżej 500 wierszy, a PostgREST ucina dopiero przy 1000 (`POSTGREST_MAX_ROWS`).
 * Poprawka wysłana między stronami potrafi dać jedną składkę z dwóch (Z-167). Wersja ma zawsze obie: inną
 * odrzuca baza (`biuro_zatwierdz_miesiac`, 00271, „jsonb_array_length(p_kwoty) <> 2”; test: `rls-biuro-kwoty.test.ts`, „tablica biura…”), a wysłanie
 * oznacza obie naraz. Taką firmę czytamy więc jeszcze raz, jednym zapytaniem. Gdy dalej brakuje składki, cały odczyt jest nieudany:
 * tablica pokazuje klientów, a zamiast zdań o kwotach mówi, że nie udało się ich sprawdzić.
 */
export async function czytajWyslaneKlientow(client: SupabaseClient, miesiac: string): Promise<{ ok: true; firmy: Map<string, WyslanaKwota[]> } | Odmowa> {
  try {
    let koniec = false;
    const wiersze = await readAllById<WyslanaKwota>('wysłane kwoty', async (afterId, limit) => {
      if (koniec) return { data: [], error: null };
      let q = client
        .from('biuro_kwoty')
        .select('id, tenant_id, wersja, kwota_gr, termin, wyslano_o, zaplacono_o')
        .eq('miesiac', `${miesiac}-01`)
        .not('wyslano_o', 'is', null);
      if (afterId) q = q.gt('id', afterId);
      const strona = await q.order('id', { ascending: true }).limit(limit);
      koniec = (strona.data?.length ?? limit) < limit;
      return strona;
    });
    const firmy = new Map<string, WyslanaKwota[]>();
    for (const w of wiersze) {
      const dotad = firmy.get(w.tenant_id) ?? [];
      const wersja = dotad[0]?.wersja ?? 0;
      if (w.wersja > wersja) firmy.set(w.tenant_id, [w]);
      else if (w.wersja === wersja) dotad.push(w);
    }
    const niepelne = [...firmy].flatMap(([firma, kwoty]) => (kwoty.length < RODZAJE_KWOT.length ? [firma] : []));
    for (const { firma, wynik } of await partiami(niepelne, async (firma) => ({ firma, wynik: await czytajWyslaneKwoty(client, firma, miesiac) }))) {
      if (!wynik.ok) return wynik;
      if (wynik.kwoty.length < RODZAJE_KWOT.length) throw new Error('ostatnia wysłana wersja nie ma obu składek');
      firmy.set(firma, wynik.kwoty);
    }
    return { ok: true, firmy };
  } catch (e) {
    return wyjatek('wysłane kwoty klientów', e);
  }
}
