/**
 * Odbiorcy, tag i nazwa firmy w powiadomieniu (Z-129). Kto ma więcej niż jedną aktywną firmę, bez nazwy nie wie, której
 * dotyczy przypomnienie; kto ma jedną, dostaje tytuł bez zmian. Wspólne dla pusha i tematu maila.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { OpcjePushaFirmy } from './sender';

/**
 * Nazwa firmy dla tych z podanych osób, które mają więcej niż jedną aktywną firmę; pozostałych w wyniku nie ma.
 * Osobne pytanie na osobę z limitem 2 wierszy: pracownik z setkami firm nie utnie odpowiedzi pozostałym.
 * Błąd odczytu rzuca, żeby wołający ponowił, zanim cokolwiek wyśle.
 */
export async function nazwaDlaOsobZWielomaFirmami(
  admin: SupabaseClient,
  tenantId: string,
  osoby: readonly string[],
): Promise<Map<string, string>> {
  const zWieloma = await Promise.all(
    osoby.map(async (osoba) => {
      const { data, error } = await admin.from('memberships').select('organization_id').eq('user_id', osoba).eq('status', 'active').limit(2);
      if (error) throw new Error(`Nie można odczytać firm odbiorcy powiadomienia: ${error.message}`);
      return (data ?? []).length > 1 ? [osoba] : [];
    }),
  );
  const wybrane = zWieloma.flat();
  if (wybrane.length === 0) return new Map();
  const { data, error } = await admin.from('tenants').select('name').eq('id', tenantId).maybeSingle();
  if (error) throw new Error(`Nie można odczytać nazwy firmy do powiadomienia: ${error.message}`);
  // Nazwa trafia do tematu maila, więc bez znaków nowej linii.
  const nazwa = ((data as { name?: string | null } | null)?.name ?? '').replace(/\s+/g, ' ').trim();
  return new Map(nazwa ? wybrane.map((osoba) => [osoba, nazwa]) : []);
}

/** Nazwa na początku: telefon ucina koniec tytułu, a termin i tak stoi w treści. */
export const tytulZFirma = (tytul: string, firma: string | undefined): string => (firma ? `${firma} · ${tytul}` : tytul);

/** Kto dostaje push o wyliczonym miesiącu i o terminie (Z-129), z nazwą firmy, gdy ma ich więcej niż jedną. */
export const ODBIORCY_KSIEGOWOSCI = { role: ['owner', 'admin'], nazwaPrzyWieluFirmach: true } as const satisfies OpcjePushaFirmy;

/** Ten sam tag zastępuje poprzednie powiadomienie na urządzeniu, więc ma firmę: inaczej druga firma zabrałaby pierwszą (Z-129). */
export const tagKsiegowosci = (tenantId: string, miesiac: string, etap: string) => `ksiegowosc-${tenantId}-${miesiac}-${etap}`;
