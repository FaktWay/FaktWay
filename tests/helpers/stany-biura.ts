import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { dokumentyDoZapisu } from '@/lib/biuro/dokumenty-po-zatwierdzeniu';
import type { DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import type { StanyKlientow } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import { czytajStanyKlientow } from '@/lib/biuro/stany-klientow';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';

/** Klient tej samej sesji z firmą w nagłówku, jak `createClientForOrg`, bez drugiego logowania. */
export async function klientFirmyZSesji(sesja: SupabaseClient, env: { url: string; anonKey: string }, zapytaj: typeof fetch = fetch): Promise<(firma: string) => Promise<SupabaseClient>> {
  const token = (await sesja.auth.getSession()).data.session!.access_token;
  return async (firma) =>
    createClient(env.url, env.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${token}`, 'x-active-org': firma }, fetch: zapytaj },
    });
}

/** Lista firm i ich stany tą samą drogą co „Dziś” i tablica (Z-117). */
export async function stanyBiura(sesja: SupabaseClient, miesiac: string, teraz: Date): Promise<{ wiersze: BiuroStanMiesiacaRow[]; stany: StanyKlientow }> {
  const lista = await czytajStanMiesiaca(sesja as unknown as KlientRpc, miesiac);
  if (!lista.ok) throw new Error(lista.powod);
  return { wiersze: lista.wiersze, stany: await czytajStanyKlientow(sesja, lista.wiersze, miesiac, teraz) };
}

/** Lista do zatwierdzenia z tego, co jest na ekranie, tak jak w akcji (Z-149). */
export function dokumentyEkranu({ koszty, sprzedaz }: DaneKlienta) {
  if (!koszty.ok || !sprzedaz.ok) throw new Error('nieodczytane dokumenty');
  return dokumentyDoZapisu({ koszty: koszty.dane.miesiac, faktury: sprzedaz.dane.faktury });
}

/** Ile firm ma każdy stan, np. `dzialalnosc/gotowy`. */
export function policzStany({ wiersze, stany }: Awaited<ReturnType<typeof stanyBiura>>): Record<string, number> {
  const ile: Record<string, number> = {};
  for (const w of wiersze) {
    const klucz = `${w.rodzaj}/${stany[w.tenant_id]!.stan}`;
    ile[klucz] = (ile[klucz] ?? 0) + 1;
  }
  return ile;
}
