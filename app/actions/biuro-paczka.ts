'use server';

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { czegoBrakuje } from '@/app/(dashboard)/biuro/klienci/_components/braki';
import { maDostepDoBiura } from '@/lib/biuro/dostep';
import { BEZ_PACZEK, czytajStanPaczek, firmyJednegoBiura, ulozPaczke, type BiuroDoWyboru, type PlanPaczki, type PodsumowaniePaczki, type StanPaczek } from '@/lib/biuro/paczka-zlecenie';
import { miesiacBiura, miesiacTrwa } from '@/lib/biuro/stan-miesiaca';
import { monthLabel } from '@/lib/expenses/month';
import { sendJobEvent } from '@/lib/jobs/enqueue';
import { biuroMonthPackageRequested } from '@/lib/jobs/events';
import { getSignedOfficePackageUrl } from '@/lib/storage/r2';
import { ActionAuthError, requireVerifiedUser } from '@/lib/supabase/auth-context';

/** `firmy`: zaznaczone albo widoczne na liście. Zawężają listę z bazy i niczego do niej nie dodają. `biuro`: wybór osoby z dwóch biur. */
const wyborSchema = z.object({ miesiac: z.string().refine((m) => miesiacBiura(m) === m), firmy: z.array(z.uuid()).min(1).max(1000), biuro: z.uuid().optional() });
const zlecenieSchema = wyborSchema.extend({ skrot: z.string().regex(/^[0-9a-f]{64}$/) });
const plikSchema = z.object({ id: z.uuid(), nr: z.int().positive() });

/** `koniec`: odmowa, której następne pytanie nie zmieni (sesja, dostęp), a nie chwilowa awaria. */
type Odmowa = { success: false; error: string; koniec?: true };
export type WynikPodsumowaniaPaczki = { success: true; podsumowanie: PodsumowaniePaczki } | { success: true; biura: BiuroDoWyboru[] } | Odmowa;
/** `juzTrwa`: nowej paczki nie zlecono, bo poprzednia jeszcze powstaje. */
export type WynikZleceniaPaczki = { success: true; stan: StanPaczek; juzTrwa?: string } | (Odmowa & { podsumowanie?: PodsumowaniePaczki });
export type WynikStanuPaczki = { success: true; stan: StanPaczek } | Odmowa;
export type WynikLinkuPaczki = { success: true; url: string } | Odmowa;

const ZLE_DANE = 'Nieprawidłowe dane. Odśwież stronę.';
const BLAD_LISTY = 'Nie udało się sprawdzić, kto wejdzie do paczki. Spróbuj ponownie za chwilę.';
const BLAD_ZLECENIA = 'Nie udało się zlecić paczki. Spróbuj ponownie za chwilę.';
const BLAD_STANU = 'Nie udało się sprawdzić, co z paczką. Spróbujemy jeszcze raz za chwilę.';
const BLAD_LINKU = 'Nie udało się przygotować pliku do pobrania. Spróbuj ponownie za chwilę.';
/** Podpisany link żyje krótko; ważność paczki wyznacza `wygasa_o`. */
const LINK_SEKUND = 300;

/** Odmowy z 00298. Reszta to błąd techniczny z ogólnym zdaniem. */
const ODMOWY: Readonly<Record<string, string>> = {
  insufficient_role: 'Nie masz już dostępu do któregoś z tych klientów. Odśwież stronę.',
  month_not_approved: 'Zatwierdzenie któregoś z miesięcy właśnie się zmieniło. Odśwież stronę.',
  month_not_finished: 'Paczkę robi się po zakończeniu miesiąca.',
  package_not_ready: 'Ta paczka nie jest jeszcze gotowa.',
  package_expired: 'Tej paczki nie da się już pobrać, bo minęły 24 godziny. Przygotuj nową.',
  package_access_lost: 'Nie masz już dostępu do jednej z firm z tej paczki. Przygotuj nową, bez niej.',
};

class OdmowaBazy extends Error {}
function zBazy(error: { message: string } | null): void {
  if (error) throw ODMOWY[error.message] ? new OdmowaBazy(ODMOWY[error.message]) : new Error(error.message);
}

/** Sesja z 2FA i panel biura (flaga i `moje_biura()`, więc nie klient); dostęp do firm rozstrzyga baza. */
async function sesjaBiura(): Promise<SupabaseClient> {
  const { supabase } = await requireVerifiedUser();
  if (!(await maDostepDoBiura())) throw new OdmowaBazy('Panel biura jest niedostępny. Odśwież stronę.');
  return supabase as unknown as SupabaseClient;
}

function odmowa(e: unknown, komunikat: string): Odmowa {
  if (e instanceof ActionAuthError || e instanceof OdmowaBazy) return { success: false, error: e.message, koniec: true };
  console.error('[biuro] paczka miesiąca:', e instanceof Error ? e.message : e);
  return { success: false, error: komunikat };
}

async function plan(client: SupabaseClient, { miesiac, firmy, biuro }: z.infer<typeof wyborSchema>): Promise<PlanPaczki | { biura: BiuroDoWyboru[] } | null> {
  const wybor = await firmyJednegoBiura(client, firmy, biuro);
  return 'biura' in wybor ? wybor : ulozPaczke(client, miesiac, wybor.firmy, czegoBrakuje, new Date());
}

const wyslijZadanie = (paczkaId: string) => sendJobEvent(biuroMonthPackageRequested.create({ paczkaId }));

