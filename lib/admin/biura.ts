/**
 * Biura rachunkowe w panelu operatora (Z-057): odczyty stron i zapisy akcji.
 *
 * Tabele z 00243 dają zapis tylko `service_role`. Odczyty same sprawdzają
 * operatora; zapisy dostają klienta od akcji, która zrobiła to przed nimi.
 * PostgREST nie ma transakcji, więc dwa kroki naraz (biuro z właścicielem,
 * odebranie roli i kontrola) cofają się same, gdy drugi się nie uda.
 */

import 'server-only';

import { randomUUID } from 'node:crypto';

import { requireAdmin } from '@/lib/auth/admin-guard';
import { emailsForUserIds, scanAuthUsers } from '@/lib/auth/auth-users';
import type { BiuroPracownikRow, BiuroRow } from '@/lib/biuro/db-types';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import { readAllById, type KeysetPage } from '@/lib/pagination/keyset';
import { createAdminClient } from '@/lib/supabase/admin';

export type KlientAdmina = ReturnType<typeof createAdminClient>;
export type RolaWBiurze = BiuroPracownikRow['rola'];

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ─── Odczyty ────────────────────────────────────────────────────

export interface BiuroNaLiscie {
  id: string;
  nazwa: string;
  demo: boolean;
  pracownicy: number;
  klienci: number;
  /** Nikt nie zmieni danych biura (np. po usunięciu konta właściciela); następcę wyznacza operator. */
  bezWlasciciela: boolean;
}

export async function listaBiur(): Promise<BiuroNaLiscie[]> {
  await requireAdmin();
  const klient = createAdminClient();

  /** Stronami, bo PostgREST ucina odpowiedź do 1000. */
  const czytaj = <T extends { id: string; biuro_id: string }>(tabela: 'biuro_pracownicy' | 'biuro_klienci', kolumny: string) =>
    readAllById<T>(`${tabela}: odczyt`, (poId, limit) => {
      let pytanie = klient.from(tabela).select(kolumny);
      if (poId) pytanie = pytanie.gt('id', poId);
      return pytanie.order('id', { ascending: true }).limit(limit) as unknown as PromiseLike<KeysetPage<T>>;
    });
  /** Ile wierszy ma każde biuro. */
  const policz = (wiersze: { biuro_id: string }[]) => {
    const ile = new Map<string, number>();
    for (const w of wiersze) ile.set(w.biuro_id, (ile.get(w.biuro_id) ?? 0) + 1);
    return ile;
  };

  const [biura, osoby, firmy] = await Promise.all([
    readAllById<Pick<BiuroRow, 'id' | 'nazwa' | 'demo'>>('biura: odczyt', (poId, limit) => {
      let pytanie = klient.from('biura').select('id, nazwa, demo');
      if (poId) pytanie = pytanie.gt('id', poId);
      return pytanie.order('id', { ascending: true }).limit(limit);
    }),
    czytaj<Pick<BiuroPracownikRow, 'id' | 'biuro_id' | 'rola'>>('biuro_pracownicy', 'id, biuro_id, rola'),
    czytaj<{ id: string; biuro_id: string }>('biuro_klienci', 'id, biuro_id'),
  ]);
  const pracownicy = policz(osoby);
  const klienci = policz(firmy);
  const zWlascicielem = new Set(osoby.filter((o) => o.rola === 'wlasciciel').map((o) => o.biuro_id));

  return biura
    .map((b) => ({
      id: b.id,
      nazwa: b.nazwa,
      demo: b.demo,
      pracownicy: pracownicy.get(b.id) ?? 0,
      klienci: klienci.get(b.id) ?? 0,
      bezWlasciciela: !zWlascicielem.has(b.id),
    }))
    .sort((a, b) => a.nazwa.localeCompare(b.nazwa, 'pl'));
}

export interface PracownikBiura {
  id: string;
  /** `null`: adresu nie udało się odczytać. */
  email: string | null;
  rola: RolaWBiurze;
}

export interface SzczegolyBiura {
  id: string;
  nazwa: string;
  demo: boolean;
  pracownicy: PracownikBiura[];
}

