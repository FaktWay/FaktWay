/**
 * Firmy klientów biura w panelu operatora (Z-058): lista na stronie biura,
 * wyszukanie po NIP, podpięcie i odpięcie. Zasady jak w `biura.ts`: odczyt
 * strony sam sprawdza operatora, zapisy dostają klienta od akcji.
 *
 * Podpięcie nie rusza modułu składek. Przełącza go osobna akcja, zapisem z `/admin/flags`.
 */

import 'server-only';

import { randomUUID } from 'node:crypto';

import { normalizujNip } from '@/lib/accountant/uprawnienia-ksef';
import { UUID, awaria, odmowa, przeszkodaZapisu, type KlientAdmina, type Odmowa, type Slad, type WynikZapisu } from '@/lib/admin/biura';
import { policzPytania, stanPytan, ukladPokazu, wpisyPytan, zamknijPytaniaPrzyOdpieciu, type StanPytan, type WpisRodzaju } from '@/lib/admin/biuro-pytania';
import { requireAdmin } from '@/lib/auth/admin-guard';
import type { BiuroKlientRow } from '@/lib/biuro/db-types';
import { hasConfiguredKsefProof } from '@/lib/ksef/claim-environment';
import { readAllById } from '@/lib/pagination/keyset';
import { createAdminClient } from '@/lib/supabase/admin';

export type RodzajFirmy = BiuroKlientRow['rodzaj'];

/** Tyle identyfikatorów na jedno zapytanie (długość adresu PostgREST). */
const PORCJA = 100;

/** Dzień w Polsce ze znacznika czasu, np. „24.12.2026”. */
const dzien = (iso: string) => new Date(iso).toLocaleDateString('pl-PL', { timeZone: 'Europe/Warsaw', day: 'numeric', month: '2-digit', year: 'numeric' });

type Odpowiedz = PromiseLike<{ data: unknown; error: { message: string } | null }>;

async function porcjami<T>(tabela: string, ids: string[], pytanie: (porcja: string[]) => Odpowiedz): Promise<T[]> {
  const wiersze: T[] = [];
  for (let i = 0; i < ids.length; i += PORCJA) {
    const { data, error } = await pytanie(ids.slice(i, i + PORCJA));
    if (error || !data) throw new Error(`${tabela}: odczyt: ${error?.message ?? 'brak danych'}`);
    wiersze.push(...(data as T[]));
  }
  return wiersze;
}

/** Aktywne członkostwa: osoby porcjami, a w porcji strony, bo jedna osoba może mieć ich wiele. */
async function czlonkostwaOsob(klient: KlientAdmina, osoby: string[]) {
  const wiersze: { id: string; organization_id: string; user_id: string }[] = [];
  for (let i = 0; i < osoby.length; i += PORCJA) {
    const porcja = osoby.slice(i, i + PORCJA);
    const strona = await readAllById<(typeof wiersze)[number]>('memberships: odczyt', (poId, limit) => {
      let pytanie = klient.from('memberships').select('id, organization_id, user_id').in('user_id', porcja).eq('status', 'active');
      if (poId) pytanie = pytanie.gt('id', poId);
      return pytanie.order('id', { ascending: true }).limit(limit);
    });
    wiersze.push(...strona);
  }
  return wiersze;
}

// ─── Lista na stronie biura ─────────────────────────────────────

export interface FirmaBiura {
  tenantId: string;
  nazwa: string;
  nip: string;
  rodzaj: RodzajFirmy;
  podpietaOd: string;
  /** Ilu pracowników biura ma w firmie aktywne członkostwo, z dowolną rolą, bo dostęp daje każda. Zero: firmy nie ma w panelu biura (`moi_klienci_biura`, 00244). */
  zDostepem: number;
  modul: boolean;
  /** Pięć rodzajów pytań do klienta razem (Z-127). */
  pytania: StanPytan;
  /** Pytania są ustawione tak, jak ustawia je skrypt biura demo (Z-176). Znaczy coś tylko w biurze demo. */
  ukladPokazu: boolean;
  /** Ile pytań do klienta zamknie ich wyłączenie (Z-152). `null`: nie udało się odczytać. */
  czekajacePytania: number | null;
  /** Jak wyżej przy odpięciu firmy: razem z odpowiedziami, których zapis się przerwał. */
  pytaniaPrzyOdpieciu: number | null;
  usunieta: boolean;
}

