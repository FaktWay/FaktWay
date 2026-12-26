/**
 * Pytania do klienta w panelu operatora (Z-127): pięć rodzajów kart z 00244 włączanych
 * i wyłączanych razem jednej firmie, wpisami w `flo_kind_flags`. Bez wpisu o rodzaju
 * decyduje `lib/flo/rollout.ts`, więc pytania mogą w ogóle nie powstać.
 *
 * Każdy rodzaj to osobny zapis, a PostgREST nie ma transakcji. Po błędzie rozstrzyga
 * ponowny odczyt, a powtórzona zmiana zapisuje wszystkie pięć od nowa.
 *
 * Wyłączenie i odpięcie firmy zamykają też pytania, które już czekają (Z-152): najpierw
 * gasną rodzaje, potem karty, żeby pomiędzy nie powstało nowe pytanie.
 */

import 'server-only';

import { awaria, odmowa, type KlientAdmina, type Slad, type WynikZapisu } from '@/lib/admin/biura';
import type { FloDbClient } from '@/lib/flo/db-types';
import { RODZAJE_PYTAN_DO_KLIENTA, STANY_CZEKAJACE, STANY_ZAJMUJACE_MIEJSCE } from '@/lib/flo/functions/pytanie-klienta';
import { setKindForTenant } from '@/lib/flo/kind-switch';
import { RODZAJE_Z_WYBOREM } from '@/lib/flo/proposals';
import { readAllByIdInList } from '@/lib/pagination/in-list';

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

/**
 * Ile kart zamknie wyłączenie pytań albo odpięcie, po firmie (ten sam warunek co `zamknijPytania`).
 * `null`: nie udało się odczytać. Liczba tylko opisuje zmianę, więc jej brak nie zabiera operatorowi strony.
 */
export async function policzCzekajace(klient: KlientAdmina, firmy: string[]): Promise<Map<string, number> | null> {
  try {
    const karty = await readAllByIdInList<{ id: string; tenant_id: string }>('czekające pytania', firmy, (ids, poId, limit) => {
      let q = klient.from('flo_proposals').select('id, tenant_id').in('tenant_id', ids).in('kind', [...RODZAJE_PYTAN_DO_KLIENTA]).in('status', [...STANY_CZEKAJACE]);
      if (poId) q = q.gt('id', poId);
      return q.order('id', { ascending: true }).limit(limit);
    });
    const ile = new Map(firmy.map((f) => [f, 0]));
    for (const k of karty) ile.set(k.tenant_id, (ile.get(k.tenant_id) ?? 0) + 1);
    return ile;
  } catch (e) {
    console.error('[admin/biura] liczba czekających pytań:', e instanceof Error ? e.message : e);
    return null;
  }
}

/** `ile: null`: karty zgasły, ale zginęła odpowiedź z ich liczbą. */
type Zamkniecie = { ok: true; ile: number | null } | { ok: false };

/**
 * Zamyka pytania tej firmy, które czekają na klienta. Warunek na stan sprawdza baza w chwili zapisu, więc odpowiedź
 * już udzielona albo właśnie zapisywana (`executing`) zostaje. Jeden UPDATE: gasną wszystkie karty albo żadna.
 * `przed`: tylko karty sprzed tej chwili, ale razem z `executing`. Zapis, który trwa od odpięcia do podpięcia, jest przerwany.
 */
async function zamknijPytania(klient: KlientAdmina, tenantId: string, powod: 'questions_off' | 'stale', przed?: string): Promise<Zamkniecie> {
  let zapis = klient
    .from('flo_proposals')
    .update({ status: 'expired', dismissed_reason: powod }, { count: 'exact' })
    .eq('tenant_id', tenantId)
    .in('kind', [...RODZAJE_PYTAN_DO_KLIENTA])
    .in('status', przed ? [...STANY_ZAJMUJACE_MIEJSCE] : [...STANY_CZEKAJACE]);
  if (przed) zapis = zapis.lt('created_at', przed);
  const { error, count } = await zapis;
  if (!error) return { ok: true, ile: count };
  awaria('pytania: zamknięcie', error);
  return (await policzCzekajace(klient, [tenantId]))?.get(tenantId) === 0 ? { ok: true, ile: null } : { ok: false };
}

const liczbaZamknietych = (ile: number | null) => ({ zamkniete_pytania: ile ?? 'nieznane' });

/**
 * Pytania poprzedniego biura nie przechodzą na następne: czekające gasną jako `stale`, a te, które zgasły wcześniej bez
 * odpowiedzi, dostają ten sam powód, więc nie stoją w „Do obejrzenia”, a o tę samą sprawę można zapytać od nowa.
 * Odpowiedzi klienta zostają, także „Nie teraz”.
 */
async function zamknijDlaNastepnegoBiura(klient: KlientAdmina, tenantId: string, przed?: string): Promise<Zamkniecie & { ile?: number | null }> {
  const zamkniecie = await zamknijPytania(klient, tenantId, 'stale', przed);
  if (!zamkniecie.ok) return zamkniecie;
  const { error } = await klient
    .from('flo_proposals')
    .update({ dismissed_reason: 'stale' })
    .eq('tenant_id', tenantId)
    .in('kind', [...RODZAJE_Z_WYBOREM])
    .eq('status', 'expired')
    .in('dismissed_reason', ['auto_expired', 'questions_off']);
  if (!error) return zamkniecie;
  awaria('pytania: sprawy poprzedniego biura', error);
  return { ok: false, ile: zamkniecie.ile };
}

/**
 * Przed podpięciem: karty poprzedniego biura, które wróciły do klienta już po odpięciu. Przy wyłączonych rodzajach to każda
 * karta, a bez wpisów o rodzajach tylko starsza niż odpięcie z dziennika: późniejsze są własne, firmy bez biura. `null`: błąd.
 */
