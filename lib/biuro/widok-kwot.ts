/**
 * Kto widzi kwoty modułu działalności (Z-018).
 *
 * Kwoty zależne od parametrów roku widzi tylko pracownik biura tej firmy,
 * w panelu biura. W firmie z biurem klient nie widzi też kwoty VAT: biuro
 * liczy ją w swoim programie.
 *
 * Czyta klient serwisowy, bo z tych odczytów wynika odmowa: RLS pokazuje
 * `biuro_klienci` tylko pracownikowi biura, więc sesja właściciela dostałaby
 * pustą listę i firma z biurem wyglądałaby na firmę bez biura. Pytania
 * oddają samo „tak” albo „nie”, a `tenantId` i `userId` podaje wołający
 * z sesji albo z zadania w tle, nigdy z treści żądania.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { BiuroKlientRow } from '@/lib/biuro/db-types';
import { domyslnyMiesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { BrakEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { NAZWY_SEKCJI, type NazwaSekcji } from '@/lib/ksiegowosc/parametry';
import { readAllById } from '@/lib/pagination/keyset';
import { createAdminClient } from '@/lib/supabase/admin';

/** `klient` (domyślnie): właściciel, telefon, zadania w tle. `biuro`: panel biura, z id zalogowanego. */
export type OdbiorcaKwot = 'klient' | { biuro: string };

/**
 * Klient przy sekcji parametrów z podpisem księgowej: brak zamiast kwoty, jak przed podpisem. O biurze mówi tylko firmie,
 * która je ma (Z-131); firma bez biura (także po jego odejściu), wyłączona flaga i nieudane sprawdzenie dają zdanie bez powodu.
 */
export const brakDlaKlienta = (sekcja: NazwaSekcji, zBiurem = false) =>
  zBiurem
    ? `Kwoty z tej części (${NAZWY_SEKCJI[sekcja]}) pokazujemy tylko biuru rachunkowemu, które prowadzi firmę, więc tutaj ich nie pokazujemy.`
    : `Kwot z tej części (${NAZWY_SEKCJI[sekcja]}) tutaj nie pokazujemy.`;

/** Pozycja VAT u klienta w firmie z biurem. */
export const VAT_POLICZY_BIURO = 'VAT policzy biuro, więc kwoty VAT tutaj nie pokazujemy.';

/** Podatek dochodowy u klienta w miesiącu, który prowadzi biuro (Z-166): biuro liczy go w swoim programie i nie wysyła przez FaktWay. */
export const PODATEK_POLICZY_BIURO = 'Podatek dochodowy policzy biuro, więc kwoty tutaj nie pokazujemy.';

/** Pozycja VAT u klienta w miesiącu, który rozliczyło biuro, a firma nie ma już biura (Z-132). */
export const VAT_POLICZYLO_BIURO = 'VAT za ten miesiąc policzyło biuro, które prowadziło wtedy firmę, więc kwoty VAT tutaj nie pokazujemy.';

/** Czy brak przy VAT znaczy, że liczy go albo policzyło biuro. */
export const vatOdBiura = (brak: string) => brak === VAT_POLICZY_BIURO || brak === VAT_POLICZYLO_BIURO;

/** Strona VAT i karta „VAT należny” w firmie z biurem (Z-119): kwoty z faktur zostają, ale to nie one są do zapłaty. */
export const VAT_Z_FAKTUR_PRZY_BIURZE = 'Kwotę VAT do zapłaty podaje biuro, bo liczy ją w swoim programie.';

/** To samo na stronie VAT za miesiąc, który rozliczyło biuro, a firma nie ma już biura (Z-132). */
export const VAT_Z_FAKTUR_PO_BIURZE = 'VAT za ten miesiąc policzyło biuro, które prowadziło wtedy firmę. Kwota z faktur może się od tamtej różnić, a plik JPK_V7M za ten miesiąc biuro mogło już złożyć.';