/** Kto wejdzie do paczki, a kto nie i dlaczego. Niczego nie zapisuje. */
export async function podsumujPaczkeAction(wejscie: z.input<typeof wyborSchema>): Promise<WynikPodsumowaniaPaczki> {
  const dane = wyborSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: ZLE_DANE };
  try {
    const client = await sesjaBiura();
    if (miesiacTrwa(dane.data.miesiac)) return { success: false, error: ODMOWY.month_not_finished! };
    const wynik = await plan(client, dane.data);
    if (wynik === null) return { success: false, error: BLAD_LISTY };
    return 'biura' in wynik ? { success: true, biura: wynik.biura } : { success: true, podsumowanie: wynik.podsumowanie };
  } catch (e) {
    return odmowa(e, BLAD_LISTY);
  }
}

/**
 * Zleca paczkę. Listę serwer układa jeszcze raz; gdy różni się od potwierdzonej, oddaje nową do potwierdzenia.
 * Gdy ta osoba ma już zlecenie w toku, baza oddaje tamto, więc dwa kliknięcia to jedna paczka.
 */
export async function zlecPaczkeAction(wejscie: z.input<typeof zlecenieSchema>): Promise<WynikZleceniaPaczki> {
  const dane = zlecenieSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: ZLE_DANE };
  try {
    const client = await sesjaBiura();
    const wynik = await plan(client, dane.data);
    if (wynik === null || 'biura' in wynik) return { success: false, error: BLAD_LISTY };
    if (wynik.podsumowanie.skrot !== dane.data.skrot) {
      return { success: false, error: 'Lista się zmieniła, więc paczki jeszcze nie zleciliśmy. Sprawdź ją jeszcze raz.', podsumowanie: wynik.podsumowanie };
    }
    const { data, error } = await client.rpc('biuro_zlec_paczke', { p_miesiac: `${dane.data.miesiac}-01`, p_klienci: wynik.klienci });
    zBazy(error);
    const [zlecenie] = data as { paczka_id: string; nowa: boolean; za_miesiac: string }[];
    if (!zlecenie) throw new Error('biuro_zlec_paczke: brak wiersza');
    if (zlecenie.nowa) {
      try {
        await wyslijZadanie(zlecenie.paczka_id);
      } catch (e) {
        // Bez zadania zlecenie blokowałoby następne. Gdy zamknięcie też się nie uda, ekran po kilku minutach pozwoli wysłać je jeszcze raz.
        const zamkniecie = await client.rpc('biuro_zamknij_paczke', { p_paczka: zlecenie.paczka_id });
        if (zamkniecie.error) console.error('[biuro] paczka miesiąca, zamknięcie zlecenia:', zamkniecie.error.message);
        throw e;
      }
    }
    const miesiac = zlecenie.za_miesiac.slice(0, 7);
    // Zlecenie jest w kolejce: nieudany odczyt stanu nie może wyglądać jak nieudane zlecenie.
    const stan = await czytajStanPaczek(client, new Date()).catch((): StanPaczek => ({
      ...BEZ_PACZEK, trwa: { id: zlecenie.paczka_id, miesiac, gotowych: 0, wszystkich: wynik.podsumowanie.wchodza.length, utknela: false },
    }));
    if (zlecenie.nowa) return { success: true, stan };
    return { success: true, stan, juzTrwa: `Nowej paczki nie zleciliśmy, bo poprzednia, za ${monthLabel(miesiac)}, jeszcze powstaje. Następną zlecisz, gdy tamta będzie gotowa.` };
  } catch (e) {
    return odmowa(e, BLAD_ZLECENIA);
  }
}

/**
 * Wysyła zadanie zlecenia, które od kilku minut stoi. Drugie zadanie tego samego zlecenia niczego nie psuje: kolejka
 * bierze je po kolei, a skończonego zlecenia zadanie nie składa od nowa.
 */
export async function ponowPaczkeAction(): Promise<WynikStanuPaczki> {
  try {
    const client = await sesjaBiura();
    const stan = await czytajStanPaczek(client, new Date());
    if (stan.trwa?.utknela) await wyslijZadanie(stan.trwa.id);
    return { success: true, stan };
  } catch (e) {
    return odmowa(e, BLAD_ZLECENIA);
  }
}

/** Paczki tej osoby; ekran pyta o nie co kilka sekund, dopóki któraś powstaje. */
export async function stanPaczkiAction(): Promise<WynikStanuPaczki> {
  try {
    return { success: true, stan: await czytajStanPaczek(await sesjaBiura(), new Date()) };
  } catch (e) {
    return odmowa(e, BLAD_STANU);
  }
}

/** Link do jednego pliku. Dostęp do każdej firmy z paczki sprawdza i pobranie w dzienniku zapisuje baza. */
export async function linkPaczkiAction(wejscie: z.input<typeof plikSchema>): Promise<WynikLinkuPaczki> {
  const dane = plikSchema.safeParse(wejscie);
  if (!dane.success) return { success: false, error: ZLE_DANE };
  try {
    const { data, error } = await (await sesjaBiura()).rpc('biuro_pobierz_paczke', { p_paczka: dane.data.id, p_nr: dane.data.nr });
    if (error?.message === 'insufficient_role') throw new OdmowaBazy('Tej paczki nie ma już wśród Twoich. Przygotuj nową.');
    zBazy(error);
    const [plik] = data as { klucz: string }[];
    if (!plik) throw new Error('biuro_pobierz_paczke: brak wiersza');
    return { success: true, url: await getSignedOfficePackageUrl(plik.klucz, dane.data.id, LINK_SEKUND) };
  } catch (e) {
    return odmowa(e, BLAD_LINKU);
  }
}
