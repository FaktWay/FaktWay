/**
 * Dla VAT (Z-076): które z podanych korekt mają w ewidencji i KPiR brak. Rozstrzyga ten sam odczyt co księgi, więc VAT nie policzy odpowiedzi,
 * której one nie przyjęły: „tak” przy szczególnej okoliczności, przyczyny niezgodnej z kwotami albo korekty spoza zamkniętej listy.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { czytajFakturyRoku } from '@/lib/ksiegowosc/ewidencja-dane';

export async function korektyZBrakiem(client: SupabaseClient, tenantId: string, korekty: readonly { id: string; issue_date: string }[]): Promise<Set<string>> {
  const wynik = new Set<string>();
  // `faktury` z odczytu roku mają wszystkie korekty firmy, także ujęte w innym roku niż wystawienie (rok wybiera dopiero silnik księgi), więc
  // rok wystawienia wystarcza: ocena korekty od czytanego roku nie zależy.
  for (const rok of new Set(korekty.map((k) => Number(k.issue_date.slice(0, 4))))) {
    const zRoku = korekty.filter((k) => Number(k.issue_date.slice(0, 4)) === rok);
    // Kurs zmienia kwotę w złotych, a nie to, czy korekta ma brak.
    const odczyt = await czytajFakturyRoku(client, tenantId, rok, { kurs: async () => ({ found: false, reason: 'no_table_before' }) });
    const faktury = new Map(odczyt.ok ? odczyt.faktury.map((f) => [f.id, f]) : []);
    // Rok nieczytelny albo bez tej korekty: nie wiadomo, czy odpowiedź przyjęto, więc jak brak.
    for (const k of zRoku) {
      const f = faktury.get(k.id);
      if (!f || f.korekta?.stan === 'brak' || f.niepewnyImport || f.bezPowiazania) wynik.add(k.id);
    }
  }
  return wynik;
}
