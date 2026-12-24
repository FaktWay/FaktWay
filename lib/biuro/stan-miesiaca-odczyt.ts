/**
 * Odczyt `biuro_stan_miesiaca` (00254). Tylko serwer: środowisko KSeF bierze
 * z konfiguracji razem z klientem KSeF, którego nie wolno wciągnąć do przeglądarki.
 */

import 'server-only';

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { configuredKsefEnvironment } from '@/lib/ksef/claim-environment';

/** Tyle wierszy PostgREST oddaje najwyżej (`max_rows`); resztę ucina bez błędu, więc równe 1000 też jest podejrzane. */
const LIMIT_WIERSZY = 1000;

export type WynikStanuMiesiaca =
  | { ok: true; wiersze: BiuroStanMiesiacaRow[] }
  | { ok: false; powod: 'odczyt' | 'za_duzo_firm' };

const TEKSTY = ['tenant_id', 'nazwa', 'nip'] as const;
const LICZNIKI = ['pytania_otwarte', 'starsze_pytania', 'koszty_do_opisania', 'dokumenty'] as const;
const TEKSTY_LUB_NULL = [
  'najstarsze_pytanie_o', 'najstarszy_miesiac_pytan', 'ksef_certyfikat_wygasl_o',
  'dokumenty_komplet_o', 'dokumenty_komplet_kto', 'zatwierdzono_o', 'zatwierdzil', 'kwoty_wyslano_o',
] as const;

/** Zły wiersz to błąd, a nie zero: z zera wyszłoby „gotowy”. */
function poprawnyWiersz(w: unknown): w is BiuroStanMiesiacaRow {
  if (typeof w !== 'object' || w === null) return false;
  const r = w as Record<string, unknown>;
  return (
    TEKSTY.every((k) => typeof r[k] === 'string') &&
    LICZNIKI.every((k) => Number.isSafeInteger(r[k]) && (r[k] as number) >= 0) &&
    TEKSTY_LUB_NULL.every((k) => r[k] === null || typeof r[k] === 'string') &&
    (r.rodzaj === 'dzialalnosc' || r.rodzaj === 'spolka') &&
    typeof r.ksef_podlaczony === 'boolean' &&
    Array.isArray(r.sprawdzone_wyjatki)
  );
}

/**
 * Klienci biura zalogowanego w miesiącu `RRRR-MM`, jednym wywołaniem. Klient
 * z sesji: firmy wybiera baza z `auth.uid()`. Błąd to `{ ok: false }`, nigdy pusta lista.
 * Środowisko KSeF daje konfiguracja; bez niej liczby byłyby zgadywane, więc też jest błąd.
 */
export async function czytajStanMiesiaca(client: KlientRpc, miesiac: string): Promise<WynikStanuMiesiaca> {
  try {
    const srodowisko = configuredKsefEnvironment();
    if (srodowisko === null) throw new Error('brak poprawnego środowiska KSeF w konfiguracji');
    const { data, error } = await client.rpc('biuro_stan_miesiaca', {
      p_miesiac: `${miesiac}-01`,
      p_ksef_environment: srodowisko,
    });
    if (error) throw new Error(error.message);
    if (!Array.isArray(data)) throw new Error('odpowiedź funkcji nie jest listą');
    if (data.length >= LIMIT_WIERSZY) {
      console.error('[biuro] stan miesiąca: lista firm doszła do limitu wierszy API');
      return { ok: false, powod: 'za_duzo_firm' };
    }
    if (!data.every(poprawnyWiersz)) throw new Error('wiersz poza kształtem z 00254');
    return { ok: true, wiersze: data };
  } catch (e) {
    console.error('[biuro] stan miesiąca:', e instanceof Error ? e.message : e);
    return { ok: false, powod: 'odczyt' };
  }
}

/**
 * Ilu klientów biura nie ma na liście, bo zalogowany nie ma do nich dostępu (00257).
 * `null` to „nie wiadomo”: ekran ma wtedy powiedzieć, że lista może być niepełna.
 */
export async function czytajKlientowBezDostepu(client: KlientRpc): Promise<number | null> {
  try {
    const { data, error } = await client.rpc('biuro_klienci_bez_dostepu', {});
    if (error) throw new Error(error.message);
    if (typeof data !== 'number' || !Number.isSafeInteger(data) || data < 0) throw new Error('odpowiedź funkcji nie jest liczbą');
    return data;
  } catch (e) {
    console.error('[biuro] klienci bez dostępu:', e instanceof Error ? e.message : e);
    return null;
  }
}
