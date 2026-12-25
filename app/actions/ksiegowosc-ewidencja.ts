'use server';

import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { type SpisWejscie } from '@/lib/ksiegowosc/spis-z-natury';
import { type WpisKpirWejscie, type WpisWejscie } from '@/lib/ksiegowosc/wpisy-reczne';
import { dodajSpis, dodajWpisKpir, dodajWpisReczny, usunSpis, usunWpisReczny, zapiszOdpowiedz, type WynikWpisu } from '@/lib/ksiegowosc/ewidencja-zapis';
import { odmowaWylacznika } from '@/lib/ksiegowosc/wylacznik-odczyt';
import { EWIDENCJA_NIEDOSTEPNA, pobierzJpkEwp, pobierzJpkPkpir, stanEwidencji, type pobranieSchema, type WynikPobrania } from '@/lib/ksiegowosc/ewidencja-pliki';
import { ActionAuthError, requireOrgRole } from '@/lib/supabase/auth-context';

/**
 * Akcje ewidencji przychodów (plan księgowości JDG, K3): wpisy ręczne
 * (dodanie i usunięcie, owner/admin, z audytem) i pobranie pliku JPK_EWP(4).
 * Od K7 także KPiR przy skali i liniowym: wpis ręczny z kolumną KPiR (00171)
 * i plik JPK_PKPIR(3).
 * Wszystko za wyłącznikiem modułu (obszar `ewidencja`) i klientem z sesji.
 *
 * Ponowienie: dodanie nie ma klucza, więc podwójne kliknięcie dałoby dwa
 * wpisy; przycisk jest zablokowany na czas zapisu, a nadmiarowy wpis widać
 * na liście i usuwa się go z wpisem w audycie. Usunięcie drugi raz kończy
 * się komunikatem „wpis już nie istnieje”. Pobranie nie zmienia danych.
 */

export type { WynikWpisu };
export type { WynikPobrania };

export async function dodajWpisRecznyAction(wejscie: WpisWejscie, expectedTenantId: string): Promise<WynikWpisu> {
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin'], { expectedTenantId });
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }
  // Schemat, wyłącznik, zapis i audyt: `lib/ksiegowosc/ewidencja-zapis.ts` (to samo dla telefonu, M10d).
  return dodajWpisReczny({ client: ctx.supabase as unknown as SupabaseClient, tenantId: ctx.tenantId, userId: ctx.user.id }, wejscie);
}

export async function usunWpisRecznyAction(id: string): Promise<WynikWpisu> {
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin']);
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }
  // Schemat, wyłącznik, zapis i audyt: `lib/ksiegowosc/ewidencja-zapis.ts` (to samo dla telefonu, M10d).
  return usunWpisReczny({ client: ctx.supabase as unknown as SupabaseClient, tenantId: ctx.tenantId, userId: ctx.user.id }, id);
}

export async function pobierzJpkEwpAction(
  wejscie: z.input<typeof pobranieSchema>,
  expectedTenantId: string,
): Promise<WynikPobrania> {
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin', 'accountant'], { expectedTenantId });
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }
  // Schemat, wyłącznik, braki, plik (XSD, strażnik) i audyt: `lib/ksiegowosc/ewidencja-pliki.ts` (to samo dla telefonu, M10d).
  return pobierzJpkEwp({ client: ctx.supabase as unknown as SupabaseClient, tenantId: ctx.tenantId, userId: ctx.user.id }, wejscie);
}

export async function dodajWpisKpirAction(wejscie: WpisKpirWejscie, expectedTenantId: string): Promise<WynikWpisu> {
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin'], { expectedTenantId });
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }
  // Schemat, wyłącznik, zapis i audyt: `lib/ksiegowosc/ewidencja-zapis.ts` (to samo dla telefonu, M10d).
  return dodajWpisKpir({ client: ctx.supabase as unknown as SupabaseClient, tenantId: ctx.tenantId, userId: ctx.user.id }, wejscie);
}

export async function pobierzJpkPkpirAction(
  wejscie: z.input<typeof pobranieSchema>,
  expectedTenantId: string,
): Promise<WynikPobrania> {
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin', 'accountant'], { expectedTenantId });
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }
  // Schemat, wyłącznik, braki, plik (XSD, strażnik) i audyt: `lib/ksiegowosc/ewidencja-pliki.ts` (to samo dla telefonu, M10d).
  return pobierzJpkPkpir({ client: ctx.supabase as unknown as SupabaseClient, tenantId: ctx.tenantId, userId: ctx.user.id }, wejscie);
}