/** `null`: nie ma takiego biura. Błąd odczytu rzuca. */
export async function szczegolyBiura(biuroId: string): Promise<SzczegolyBiura | null> {
  await requireAdmin();
  const klient = createAdminClient();

  const biuro = await czytajBiuro(klient, biuroId);
  if (!biuro) return null;

  const { data, error } = await klient
    .from('biuro_pracownicy')
    .select('id, user_id, rola')
    .eq('biuro_id', biuroId)
    .order('created_at', { ascending: true });
  if (error || !data) throw new Error(`biuro_pracownicy: odczyt: ${error?.message ?? 'brak danych'}`);

  const osoby = data as Pick<BiuroPracownikRow, 'id' | 'user_id' | 'rola'>[];
  const adresy = await emailsForUserIds(klient, osoby.map((o) => o.user_id));
  return {
    ...biuro,
    pracownicy: osoby.map((o) => ({ id: o.id, email: adresy.get(o.user_id) || null, rola: o.rola })),
  };
}

async function czytajBiuro(
  klient: KlientAdmina,
  biuroId: string,
): Promise<Pick<BiuroRow, 'id' | 'nazwa' | 'demo'> | null> {
  if (typeof biuroId !== 'string' || !UUID.test(biuroId)) return null;
  const { data, error } = await klient.from('biura').select('id, nazwa, demo').eq('id', biuroId).maybeSingle();
  if (error) throw new Error(`biura: odczyt: ${error.message}`);
  return data as Pick<BiuroRow, 'id' | 'nazwa' | 'demo'> | null;
}

/** `tylko_*`: ktoś zmienił ręcznie jedną flagę. Włącza i wyłącza je razem `scripts/ops/panel-biura.sh`. */
export type StanFlagBiura = 'wlaczone' | 'wylaczone' | 'tylko_panel' | 'tylko_pytania' | 'nieznane';

/** Obie flagi wprost z bazy (Z-160): `getGlobalFlag` pamięta je minutę, a awarię oddaje jako „wyłączone”. */
export async function stanFlagBiura(): Promise<StanFlagBiura> {
  await requireAdmin();
  try {
    const [panel, pytania] = await Promise.all([
      getGlobalFlagForExecution('biuroEnabled'),
      getGlobalFlagForExecution('pytaniaKlientaEnabled'),
    ]);
    if (panel && pytania) return 'wlaczone';
    return panel ? 'tylko_panel' : pytania ? 'tylko_pytania' : 'wylaczone';
  } catch (e) {
    console.error('[admin/biura] odczyt flag:', e instanceof Error ? e.message : 'nieznany błąd');
    return 'nieznane';
  }
}

// ─── Zapisy ─────────────────────────────────────────────────────

