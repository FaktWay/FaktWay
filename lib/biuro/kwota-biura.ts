/**
 * Kwota składki z programu biura (Z-103, migracja 00271): odczyt, zapis, wycofanie
 * i połączenie z tym, co liczy program.
 *
 * Program nie zna wszystkiego, co jest w księdze biura, i daje wtedy „brak”
 * (`kwoty-miesiaca.ts`). Biuro wpisuje kwotę ze swojego programu i to ona idzie do
 * zatwierdzenia. Klient jej nie widzi, dopóki biuro jej nie zatwierdzi i nie wyśle.
 *
 * O dostępie decyduje baza z `auth.uid()`; typy ręcznie, jak w `kwoty-zapis.ts`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { BEZ_TERMINU, type PozycjaSkladki } from '@/lib/biuro/kwoty-miesiaca';
import { odmowa, RODZAJE_KWOT, wyjatek, type Odmowa, type RodzajKwoty } from '@/lib/biuro/kwoty-zapis';
import { terminDla } from '@/lib/ksiegowosc/kalendarz';
import { kwotaNaGrosze } from '@/lib/ksiegowosc/wpisy-reczne';

/** Obowiązująca kwota wpisana przez biuro, które teraz prowadzi firmę. */
export interface KwotaBiura {
  rodzaj: RodzajKwoty;
  kwotaGr: number;
  /** Nazwa osoby, która ją wpisała. */
  kto: string;
  /** Chwila z bazy. */
  kiedy: string;
}

/** Jedna składka miesiąca: co liczy program, co wpisało biuro i co z tego idzie do zatwierdzenia. */
export interface SkladkaMiesiaca {
  rodzaj: RodzajKwoty;
  program: PozycjaSkladki;
  biuro: KwotaBiura | null;
  doZatwierdzenia: PozycjaSkladki;
}

/** Termin wpisanej kwoty. Bez niego sama kwota nie wystarczy do zatwierdzenia (`BEZ_TERMINU`). */
export const terminKwotyBiura = (miesiac: string): string | undefined =>
  terminDla({ rodzaj: 'zus', rok: Number(miesiac.slice(0, 4)), miesiac: Number(miesiac.slice(5, 7)) })?.faktyczny;

/**
 * Wpisana kwota zastępuje kwotę albo „brak” programu tylko przy swojej składce. Termin daje
 * zawsze kalendarz programu, ten sam, z którego bierze go silnik (`ten-miesiac.ts`). Jest jeden dla każdej osoby fizycznej
 * prowadzącej firmę, także gdy zgłasza pracowników: 20. dzień „dla pozostałych płatników składek”, art. 47 ust. 1 pkt 4 ustawy
 * o systemie ubezpieczeń społecznych (t.j. Dz.U. 2026 poz. 1474). 15. dzień (pkt 3) mają płatnicy z osobowością prawną, a spółka
 * pola nie ma. Źródło: `parametry/terminy.ts`, reguła R-0007-v3.
 */
export function zKwotamiBiura(miesiac: string, program: readonly PozycjaSkladki[], wpisane: readonly KwotaBiura[]): SkladkaMiesiaca[] {
  const termin = terminKwotyBiura(miesiac);
  return program.map((p) => {
    const { rodzaj } = p;
    const biuro = wpisane.find((k) => k.rodzaj === rodzaj) ?? null;
    if (biuro === null) return { rodzaj, program: p, biuro, doZatwierdzenia: p };
    const doZatwierdzenia: PozycjaSkladki = termin
      ? { rodzaj, stan: 'kwota', kwotaGr: biuro.kwotaGr, termin }
      : { rodzaj, stan: 'brak', powod: BEZ_TERMINU };
    return { rodzaj, program: p, biuro, doZatwierdzenia };
  });
}

/** Złote z groszami z pola na ekranie, od 0,00 zł; `null`: to nie jest taka kwota. Najwyżej 12 cyfr złotych, więc mieści się w bazie. */
export function kwotaZPola(tekst: string): number | null {
  return tekst.includes('-') ? null : kwotaNaGrosze(tekst);
}

// ─── Baza ───────────────────────────────────────────────────────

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