/** Czy brak wynika z zasady „kwoty widzi biuro”, a nie z danych: nagłówek nie pisze wtedy „nie liczymy”. */
export const brakZasadyBiura = (brak: string) =>
  vatOdBiura(brak) || brak === VAT_BEZ_DOSTEPU || brak === PODATEK_POLICZY_BIURO ||
  (Object.keys(NAZWY_SEKCJI) as NazwaSekcji[]).some((s) => brak === brakDlaKlienta(s) || brak === brakDlaKlienta(s, true));

/**
 * Zdanie dla klienta o zasłoniętych wierszach najmu (Z-018); `null`, gdy ich nie ma. Zasłonięta jest ewidencja z podziałem
 * na stawki, który robi moduł; lista wpisów ręcznych niżej dalej pokazuje to, co klient sam wpisał.
 */
export function zdanieZaslonietych(braki: readonly BrakEwidencji[]): string | null {
  const dokumenty = braki.filter((b) => b.zasloniety).map((b) => b.dokument);
  if (dokumenty.length === 0) return null;
  return (
    `Stawek przychodów z najmu (${dokumenty.join(', ')}) nie pokazujemy na ekranie firmy, ` +
    'więc nie ma ich w tej ewidencji, a sum za ten miesiąc nie podajemy.'
  );
}

/** Pozycja VAT, gdy odbiorca `biuro` nie jest potwierdzonym pracownikiem biura tej firmy (także przy błędzie odczytu). */
export const VAT_BEZ_DOSTEPU = 'Nie potwierdziliśmy dostępu pracownika biura do tej firmy, więc kwoty VAT nie pokazujemy.';

/**
 * Wiersz powiązania firmy z biurem; `null`, gdy firma nie ma biura, a `undefined`, gdy panel biura jest wyłączony. Błąd odczytu rzuca.
 * Firma ma najwyżej jedno biuro, a osoba jeden wiersz w biurze (UNIQUE w 00243). Tabele nie mają
 * stanu: koniec współpracy to usunięty wiersz.
 */
async function powiazanie<K extends keyof BiuroKlientRow>(tenantId: string, kolumna: K): Promise<Pick<BiuroKlientRow, K> | null | undefined> {
  if (!(await getGlobalFlagForExecution('biuroEnabled'))) return undefined;
  // Tabele biura dojdą do types/database.ts po wgraniu 00243 (typy z produkcji).
  const admin = createAdminClient() as unknown as SupabaseClient;
  const { data, error } = await admin.from('biuro_klienci').select(kolumna).eq('tenant_id', tenantId).maybeSingle();
  if (error) throw new Error(`Nie udało się sprawdzić biura firmy: ${error.message}`);
  return data as Pick<BiuroKlientRow, K> | null;
}

/** Wyłączony panel (`undefined`) i firma bez biura (`null`) to tutaj to samo: `null`. Korzystają z tego `firmaMaBiuro` i `widziKwotyBiura`. */
const biuroFirmy = async (tenantId: string) => (await powiazanie(tenantId, 'biuro_id'))?.biuro_id ?? null;

/** Czy firma ma biuro. Błąd odczytu rzuca: „nie wiem” to nie „firma bez biura”. */
export async function firmaMaBiuro(tenantId: string): Promise<boolean> {
  return (await biuroFirmy(tenantId)) !== null;
}

/**
 * Czy to działalność, którą prowadzi biuro (Z-138): tylko jej biuro wysyła kwoty składek, spółce nie (`ulozPlan`).
 * Przy wyłączonej fladze `biuroEnabled` odpowiada „nie” i nie czyta tabel biura (`powiazanie`). Błąd odczytu rzuca.
 */
export async function dzialalnoscZBiurem(tenantId: string): Promise<boolean> {
  return (await powiazanie(tenantId, 'rodzaj'))?.rodzaj === 'dzialalnosc';
}

/**
 * Wszystkie takie działalności, dla zadania w tle (Z-138); przy wyłączonym panelu biura żadna. Błąd odczytu rzuca.
 * Bez limitu firm: zadanie sprawdza je po kolei kilkoma krótkimi odczytami, a ma na to 4 godziny (`lib/jobs/boss.ts`).
 */
