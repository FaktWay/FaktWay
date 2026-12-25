'use server';

import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { logAuditWithResult } from '@/lib/audit/log';
import { nazwyAut } from '@/lib/biuro/auta';
import { zapiszAutaKlienta } from '@/lib/biuro/auta-dane';
import { dokumentyDoZapisu } from '@/lib/biuro/dokumenty-po-zatwierdzeniu';
import { maDostepDoBiura } from '@/lib/biuro/dostep';
import { kwotaZPola, wpiszKwoteBiura, wycofajKwoteBiura } from '@/lib/biuro/kwota-biura';
import { odmowa, RODZAJE_KWOT, zatwierdzMiesiacKlienta, type Odmowa } from '@/lib/biuro/kwoty-zapis';
import { czytajMiesiacKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { kwotyDoZapisu, odmowaZOdpowiedzi, przeszkody, pytaniaDoBiura, skrotMiesiaca } from '@/lib/biuro/zatwierdzenie';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { faktySchema } from '@/lib/ksiegowosc/pojazd-z-ue-fakty';
import { ActionAuthError, requireVerifiedUser } from '@/lib/supabase/auth-context';

const firmaIMiesiac = {
  tenantId: z.uuid(),
  /** `RRRR-MM`; przyszły albo zły miesiąc to odmowa, nie miesiąc domyślny. */
  miesiac: z.string().refine((m) => miesiacBiura(m) === m),
};

const wejscieSchema = z.object({
  ...firmaIMiesiac,
  /** `Wyjatek.klucz`; granice jak w `biuro_sprawdz_wyjatek` (00244). */
  klucz: z.string().max(200).refine((k) => k.trim() !== ''),
});

export type WynikSprawdzenia = { success: true } | { success: false; error: string };

const BRAK_DOSTEPU = 'Nie masz już dostępu do tej firmy. Odśwież stronę.';
const DANE_ZMIENIONE = 'Dane się zmieniły, sprawdź jeszcze raz.';
const BLAD_ZAPISU = 'Nie udało się zapisać. Spróbuj ponownie za chwilę.';

/**
 * „Sprawdzone” przy wyjątku w „Miesiącu klienta”. O dostępie do firmy decyduje baza
 * (`biuro_sprawdz_wyjatek`, 00244), która pisze też dziennik. Ten sam klucz
 * zapisany drugi raz nic nie zmienia.
 */
export async function sprawdzWyjatekAction(wejscie: z.input<typeof wejscieSchema>): Promise<WynikSprawdzenia> {
  const dane = wejscieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  const { tenantId, miesiac, klucz } = dane.data;
  try {
    const { supabase } = await requireVerifiedUser();
    if (!(await maDostepDoBiura())) return { success: false, error: 'Panel biura jest niedostępny. Odśwież stronę.' };
    const { error } = await (supabase as unknown as KlientRpc).rpc('biuro_sprawdz_wyjatek', {
      p_tenant: tenantId,
      p_miesiac: `${miesiac}-01`,
      p_klucz: klucz,
    });
    if (error) {
      console.error('[biuro] sprawdzony wyjątek:', error.message);
      const odmowa = (error as { code?: string }).code === '42501';
      return { success: false, error: odmowa ? BRAK_DOSTEPU : BLAD_ZAPISU };
    }
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[biuro] sprawdzony wyjątek:', e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath(`/biuro/klient/${tenantId}`);
  return { success: true };
}

const cofniecieSchema = z.object({
  ...firmaIMiesiac,
  /** `SprawdzonyWyjatek.zapisane`; granice jak w `biuro_cofnij_wyjatek` (00292). */
  klucze: z.array(z.string().max(200)).min(1).max(50),
});

const PO_ZATWIERDZENIU = 'Miesiąc jest już zatwierdzony, więc sprawdzenia nie można cofnąć. Odśwież stronę.';
const PRZYCHOD_ZATWIERDZONY =
  'W tym roku jest już zatwierdzony miesiąc, a potwierdzenie przychodu działa w całym roku, więc nie można go cofnąć. Jeśli w FaktWay nie ma całego przychodu, wpisz przy składce zdrowotnej kwotę ze swojego programu.';

/** „Cofnij” przy sprawdzonej pozycji (Z-147): pozycja wraca na listę i znowu wstrzymuje zatwierdzenie. Ponowienie nic nie zmienia. */
export async function cofnijWyjatekAction(wejscie: z.input<typeof cofniecieSchema>): Promise<WynikSprawdzenia> {
  const dane = cofniecieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  const { tenantId, miesiac, klucze } = dane.data;
  return zapiszJakoBiuro('cofnięcie sprawdzenia', tenantId, async (client) => {
    const { error } = await client.rpc('biuro_cofnij_wyjatek', { p_tenant: tenantId, p_miesiac: `${miesiac}-01`, p_klucze: klucze });
    if (error?.message === 'month_approved') return { ok: false, powod: 'zatwierdzony', zdanie: PO_ZATWIERDZENIU };
    if (error?.message === 'income_approved') return { ok: false, powod: 'zatwierdzony', zdanie: PRZYCHOD_ZATWIERDZONY };
    return error ? odmowa('cofnięcie sprawdzenia', error) : { ok: true };
  });
}

const skladkaSchema = z.object({ ...firmaIMiesiac, rodzaj: z.enum(RODZAJE_KWOT) });
/** Tekst z pola: serwer sam sprawdza format i zamienia go na grosze. */
const kwotaSchema = skladkaSchema.extend({ kwota: z.string().max(40) });

/**
 * Wspólne dla kwoty z programu biura (Z-103, 00271), aut klienta (Z-137, 00290) i cofnięcia sprawdzenia (Z-147, 00292). O dostępie do firmy decyduje baza,
 * która pisze też dziennik, bez składek i bez nazw. Klucz cofniętej pozycji ma w sobie kwotę dokumentu, jak przy „Sprawdzone” (00244). Ponowienie nic nie zmienia.
 */
async function zapiszJakoBiuro(co: string, tenantId: string, zapis: (client: SupabaseClient) => Promise<{ ok: true } | Odmowa | { ok: false; powod: 'zatwierdzony'; zdanie: string }>): Promise<WynikSprawdzenia> {
  try {
    const { supabase } = await requireVerifiedUser();
    if (!(await maDostepDoBiura())) return { success: false, error: 'Panel biura jest niedostępny. Odśwież stronę.' };
    const wynik = await zapis(supabase as unknown as SupabaseClient);
    if (!wynik.ok && wynik.powod === 'zatwierdzony') {
      // Ktoś zatwierdził miesiąc po otwarciu strony: odświeżenie zabiera przycisk.
      revalidatePath(`/biuro/klient/${tenantId}`);
      return { success: false, error: wynik.zdanie };
    }
    if (!wynik.ok) return { success: false, error: wynik.powod === 'brak_dostepu' ? BRAK_DOSTEPU : BLAD_ZAPISU };
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error(`[biuro] ${co}:`, e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath(`/biuro/klient/${tenantId}`);
  return { success: true };
}

/** Kwota składki z programu biura: wpisanie albo poprawka. */
export async function wpiszKwoteBiuraAction(wejscie: z.input<typeof kwotaSchema>): Promise<WynikSprawdzenia> {
  const dane = kwotaSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  const kwotaGr = kwotaZPola(dane.data.kwota);
  if (kwotaGr === null) return { success: false, error: 'Wpisz kwotę w złotych od 0,00 zł, z najwyżej dwoma miejscami po przecinku.' };
  return zapiszJakoBiuro('kwota z programu biura', dane.data.tenantId, (client) => wpiszKwoteBiura(client, dane.data, kwotaGr));
}

/** Po wycofaniu wraca kwota albo „brak” programu. */
export async function wycofajKwoteBiuraAction(wejscie: z.input<typeof skladkaSchema>): Promise<WynikSprawdzenia> {
  const dane = skladkaSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  return zapiszJakoBiuro('kwota z programu biura', dane.data.tenantId, (client) => wycofajKwoteBiura(client, dane.data));
}

/** Pola z ekranu; limit chroni tylko przed ogromnym żądaniem, zdanie o złej nazwie daje `nazwyAut`. */
const autaSchema = z.object({ tenantId: z.uuid(), auta: z.array(z.string().max(1000)).max(50) });

/** Nazwy aut klienta (Z-137): zastępuje całą listę, a pusta ją usuwa. */
export async function zapiszAutaAction(wejscie: z.input<typeof autaSchema>): Promise<WynikSprawdzenia> {
  const dane = autaSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  const nazwy = nazwyAut(dane.data.auta);
  if (!nazwy.ok) return { success: false, error: nazwy.error };
  return zapiszJakoBiuro('auta klienta', dane.data.tenantId, (client) => zapiszAutaKlienta(client, dane.data.tenantId, nazwy.auta));
}

const odpowiedzSchema = z.enum(['tak', 'nie']).optional();
const zatwierdzenieSchema = z.object({
  ...firmaIMiesiac,
  /** `skrotMiesiaca` z ekranu, z którego kliknięto przycisk. Kwot żądanie nie niesie. */
  skrot: z.string().regex(/^[0-9a-f]{64}$/),
  odpowiedzi: z.object({ sprzedaz_albo_zawieszenie: odpowiedzSchema, wyzsze_skladki: odpowiedzSchema, wakacje_albo_zasilek: odpowiedzSchema }),
});

/**
 * „Zatwierdź miesiąc” (Z-035). Serwer czyta miesiąc jeszcze raz i zapisuje kwoty, które sam policzył albo które
 * biuro wpisało wcześniej (Z-103); z żądania bierze tylko skrót ekranu i odpowiedzi biura. Spółkę, trwający
 * miesiąc i brak składki odrzuca też baza (00271), a pozostałe przeszkody tylko ta akcja. Nic nie wysyła do klienta.
 *
 * Ponowienie po każdym kroku jest bezpieczne: drugi wpis z odpowiedziami to druga odpowiedź,
 * a te same kwoty nie tworzą w bazie nowej wersji. Wpis z odpowiedziami nie znaczy, że miesiąc
 * zatwierdzono: o tym mówi osobny wpis bazy (`biuro.month_approved`).
 * Kwotę wpisaną albo wycofaną między odczytem a zapisem baza zauważy i odmówi. Zmiana innych danych w tym ułamku
 * sekundy jest przyjętym ryzykiem: zapisują się kwoty z tego odczytu, a strona pokaże „Zatwierdź ponownie”, gdy są już inne.
 * Tak samo pozycja cofnięta w tym ułamku sekundy (Z-147): miesiąc się zatwierdzi, a ona wróci na listę „Do obejrzenia”.
 * Po cofnięciu przychodu od stycznia albo zaliczki kwoty i tak nie wyjdą do klienta: wysyłka liczy je od nowa (`powodPonowienia`, `sprzedazDoSprawdzenia`; test w `biuro-wysylka.test.ts`).
 * Razem z nimi zapisuje się lista dokumentów z tego samego odczytu, a dokumentu, który wpadł w trakcie, na niej nie ma (Z-149).
 */
export async function zatwierdzMiesiacAction(wejscie: z.input<typeof zatwierdzenieSchema>): Promise<WynikSprawdzenia> {
  const parsed = zatwierdzenieSchema.safeParse(wejscie);
  if (!parsed.success) return { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' };
  const { tenantId, miesiac, skrot, odpowiedzi } = parsed.data;
  const strona = `/biuro/klient/${tenantId}`;
  try {
    const { supabase, user } = await requireVerifiedUser();
    if (!(await maDostepDoBiura())) return { success: false, error: 'Panel biura jest niedostępny. Odśwież stronę.' };
    const wynik = await czytajMiesiacKlienta(tenantId, miesiac);
    if (!wynik.ok) return { success: false, error: wynik.powod === 'brak_dostepu' ? BRAK_DOSTEPU : BLAD_ZAPISU };
    const { dane } = wynik;

    const powody = przeszkody(dane);
    const teraz = skrotMiesiaca(dane);
    // Bez skrótu nie ma czego porównać z ekranem, więc nie ma też zatwierdzenia (spółka albo nieodczytana część).
    if (teraz === null) return { success: false, error: powody.join(' ') || BLAD_ZAPISU };
    if (teraz !== skrot) {
      revalidatePath(strona);
      return { success: false, error: DANE_ZMIENIONE };
    }
    if (powody.length > 0) return { success: false, error: powody.join(' ') };
    const pytania = pytaniaDoBiura(dane);
    const powodOdmowy = odmowaZOdpowiedzi(pytania, odpowiedzi);
    if (powodOdmowy !== null) return { success: false, error: powodOdmowy };

    // Wpis jest dowodem odpowiedzi, więc bez niego nie ma zatwierdzenia. Bez kwot: dziennik widzi klient.
    // Bez pytań (obie kwoty wpisało biuro) nie ma odpowiedzi do zapisania; zatwierdzenie zapisuje w dzienniku baza.
    const zapisano = pytania.length === 0 || (await logAuditWithResult({
      action: 'biuro.approval_questions_answered',
      tenantId,
      userId: user.id,
      entityType: 'tenant',
      entityId: tenantId,
      metadata: { miesiac: `${miesiac}-01`, odpowiedzi: Object.fromEntries(pytania.map((p) => [p.id, odpowiedzi[p.id]])) },
    }));
    if (!zapisano) return { success: false, error: BLAD_ZAPISU };

    // Ze skrótem oba odczyty są udane; warunek jest dla typów.
    if (!dane.koszty.ok || !dane.sprzedaz.ok) return { success: false, error: BLAD_ZAPISU };
    const dokumenty = dokumentyDoZapisu({ koszty: dane.koszty.dane.miesiac, faktury: dane.sprzedaz.dane.faktury });
    // Kwoty swoich klientów ustala biuro, więc baza pilnuje tu granicy dostępu (przypisanie klienta i membership, 00245),
    // z firmy podanej w argumencie i osoby z sesji, nie z aktywnej firmy w nagłówku. Akcja chroni przed pomyłką.
    const zapis = await zatwierdzMiesiacKlienta(supabase as unknown as SupabaseClient, tenantId, miesiac, kwotyDoZapisu(dane), dokumenty);
    // Kwotę wpisano albo wycofano między odczytem a zapisem (00271).
    if (!zapis.ok && zapis.powod === 'zmienione') {
      revalidatePath(strona);
      return { success: false, error: DANE_ZMIENIONE };
    }
    if (!zapis.ok) return { success: false, error: zapis.powod === 'brak_dostepu' ? BRAK_DOSTEPU : BLAD_ZAPISU };
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[biuro] zatwierdzenie miesiąca:', e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath(strona);
  return { success: true };
}

const faktyWejscieSchema = z.object({
  tenantId: z.uuid(),
  expenseId: z.uuid(),
  fakty: faktySchema,
  /** `SprawaPojazdu.zmienionoO` z chwili otwarcia formularza. */
  zmienionoO: z.string().max(64).nullable(),
});

/** `zmienione`: ktoś zapisał wcześniej i strona ma pobrać jego odpowiedzi. */
export type WynikFaktow = { success: true; zmienionoO: string | null } | { success: false; error: string; zmienione?: true };

const ODMOWY_FAKTOW: Readonly<Record<string, string>> = {
  zmienione: 'Ktoś zapisał te fakty w międzyczasie, więc Twoje zmiany nie są jeszcze zapisane. Zostały w formularzu, a w polach, których nie zmieniasz, są teraz tamte odpowiedzi. Następny zapis zastąpi tamte w polach zmienionych przez Ciebie.',
  nie_ma_sprawy: 'Ten koszt nie jest już oznaczony jako samochód z innego kraju UE. Odśwież stronę.',
};

/**
 * Fakty o samochodzie z innego kraju UE (Z-095). O tym, czy to pracownik biura tego klienta, decyduje
 * baza (`biuro_pojazd_z_ue_zapisz_fakty`, 00264) i ona pisze dziennik. Ponowienie tych samych
 * faktów nic nie zmienia. Zapis nie zamyka sprawy i nie rusza ksiąg.
 */
export async function zapiszFaktyPojazduAction(wejscie: z.input<typeof faktyWejscieSchema>): Promise<WynikFaktow> {
  const dane = faktyWejscieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: 'Któraś odpowiedź ma zły format, np. datę albo liczbę. Nic nie zapisaliśmy.' };
  const { tenantId, expenseId, fakty, zmienionoO } = dane.data;
  let zapisano: string | null;
  try {
    const { supabase } = await requireVerifiedUser();
    if (!(await maDostepDoBiura())) return { success: false, error: 'Panel biura jest niedostępny. Odśwież stronę.' };
    const { data, error } = await (supabase as unknown as KlientRpc).rpc('biuro_pojazd_z_ue_zapisz_fakty', {
      p_tenant: tenantId,
      p_expense_id: expenseId,
      p_fakty: fakty,
      p_znane: zmienionoO,
    });
    if (error) {
      console.error('[biuro] fakty o samochodzie z UE:', error.message);
      const odmowa = (error as { code?: string }).code === '42501';
      return { success: false, error: odmowa ? 'Nie masz uprawnień do zapisu w tej firmie. Potrzebna jest rola księgowej, administratora albo właściciela.' : BLAD_ZAPISU };
    }
    const wynik = data as { status?: string; zmieniono_o?: string | null } | null;
    if (wynik?.status !== 'zapisano' && wynik?.status !== 'bez_zmian') {
      const error = ODMOWY_FAKTOW[wynik?.status ?? ''] ?? BLAD_ZAPISU;
      return wynik?.status === 'zmienione' ? { success: false, error, zmienione: true } : { success: false, error };
    }
    zapisano = wynik.zmieniono_o ?? null;
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    console.error('[biuro] fakty o samochodzie z UE:', e instanceof Error ? e.message : e);
    return { success: false, error: BLAD_ZAPISU };
  }
  revalidatePath(`/biuro/klient/${tenantId}`);
  return { success: true, zmienionoO: zapisano };
}
