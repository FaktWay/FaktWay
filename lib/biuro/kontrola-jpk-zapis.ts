/**
 * Zapisany wynik kontroli JPK_V7M (Z-037, migracja 00274): same liczby i skrót
 * pliku, bez jego treści, numerów faktur i kontrahentów.
 *
 * Typ wiersza ręcznie, bo `types/database.ts` powstaje z produkcji dopiero po
 * wgraniu migracji (docs/runbooks/wgrywanie-migracji.md), jak w `lib/flo/db-types.ts`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { czytajFakturyFirmy } from '@/lib/biuro/kontrola-jpk-dane';
import { liczbaFakturMiesiaca, type OcenaJpk } from '@/lib/biuro/ocena-jpk';
import { maBledy } from '@/lib/biuro/powod-kontroli-jpk';

/** Wiersz `biuro_kontrole_jpk`; widzi go tylko biuro, które go zapisało. */
export interface BiuroKontrolaJpkRow {
  id: string;
  biuro_id: string;
  tenant_id: string;
  /** `RRRR-MM-01`. */
  miesiac: string;
  kto: string | null;
  kiedy: string;
  tryb: OcenaJpk['tryb'];
  /** Suma pięciu liczb niżej, bez wierszy pliku. */
  faktur: number;
  /** Przy samym dopasowaniu: z tą samą kwotą. */
  zgodnych: number;
  bledow: number;
  niezgodnych_kwot: number;
  do_sprawdzenia: number;
  informacji: number;
  /** Wiersze pliku, do których firma nie ma faktury. */
  wierszy_do_sprawdzenia: number;
  /** `liczbaFakturMiesiaca` z chwili kontroli. */
  faktur_miesiaca: number;
  plik_sha256: string;
}

export interface KontrolaJpkMiesiaca {
  /** Ostatnia zapisana kontrola tego miesiąca. */
  wynik: BiuroKontrolaJpkRow;
  /** O ile faktur miesiąca jest teraz więcej niż przy kontroli (ujemna: mniej); `null`: nie udało się policzyć albo nikt o to nie pytał (`liczZmiany`). */
  doszlo: number | null;
}

export interface KontrolaDoZapisu {
  ocena: Pick<OcenaJpk, 'tryb' | 'liczby'>;
  fakturMiesiaca: number;
  plikSha256: string;
}

/**
 * Zapisuje wynik policzony na serwerze. Każda faktura ma w ocenie dokładnie jeden wynik, więc w obu trybach pięć
 * liczb sumuje się do `razem`; tego samego pilnuje więz tabeli. `tejSamejKwoty` jest tylko przy samym dopasowaniu.
 * Ponowienie dopisuje taki sam wiersz, a lista i tak czyta ostatni.
 */
export async function zapiszKontroleJpk(
  client: SupabaseClient,
  tenantId: string,
  miesiac: string,
  { ocena: { tryb, liczby: l }, fakturMiesiaca, plikSha256 }: KontrolaDoZapisu,
): Promise<'zapisano' | 'brak_dostepu'> {
  const { error } = await client.rpc('biuro_zapisz_kontrole_jpk', {
    p_tenant: tenantId,
    p_miesiac: `${miesiac}-01`,
    p_tryb: tryb,
    p_faktur: l.razem,
    p_zgodnych: l.tejSamejKwoty ?? l.zgodne,
    p_bledow: l.brakWPliku + l.zlyMiesiac + l.zaWczesnie,
    p_niezgodnych_kwot: l.niezgodneKwoty,
    p_do_sprawdzenia: l.doSprawdzenia,
    p_informacji: l.informacje,
    p_wierszy_do_sprawdzenia: l.wierszeDoSprawdzenia,
    p_faktur_miesiaca: fakturMiesiaca,
    p_plik_sha256: plikSha256,
  });
  if (!error) return 'zapisano';
  if (error.code === '42501') return 'brak_dostepu';
  throw new Error(`Nie można zapisać kontroli JPK: ${error.message}`);
}

/**
 * `null`: tego miesiąca nikt jeszcze nie sprawdzał. Faktury liczymy od nowa tylko wtedy, gdy jest z czym je porównać,
 * a na liście wielu firm (`przy_bledach`) dopiero przy błędach: bez nich stan firmy od tej liczby nie zależy, a to kilka zapytań na firmę.
 */
export async function czytajKontroleJpk(client: SupabaseClient, tenantId: string, miesiac: string, liczZmiany: 'zawsze' | 'przy_bledach' = 'zawsze'): Promise<KontrolaJpkMiesiaca | null> {
  const { data, error } = await client
    .from('biuro_kontrole_jpk')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('miesiac', `${miesiac}-01`)
    .order('kiedy', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const wynik = data as BiuroKontrolaJpkRow;
  if (liczZmiany === 'przy_bledach' && !maBledy(wynik)) return { wynik, doszlo: null };
  try {
    const teraz = liczbaFakturMiesiaca(await czytajFakturyFirmy(client, tenantId, miesiac, { sprzedaz: [], zakupy: [] }));
    return { wynik, doszlo: teraz - wynik.faktur_miesiaca };
  } catch (e) {
    // Sama nazwa: komunikat bazy potrafi zacytować zapytanie z numerami KSeF.
    console.error('[biuro] faktury po kontroli JPK:', e instanceof Error ? e.name : 'nieznany błąd');
    return { wynik, doszlo: null };
  }
}