export async function zamknijPytaniaPrzyPodpieciu(klient: KlientAdmina, tenantId: string): Promise<Slad['dane'] | null> {
  const [wpisy, odpiecie] = await Promise.all([
    wpisyPytan(klient, [tenantId]),
    klient.from('audit_logs').select('created_at').eq('tenant_id', tenantId).eq('action', 'admin.biuro.client_detached')
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (wpisy.error || !wpisy.data || odpiecie.error) return null;
  const przed = stanPytan(wpisy.data) === 'wylaczone' ? new Date().toISOString() : odpiecie.data?.created_at;
  if (!przed) return {};
  const zamkniecie = await zamknijDlaNastepnegoBiura(klient, tenantId, przed);
  if (!zamkniecie.ok) return null;
  return zamkniecie.ile === 0 ? {} : liczbaZamknietych(zamkniecie.ile);
}

export const POWOD_ODPIECIA = 'Odpięcie firmy od biura';

/**
 * Pytania przed odpięciem firmy. Rodzajów, których nikt nie ustawiał, nie dopisuje. `zmiana` jest dla dziennika, gdy firma
 * mimo to zostanie podpięta; bez zmiany jej nie ma.
 */
export async function zamknijPytaniaPrzyOdpieciu(
  klient: KlientAdmina,
  tenantId: string,
): Promise<{ ok: true; dane: Slad['dane']; zmiana?: Slad['dane'] } | { ok: false; zmiana?: Slad['dane'] }> {
  const wpisy = await wpisyPytan(klient, [tenantId]);
  if (wpisy.error || !wpisy.data) {
    awaria('odpięcie: odczyt pytań', wpisy.error);
    return { ok: false };
  }
  let zmiana: Slad['dane'] | undefined;
  if (!['bez_wpisow', 'wylaczone'].includes(stanPytan(wpisy.data))) {
    try {
      for (const kind of RODZAJE_PYTAN_DO_KLIENTA) {
        await setKindForTenant({ tenantId, kind, enabled: false, reason: POWOD_ODPIECIA }, klient as unknown as FloDbClient);
        zmiana = { wlaczone: false, powod: POWOD_ODPIECIA };
      }
    } catch (e) {
      awaria('odpięcie: wyłączenie pytań', { message: e instanceof Error ? e.message : 'nieznany błąd' });
      return { ok: false, ...(zmiana ? { zmiana: { ...zmiana, niepelna: true } } : {}) };
    }
  }
  const zamkniecie = await zamknijDlaNastepnegoBiura(klient, tenantId);
  if (!zamkniecie.ok) {
    const zamkniete = zamkniecie.ile ? liczbaZamknietych(zamkniecie.ile) : {};
    return { ok: false, ...(zmiana || zamkniecie.ile ? { zmiana: { powod: POWOD_ODPIECIA, ...zmiana, ...zamkniete, niepelna: true } } : {}) };
  }
  const dane = { ...(zmiana ? { wlaczone: false } : {}), ...liczbaZamknietych(zamkniecie.ile) };
  return { ok: true, dane, ...(zmiana || zamkniecie.ile !== 0 ? { zmiana: { powod: POWOD_ODPIECIA, ...zmiana, ...dane } } : {}) };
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
  const bezZmiany = stanPytan(przed.data) === cel;
  if (bezZmiany && wlacz) return odmowa('pytaniaBezZmiany');

  const dane = { wlaczone: wlacz, powod: czysty };
  const niepelna: Slad = { biuroId, firmaId: tenantId, dane: { ...dane, niepelna: true } };
  const mialyCel = new Set(przed.data.filter((w) => w.enabled === wlacz).map((w) => w.kind));
  /** Rodzaje mają już żądany stan. Przy wyłączeniu zostały jeszcze karty, także te po przerwanej wcześniej zmianie. */
  const dokoncz = async (): Promise<WynikZapisu> => {
    const slad = { biuroId, firmaId: tenantId, dane };
    if (wlacz) return { ok: true, slad };
    const zamkniecie = await zamknijPytania(klient, tenantId, 'questions_off');
    if (!zamkniecie.ok) return { ...odmowa('pytaniaNiezamkniete'), ...(bezZmiany ? {} : { slad: niepelna }) };
    if (bezZmiany && zamkniecie.ile === 0) return odmowa('pytaniaBezZmiany');
    return { ok: true, slad: { ...slad, dane: { ...dane, ...liczbaZamknietych(zamkniecie.ile) } } };
  };
  if (bezZmiany) return dokoncz();

  try {
    for (const kind of RODZAJE_PYTAN_DO_KLIENTA) {
      await setKindForTenant({ tenantId, kind, enabled: wlacz, reason: czysty }, klient as unknown as FloDbClient);
    }
    return await dokoncz();
  } catch (e) {
    awaria('pytania: zapis', { message: e instanceof Error ? e.message : 'nieznany błąd' });
  }

  // Zapis mógł wejść, a zginęła tylko odpowiedź.
  const po = await wpisyPytan(klient, [tenantId]);
  // Zmiana mogła wejść w całości, w części albo wcale: dziennik mówi, że wyniku nie znamy.
  if (po.error || !po.data) return { ...odmowa('pytaniaNieznane'), slad: { biuroId, firmaId: tenantId, dane: { ...dane, wynik_nieznany: true } } };
  const stan = stanPytan(po.data);
  if (stan === cel) return dokoncz();
  const cosZmienione = po.data.some((w) => w.enabled === wlacz && !mialyCel.has(w.kind));
  return { ...odmowa(stan === 'niepelne' ? 'pytaniaNiepelne' : 'pytaniaBlad'), ...(cosZmienione ? { slad: niepelna } : {}) };
}