const ODMOWY = {
  nazwa: 'Nazwa biura musi mieć od 2 do 120 znaków, w tym literę albo cyfrę, bez tabulatorów i nowych linii.',
  brakAdresu: 'Podaj adres e-mail osoby.',
  brakKonta: 'Nie ma konta z tym adresem. Osoba musi najpierw założyć konto w FaktWay.',
  bezPotwierdzenia: 'Ta osoba nie potwierdziła jeszcze adresu e-mail. Poproś o kliknięcie linku z wiadomości i dodaj ją potem.',
  kontaNiedostepne: 'Nie udało się sprawdzić kont. Spróbuj ponownie.',
  rola: 'Wybierz rolę: właściciel albo pracownik.',
  brakBiura: 'Nie ma takiego biura. Wróć do listy biur.',
  demo: 'To biuro demo. Prowadzi je skrypt, więc tutaj nic w nim nie zmienisz.',
  juzPracuje: 'Ta osoba już pracuje w tym biurze.',
  taSamaRola: 'Ta osoba ma już tę rolę.',
  brakOsoby: 'W tym biurze nie ma już tej osoby. Odśwież stronę.',
  ostatniWlasciciel: 'To ostatni właściciel biura. Najpierw nadaj tę rolę innej osobie.',
  zapis: 'Nie udało się zapisać zmiany. Odśwież stronę i spróbuj ponownie.',
  bezWlasciciela: 'Biuro zostało bez właściciela, bo zapis się przerwał. Otwórz je z listy i od razu dodaj właściciela.',
  // Firmy klientów biura (Z-058, `biuro-firmy.ts`).
  odczyt: 'Nie udało się odczytać danych. Spróbuj ponownie.',
  nip: 'Wpisz NIP firmy: 10 cyfr.',
  brakFirmy: 'Nie ma firmy o tym NIP. Klient musi najpierw założyć ją w FaktWay.',
  firmaZniknela: 'Nie ma już tej firmy. Wyszukaj ją jeszcze raz po NIP.',
  firmaUsunieta: 'Ta firma jest usunięta, więc nie można jej podpiąć ani zmienić.',
  rodzaj: 'Wybierz rodzaj firmy: działalność albo spółka.',
  inneBiuro: 'Ta firma ma już inne biuro. Najpierw odepnij ją na stronie tamtego biura.',
  juzPodpieta: 'Ta firma jest już w tym biurze. Żeby zmienić jej rodzaj, odepnij ją i podepnij ponownie.',
  niepodpieta: 'Tej firmy nie ma już w tym biurze. Odśwież stronę.',
  modulSpolki: 'Składek spółki nie liczymy, więc nie ma ona przełącznika modułu.',
  brama: 'Najpierw zaznacz, że brama z sekcji 11 planu księgowości jest spełniona dla tej firmy.',
  modulBezZmiany: 'Moduł składek ma już ten stan. Odśwież stronę.',
  modulBlad: 'Nie udało się zmienić modułu składek, został bez zmian. Odśwież stronę i spróbuj ponownie.',
  modulNieznany: 'Nie wiemy, czy zmiana modułu składek się zapisała. Odśwież stronę i sprawdź jego stan na liście.',
  // Pytania do klienta (Z-127, `biuro-pytania.ts`).
  powodPytan: 'Wpisz powód zmiany: od 5 do 300 znaków.',
  pytaniaBezZmiany: 'Pytania do klienta mają już ten stan. Odśwież stronę.',
  pytaniaBlad: 'Nie udało się zmienić pytań do klienta, zostały bez zmian. Odśwież stronę i spróbuj ponownie.',
  pytaniaNiepelne: 'Zmiana jest niepełna: przełączyła się tylko część pytań do klienta. Zrób to samo jeszcze raz, żeby ją dokończyć.',
  pytaniaNiezamkniete:
    'Zmiana jest niepełna: nowych pytań do klienta już nie będzie, ale zadane wcześniej mogą dalej czekać. Zrób to samo jeszcze raz, żeby je zamknąć.',
  odpiecieNiepelne: 'Firma jest dalej podpięta, bo odpięcie się przerwało. Pytania do klienta mogą być już wyłączone. Odepnij ją jeszcze raz, żeby dokończyć.',
  odpiecieCzeka: 'Firma jest dalej podpięta, bo odpowiedź klienta właśnie się zapisuje. Odepnij ją jeszcze raz za kilkanaście minut.',
  pytaniaNieznane: 'Nie wiemy, czy zmiana pytań do klienta się zapisała. Odśwież stronę i sprawdź ich stan na liście.',
  niesprawdzone: 'Zmiana się zapisała, ale nie udało się sprawdzić, czy biuro ma właściciela. Otwórz stronę biura i sprawdź.',
} as const;

/** `slad` jest też przy odmowie, po której w bazie jednak coś zostało. */
export interface Slad {
  biuroId: string;
  /** Tylko zmiana dotycząca firmy klienta: wpis trafia wtedy do jej dziennika. */
  firmaId?: string;
  dane: Record<string, string | number | boolean>;
}
export type WynikZapisu = { ok: true; slad: Slad } | { ok: false; error: string; slad?: Slad };

export type Odmowa = { ok: false; error: string };
export const odmowa = (powod: keyof typeof ODMOWY): Odmowa => ({ ok: false, error: ODMOWY[powod] });

export function awaria(gdzie: string, error: { code?: string; message: string } | null, powod: 'zapis' | 'odczyt' = 'zapis') {
  console.error(`[admin/biura] ${gdzie}:`, error?.code, error?.message);
  return odmowa(powod);
}

