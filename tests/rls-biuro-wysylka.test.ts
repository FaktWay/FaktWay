import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';


import { getRlsTestEnvironment } from './helpers/rls-environment';
import { zatwierdzZSerwera } from './helpers/zatwierdz-z-serwera';
import { SKLADKI, wyliczenie } from './unit/helpers/miesiac-klienta';

/**
 * Z-054 na prawdziwej bazie: „Wyślij klientom” sesją pracownika biura A dla trzech jego firm.
 * Atrapą są flagi (w bazie wspólne dla wszystkich plików), wynik modułu składek i logowanie w Next;
 * `biuro_wyslij_kwoty`, RLS, dziennik i `app_notification_publish` są prawdziwe.
 */
const m = vi.hoisted(() => ({
  osoba: '', admin: null as unknown, klient: null as unknown as (org: string) => Promise<unknown>, wyliczenie: null as unknown,
  /** Dla tej firmy powiadomienie dostaje błąd bazy. */
  bezPowiadomienia: null as string | null,
}));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: (org: string) => m.klient(org) }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.admin }));
vi.mock('@/lib/biuro/dostep', () => ({ maDostepDoBiura: async () => true }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled' }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: async () => m.wyliczenie }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({
  ...(await orig<object>()),
  // Jak na produkcji: aktywna firma sesji to zwykle nie ta, której wysyłamy kwoty.
  requireVerifiedUser: async () => ({ supabase: await m.klient(B1), user: { id: id[m.osoba as Osoba], email: null } }),
}));

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const opcje = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, opcje)
  : (null as unknown as SupabaseClient);
m.admin = hasDatabase && {
  from: (tabela: string) => admin.from(tabela),
  rpc: (nazwa: string, argumenty: Record<string, unknown>) =>
    // Nieznany rodzaj odrzuca CHECK w bazie, więc błąd zapisu jest prawdziwy.
    admin.rpc(nazwa, nazwa === 'app_notification_publish' && argumenty.p_tenant_id === m.bezPowiadomienia ? { ...argumenty, p_kind: 'zly_rodzaj' } : argumenty),
};

