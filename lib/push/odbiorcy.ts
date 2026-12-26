/**
 * Odbiorcy, tag, nazwa i adres firmy w powiadomieniu (Z-129, Z-154). Kto ma więcej niż jedną aktywną firmę, bez nazwy nie wie, której
 * dotyczy przypomnienie; kto ma jedną, dostaje tytuł bez zmian. Wspólne dla pusha i tematu maila.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { pracownicyBiuraFirmy } from '@/lib/biuro/widok-kwot';

import type { OpcjePushaFirmy } from './sender';

/**
 * Te z podanych osób, które mają więcej niż jedną aktywną firmę: dostają nazwę firmy (Z-129) i adres, który ją otwiera (Z-154).
 * Osobne pytanie na osobę z limitem 2 wierszy: pracownik z setkami firm nie utnie odpowiedzi pozostałym.
 * Błąd odczytu rzuca, żeby wołający ponowił, zanim cokolwiek wyśle.
 */
export async function osobyZWielomaFirmami(admin: SupabaseClient, osoby: readonly string[]): Promise<ReadonlySet<string>> {
  const zWieloma = await Promise.all(
    [...new Set(osoby)].map(async (osoba) => {
      const { data, error } = await admin.from('memberships').select('organization_id').eq('user_id', osoba).eq('status', 'active').limit(2);
      if (error) throw new Error(`Nie można odczytać firm odbiorcy powiadomienia: ${error.message}`);
      return (data ?? []).length > 1 ? [osoba] : [];
    }),
  );
  return new Set(zWieloma.flat());
}

/** Nazwa firmy do tytułu; `undefined`, gdy jest pusta. Trafia do tematu maila, więc bez znaków nowej linii. Błąd odczytu rzuca. */
export async function nazwaFirmy(admin: SupabaseClient, tenantId: string): Promise<string | undefined> {
  const { data, error } = await admin.from('tenants').select('name').eq('id', tenantId).maybeSingle();
  if (error) throw new Error(`Nie można odczytać nazwy firmy do powiadomienia: ${error.message}`);
  return ((data as { name?: string | null } | null)?.name ?? '').replace(/\s+/g, ' ').trim() || undefined;
}

/** Strona `app/(dashboard)/otworz-firme`: przełącza na podaną firmę i przechodzi do celu. */
export const OTWORZ_FIRME = '/otworz-firme';

/**
 * Adres `cel` w podanej firmie (Z-154). Sama ścieżka otwiera się w firmie, która jest akurat wybrana, więc osoba z kilkoma
 * firmami dostaje adres strony, która najpierw przełącza firmę. Osobie z jedną firmą zostaje zwykły adres.
 */
export const adresWFirmie = (cel: string, tenantId: string, wieleFirm: boolean): string =>
  wieleFirm ? `${OTWORZ_FIRME}?${new URLSearchParams({ firma: tenantId, cel })}` : cel;

/** Nazwa na początku: telefon ucina koniec tytułu, a termin i tak stoi w treści. */
export const tytulZFirma = (tytul: string, firma: string | undefined): string => (firma ? `${firma} · ${tytul}` : tytul);

/** Kto dostaje push o wyliczonym miesiącu i o terminie (Z-129), z nazwą firmy, gdy ma ich więcej niż jedną. */
export const ODBIORCY_KSIEGOWOSCI = { role: ['owner', 'admin'], nazwaPrzyWieluFirmach: true } as const satisfies OpcjePushaFirmy;

/** Ten sam tag zastępuje poprzednie powiadomienie na urządzeniu, więc ma firmę: inaczej druga firma zabrałaby pierwszą (Z-129). */
export const tagKsiegowosci = (tenantId: string, miesiac: string, etap: string) => `ksiegowosc-${tenantId}-${miesiac}-${etap}`;

/**
 * Czy osoba z tą rolą dostaje powiadomienia księgowości tej firmy (Z-154): ta sama reguła co w `sendPushToTenant`.
 * Tylko ona widzi przełącznik „Księgowość”. Błąd odczytu osób z biura rzuca.
 */
export async function dostajeKsiegowosc(tenantId: string, userId: string, rola: string): Promise<boolean> {
  if (!(ODBIORCY_KSIEGOWOSCI.role as readonly string[]).includes(rola)) return false;
  return !(await pracownicyBiuraFirmy(tenantId, [userId])).has(userId);
}