export async function dzialalnosciZBiurem(): Promise<string[]> {
  if (!(await getGlobalFlagForExecution('biuroEnabled'))) return [];
  const admin = createAdminClient() as unknown as SupabaseClient;
  const wiersze = await readAllById<{ id: string; tenant_id: string }>('klienci biur', (afterId, limit) => {
    let q = admin.from('biuro_klienci').select('id, tenant_id').eq('rodzaj', 'dzialalnosc');
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return wiersze.map((w) => w.tenant_id);
}

/**
 * Zdanie przy VAT z faktur: firma ma biuro albo podany miesiąc rozliczyło biuro, które odeszło (Z-132). Inaczej `null`.
 * Karta z wieloma miesiącami miesiąca nie podaje. Kwoty z faktur nie zależą od biura, więc błąd odczytu ich nie zabiera: idzie do Sentry.
 */
export async function zdanieOVatZFaktur(tenantId: string, miesiac?: string): Promise<string | null> {
  try {
    if (miesiac === undefined) return (await firmaMaBiuro(tenantId)) ? VAT_Z_FAKTUR_PRZY_BIURZE : null;
    const brak = await brakVatOdBiura(tenantId, miesiac);
    return brak === null ? null : brak === VAT_POLICZY_BIURO ? VAT_Z_FAKTUR_PRZY_BIURZE : VAT_Z_FAKTUR_PO_BIURZE;
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'biuro.widok-kwot' }, extra: { tenantId, krok: 'vat-z-faktur' } });
    return null;
  }
}

/**
 * Czy użytkownik pracuje w biurze tej firmy i ma w niej aktywne członkostwo.
 * Fail-closed: błąd odczytu to brak kwot, z wpisem w Sentry.
 */
export async function widziKwotyBiura(tenantId: string, userId: string): Promise<boolean> {
  try {
    const biuroId = await biuroFirmy(tenantId);
    if (biuroId === null) return false;
    const admin = createAdminClient() as unknown as SupabaseClient;
    const [pracownik, czlonek] = await Promise.all([
      admin.from('biuro_pracownicy').select('id').eq('biuro_id', biuroId).eq('user_id', userId).maybeSingle(),
      admin.from('memberships').select('id').eq('organization_id', tenantId).eq('user_id', userId).eq('status', 'active').limit(1).maybeSingle(),
    ]);
    const blad = pracownik.error ?? czlonek.error;
    if (blad) throw new Error(`Nie udało się sprawdzić pracownika biura: ${blad.message}`);
    return pracownik.data !== null && czlonek.data !== null;
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'biuro.widok-kwot' }, extra: { tenantId, krok: 'pracownik-biura' } });
    return false;
  }
}

async function wierszMiesiaca(tenantId: string, miesiac: string) {
  const admin = createAdminClient() as unknown as SupabaseClient;
  const { data, error } = await admin
    .from('biuro_miesiace')
    .select('zatwierdzono_o, kwoty_wyslano_o, dokumenty_komplet_o')
    .eq('tenant_id', tenantId)
    .eq('miesiac', `${miesiac}-01`)
    .maybeSingle();
  if (error) throw new Error(`Nie udało się sprawdzić miesiąca biura: ${error.message}`);
  return data as { zatwierdzono_o: string | null; kwoty_wyslano_o: string | null; dokumenty_komplet_o: string | null } | null;
}

/**
 * Czy miesiąc (`RRRR-MM`) firmy bez biura rozliczyło biuro, które odeszło: zatwierdziło go albo wysłało za niego kwoty
 * (Z-132). Wysłać można tylko zatwierdzone kwoty (`biuro_wyslij_kwoty`, 00245), więc przy obecnym biurze (`miesiacProwadziBiuro`)
 * wystarcza zatwierdzenie. Wiersz miesiąca zostaje wtedy bez biura (00244, `biuro_id` ON DELETE SET NULL). Sam komplet dokumentów to nie rozliczenie.
 */
