/**
 * Pytania do klienta w panelu operatora (Z-127): pięć rodzajów kart z 00244 włączanych
 * i wyłączanych razem jednej firmie, wpisami w `flo_kind_flags`. Bez wpisu o rodzaju
 * decyduje `lib/flo/rollout.ts`, więc pytania mogą w ogóle nie powstać.
 *
 * Każdy rodzaj to osobny zapis, a PostgREST nie ma transakcji. Po błędzie rozstrzyga
 * ponowny odczyt, a powtórzona zmiana zapisuje wszystkie pięć od nowa.
 */

import 'server-only';

import { awaria, odmowa, type KlientAdmina, type Slad, type WynikZapisu } from '@/lib/admin/biura';
import type { FloDbClient } from '@/lib/flo/db-types';
import { RODZAJE_PYTAN_DO_KLIENTA } from '@/lib/flo/functions/pytanie-klienta';
import { setKindForTenant } from '@/lib/flo/kind-switch';

/** `bez_wpisow`: nikt nie ustawiał, decyduje rollout. `niepelne`: wpisów brakuje albo się różnią. */
export type StanPytan = 'wlaczone' | 'wylaczone' | 'niepelne' | 'bez_wpisow';

export interface WpisRodzaju {
  tenant_id: string;
  kind: string;
  enabled: boolean;
}

/** Wpisy o pytaniach do klienta dla podanych firm. */
export const wpisyPytan = (klient: KlientAdmina, firmy: string[]) =>
  klient
    .from('flo_kind_flags')
    .select('tenant_id, kind, enabled')
    .in('tenant_id', firmy)
    .in('kind', [...RODZAJE_PYTAN_DO_KLIENTA]);

/** `wpisy` jednej firmy. */
export function stanPytan(wpisy: readonly WpisRodzaju[]): StanPytan {
  if (wpisy.length === 0) return 'bez_wpisow';
  const wlaczone = wpisy.filter((w) => w.enabled).length;
  if (wpisy.length < RODZAJE_PYTAN_DO_KLIENTA.length) return 'niepelne';
  return wlaczone === wpisy.length ? 'wlaczone' : wlaczone === 0 ? 'wylaczone' : 'niepelne';
}

/** Czy firma jest w biurze i czy wolno jej coś zmienić, sprawdza wcześniej `przeszkodaPytan`. */
export async function przelaczPytania(
  klient: KlientAdmina,
  biuroId: string,
  tenantId: string,
  wlacz: unknown,
  powod: unknown,
): Promise<WynikZapisu> {
  // Akcję można wywołać z dowolną wartością.
  if (typeof wlacz !== 'boolean') return odmowa('zapis');
  const czysty = typeof powod === 'string' ? powod.trim() : '';
  if (czysty.length < 5 || czysty.length > 300) return odmowa('powodPytan');

  const przed = await wpisyPytan(klient, [tenantId]);
  if (przed.error || !przed.data) return { ...awaria('pytania: odczyt', przed.error), ...odmowa('pytaniaBlad') };
  const cel: StanPytan = wlacz ? 'wlaczone' : 'wylaczone';
  if (stanPytan(przed.data) === cel) return odmowa('pytaniaBezZmiany');

  const dane = { wlaczone: wlacz, powod: czysty };
  const calosc: WynikZapisu = { ok: true, slad: { biuroId, firmaId: tenantId, dane } };
  const niepelna: Slad = { biuroId, firmaId: tenantId, dane: { ...dane, niepelna: true } };
  const mialyCel = new Set(przed.data.filter((w) => w.enabled === wlacz).map((w) => w.kind));

  try {
    for (const kind of RODZAJE_PYTAN_DO_KLIENTA) {
      await setKindForTenant({ tenantId, kind, enabled: wlacz, reason: czysty }, klient as unknown as FloDbClient);
    }
    return calosc;
  } catch (e) {
    awaria('pytania: zapis', { message: e instanceof Error ? e.message : 'nieznany błąd' });
  }

  // Zapis mógł wejść, a zginęła tylko odpowiedź.
  const po = await wpisyPytan(klient, [tenantId]);
  // Zmiana mogła wejść w całości, w części albo wcale: dziennik mówi, że wyniku nie znamy.
  if (po.error || !po.data) return { ...odmowa('pytaniaNieznane'), slad: { biuroId, firmaId: tenantId, dane: { ...dane, wynik_nieznany: true } } };
  const stan = stanPytan(po.data);
  if (stan === cel) return calosc;
  const cosZmienione = po.data.some((w) => w.enabled === wlacz && !mialyCel.has(w.kind));
  return { ...odmowa(stan === 'niepelne' ? 'pytaniaNiepelne' : 'pytaniaBlad'), ...(cosZmienione ? { slad: niepelna } : {}) };
}
