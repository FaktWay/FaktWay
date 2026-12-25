/**
 * Stany klientów biura dla „Dziś” i tablicy (Z-117), tylko serwer. Niczego nie zapisuje ani nie pamięta: 45 działalności
 * czyta się w 1,7 do 1,9 s (docs/budowa/postep/Z-117.md), a zadanie pozwala zapamiętywać dopiero powyżej 3 s.
 */

import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import { czytajDaneKlientow, type DaneStanu } from '@/lib/biuro/miesiac-klienta-dane';
import { stanFirmy } from '@/lib/biuro/stan-klienta';
import { NIEZNANY, type StanFirmy, type StanyKlientow } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

const blad = (e: unknown) => console.error('[biuro] stany klientów:', e instanceof Error ? e.message : e);

function stanAlboNieznany(dane: DaneStanu | null, teraz: Date): StanFirmy {
  if (dane === null) return NIEZNANY;
  try {
    return stanFirmy(dane, teraz);
  } catch (e) {
    blad(e);
    return NIEZNANY;
  }
}

/**
 * Klient z sesji i wiersze z `czytajStanMiesiaca`. Obietnica nigdy się nie odrzuca, bo strona oddaje ją
 * przeglądarce przed wynikiem: firma, której nie udało się odczytać, ma stan `nieznany`, a pozostałe swój.
 */
export async function czytajStanyKlientow(client: SupabaseClient, wiersze: readonly BiuroStanMiesiacaRow[], miesiac: string, teraz: Date): Promise<StanyKlientow> {
  if (wiersze.length === 0) return {};
  const dane = await czytajDaneKlientow(client, wiersze, miesiac, teraz).catch((e: unknown) => {
    blad(e);
    return [];
  });
  return Object.fromEntries(wiersze.map((w, i) => [w.tenant_id, stanAlboNieznany(dane[i] ?? null, teraz)]));
}
