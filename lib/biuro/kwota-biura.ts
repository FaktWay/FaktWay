/**
 * Kwota składki z programu biura (Z-103, migracja 00271): odczyt, zapis i wycofanie.
 * Pole na ekranie i zatwierdzanie tej kwoty dochodzą następnym PR.
 *
 * Program nie zna wszystkiego, co jest w księdze biura, i daje wtedy „brak”
 * (`kwoty-miesiaca.ts`). Biuro wpisuje kwotę ze swojego programu i to ona idzie do
 * zatwierdzenia. Klient jej nie widzi, dopóki biuro jej nie zatwierdzi i nie wyśle.
 *
 * O dostępie decyduje baza z `auth.uid()`; typy ręcznie, jak w `kwoty-zapis.ts`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { odmowa, RODZAJE_KWOT, wyjatek, type Odmowa, type RodzajKwoty } from '@/lib/biuro/kwoty-zapis';

export interface KwotaWpisanaRow {
  rodzaj: RodzajKwoty;
  kwota_gr: number;
  wpisal: string | null;
  wpisano_o: string;
}

/** Kwoty, które obowiązują w biurze `biuroId`. Kwoty poprzedniego biura nie oddaje też RLS. Błąd rzuca. */
export async function czytajWpisaneKwoty(client: SupabaseClient, tenantId: string, miesiac: string, biuroId: string): Promise<KwotaWpisanaRow[]> {
  const { data, error } = await client
    .from('biuro_kwoty_wpisane')
    .select('rodzaj, kwota_gr, wpisal, wpisano_o')
    .eq('tenant_id', tenantId)
    .eq('miesiac', `${miesiac}-01`)
    .eq('biuro_id', biuroId)
    .is('wycofano_o', null);
  if (error) throw new Error(error.message);
  const poprawna = (w: Partial<KwotaWpisanaRow>) =>
    (RODZAJE_KWOT as readonly unknown[]).includes(w.rodzaj) && Number.isSafeInteger(w.kwota_gr) && w.kwota_gr! >= 0 && typeof w.wpisano_o === 'string' && (w.wpisal === null || typeof w.wpisal === 'string');
  if (!Array.isArray(data) || !data.every(poprawna)) throw new Error('wiersz poza kształtem z 00271');
  return data as KwotaWpisanaRow[];
}

type Gdzie = { tenantId: string; miesiac: string; rodzaj: RodzajKwoty };

async function wywolaj(client: SupabaseClient, funkcja: string, { tenantId, miesiac, rodzaj }: Gdzie, reszta: object = {}): Promise<{ ok: true } | Odmowa> {
  try {
    const { error } = await client.rpc(funkcja, { p_tenant: tenantId, p_miesiac: `${miesiac}-01`, p_rodzaj: rodzaj, ...reszta });
    return error ? odmowa(funkcja, error) : { ok: true };
  } catch (e) {
    return wyjatek(funkcja, e);
  }
}

/** Zastępuje poprzednią kwotę; ta sama kwota drugi raz nic nie zmienia. */
export const wpiszKwoteBiura = (client: SupabaseClient, gdzie: Gdzie, kwotaGr: number) => wywolaj(client, 'biuro_wpisz_kwote', gdzie, { p_kwota_gr: kwotaGr });

/** Wraca to, co liczy program. Bez wpisanej kwoty nic nie robi. */
export const wycofajKwoteBiura = (client: SupabaseClient, gdzie: Gdzie) => wywolaj(client, 'biuro_wycofaj_kwote', gdzie);
