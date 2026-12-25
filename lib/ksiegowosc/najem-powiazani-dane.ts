/**
 * Odczyt płacących i odpowiedzi o najmie dla ewidencji (Z-016, reguła R-0099-v6).
 * Zasady są w `najem-powiazani.ts`, zapis odpowiedzi w `ewidencja-zapis.ts`.
 * Błąd odczytu rzuca: „nie wiem” to nie „bez pytania” ani „firma bez biura”.
 */

import { createHash } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { firmaMaBiuro } from '@/lib/biuro/widok-kwot';
import type { FakturaEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { czyPytanieNajmu, kluczNajmu, NAJEM_POWIAZANI_OD_ROKU, odczytajWyborNajmu, RODZAJE_PYTAN_NAJMU, type DaneNajmu, type Placacy } from '@/lib/ksiegowosc/najem-powiazani';

/**
 * Płacący z faktury: NIP albo numer VAT UE, a bez nich nazwa z adresem (osoba prywatna), jako skrót.
 * `kraj` i `identyfikator` ujednolica już odczyt faktury (`kontrahentJpk`: NIP to 10 cyfr z krajem PL, numer UE bez kresek i prefiksu).
 * Sama nazwa nie wystarcza: dwie osoby o tym samym nazwisku to dwóch płacących.
 */
export function placacyFaktury(rok: number, k: FakturaEwidencji['kontrahent']): Placacy | null {
  const nazwa = k.nazwa?.trim() || null;
  if (k.identyfikator) return { id: `${rok}:${k.kraj ?? ''}${k.identyfikator}`, nazwa: nazwa ?? `${k.kraj ?? ''} ${k.identyfikator}`.trim() };
  if (!nazwa || !k.adres?.trim()) return null;
  const skrot = createHash('sha256').update(`${nazwa}|${k.adres.trim()}`.toLocaleLowerCase('pl')).digest('hex').slice(0, 32);
  return { id: `${rok}:n-${skrot}`, nazwa };
}

/** `undefined`: rok po dawnemu albo firma bez najmu, więc nie ma o co pytać. */
export async function czytajDaneNajmu(
  client: SupabaseClient,
  tenantId: string,
  rok: number,
  faktury: readonly FakturaEwidencji[],
  wersje: readonly { najem: boolean }[],
): Promise<DaneNajmu | undefined> {
  if (rok < NAJEM_POWIAZANI_OD_ROKU || !wersje.some((w) => w.najem)) return undefined;
  const [biuro, zapisane] = await Promise.all([
    firmaMaBiuro(tenantId),
    // `odpowiedzi_ksiegowe` dojdzie do types/database.ts po wgraniu 00260 (typy z produkcji).
    readCompletePagesByKey<{ id: string; rodzaj: string; dotyczy: string; dotyczy_id: string; odpowiedz: unknown }>('odpowiedzi o najem', ({ afterId, limit, count, head }) => {
      let q = client
        .from('odpowiedzi_ksiegowe')
        .select('id, rodzaj, dotyczy, dotyczy_id, odpowiedz', count ? { count: 'exact', head } : undefined)
        .eq('tenant_id', tenantId)
        .in('rodzaj', [...RODZAJE_PYTAN_NAJMU]);
      if (afterId !== null) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    }),
  ]);
  const odpowiedzi = new Map<string, string>();
  for (const w of zapisane) {
    if (!czyPytanieNajmu(w.rodzaj) || (w.dotyczy !== 'firma' && w.dotyczy !== 'nabywca')) continue;
    const wybor = odczytajWyborNajmu(w.rodzaj, w.dotyczy, w.odpowiedz);
    if (wybor !== null) odpowiedzi.set(kluczNajmu(w.rodzaj, w.dotyczy, w.dotyczy_id), wybor);
  }
  const placacy = new Map(faktury.flatMap((f) => {
    const p = placacyFaktury(rok, f.kontrahent);
    return p ? [[f.id, p] as const] : [];
  }));
  return { biuro, placacy, odpowiedzi };
}