/** Błąd odczytu rzuca, żeby awaria nie wyglądała jak biuro bez firm. */
export async function firmyBiura(biuroId: string): Promise<FirmaBiura[]> {
  await requireAdmin();
  const klient = createAdminClient();

  const [powiazania, osoby] = await Promise.all([
    readAllById<Pick<BiuroKlientRow, 'id' | 'tenant_id' | 'rodzaj' | 'created_at'>>('biuro_klienci: odczyt', (poId, limit) => {
      let pytanie = klient.from('biuro_klienci').select('id, tenant_id, rodzaj, created_at').eq('biuro_id', biuroId);
      if (poId) pytanie = pytanie.gt('id', poId);
      return pytanie.order('id', { ascending: true }).limit(limit);
    }),
    readAllById<{ id: string; user_id: string }>('biuro_pracownicy: odczyt', (poId, limit) => {
      let pytanie = klient.from('biuro_pracownicy').select('id, user_id').eq('biuro_id', biuroId);
      if (poId) pytanie = pytanie.gt('id', poId);
      return pytanie.order('id', { ascending: true }).limit(limit);
    }),
  ]);
  if (powiazania.length === 0) return [];
  const ids = powiazania.map((p) => p.tenant_id);

  const [firmy, flagi, pytania, czekajace, czlonkostwa] = await Promise.all([
    porcjami<{ id: string; name: string; nip: string; deleted_at: string | null }>('tenants', ids, (porcja) =>
      klient.from('tenants').select('id, name, nip, deleted_at').in('id', porcja),
    ),
    porcjami<{ tenant_id: string; ksiegowosc_enabled: boolean }>('tenant_feature_flags', ids, (porcja) =>
      klient.from('tenant_feature_flags').select('tenant_id, ksiegowosc_enabled').in('tenant_id', porcja),
    ),
    porcjami<WpisRodzaju>('flo_kind_flags', ids, (porcja) => wpisyPytan(klient, porcja)),
    policzPytania(klient, ids),
    czlonkostwaOsob(klient, osoby.map((o) => o.user_id)),
  ]);

  const dane = new Map(firmy.map((f) => [f.id, f]));
  const zModulem = new Set(flagi.filter((f) => f.ksiegowosc_enabled === true).map((f) => f.tenant_id));
  const zDostepem = new Map<string, Set<string>>();
  for (const c of czlonkostwa) {
    zDostepem.set(c.organization_id, (zDostepem.get(c.organization_id) ?? new Set()).add(c.user_id));
  }

  return powiazania
    .flatMap((p) => {
      const ile = czekajace?.get(p.tenant_id);
      // Bez wiersza firmy: usunięto ją na stałe między odczytami, a powiązanie znika razem z nią (kaskada w 00243).
      const firma = dane.get(p.tenant_id);
      if (!firma) return [];
      const wpisy = pytania.filter((w) => w.tenant_id === p.tenant_id);
      return {
        tenantId: p.tenant_id,
        nazwa: firma.name,
        nip: firma.nip,
        rodzaj: p.rodzaj,
        podpietaOd: dzien(p.created_at),
        zDostepem: zDostepem.get(p.tenant_id)?.size ?? 0,
        modul: zModulem.has(p.tenant_id),
        pytania: stanPytan(wpisy),
        ukladPokazu: ukladPokazu(wpisy),
        czekajacePytania: ile ? ile.czekaja : null,
        pytaniaPrzyOdpieciu: ile ? ile.czekaja + ile.przerwane : null,
        usunieta: firma.deleted_at !== null,
      };
    })
    .sort((a, b) => a.nazwa.localeCompare(b.nazwa, 'pl'));
}

// ─── Wyszukanie po NIP ──────────────────────────────────────────

export interface FirmaDoWyboru {
  tenantId: string;
  nazwa: string;
  nip: string;
  zalozona: string;
  /** NIP potwierdzony w KSeF w środowisku tej instalacji. */
  ksef: boolean;
  biuro: 'brak' | 'to' | 'inne';
}