/** Reguła `biura_nazwa_check` z 00243. `null`: nazwa zła. */
function poprawnaNazwa(nazwa: unknown): string | null {
  if (typeof nazwa !== 'string') return null;
  const czysta = nazwa.trim();
  const dlugosc = [...czysta].length;
  if (dlugosc < 2 || dlugosc > 120) return null;
  return /[\p{Cc}\p{Zl}\p{Zp}]/u.test(czysta) || !/[\p{L}\p{Nd}]/u.test(czysta) ? null : czysta;
}

const jestRola = (rola: unknown): rola is RolaWBiurze => rola === 'wlasciciel' || rola === 'pracownik';

type Konto = { ok: true; osoba: string } | { ok: false; error: string };

async function znajdzKonto(klient: KlientAdmina, email: unknown): Promise<Konto> {
  const szukany = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!szukany.includes('@')) return odmowa('brakAdresu');
  let konto: { id: string; potwierdzone: boolean } | null = null as { id: string; potwierdzone: boolean } | null;
  try {
    await scanAuthUsers(klient, (u) => {
      if (u.email?.toLowerCase() !== szukany) return false;
      konto = { id: u.id, potwierdzone: Boolean(u.email_confirmed_at) };
      return true;
    });
  } catch {
    return odmowa('kontaNiedostepne');
  }
  if (!konto) return odmowa('brakKonta');
  return konto.potwierdzone ? { ok: true, osoba: konto.id } : odmowa('bezPotwierdzenia');
}

/** Odmowa, gdy biura nie ma albo jest biurem demo; `null`, gdy wolno pisać. */
export async function przeszkodaZapisu(klient: KlientAdmina, biuroId: string) {
  try {
    const biuro = await czytajBiuro(klient, biuroId);
    if (!biuro) return odmowa('brakBiura');
    return biuro.demo ? odmowa('demo') : null;
  } catch (e) {
    return awaria('odczyt biura', { message: e instanceof Error ? e.message : 'nieznany błąd' });
  }
}

export async function zalozBiuro(klient: KlientAdmina, nazwa: unknown, email: unknown): Promise<WynikZapisu> {
  const czysta = poprawnaNazwa(nazwa);
  if (!czysta) return odmowa('nazwa');
  const konto = await znajdzKonto(klient, email);
  if (!konto.ok) return konto;

  // Identyfikator stąd, a nie z bazy: biuro da się wycofać także wtedy, gdy zginęła odpowiedź na zapis.
  const biuroId = randomUUID();
  const biuro = await klient.from('biura').insert({ id: biuroId, nazwa: czysta, demo: false });
  if (biuro.error?.code === '23514') return odmowa('nazwa');
  const wlasciciel = biuro.error
    ? null
    : await klient.from('biuro_pracownicy').insert({ biuro_id: biuroId, user_id: konto.osoba, rola: 'wlasciciel' });
  const blad = biuro.error ?? wlasciciel?.error;
  if (!blad) return { ok: true, slad: { biuroId, dane: { osoba_id: konto.osoba } } };

  const wycofanie = await klient.from('biura').delete().eq('id', biuroId).eq('demo', false);
  if (wycofanie.error) {
    awaria('wycofanie biura', wycofanie.error);
    // Biuro raczej nie powstało. Gdyby zginęła tylko odpowiedź, lista pokaże je z zerem pracowników.
    if (biuro.error) return awaria('założenie biura', blad);
    return { ...odmowa('bezWlasciciela'), slad: { biuroId, dane: { bez_wlasciciela: true } } };
  }
  return awaria('założenie biura', blad);
}

export async function dodajPracownika(
  klient: KlientAdmina,
  biuroId: string,
  email: unknown,
  rola: unknown,
): Promise<WynikZapisu> {
  if (!jestRola(rola)) return odmowa('rola');
  const przeszkoda = await przeszkodaZapisu(klient, biuroId);
  if (przeszkoda) return przeszkoda;
  const konto = await znajdzKonto(klient, email);
  if (!konto.ok) return konto;

  const juz = await klient
    .from('biuro_pracownicy')
    .select('id')
    .eq('biuro_id', biuroId)
    .eq('user_id', konto.osoba)
    .maybeSingle();
  if (juz.error) return awaria('odczyt osoby', juz.error);
  if (juz.data) return odmowa('juzPracuje');

  const { error } = await klient.from('biuro_pracownicy').insert({ biuro_id: biuroId, user_id: konto.osoba, rola });
  if (error?.code === '23505') return odmowa('juzPracuje');
  if (error) {
    // Mogła zginąć sama odpowiedź: dostęp nadany bez wpisu w dzienniku byłby niewidoczny.
    const po = await klient.from('biuro_pracownicy').select('id').eq('biuro_id', biuroId).eq('user_id', konto.osoba).maybeSingle();
    if (!po.data) return awaria('dodanie osoby', error);
  }
  return { ok: true, slad: { biuroId, dane: { osoba_id: konto.osoba, rola } } };
}

