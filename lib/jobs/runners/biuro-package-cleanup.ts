// lib/jobs/runners/biuro-package-cleanup.ts
// Pliki wygasłych paczek miesiąca biura (Z-181, 00298). Woła je `cron.document-archive-cleanup`, raz na dobę.
//
// Te same granice co przy archiwum firmy: tylko klucze zapisane w wierszu i tylko z katalogu tego zlecenia, bez
// usuwania po prefiksie. Wiersz zostaje i dostaje datę usunięcia. Także zlecenie nieudane: jego klucze stoją w wierszu,
// zanim plik powstanie. Ponowienie od zera: usunięcie nieistniejącego pliku to sukces, a znacznik ma warunek IS NULL.

import type { SupabaseClient } from '@supabase/supabase-js';

import type { PaczkaRow } from '@/lib/biuro/paczka-miesiaca';
import type { JobContext } from '@/lib/jobs/registry';
import { deleteOfficePackageFile } from '@/lib/storage/r2';
import { isOfficePackageFileKey } from '@/lib/storage/tenant-path';

const NA_STRONIE = 100;
const STRON = 10;
/** Tyle błędów magazynu i koniec: najpewniej nie działa. */
const BLEDOW = 3;
/**
 * Zadanie ma do 3 prób po najwyżej 4 godziny (`QUEUE_POLICY`), więc krótszy próg zamknąłby trwające. Ten sam ma `biuro_zlec_paczke`.
 * Zadanie, które ruszy dopiero po zamknięciu, nie zapisze pliku: baza nie przyjmie jego klucza (00298, `package_closed`).
 */
const UTKNELO_MS = 24 * 3600 * 1000;
/**
 * Zapas przy zleceniu nieudanym. Zamknięte mogło być w chwili, gdy zadanie właśnie wysyłało plik (klucz zapisało
 * wcześniej), a znacznik postawiony przed końcem wysyłki zostawiłby plik na zawsze. Próba trwa najwyżej 4 godziny.
 */
export const ZAPAS_NIEUDANEGO_MS = 12 * 3600 * 1000;

export interface SprzatanieBiura {
  usuniete: number;
  /** Zlecenia z kluczem spoza swojego katalogu: plik zostaje, ostrzeżenie dla operatora. */
  odmowy: string[];
  /** Zlecenia, przy których magazyn odmówił; czekają na ponowienie. */
  bledy: string[];
}

/** `zapasMs`: tyle po wygaśnięciu plik jeszcze zostaje, bo ktoś może go właśnie pobierać. */
export async function sprzatnijPaczkiBiur(client: SupabaseClient, logger: JobContext['logger'], zapasMs: number): Promise<SprzatanieBiura> {
  const wynik: SprzatanieBiura = { usuniete: 0, odmowy: [], bledy: [] };
  const teraz = new Date();

  // Utknięte zlecenie nie ma terminu, więc jego pliki zostałyby na zawsze.
  const { error: bladZamkniecia } = await client
    .from('biuro_paczki')
    .update({ stan: 'blad', blad: 'Przygotowanie paczki przerwało się. Zleć ją ponownie.', zakonczono_o: teraz.toISOString(), wygasa_o: teraz.toISOString() })
    .in('stan', ['czeka', 'trwa'])
    .lt('utworzono_o', new Date(teraz.getTime() - UTKNELO_MS).toISOString());
  if (bladZamkniecia) throw new Error(`biuro_paczki: ${bladZamkniecia.message}`);

  const granica = teraz.getTime() - zapasMs;
  let po: string | null = null;
  for (let strona = 0; strona < STRON; strona++) {
    let q = client
      .from('biuro_paczki')
      .select('id, biuro_id, stan, pliki, wygasa_o')
      .in('stan', ['gotowa', 'blad'])
      .is('pliki_usunieto_o', null)
      .lt('wygasa_o', new Date(granica).toISOString())
      .order('id', { ascending: true })
      .limit(NA_STRONIE);
    if (po) q = q.gt('id', po);
    const { data, error } = await q;
    if (error) throw new Error(`biuro_paczki: ${error.message}`);
    const wiersze = (data ?? []) as Pick<PaczkaRow, 'id' | 'biuro_id' | 'stan' | 'pliki' | 'wygasa_o'>[];

    for (const w of wiersze) {
      // Warunek zapytania jeszcze raz w kodzie: usunięcia pliku nie da się cofnąć.
      if (w.wygasa_o === null || !(Date.parse(w.wygasa_o) < granica)) continue;
      if (w.stan === 'blad' && !(Date.parse(w.wygasa_o) < teraz.getTime() - ZAPAS_NIEUDANEGO_MS)) continue;
      if (!w.pliki.every((p) => typeof p?.klucz === 'string' && isOfficePackageFileKey(p.klucz, w.id, w.biuro_id))) {
        wynik.odmowy.push(w.id);
        continue;
      }
      try {
        for (const p of w.pliki) await deleteOfficePackageFile(p.klucz, w.id);
      } catch (e) {
        wynik.bledy.push(w.id);
        logger.warn('Plik paczki biura nie usunięty, wiersz bez znacznika', { paczkaId: w.id, error: e instanceof Error ? e.message : String(e) });
        if (wynik.bledy.length >= BLEDOW) return wynik;
        continue;
      }
      const { error: bladZnacznika } = await client
        .from('biuro_paczki')
        .update({ pliki_usunieto_o: new Date().toISOString() })
        .eq('id', w.id)
        .is('pliki_usunieto_o', null);
      if (bladZnacznika) throw new Error(`biuro_paczki: ${bladZnacznika.message}`);
      wynik.usuniete += 1;
    }
    if (wiersze.length < NA_STRONIE) break;
    po = wiersze.at(-1)!.id;
  }
  return wynik;
}
