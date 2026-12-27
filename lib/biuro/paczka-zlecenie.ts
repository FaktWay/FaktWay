/**
 * Paczka miesiąca biura od strony ekranu (Z-181): kto do niej wejdzie, stan zlecenia i odczyty klientem z sesji.
 * O dostępie rozstrzyga baza (00298); przeglądarka podaje tylko, których klientów widzi albo zaznaczyła.
 */

import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import { klienciPaczki, type KlientDoZlecenia, type PaczkaRow, type StanKlientaPaczki } from '@/lib/biuro/paczka-miesiaca';
import type { StanFirmy } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import { czytajStanyKlientow } from '@/lib/biuro/stany-klientow';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { skrot, stabilnyJson } from '@/lib/ksiegowosc/ten-miesiac-dane';

export interface PlanPaczki {
  klienci: KlientDoZlecenia[];
  podsumowanie: PodsumowaniePaczki;
}

/** To, co widzi okno przed zleceniem; `skrot` wraca przy zleceniu, więc biuro potwierdza dokładnie tę listę. */
export interface PodsumowaniePaczki {
  skrot: string;
  wchodza: string[];
  pominieci: { powod: string; firmy: string[] }[];
  /** Klienci z ekranu, do których zalogowany nie ma już dostępu: nie wejdą i nie znamy ich nazw. */
  bezDostepu: number;
}

/** `zdanie`: patrz `klienciPaczki`. `null`: nie udało się odczytać listy klientów. */
export async function ulozPaczke(
  client: SupabaseClient,
  miesiac: string,
  firmy: readonly string[],
  zdanie: (w: BiuroStanMiesiacaRow, s: StanFirmy) => string,
  teraz: Date,
): Promise<PlanPaczki | null> {
  const lista = await czytajStanMiesiaca(client as unknown as KlientRpc, miesiac);
  if (!lista.ok) return null;
  const wybrane = new Set(firmy);
  const wiersze = lista.wiersze.filter((w) => wybrane.has(w.tenant_id));
  const klienci = klienciPaczki(wiersze, await czytajStanyKlientow(client, wiersze, miesiac, teraz), zdanie);
  const nazwa = new Map(wiersze.map((w) => [w.tenant_id, w.nazwa]));
  const pominieci = new Map<string, string[]>();
  for (const { tenant_id, powod } of klienci) if (powod !== null) pominieci.set(powod, [...(pominieci.get(powod) ?? []), nazwa.get(tenant_id)!]);
  return {
    klienci,
    podsumowanie: {
      skrot: skrot(stabilnyJson({ miesiac, klienci })),
      wchodza: klienci.filter((k) => k.powod === null).map((k) => nazwa.get(k.tenant_id)!),
      pominieci: [...pominieci].map(([powod, nazwy]) => ({ powod, firmy: nazwy })),
      bezDostepu: wybrane.size - wiersze.length,
    },
  };
}

/** Ostatnie zlecenie tej osoby, tak jak pokazuje je ekran. */
export type StanZlecenia =
  | { stan: 'brak' }
  | { stan: 'trwa'; id: string; miesiac: string; gotowych: number; wszystkich: number }
  | { stan: 'gotowa'; id: string; miesiac: string; gotowych: number; wszystkich: number; wygasa: string; pliki: { nr: number; rozmiar: number }[] }
  | { stan: 'blad'; id: string; miesiac: string; powod: string };

/** Klient z sesji: RLS oddaje tylko zlecenia tej osoby. Błąd odczytu rzuca. */
export async function czytajStanZlecenia(client: SupabaseClient, teraz: Date): Promise<StanZlecenia> {
  const { data, error } = await client
    .from('biuro_paczki')
    .select('id, miesiac, stan, wygasa_o, pliki, blad')
    .order('utworzono_o', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`biuro_paczki: ${error.message}`);
  const paczka = data as Pick<PaczkaRow, 'id' | 'miesiac' | 'stan' | 'wygasa_o' | 'pliki' | 'blad'> | null;
  if (!paczka) return { stan: 'brak' };
  const [id, miesiac] = [paczka.id, paczka.miesiac.slice(0, 7)];
  const minelo = paczka.wygasa_o === null ? 0 : teraz.getTime() - Date.parse(paczka.wygasa_o);
  if (paczka.stan === 'blad') {
    // Stary błąd nie wita na liście w następnym tygodniu; `wygasa_o` to chwila, w której zlecenie padło.
    return minelo > 24 * 3600 * 1000 ? { stan: 'brak' } : { stan: 'blad', id, miesiac, powod: paczka.blad ?? '' };
  }
  if (paczka.stan === 'gotowa' && minelo >= 0) return { stan: 'brak' };

  const klienci = await client.from('biuro_paczki_klienci').select('stan').eq('paczka_id', id).limit(1000);
  if (klienci.error) throw new Error(`biuro_paczki_klienci: ${klienci.error.message}`);
  const stany = (klienci.data as { stan: StanKlientaPaczki }[]).map((k) => k.stan).filter((s) => s !== 'pominiety');
  if (paczka.stan === 'gotowa') {
    const pliki = paczka.pliki.map((p) => ({ nr: p.nr, rozmiar: p.rozmiar ?? 0 }));
    return { stan: 'gotowa', id, miesiac, gotowych: stany.filter((s) => s === 'gotowy').length, wszystkich: stany.length, wygasa: paczka.wygasa_o!, pliki };
  }
  return { stan: 'trwa', id, miesiac, gotowych: stany.filter((s) => s !== 'czeka').length, wszystkich: stany.length };
}