const uuid = (n: number) => `00540054-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO_A, BIURO_B, A1, A2, A3, B1] = [uuid(901), uuid(902), uuid(1), uuid(2), uuid(3), uuid(4)] as const;
const FIRMY = [A1, A2, A3, B1];
const MIESIAC = '2026-11';
const PASS = 'RlsBiuroWysylka2026Aa!';
const OSOBY = ['pracownik', 'klient', 'pracownik-b'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const email = (o: string) => `rls-biuro-wysylka-${o}@ksef-saas.test`;

m.klient = async (org) => {
  const c = createClient(environment!.url, environment!.anonKey, { ...opcje, global: { headers: { 'x-active-org': org } } });
  const { error } = await c.auth.signInWithPassword({ email: email(m.osoba), password: PASS });
  if (error) throw error;
  return c;
};
const sesja = async (osoba: Osoba, org: string) => {
  m.osoba = osoba;
  return (await m.klient(org)) as SupabaseClient;
};

async function ok<T extends { error: { message: string } | null }>(zapytanie: PromiseLike<T>): Promise<T> {
  const wynik = await zapytanie;
  if (wynik.error) throw new Error(wynik.error.message);
  return wynik;
}

async function konto(adres: string): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === adres);
    if (hit) return hit.id;
    if (data.users.length < 1000) break;
  }
  const { data, error } = await admin.auth.admin.createUser({ email: adres, password: PASS, email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

async function wyczysc() {
  for (const tabela of ['app_notifications', 'biuro_kwoty', 'biuro_kwoty_wpisane', 'biuro_miesiace']) await ok(admin.from(tabela).delete().in('tenant_id', FIRMY));
}
async function sprzatnij() {
  await ok(admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]));
  await wyczysc();
  await ok(admin.from('memberships').delete().in('organization_id', FIRMY));
}

async function zatwierdz(firma: string, zdrowotna = 49_835, osoba: Osoba = 'pracownik') {
  const kwoty = [['zus_spoleczne', 42_086], ['zdrowotna', zdrowotna]] as const;
  const wynik = await zatwierdzZSerwera(admin, await sesja(osoba, firma), firma, MIESIAC, kwoty.map(([rodzaj, kwota_gr]) => ({ rodzaj, kwota_gr, termin: '2026-12-21' })), { koszty: [], sprzedaz: [] });
  if (!wynik.ok) throw new Error(wynik.powod);
}
const akcje = () => import('@/app/actions/biuro-wysylka');
async function podsumuj() {
  const wynik = await (await akcje()).podsumujWysylkeAction({ miesiac: MIESIAC });
  if (!wynik.success) throw new Error(wynik.error);
  return wynik.podsumowanie;
}
const wyslij = async (skrot: string) => (await akcje()).wyslijKwotyAction({ miesiac: MIESIAC, skrot });

/** Wysłane wersje z datą, po jednym wierszu na wersję. */
const wyslane = async () =>
  (await ok(admin.from('biuro_kwoty').select('tenant_id, wersja, wyslano_o').in('tenant_id', FIRMY).eq('rodzaj', 'zdrowotna').not('wyslano_o', 'is', null).order('tenant_id').order('wersja'))).data!;
const wersje = async () => (await wyslane()).map((w) => [w.tenant_id, w.wersja]);
/** Wpisy klienta (właściciela firm), bez wpisu, który dostaje też pracownik biura. */
const powiadomienia = async () =>
  (await ok(admin.from('app_notifications').select('tenant_id, object_key').in('tenant_id', FIRMY).eq('user_id', id.klient).eq('kind', 'biuro_kwoty').order('tenant_id').order('object_key'))).data!
    .map((w) => [w.tenant_id, w.object_key]);
const tytuly = async () =>
  (await ok(admin.from('app_notifications').select('title').eq('tenant_id', A1).eq('user_id', id.klient).eq('kind', 'biuro_kwoty').order('object_key'))).data!.map((w) => w.title);
const dziennik = async (od: string) =>
  (await ok(admin.from('audit_logs').select('tenant_id').in('tenant_id', FIRMY).eq('action', 'biuro.amounts_sent').gte('created_at', od).order('tenant_id'))).data!.map((w) => w.tenant_id);

describe.skipIf(!hasDatabase)('„Wyślij klientom” na prawdziwym PostgREST', () => {
  beforeAll(async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    for (const o of OSOBY) id[o] = await konto(email(o));
    await sprzatnij();
    await ok(admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' }));
    await ok(admin.from('tenants').upsert(FIRMY.map((f, i) => ({ id: f, nip: '1234567890', name: `Firma 0054 ${i + 1}` })), { onConflict: 'id' }));
    // Pracownik biura B ma membership w A1: samo członkostwo nie daje prawa do wysyłki.
    await ok(admin.from('memberships').insert([
      ...[A1, A2, A3].map((f) => ({ organization_id: f, user_id: id.klient, role: 'owner', status: 'active' })),
      ...FIRMY.map((f) => ({ organization_id: f, user_id: id.pracownik, role: 'accountant', status: 'active' })),
      ...[A1, B1].map((f) => ({ organization_id: f, user_id: id['pracownik-b'], role: 'accountant', status: 'active' })),
    ]));
    await ok(admin.from('biura').insert([{ id: BIURO_A, nazwa: 'Testowe A' }, { id: BIURO_B, nazwa: 'Testowe B' }]));
    await ok(admin.from('biuro_pracownicy').insert([
      { biuro_id: BIURO_A, user_id: id.pracownik, rola: 'pracownik' }, { biuro_id: BIURO_B, user_id: id['pracownik-b'], rola: 'pracownik' },
    ]));
    await ok(admin.from('biuro_klienci').insert([
      // Powiązane przed rokiem miesiąca, więc przychód od stycznia jest znany (Z-121).
      ...[A1, A2, A3].map((tenant_id) => ({ id: randomUUID(), biuro_id: BIURO_A, tenant_id, rodzaj: 'dzialalnosc', created_at: '2025-06-01T10:00:00Z' })),
      { id: randomUUID(), biuro_id: BIURO_B, tenant_id: B1, rodzaj: 'dzialalnosc', created_at: '2025-06-01T10:00:00Z' },
    ]));
  }, 60_000);

  beforeEach(async () => {
    m.osoba = 'pracownik';
    m.wyliczenie = wyliczenie();
    m.bezPowiadomienia = null;
    await wyczysc();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (hasDatabase) await sprzatnij();
  });

  it('trzy firmy, jedna niezatwierdzona: dwa kliknięcia naraz wysyłają dwie raz, z jednym wpisem w dzienniku i jednym powiadomieniem', async () => {
    await zatwierdz(A1);
    await zatwierdz(A2);
    const od = new Date(Date.now() - 1000).toISOString();
    const p = await podsumuj();
    expect(p).toMatchObject({ doWyslania: [{ nazwa: 'Firma 0054 1', maKonto: true, poprawka: false }, { nazwa: 'Firma 0054 2', maKonto: true, poprawka: false }], pominieci: [{ powod: 'Miesiąc nie jest zatwierdzony.', firmy: ['Firma 0054 3'] }], bezDostepu: 0 });

    const wyniki = await Promise.all([wyslij(p.skrot), wyslij(p.skrot)]);
    expect(wyniki.some((w) => w.success)).toBe(true);
    for (const w of wyniki) expect(w.success || w.error.startsWith('Lista się zmieniła')).toBe(true);
    expect(await wersje()).toEqual([[A1, 1], [A2, 1]]);
    expect(await powiadomienia()).toEqual([[A1, '2026-11:1'], [A2, '2026-11:1']]);
    expect(await dziennik(od)).toEqual([A1, A2]);

    const pierwsze = await wyslane();
    const teraz = await podsumuj();
    expect(teraz).toMatchObject({ doWyslania: [], juzWyslane: 2, bezPowiadomienia: [] });
    expect(await wyslij(teraz.skrot)).toMatchObject({ success: true, wyslane: [] });
    expect(await wyslane()).toEqual(pierwsze);
    expect(await powiadomienia()).toHaveLength(2);
  });

  it('ze strony klienta (Z-144): wersję, wpis w dzienniku i w dzwonku ma tylko ten klient, a klient innego biura nic', async () => {
    const { podsumujWysylkeAction, wyslijKwotyAction } = await akcje();
    const jeden = async (tenantId: string) => {
      const wynik = await podsumujWysylkeAction({ miesiac: MIESIAC, tenantId });
      if (!wynik.success) throw new Error(wynik.error);
      return wynik.podsumowanie;
    };
    await zatwierdz(A1);
    await zatwierdz(A2);
    await zatwierdz(B1, 49_835, 'pracownik-b');
    m.osoba = 'pracownik';
    // Bez zapasu wstecz: dziennika nic nie czyści, a poprzedni test też wysyłał z A1.
    const od = new Date().toISOString();
    const p = await jeden(A1);
    expect(p).toMatchObject({ doWyslania: [{ nazwa: 'Firma 0054 1' }], pominieci: [] });
    expect(await wyslijKwotyAction({ miesiac: MIESIAC, tenantId: A1, skrot: p.skrot })).toMatchObject({ success: true, wyslane: [{ tenantId: A1 }] });
    const obcy = await jeden(B1);
    expect(obcy).toMatchObject({ doWyslania: [], pominieci: [{ powod: 'Nie masz już dostępu do tej firmy.' }] });
    expect(await wyslijKwotyAction({ miesiac: MIESIAC, tenantId: B1, skrot: obcy.skrot })).toMatchObject({ success: true, wyslane: [] });
    expect([await wersje(), await powiadomienia(), await dziennik(od)]).toEqual([[[A1, 1]], [[A1, '2026-11:1']], [A1]]);
    expect(await podsumuj()).toMatchObject({ doWyslania: [{ nazwa: 'Firma 0054 2' }], juzWyslane: 1 });
  });

  it('nowa wersja po poprawce wychodzi dopiero po ponownym wysłaniu i daje jedno nowe powiadomienie', async () => {
    await zatwierdz(A1);
    await wyslij((await podsumuj()).skrot);
    m.wyliczenie = wyliczenie([SKLADKI[0], { ...SKLADKI[1], kwotaGr: 60_000 }]);
    expect((await podsumuj()).pominieci).toContainEqual({ powod: expect.stringContaining('Dane się zmieniły'), firmy: ['Firma 0054 1'] });
    await zatwierdz(A1, 60_000);
    expect(await wersje()).toEqual([[A1, 1]]);
    const p = await podsumuj();
    expect(p.doWyslania).toMatchObject([{ nazwa: 'Firma 0054 1', poprawka: true, skladki: [{ rodzaj: 'zus_spoleczne', kwotaGr: 42_086 }, { rodzaj: 'zdrowotna', kwotaGr: 60_000, termin: '2026-12-21' }] }]);
    expect(await wyslij(p.skrot)).toMatchObject({ success: true, wyslane: [{ tenantId: A1 }] });
    expect(await wersje()).toEqual([[A1, 1], [A1, 2]]);
    expect(await powiadomienia()).toEqual([[A1, '2026-11:1'], [A1, '2026-11:2']]);
    expect(await tytuly()).toEqual(['Biuro Testowe A: kwoty do zapłaty za listopad', 'Biuro Testowe A: poprawione kwoty za listopad']);
  });

  it('klient bez konta (Z-145): kwoty wychodzą, wynik mówi, że nikt ich nie zobaczy, a po dołączeniu klienta czeka powiadomienie', async () => {
    const konto = (status: string) => ok(admin.from('memberships').update({ status }).eq('organization_id', A1).eq('user_id', id.klient));
    // Pracownik innego biura jest w A1 zwykłym członkiem, więc on też musi zniknąć.
    const inny = (status: string) => ok(admin.from('memberships').update({ status }).eq('organization_id', A1).eq('user_id', id['pracownik-b']));
    await zatwierdz(A1);
    await konto('suspended');
    await inny('suspended');
    try {
      const p = await podsumuj();
      expect(p.doWyslania).toMatchObject([{ nazwa: 'Firma 0054 1', maKonto: false }]);
      expect(await wyslij(p.skrot)).toMatchObject({ success: true, wyslane: [{ tenantId: A1 }], bezKonta: [{ tenantId: A1 }], bezPowiadomienia: [] });
      expect((await podsumuj()).bezPowiadomienia).toEqual([]);
      await konto('active');
      const zalegle = await podsumuj();
      expect(zalegle.bezPowiadomienia).toEqual(['Firma 0054 1']);
      expect(await wyslij(zalegle.skrot)).toMatchObject({ success: true, bezKonta: [], ponowione: 1 });
      expect(await powiadomienia()).toEqual([[A1, '2026-11:1']]);
    } finally {
      await konto('active');
      await inny('active');
    }
  });

  it('kwota z programu biura (Z-103): zatwierdzona wychodzi, a zmieniona po zatwierdzeniu czeka', async () => {
    m.wyliczenie = wyliczenie(SKLADKI, { miesiac: MIESIAC, profil: { forma: 'skala' }, zdrowotna: null });
    const wpisz = async (kwota: number) =>
      ok((await sesja('pracownik', A1)).rpc('biuro_wpisz_kwote', { p_tenant: A1, p_miesiac: `${MIESIAC}-01`, p_rodzaj: 'zdrowotna', p_kwota_gr: kwota }));
    await wpisz(85_894);
    await zatwierdz(A1, 85_894);
    // Ta sama kwota wpisana jeszcze raz niczego nie wstrzymuje.
    await wpisz(85_894);
    expect((await podsumuj()).doWyslania).toMatchObject([{ nazwa: 'Firma 0054 1' }]);
    await wpisz(90_000);
    const p = await podsumuj();
    expect(p.doWyslania).toEqual([]);
    expect(p.pominieci).toContainEqual({ powod: expect.stringContaining('Dane się zmieniły'), firmy: ['Firma 0054 1'] });
  });

  it('ta sama kwota wpisana po zatwierdzeniu kwoty programu (Z-103): wysłanie idzie bez ponownego zatwierdzenia', async () => {
    await zatwierdz(A1);
    await ok((await sesja('pracownik', A1)).rpc('biuro_wpisz_kwote', { p_tenant: A1, p_miesiac: `${MIESIAC}-01`, p_rodzaj: 'zdrowotna', p_kwota_gr: 49_835 }));
    const p = await podsumuj();
    expect(p.doWyslania).toMatchObject([{ nazwa: 'Firma 0054 1' }]);
    expect(await wyslij(p.skrot)).toMatchObject({ success: true, wyslane: [{ tenantId: A1 }], niewyslane: [] });
    expect(await wersje()).toEqual([[A1, 1]]);
  });

  it('błąd zapisu powiadomienia zostawia kwoty wysłane, a ponowienie dopisuje samo powiadomienie', async () => {
    await zatwierdz(A1);
    m.bezPowiadomienia = A1;
    expect(await wyslij((await podsumuj()).skrot)).toMatchObject({ success: true, wyslane: [{ tenantId: A1 }], bezPowiadomienia: [{ tenantId: A1 }] });
    const pierwsze = await wyslane();
    expect(pierwsze).toHaveLength(1);
    expect(await powiadomienia()).toEqual([]);
    m.bezPowiadomienia = null;
    const p = await podsumuj();
    expect(p).toMatchObject({ doWyslania: [], bezPowiadomienia: ['Firma 0054 1'] });
    expect(await wyslij(p.skrot)).toMatchObject({ success: true, ponowione: 1, bezPowiadomienia: [] });
    expect(await wyslane()).toEqual(pierwsze);
    expect(await powiadomienia()).toEqual([[A1, '2026-11:1']]);
  });

  it.each(['klient', 'pracownik-b'] as const)('%s: potwierdzenie pracownika biura nic mu nie daje, a wprost odmawia baza', async (osoba) => {
    await zatwierdz(A1);
    const { skrot } = await podsumuj();
    m.osoba = osoba;
    expect(await wyslij(skrot)).toMatchObject({ success: false, podsumowanie: { doWyslania: [] } });
    const wprost = await ok((await sesja(osoba, A1)).rpc('biuro_wyslij_kwoty', { p_tenants: [A1], p_miesiac: '2026-11-01' }));
    expect(wprost.data).toEqual([{ tenant_id: A1, wynik: 'brak_dostepu' }]);
    expect([await wyslane(), await powiadomienia()]).toEqual([[], []]);
  });

  it.each([
    [60_000, true, 'poprawione kwoty'],
    [49_835, false, 'kwoty do zapłaty'],
  ])('po zmianie biura: poprzednie wysłało %i gr, nowe wysyła 49835 gr, poprawka: %s (Z-145)', async (poprzednia, poprawka, tytul) => {
    m.wyliczenie = wyliczenie([SKLADKI[0], { ...SKLADKI[1], kwotaGr: poprzednia }]);
    await zatwierdz(A1, poprzednia);
    await wyslij((await podsumuj()).skrot);
    await ok(admin.from('biuro_klienci').update({ biuro_id: BIURO_B }).eq('tenant_id', A1));
    try {
      m.wyliczenie = wyliczenie();
      await zatwierdz(A1, 49_835, 'pracownik-b');
      const p = await podsumuj();
      // Wersję poprzedniego biura nowe widzi przez RLS (`biuro_kwoty_select_biuro`, 00245).
      expect(p.doWyslania).toMatchObject([{ nazwa: 'Firma 0054 1', poprawka }]);
      expect(await wyslij(p.skrot)).toMatchObject({ success: true, wyslane: [{ tenantId: A1 }], bezPowiadomienia: [] });
      expect(await wersje()).toEqual([[A1, 1], [A1, 2]]);
      expect(await tytuly()).toEqual(['Biuro Testowe A: kwoty do zapłaty za listopad', `Biuro Testowe B: ${tytul} za listopad`]);
    } finally {
      await ok(admin.from('biuro_klienci').update({ biuro_id: BIURO_A }).eq('tenant_id', A1));
    }
  });

  it('po zmianie biura nowe biuro nie wysyła kwot poprzedniego', async () => {
    await zatwierdz(A1);
    await ok(admin.from('biuro_klienci').update({ biuro_id: BIURO_B }).eq('tenant_id', A1));
    try {
      m.osoba = 'pracownik-b';
      const p = await podsumuj();
      expect(p.doWyslania).toEqual([]);
      expect(p.pominieci).toContainEqual({ powod: 'Te kwoty zatwierdziło poprzednie biuro. Sprawdź je i zatwierdź ponownie.', firmy: ['Firma 0054 1'] });
      expect(await wyslij(p.skrot)).toMatchObject({ success: true, wyslane: [] });
      expect(await wyslane()).toEqual([]);
    } finally {
      await ok(admin.from('biuro_klienci').update({ biuro_id: BIURO_A }).eq('tenant_id', A1));
    }
  });
});