/** Wszystkie nieusunięte firmy o tym NIP: unikalna jest tylko potwierdzona w KSeF (00039), więc wybiera operator. */
export async function szukajFirm(
  klient: KlientAdmina,
  biuroId: string,
  nip: unknown,
): Promise<{ ok: true; firmy: FirmaDoWyboru[] } | Odmowa> {
  // `tenants.nip` to zawsze same cyfry (create_organization_with_owner, 00040).
  const cyfry = typeof nip === 'string' ? normalizujNip(nip) : '';
  if (!/^\d{10}$/.test(cyfry)) return odmowa('nip');
  const przeszkoda = await przeszkodaZapisu(klient, biuroId);
  if (przeszkoda) return przeszkoda;

  const { data, error } = await klient
    .from('tenants')
    .select('id, name, nip, created_at, deleted_at, ksef_verified_at, ksef_verified_environment')
    .eq('nip', cyfry)
    .order('created_at', { ascending: true });
  if (error || !data) return awaria('szukanie firmy', error, 'odczyt');
  if (data.length === 0) return odmowa('brakFirmy');
  const firmy = data.filter((f) => f.deleted_at === null);
  if (firmy.length === 0) return odmowa('firmaUsunieta');

  let powiazania: Pick<BiuroKlientRow, 'tenant_id' | 'biuro_id'>[];
  try {
    powiazania = await porcjami('biuro_klienci', firmy.map((f) => f.id), (porcja) =>
      klient.from('biuro_klienci').select('tenant_id, biuro_id').in('tenant_id', porcja),
    );
  } catch (e) {
    return awaria('szukanie firmy', { message: e instanceof Error ? e.message : 'nieznany błąd' }, 'odczyt');
  }
  const biuroFirmy = new Map(powiazania.map((p) => [p.tenant_id, p.biuro_id]));

  return {
    ok: true,
    firmy: firmy.map((f) => {
      const biuro = biuroFirmy.get(f.id);
      return {
        tenantId: f.id,
        nazwa: f.name,
        nip: f.nip,
        zalozona: f.created_at ? dzien(f.created_at) : 'brak daty',
        ksef: hasConfiguredKsefProof(f.ksef_verified_at, f.ksef_verified_environment),
        biuro: biuro === undefined ? 'brak' : biuro === biuroId ? 'to' : 'inne',
      };
    }),
  };
}

// ─── Zapisy ─────────────────────────────────────────────────────

export type WynikFirmy = { ok: true; slad: Slad } | Odmowa;

const jestRodzaj = (r: unknown): r is RodzajFirmy => r === 'dzialalnosc' || r === 'spolka';
const jestId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

const powiazanieFirmy = (klient: KlientAdmina, tenantId: string) =>
  klient.from('biuro_klienci').select('id, biuro_id, rodzaj, created_at').eq('tenant_id', tenantId).maybeSingle();

/** Odmowa, gdy firmy nie ma albo jest usunięta. */
async function przeszkodaFirmy(klient: KlientAdmina, tenantId: string): Promise<Odmowa | null> {
  const { data, error } = await klient.from('tenants').select('id, deleted_at').eq('id', tenantId).maybeSingle();
  if (error) return awaria('odczyt firmy', error);
  if (!data) return odmowa('firmaZniknela');
  return data.deleted_at === null ? null : odmowa('firmaUsunieta');
}

export async function podepnijFirme(klient: KlientAdmina, biuroId: string, tenantId: unknown, rodzaj: unknown): Promise<WynikFirmy> {
  if (!jestRodzaj(rodzaj)) return odmowa('rodzaj');
  const przeszkoda = await przeszkodaZapisu(klient, biuroId);
  if (przeszkoda) return przeszkoda;
  if (!jestId(tenantId)) return odmowa('firmaZniknela');
  const przeszkodaTejFirmy = await przeszkodaFirmy(klient, tenantId);
  if (przeszkodaTejFirmy) return przeszkodaTejFirmy;

  const slad: Slad = { biuroId, firmaId: tenantId, dane: { rodzaj } };
  const zastane = await powiazanieFirmy(klient, tenantId);
  if (zastane.error) return awaria('odczyt powiązania', zastane.error);
  if (zastane.data) return odmowa(zastane.data.biuro_id === biuroId ? 'juzPodpieta' : 'inneBiuro');

  // Własny identyfikator: po zgubionej odpowiedzi wiadomo, czy wiersz jest z tego zapisu.
  const id = randomUUID();
  const { error } = await klient.from('biuro_klienci').insert({ id, biuro_id: biuroId, tenant_id: tenantId, rodzaj });
  if (error) {
    const po = await powiazanieFirmy(klient, tenantId);
    if (po.data?.id === id) return { ok: true, slad };
    // Drugie podpięcie w tej samej chwili: rozstrzygnął UNIQUE (tenant_id).
    if (error.code === '23505' && !po.error) return odmowa(po.data?.biuro_id === biuroId ? 'juzPodpieta' : 'inneBiuro');
    return awaria('podpięcie firmy', error);
  }
  return { ok: true, slad };
}

