import type { KlientRpc } from '@/lib/dashboard/moi-klienci';

/** Wiersz `biuro_pojazdy_z_ue()` (00259): czekająca sprawa samochodu z innego kraju UE. */
export interface PojazdBiura {
  tenant_id: string;
  nazwa: string;
  expense_id: string;
  dokument: string | null;
  /** Data wystawienia, RRRR-MM-DD. */
  data: string;
}

/** Tyle wierszy PostgREST oddaje najwyżej, a resztę ucina bez błędu. */
const LIMIT_WIERSZY = 1000;

function poprawnyWiersz(w: unknown): w is PojazdBiura {
  const r = w as Partial<PojazdBiura> | null;
  return [r?.tenant_id, r?.nazwa, r?.expense_id, r?.data].every((p) => typeof p === 'string');
}

/**
 * Czekające samochody z UE wszystkich klientów biura, bez względu na miesiąc
 * (Z-093). Firmy wybiera baza z `auth.uid()`. `null` to błąd odczytu: nie może
 * wyglądać jak brak spraw, bo część terminów to tylko 14 dni.
 */
export async function czytajPojazdyBiura(client: KlientRpc): Promise<PojazdBiura[] | null> {
  try {
    const { data, error } = await client.rpc('biuro_pojazdy_z_ue', {});
    if (error) throw new Error(error.message);
    if (!Array.isArray(data) || data.length >= LIMIT_WIERSZY || !data.every(poprawnyWiersz)) {
      throw new Error('odpowiedź poza kształtem z 00259');
    }
    return data;
  } catch (e) {
    console.error('[biuro] samochody z UE:', e instanceof Error ? e.message : e);
    return null;
  }
}