/** `null`: nie udało się policzyć. */
async function ileWlascicieli(klient: KlientAdmina, biuroId: string): Promise<number | null> {
  const { data, error } = await klient
    .from('biuro_pracownicy')
    .select('id')
    .eq('biuro_id', biuroId)
    .eq('rola', 'wlasciciel');
  if (error || !data) {
    awaria('liczba właścicieli', error);
    return null;
  }
  return data.length;
}

/** Zmiana roli (`nowaRola`) albo usunięcie z biura (`null`). */
export async function zmienPracownika(
  klient: KlientAdmina,
  biuroId: string,
  pracownikId: string,
  nowaRola: unknown,
): Promise<WynikZapisu> {
  if (nowaRola !== null && !jestRola(nowaRola)) return odmowa('rola');
  const przeszkoda = await przeszkodaZapisu(klient, biuroId);
  if (przeszkoda) return przeszkoda;
  if (typeof pracownikId !== 'string' || !UUID.test(pracownikId)) return odmowa('brakOsoby');

  const tabela = () => klient.from('biuro_pracownicy');
  const zastany = await tabela()
    .select('id, biuro_id, user_id, rola, created_at')
    .eq('id', pracownikId)
    .eq('biuro_id', biuroId)
    .maybeSingle();
  if (zastany.error) return awaria('odczyt osoby', zastany.error);
  const osoba = zastany.data as BiuroPracownikRow | null;
  if (!osoba) return odmowa('brakOsoby');
  if (osoba.rola === nowaRola) return odmowa('taSamaRola');

  const odbieraWlasciciela = osoba.rola === 'wlasciciel';
  if (odbieraWlasciciela) {
    const ile = await ileWlascicieli(klient, biuroId);
    if (ile === null) return odmowa('zapis');
    if (ile < 2) return odmowa('ostatniWlasciciel');
  }

  // Warunek na rolę: gdy drugie okno zdążyło ją zmienić, ten zapis nie trafia w żaden wiersz.
  const zapis = await (nowaRola === null ? tabela().delete() : tabela().update({ rola: nowaRola }))
    .eq('id', pracownikId)
    .eq('biuro_id', biuroId)
    .eq('rola', osoba.rola)
    .select('id');
  if (zapis.error) {
    // Jak przy dodaniu: zapis mógł wejść, a zginęła odpowiedź.
    const po = await tabela().select('rola').eq('id', pracownikId).maybeSingle();
    const weszlo = !po.error && (nowaRola === null ? !po.data : po.data?.rola === nowaRola);
    if (!weszlo) return awaria('zmiana osoby', zapis.error);
  } else if (!zapis.data?.length) {
    return odmowa('brakOsoby');
  }

  const dane: Slad['dane'] =
    nowaRola === null
      ? { osoba_id: osoba.user_id, rola: osoba.rola }
      : { osoba_id: osoba.user_id, rola: nowaRola, poprzednia: osoba.rola };

  // Dwa okna naraz mogły odebrać rolę dwóm ostatnim właścicielom: kto po zapisie nie widzi żadnego, cofa swój.
  const zostalo = odbieraWlasciciela ? await ileWlascicieli(klient, biuroId) : 1;
  if (!zostalo) {
    const cofniecie = await klient.from('biuro_pracownicy').upsert(osoba, { onConflict: 'id' });
    if (cofniecie.error) {
      awaria('cofnięcie zmiany', cofniecie.error);
      return { ...odmowa(zostalo === null ? 'niesprawdzone' : 'bezWlasciciela'), slad: { biuroId, dane } };
    }
    return odmowa(zostalo === null ? 'zapis' : 'ostatniWlasciciel');
  }
  return { ok: true, slad: { biuroId, dane } };
}