async function rozliczyloDawneBiuro(tenantId: string, miesiac: string): Promise<boolean> {
  const w = await wierszMiesiaca(tenantId, miesiac);
  return Boolean(w?.zatwierdzono_o ?? w?.kwoty_wyslano_o);
}

/**
 * Zdanie w miejsce kwoty VAT klienta: firma ma biuro (każdy miesiąc, Z-018) albo miesiąc rozliczyło biuro, które odeszło
 * (Z-132). `null`: VAT liczy klient. Błąd odczytu rzuca.
 */
export async function brakVatOdBiura(tenantId: string, miesiac: string): Promise<string | null> {
  const biuro = await powiazanie(tenantId, 'biuro_id');
  if (biuro === undefined) return null;
  if (biuro !== null) return VAT_POLICZY_BIURO;
  return (await rozliczyloDawneBiuro(tenantId, miesiac)) ? VAT_POLICZYLO_BIURO : null;
}

/**
 * Które z podanych osób pracują w biurze tej firmy (Z-129); pusty zbiór, gdy panel biura jest wyłączony albo firma nie ma
 * biura. Pracownik innego biura jest tu zwykłym członkiem firmy, jak w dzwonku (00273). Błąd odczytu rzuca.
 */
export async function pracownicyBiuraFirmy(tenantId: string, osoby: readonly string[]): Promise<ReadonlySet<string>> {
  const biuroId = await biuroFirmy(tenantId);
  if (biuroId === null || osoby.length === 0) return new Set();
  const admin = createAdminClient() as unknown as SupabaseClient;
  const { data, error } = await admin.from('biuro_pracownicy').select('user_id').eq('biuro_id', biuroId).in('user_id', [...osoby]);
  if (error) throw new Error(`Nie udało się odczytać pracowników biura firmy: ${error.message}`);
  return new Set((data ?? []).map((w) => (w as { user_id: string }).user_id));
}

/**
 * Czy odpowiedź na pytanie daje osoba z biura tej firmy, do zapisania przy zgodzie w chwili odpowiedzi (Z-161): skład biura
 * się zmienia, a odpowiedź ma zostać tym, czym była. `null`: firma nie ma biura albo nie udało się sprawdzić. Nie rzuca, bo
 * to opis odpowiedzi, a nie prawo do niej (o prawie rozstrzyga `czyOdpowiadaNaPytania`); błąd idzie do Sentry.
 */
export async function odpowiedzZBiura(tenantId: string, userId: string): Promise<boolean | null> {
  try {
    if ((await biuroFirmy(tenantId)) === null) return null;
    return (await pracownicyBiuraFirmy(tenantId, [userId])).has(userId);
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'biuro.widok-kwot' }, extra: { tenantId, krok: 'odpowiedz-z-biura' } });
    return null;
  }
}

/**
 * Czy ta osoba odpowiada w aplikacji na pytania od biura (Z-161): właściciel albo administrator, który nie pracuje w biurze
 * tej firmy, jak przy oznaczaniu zapłaty (`czyMozeOznaczycZaplate`). Inaczej biuro czytałoby jako odpowiedź klienta to, co samo wpisało.
 * Wyjątek: gdy firma nie ma poza biurem żadnego aktywnego właściciela ani administratora (np. księgowa prowadzi w biurze własną
 * firmę), odpowiada osoba z biura, bo pytanie bez odpowiedzi wstrzymałoby miesiąc. Błąd odczytu rzuca: „nie wiem” to nie zgoda.
 * Pytanie pada tuż przed zapisem, a nie w jego transakcji, jak przy roli: zmiana osób w tej sekundzie działa od następnej odpowiedzi.
 */