/** Spis z natury (K7.4, D19): data, wartość i opis; owner/admin, za obszarem `kpir`, z audytem. */
export async function dodajSpisAction(wejscie: SpisWejscie, expectedTenantId: string): Promise<WynikWpisu> {
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin'], { expectedTenantId });
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }
  // Schemat, wyłącznik, zapis i audyt: `lib/ksiegowosc/ewidencja-zapis.ts` (to samo dla telefonu, M10d).
  return dodajSpis({ client: ctx.supabase as unknown as SupabaseClient, tenantId: ctx.tenantId, userId: ctx.user.id }, wejscie);
}

export async function usunSpisAction(id: string): Promise<WynikWpisu> {
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin']);
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }
  // Schemat, wyłącznik, zapis i audyt: `lib/ksiegowosc/ewidencja-zapis.ts` (to samo dla telefonu, M10d).
  return usunSpis({ client: ctx.supabase as unknown as SupabaseClient, tenantId: ctx.tenantId, userId: ctx.user.id }, id);
}

const oznaczenieSchema = z
  .object({ firma: z.uuid(), faktura: z.uuid().optional(), wpis: z.uuid().optional(), oznacz: z.boolean() })
  .refine((o) => (o.faktura === undefined) !== (o.wpis === undefined));

const BLAD_OZNACZENIA = 'Nie udało się zapisać oznaczenia i nic się nie zmieniło. Można spróbować jeszcze raz.';
const ODMOWY_OZNACZENIA: Readonly<Record<string, string>> = {
  tenant: 'W innej karcie wybrano inną firmę, więc nic nie zapisaliśmy. Odśwież stronę i spróbuj jeszcze raz.',
  role: 'Oznaczenie zmienia właściciel, administrator albo księgowa firmy.',
  not_found: 'Tego dokumentu już nie ma. Odśwież stronę.',
  column: 'Oznacza się tylko sprzedaż (kolumny 7 i 8) i niezamortyzowaną część rzeczy (kolumna 13).',
  correction: 'Korekta idzie razem z fakturą, której dotyczy. Oznacz fakturę pierwotną.',
};

/**
 * Oznaczenie sprzedaży rzeczy używanej w firmie (Z-087). Zapis i audyt robi
 * `sprzedaz_majatku_oznacz` (00252) w jednej transakcji; ponowienie nic nie zmienia.
 */
export async function oznaczSprzedazMajatkuAction(wejscie: z.input<typeof oznaczenieSchema>): Promise<WynikWpisu> {
  const parsed = oznaczenieSchema.safeParse(wejscie);
  if (!parsed.success) return { success: false, error: BLAD_OZNACZENIA };
  const { firma, faktura, wpis, oznacz } = parsed.data;
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin', 'accountant'], { expectedTenantId: firma });
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }
  const client = ctx.supabase as unknown as SupabaseClient;
  const stan = await stanEwidencji(client, ctx.tenantId);
  if (stan !== 'wlaczony') return { success: false, error: odmowaWylacznika(stan, EWIDENCJA_NIEDOSTEPNA) };

  const { data, error } = await client.rpc('sprzedaz_majatku_oznacz', { p_firma: firma, p_faktura: faktura ?? null, p_wpis: wpis ?? null, p_oznacz: oznacz });
  const wynik = data as { status?: string; code?: string } | null;
  if (error || !wynik?.status) return { success: false, error: BLAD_OZNACZENIA };
  if (wynik.status === 'refused') return { success: false, error: ODMOWY_OZNACZENIA[wynik.code ?? ''] ?? BLAD_OZNACZENIA };
  // Ekrany biura i telefon liczą kwoty przy każdym odczycie, bez pamięci podręcznej.
  if (faktura) revalidatePath(`/invoices/${faktura}`);
  revalidatePath('/reports/ewidencja');
  revalidatePath('/reports/ten-miesiac');
  return { success: true };
}

const wykonanieSchema = z.object({ firma: z.uuid(), zaliczki: z.array(z.uuid()).min(1).max(50), dzien: z.iso.date().nullable() });

