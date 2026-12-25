/** Auta klienta w bazie (Z-137, migracja 00290). O dostępie decyduje baza z `auth.uid()`; typy ręcznie, jak w `db-types.ts`. */

import type { SupabaseClient } from '@supabase/supabase-js';

import { odmowa, wyjatek, type Odmowa } from '@/lib/biuro/kwoty-zapis';
import { otworzKlienta } from '@/lib/biuro/miesiac-klienta-dane';

/** `null`: nie udało się odczytać, a to nie to samo co „biuro nie wpisało aut”. */
export async function czytajAutaKlienta(tenantId: string): Promise<string[] | null> {
  try {
    const klient = await otworzKlienta(tenantId);
    if (!klient.ok) return null;
    const { data, error } = await klient.client.from('biuro_klienci').select('auta').eq('tenant_id', tenantId).eq('biuro_id', klient.biuroId).maybeSingle();
    if (error) throw new Error(error.message);
    const auta = (data as { auta?: unknown } | null)?.auta;
    if (!Array.isArray(auta) || !auta.every((a) => typeof a === 'string')) throw new Error('wiersz poza kształtem z 00290');
    return auta;
  } catch (e) {
    console.error('[biuro] auta klienta:', e instanceof Error ? e.message : e);
    return null;
  }
}

/** Zastępuje całą listę; ta sama drugi raz nic nie zmienia. */
export async function zapiszAutaKlienta(client: SupabaseClient, tenantId: string, auta: readonly string[]): Promise<{ ok: true } | Odmowa> {
  try {
    const { error } = await client.rpc('biuro_zapisz_auta', { p_tenant: tenantId, p_auta: auta });
    return error ? odmowa('auta klienta', error) : { ok: true };
  } catch (e) {
    return wyjatek('auta klienta', e);
  }
}