export async function czyOdpowiadaNaPytania(tenantId: string, userId: string, rola: string): Promise<boolean> {
  if (rola !== 'owner' && rola !== 'admin') return false;
  if (!(await pracownicyBiuraFirmy(tenantId, [userId])).has(userId)) return true;
  const admin = createAdminClient();
  const osoby = await readAllById<{ id: string; user_id: string }>('właściciele i administratorzy firmy', (afterId, limit) => {
    let q = admin.from('memberships').select('id, user_id').eq('organization_id', tenantId).in('role', ['owner', 'admin']).eq('status', 'active');
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const zBiura = await pracownicyBiuraFirmy(tenantId, osoby.map((o) => o.user_id));
  return osoby.every((o) => zBiura.has(o.user_id));
}

/**
 * Czy miesiąc (`RRRR-MM`) prowadzi biuro (Z-065): od pierwszego miesiąca, który biuro rozlicza w dniu powiązania
 * (`domyslnyMiesiacBiura`), a wcześniejszy tylko wtedy, gdy biuro go zatwierdziło albo oznaczyło komplet dokumentów.
 * Sam wiersz w `biuro_miesiace` nie wystarcza (Z-119): zakłada go też „Sprawdzone” przy jednym wyjątku (00244).
 * Firma, od której biuro odeszło, zostaje przy jego zasadach w miesiącach, które ono rozliczyło: `dawne-biuro` (Z-132).
 * Błąd odczytu i zła data rzucają.
 * Flagę i obie tabele czyta klient serwisowy (`createAdminClient`), nie sesja, więc działa też w zadaniu w tle (Z-112).
 */
export async function miesiacProwadziBiuro(tenantId: string, miesiac: string): Promise<false | 'biuro' | 'dawne-biuro'> {
  const biuro = await powiazanie(tenantId, 'created_at');
  if (biuro === undefined) return false;
  if (biuro === null) return (await rozliczyloDawneBiuro(tenantId, miesiac)) ? 'dawne-biuro' : false;
  if (miesiac >= domyslnyMiesiacBiura(new Date(biuro.created_at))) return 'biuro';
  const w = await wierszMiesiaca(tenantId, miesiac);
  return (w?.zatwierdzono_o ?? w?.dokumenty_komplet_o) ? 'biuro' : false;
}

/**
 * Rozliczenia miesiąca na ekran klienta (strona, telefon): bez wersji, których kwotę widzi tylko biuro
 * (`Rozliczenie.tylkoBiuro`, Z-018), a w miesiącu biura bez żadnej wersji z wyliczenia modułu, także sprzed
 * przyjścia biura (Z-065). Zapłata wpisana ręcznie zostaje: to kwota z PUE ZUS. Fail-closed: przy błędzie
 * odczytu dawnych kwot nie ma, a błąd idzie do Sentry. Tylko dla ekranu: zadania w tle potrzebują pełnej listy.
 *
 * Pozycja VAT z kwotą znaczy, że ten sam odczyt miesiąca sprawdził już, że nie prowadzi go biuro (`czytajTenMiesiac`),
 * więc drugiego pytania nie ma: jego błąd zabrałby zapłatę spod kwoty i klient zapłaciłby VAT drugi raz.
 */
export async function rozliczeniaDlaKlienta<T extends { tylkoBiuro?: true; reczna: boolean }>(
  tenantId: string,
  miesiac: string,
  odczyt: { rozliczenia: readonly T[]; pozycje?: readonly { rodzaj: string; ok: boolean }[] },
): Promise<T[]> {
  const jawne = odczyt.rozliczenia.filter((r) => !r.tylkoBiuro);
  const reczne = jawne.filter((r) => r.reczna);
  const vatZKwota = odczyt.pozycje?.some((p) => p.rodzaj === 'vat' && p.ok) ?? false;
  if (vatZKwota || reczne.length === jawne.length) return jawne;
  try {
    return (await miesiacProwadziBiuro(tenantId, miesiac)) ? reczne : jawne;
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'biuro.widok-kwot' }, extra: { tenantId, miesiac, krok: 'miesiac-biura' } });
    return reczne;
  }
}