const BLAD_WYKONANIA = 'Nie udało się zapisać dnia wykonania i nic się nie zmieniło. Można spróbować jeszcze raz.';
const ODMOWY_WYKONANIA: Readonly<Record<string, string>> = {
  tenant: 'W innej karcie wybrano inną firmę, więc nic nie zapisaliśmy. Odśwież stronę i spróbuj jeszcze raz.',
  role: 'Dzień wykonania zapisuje właściciel, administrator albo księgowa firmy.',
  not_found: 'Tej zaliczki już nie ma. Odśwież stronę.',
  not_advance: 'Dzień wykonania wpisuje się tylko przy fakturze zaliczkowej przyjętej w KSeF, wystawionej bez paragonu.',
  currency: 'Dzień wykonania wpisuje się tylko przy zaliczkach w złotych. Przy walucie obcej przychód ustalimy po zgłoszeniu w Pomocy.',
  other_order: 'Te zaliczki mają różnych nabywców albo różną wartość zamówienia, więc nie są na jedno zamówienie. Nic się nie zmieniło.',
  partial: 'Zaliczki nie obejmują dokładnie całej ceny zamówienia. Przy części ceny dzień wykonania podaje faktura rozliczająca, a gdy nie ma jej w FaktWay, przychód ustalimy po zgłoszeniu w Pomocy.',
  grouped: 'Jedna z tych zaliczek ma już dzień wykonania razem z innymi. Tamten dzień usuwa się na jej stronie, a potem można zapisać nowy.',
  settled: 'Tę zaliczkę rozlicza już faktura rozliczająca, więc dzień i kwotę przychodu bierzemy z niej.',
  corrected: 'Ta zaliczka ma korektę, więc nie wiemy, jaka jest pełna kwota zamówienia. Przychód ustalimy po zgłoszeniu w Pomocy.',
  before_payment: 'Dzień wykonania jest wcześniejszy niż otrzymanie zaliczki. Zapłata po wykonaniu zamówienia nie jest zaliczką, więc jeśli ten dzień jest prawdziwy, przychód ustalimy po zgłoszeniu w Pomocy.',
  future: 'Ten dzień jeszcze nie nadszedł. Dzień wykonania wpisuje się po wykonaniu zamówienia.',
};

/**
 * Dzień wykonania zamówienia opłaconego w całości zaliczkami (Z-107); `null` go usuwa. Warunki, zapis i audyt robi
 * `zaliczki_wykonanie_zapisz` (00279) w jednej transakcji; ponowienie nic nie zmienia.
 */
export async function zapiszDzienWykonaniaAction(wejscie: z.input<typeof wykonanieSchema>): Promise<WynikWpisu> {
  const parsed = wykonanieSchema.safeParse(wejscie);
  if (!parsed.success) return { success: false, error: BLAD_WYKONANIA };
  const { firma, zaliczki, dzien } = parsed.data;
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin', 'accountant'], { expectedTenantId: firma });
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }
  const client = ctx.supabase as unknown as SupabaseClient;
  const stan = await stanEwidencji(client, ctx.tenantId);
  if (stan !== 'wlaczony') return { success: false, error: odmowaWylacznika(stan, EWIDENCJA_NIEDOSTEPNA) };

  const { data, error } = await client.rpc('zaliczki_wykonanie_zapisz', { p_firma: firma, p_zaliczki: zaliczki, p_dzien: dzien });
  const wynik = data as { status?: string; code?: string } | null;
  if (error || !wynik?.status) return { success: false, error: BLAD_WYKONANIA };
  if (wynik.status === 'refused') return { success: false, error: ODMOWY_WYKONANIA[wynik.code ?? ''] ?? BLAD_WYKONANIA };
  for (const id of zaliczki) revalidatePath(`/invoices/${id}`);
  revalidatePath('/reports/ewidencja');
  revalidatePath('/reports/ten-miesiac');
  return { success: true };
}

const odpowiedzSchema = z.object({ firma: z.uuid(), korekta: z.uuid(), miesiac: z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/), odpowiedz: z.record(z.string(), z.string()) }).strict();

/** Odpowiedź na pytanie o korektę z jej strony (Z-076). Dozwolone odpowiedzi, wyłącznik, zapis i audyt: `zapiszOdpowiedz`, to samo dla telefonu. */
export async function odpowiedzOKorekteAction(wejscie: z.input<typeof odpowiedzSchema>): Promise<WynikWpisu> {
  const parsed = odpowiedzSchema.safeParse(wejscie);
  if (!parsed.success) return { success: false, error: 'Nie udało się zapisać odpowiedzi i nic się nie zmieniło. Można spróbować jeszcze raz.' };
  const { firma, korekta, miesiac, odpowiedz } = parsed.data;
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin', 'accountant'], { expectedTenantId: firma });
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }
  return zapiszOdpowiedz(
    { client: ctx.supabase as unknown as SupabaseClient, tenantId: ctx.tenantId, userId: ctx.user.id },
    { miesiac, rodzaj: 'korekta', dotyczy: 'faktura', dotyczyId: korekta, odpowiedz },
  );
}
