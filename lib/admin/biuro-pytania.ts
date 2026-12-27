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
import { STUCK_AFTER_MS } from '@/lib/flo/proposals';
import { readAllByIdInList } from '@/lib/pagination/in-list';

/** `bez_wpisow`: nikt nie ustawiał, decyduje rollout. `niepelne`: wpisów brakuje albo się różnią. */
export type StanPytan = 'wlaczone' | 'wylaczone' | 'niepelne' | 'bez_wpisow';

export interface WpisRodzaju {
  tenant_id: string;
  kind: string;
  enabled: boolean;
}

/**
 * Układ firm biura demo: skrypt włącza wszystkie pytania poza pytaniem o brakujący dokument
 * (`RODZAJE_PYTAN_DEMO`, lib/demo/biuro/pytania.ts). Wypisany osobno, bo zdanie o nim nazywa to
 * jedno pytanie: gdy skrypt się zmieni, test każe zmienić i zdanie (Z-176).
 */
export const ukladPokazu = (wpisy: readonly WpisRodzaju[]): boolean =>
  wpisy.length === RODZAJE_PYTAN_DO_KLIENTA.length && wpisy.every((w) => w.enabled === (w.kind !== 'expense.missing'));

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

/** Od tej chwili wstecz zapis odpowiedzi jest przerwany: ta sama granica, po której `flo.tick` oddaje kartę klientowi. */
const granicaPrzerwanych = () => new Date(Date.now() - STUCK_AFTER_MS).toISOString();

/** `czekaja` zamknie wyłączenie pytań, a odpięcie także `przerwane` (zapis odpowiedzi, który się nie skończył). */
export interface LiczbaPytan {
  czekaja: number;
  przerwane: number;
}

/**
 * Ile kart zamknie zmiana, po firmie (te same warunki co `zamknijPytania` i `zapisyOdpowiedzi`).
 * `null`: nie udało się odczytać. Liczba tylko opisuje zmianę, więc jej brak nie zabiera operatorowi strony.
 */
export async function policzPytania(klient: KlientAdmina, firmy: string[]): Promise<Map<string, LiczbaPytan> | null> {
  try {
    const karty = await readAllByIdInList<{ id: string; tenant_id: string; status: string; approved_at: string | null }>('czekające pytania', firmy, (ids, poId, limit) => {
      let q = klient.from('flo_proposals').select('id, tenant_id, status, approved_at').in('tenant_id', ids).in('kind', [...RODZAJE_PYTAN_DO_KLIENTA]).in('status', [...STANY_ZAJMUJACE_MIEJSCE]);
      if (poId) q = q.gt('id', poId);
      return q.order('id', { ascending: true }).limit(limit);
    });
    const ile = new Map(firmy.map((f) => [f, { czekaja: 0, przerwane: 0 }]));
    const granica = Date.parse(granicaPrzerwanych());
    for (const k of karty) {
      const firma = ile.get(k.tenant_id)!;
      if (k.status !== 'executing') firma.czekaja += 1;
      else if (k.approved_at !== null && Date.parse(k.approved_at) < granica) firma.przerwane += 1;
    }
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
 */
async function zamknijPytania(klient: KlientAdmina, tenantId: string, powod: 'questions_off' | 'stale'): Promise<Zamkniecie> {
  const { error, count } = await klient
    .from('flo_proposals')
    .update({ status: 'expired', dismissed_reason: powod }, { count: 'exact' })
    .eq('tenant_id', tenantId)
    .in('kind', [...RODZAJE_PYTAN_DO_KLIENTA])
    .in('status', [...STANY_CZEKAJACE]);
  if (!error) return { ok: true, ile: count };
  awaria('pytania: zamknięcie', error);
  return (await policzPytania(klient, [tenantId]))?.get(tenantId)?.czekaja === 0 ? { ok: true, ile: null } : { ok: false };
}

const liczbaZamknietych = (ile: number | null) => ({ zamkniete_pytania: ile ?? 'nieznane' });

/**
 * Odpowiedzi w trakcie zapisu przed odpięciem: karta, która wróciłaby potem do klienta, byłaby pytaniem poprzedniego biura.
 * Przerwane zapisy gasną, a na trwający odpięcie czeka. Wołana, gdy żadna karta już nie czeka, więc nowy zapis się nie zacznie.
 * `approved_at` ma każda karta w `executing`: `executeProposal` wpisuje oba w jednym UPDATE.
 */
async function zapisyOdpowiedzi(klient: KlientAdmina, tenantId: string): Promise<{ stan: 'brak' | 'trwaja' | 'blad'; przerwane: number }> {
  const przerwane = await klient
    .from('flo_proposals')
    .update({ status: 'expired', dismissed_reason: 'stale' }, { count: 'exact' })
    .eq('tenant_id', tenantId)
    .in('kind', [...RODZAJE_PYTAN_DO_KLIENTA])
    .eq('status', 'executing')
    .lt('approved_at', granicaPrzerwanych());
  const trwajace = await klient
    .from('flo_proposals')
    .select('id')
    .eq('tenant_id', tenantId)
    .in('kind', [...RODZAJE_PYTAN_DO_KLIENTA])
    .eq('status', 'executing')
    .limit(1);
  const ile = przerwane.count ?? 0;
  const error = przerwane.error ?? trwajace.error;
  if (error || !trwajace.data) {
    awaria('odpięcie: zapisy odpowiedzi', error);
    return { stan: 'blad', przerwane: ile };
  }
  return { stan: trwajace.data.length > 0 ? 'trwaja' : 'brak', przerwane: ile };
}

export const POWOD_ODPIECIA = 'Odpięcie firmy od biura';

/**
 * Pytania przed odpięciem firmy. Rodzajów, których nikt nie ustawiał, nie dopisuje. `zmiana` jest dla dziennika, gdy firma
 * mimo to zostanie podpięta; bez zmiany jej nie ma.
 */
export async function zamknijPytaniaPrzyOdpieciu(
  klient: KlientAdmina,
  tenantId: string,
): Promise<{ ok: true; dane: Slad['dane']; zmiana?: Slad['dane'] } | { ok: false; trwaZapis?: true; zmiana?: Slad['dane'] }> {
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
  const zamkniecie = await zamknijPytania(klient, tenantId, 'stale');
  if (!zamkniecie.ok) return { ok: false, ...(zmiana ? { zmiana: { ...zmiana, niepelna: true } } : {}) };
  const zapisy = await zapisyOdpowiedzi(klient, tenantId);
  const ile = zamkniecie.ile === null ? null : zamkniecie.ile + zapisy.przerwane;
  const dane = { ...(zmiana ? { wlaczone: false } : {}), ...liczbaZamknietych(ile) };
  const wynik = { dane, ...(zmiana || ile !== 0 ? { zmiana: { powod: POWOD_ODPIECIA, ...zmiana, ...dane } } : {}) };
  return zapisy.stan === 'brak' ? { ok: true, ...wynik } : { ok: false, ...wynik, ...(zapisy.stan === 'trwaja' ? { trwaZapis: true } : {}) };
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