/**
 * Wyłącza pytania do klienta, zamyka te, które czekają, i na końcu usuwa wiersz powiązania: po błędzie firma jest dalej
 * podpięta, a ponowienie kończy odpięcie (Z-152). `biuro_miesiace`, kwoty, członkostwa i flagi modułu zostają.
 * `slad` przy odmowie: pytania już się zmieniły, a firma się nie odpięła.
 */
export async function odepnijFirme(klient: KlientAdmina, biuroId: string, tenantId: unknown): Promise<WynikZapisu> {
  const przeszkoda = await przeszkodaZapisu(klient, biuroId);
  if (przeszkoda) return przeszkoda;
  if (!jestId(tenantId)) return odmowa('niepodpieta');

  const zastane = await powiazanieFirmy(klient, tenantId);
  if (zastane.error) return awaria('odczyt powiązania', zastane.error);
  const wiersz = zastane.data;
  if (!wiersz || wiersz.biuro_id !== biuroId) return odmowa('niepodpieta');

  const pytania = await zamknijPytaniaPrzyOdpieciu(klient, tenantId);
  const slad = pytania.zmiana ? { slad: { biuroId, firmaId: tenantId, dane: pytania.zmiana } } : {};
  if (!pytania.ok) return { ...odmowa(pytania.trwaZapis ? 'odpiecieCzeka' : 'odpiecieNiepelne'), ...slad };

  const { data, error } = await klient.from('biuro_klienci').delete().eq('id', wiersz.id).eq('biuro_id', biuroId).select('id');
  if (error) {
    // Usunięcie mogło wejść, a zginęła odpowiedź.
    const po = await powiazanieFirmy(klient, tenantId);
    if (po.error || po.data?.id === wiersz.id) {
      const nieznane = awaria('odpięcie firmy', error);
      return { ...(po.error ? nieznane : odmowa('odpiecieNiepelne')), ...slad };
    }
  } else if (!data?.length) {
    return { ...odmowa('niepodpieta'), ...slad };
  }
  return { ok: true, slad: { biuroId, firmaId: tenantId, dane: { rodzaj: wiersz.rodzaj, podpieta_od: wiersz.created_at, ...pytania.dane } } };
}

/** Rodzaj firmy, gdy jest ona w tym biurze, a biuro wolno zmieniać. */
async function firmaWBiurze(klient: KlientAdmina, biuroId: string, tenantId: unknown): Promise<{ ok: true; id: string; rodzaj: RodzajFirmy } | Odmowa> {
  const przeszkoda = await przeszkodaZapisu(klient, biuroId);
  if (przeszkoda) return przeszkoda;
  if (!jestId(tenantId)) return odmowa('niepodpieta');
  const { data, error } = await powiazanieFirmy(klient, tenantId);
  if (error) return awaria('odczyt powiązania', error);
  return data?.biuro_id === biuroId ? { ok: true, id: tenantId, rodzaj: data.rodzaj } : odmowa('niepodpieta');
}

/** Odmowa, gdy tej firmie w tym biurze nie wolno przełączyć modułu składek; `null`, gdy wolno. */
export async function przeszkodaModulu(klient: KlientAdmina, biuroId: string, tenantId: unknown): Promise<Odmowa | null> {
  const firma = await firmaWBiurze(klient, biuroId, tenantId);
  if (!firma.ok) return firma;
  return firma.rodzaj === 'spolka' ? odmowa('modulSpolki') : przeszkodaFirmy(klient, firma.id);
}

/** Jak wyżej dla pytań do klienta: odpowiada na nie także spółka. */
export async function przeszkodaPytan(klient: KlientAdmina, biuroId: string, tenantId: unknown): Promise<Odmowa | null> {
  const firma = await firmaWBiurze(klient, biuroId, tenantId);
  return firma.ok ? przeszkodaFirmy(klient, firma.id) : firma;
}
