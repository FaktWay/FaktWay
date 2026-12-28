import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { przypiszOsobeAction } from '@/app/actions/biuro-osoba';
import { czytajOsobyBiura } from '@/lib/biuro/osoby';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';

import { getRlsTestEnvironment } from './helpers/rls-environment';
import { totpCode } from './helpers/totp';

// Akcja z panelu czyta sesję z ciasteczek; tu dostaje zalogowanego klienta tej bazy. Uprawnienia sprawdza prawdziwa funkcja z 00300.
const akcja = vi.hoisted(() => ({ klient: null as unknown }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => akcja.klient, createAdminClient: () => { throw new Error('bez klienta administracyjnego'); } }));
vi.mock('@/lib/supabase/auth-context', () => ({ ActionAuthError: class extends Error {}, requireVerifiedUser: async () => ({ supabase: akcja.klient }) }));

/**
 * Z-180 na prawdziwej bazie (00300): kto w biurze prowadzi którego klienta.
 *
 * Biuro A: właścicielka, dwoje pracowników i 21 firm; pracownica `ola` nie ma dostępu do ostatniej.
 * Biuro B: właściciel i jedna firma. Osoba prowadząca to porządek pracy, więc testy pilnują też,
 * że przypisanie nie rusza dostępu.
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } })
  : (null as unknown as SupabaseClient);

const uuid = (n: number) => `00180180-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BIURO_A = uuid(900);
const BIURO_B = uuid(901);
/** Bez kolizji NIP z innymi plikami: `tenants.nip` jest unikalny, a te pliki idą na jednej bazie. */
const FIRMY_A = Array.from({ length: 21 }, (_, i) => uuid(i + 1));
const DWADZIESCIA = FIRMY_A.slice(0, 20);
const [F1, F2, F3] = FIRMY_A as [string, string, string];
const BEZ_OLI = FIRMY_A[20]!;
const FIRMA_B = uuid(50);
const FIRMY = [...FIRMY_A, FIRMA_B];
const PASS = 'RlsBiuroOsoba2026Aa!';
const RUN = Date.now().toString(36);

const OSOBY = ['wlascicielka', 'ola', 'piotr', 'wlasciciel-b', 'klient', 'odchodzi'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const sesje = {} as Record<Osoba, SupabaseClient>;
const email = (o: Osoba) => `rls-biuro-osoba-${o}-${RUN}@ksef-saas.test`;

interface Wynik { tenant_id: string; wynik: string; osoba: string | null }
interface OsobaBiura { biuro_id: string; user_id: string; nazwa: string | null; rola: string; ja: boolean; widok: string | null; firmy: string[] }

async function zaloguj(osoba: Osoba): Promise<SupabaseClient> {
  const c = createClient(environment!.url, environment!.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { error } = await c.auth.signInWithPassword({ email: email(osoba), password: PASS });
  if (error) throw error;
  return c;
}

async function zapisz(tabela: string, wiersze: Record<string, unknown>[]) {
  const { error } = await admin.from(tabela).insert(wiersze);
  if (error) throw new Error(`${tabela}: ${error.message}`);
}

/** `zastane`: kogo widział wołający; domyślnie to, co jest teraz w bazie, czyli świeża strona. */
async function przypisz(c: SupabaseClient, firmy: readonly string[], osoba: string | null, zastane?: readonly (string | null)[]): Promise<Wynik[]> {
  const p_zastane = zastane ?? (await Promise.all(firmy.map(prowadzi)));
  const { data, error } = await c.rpc('biuro_przypisz_osobe', { p_firmy: firmy, p_zastane, p_osoba: osoba });
  if (error) throw new Error(`${error.code} ${error.message}`);
  return data as Wynik[];
}
const odmowa = async (c: SupabaseClient, firmy: readonly string[], osoba: string | null) =>
  (await c.rpc('biuro_przypisz_osobe', { p_firmy: firmy, p_zastane: firmy.map(() => null), p_osoba: osoba })).error?.code;

/** Kto prowadzi firmę, wprost z tabeli. */
async function prowadzi(firma: string): Promise<string | null> {
  const { data, error } = await admin.from('biuro_klienci').select('osoba').eq('tenant_id', firma).single();
  if (error) throw error;
  return data.osoba;
}
async function osoby(c: SupabaseClient): Promise<OsobaBiura[]> {
  const { data, error } = await c.rpc('biuro_osoby', {});
  if (error) throw error;
  return data as OsobaBiura[];
}
const dziennik = async () => {
  const { data, error } = await admin.from('audit_logs').select('tenant_id, user_id, action, entity_id, metadata')
    .eq('action', 'biuro.clients_assigned').eq('entity_id', BIURO_A).gte('created_at', od).order('created_at');
  if (error) throw error;
  return data;
};
let od = '';

/** Firmy, które osoba widzi w panelu, i jej członkostwa: wszystko, co daje dostęp. */
async function dostep(o: Osoba) {
  const firmy = await sesje[o].rpc('moi_klienci_biura', {});
  const czlonkostwa = await admin.from('memberships').select('organization_id, role, status').eq('user_id', id[o]).order('organization_id');
  if (firmy.error || czlonkostwa.error) throw firmy.error ?? czlonkostwa.error;
  return {
    firmy: (firmy.data as { tenant_id: string }[]).map((f) => f.tenant_id).sort(),
    tenants: ((await sesje[o].from('tenants').select('id')).data ?? []).map((t) => t.id as string).sort(),
    czlonkostwa: czlonkostwa.data,
  };
}

async function sprzatnij() {
  await admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]);
  await admin.from('memberships').delete().in('organization_id', FIRMY);
  await admin.from('tenants').delete().in('id', FIRMY);
}

async function dajDostep(o: Osoba, firmy: readonly string[]) {
  const { error } = await admin.from('memberships').upsert(
    firmy.map((organization_id) => ({ organization_id, user_id: id[o], role: 'accountant', status: 'active' })),
    { onConflict: 'organization_id,user_id' },
  );
  if (error) throw error;
}

describe.skipIf(!hasDatabase)('Z-180: osoba prowadząca klienta', () => {
  beforeAll(async () => {
    await sprzatnij();
    for (const o of OSOBY) {
      const { data, error } = await admin.auth.admin.createUser({ email: email(o), password: PASS, email_confirm: true });
      if (error || !data.user) throw error ?? new Error('createUser');
      id[o] = data.user.id;
    }
    const konta = await admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: `Osoba ${o}` })), { onConflict: 'id' });
    if (konta.error) throw konta.error;
    await zapisz('tenants', FIRMY.map((f, i) => ({ id: f, nip: `91801800${String(i).padStart(2, '0')}`, name: `Klient ${i + 1}` })));
    await zapisz('biura', [{ id: BIURO_A, nazwa: 'Biuro testowe A' }, { id: BIURO_B, nazwa: 'Biuro testowe B' }]);
    await zapisz('biuro_pracownicy', [
      { biuro_id: BIURO_A, user_id: id.wlascicielka, rola: 'wlasciciel' },
      { biuro_id: BIURO_A, user_id: id.ola, rola: 'pracownik' },
      { biuro_id: BIURO_A, user_id: id.piotr, rola: 'pracownik' },
      { biuro_id: BIURO_B, user_id: id['wlasciciel-b'], rola: 'wlasciciel' },
    ]);
    await zapisz('biuro_klienci', [
      ...FIRMY_A.map((tenant_id) => ({ biuro_id: BIURO_A, tenant_id, rodzaj: 'dzialalnosc' })),
      { biuro_id: BIURO_B, tenant_id: FIRMA_B, rodzaj: 'dzialalnosc' },
    ]);
    await dajDostep('wlascicielka', FIRMY_A);
    await dajDostep('piotr', FIRMY_A);
    await dajDostep('ola', DWADZIESCIA);
    await dajDostep('wlasciciel-b', [FIRMA_B, F1]);
    await zapisz('memberships', [{ organization_id: F1, user_id: id.klient, role: 'owner', status: 'active' }]);
    for (const o of OSOBY) sesje[o] = await zaloguj(o);
  }, 60_000);

  beforeEach(async () => {
    const { error } = await admin.from('biuro_klienci').update({ osoba: null }).in('tenant_id', FIRMY);
    if (error) throw error;
    od = new Date().toISOString();
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    await sprzatnij();
    for (const o of Object.values(id)) await admin.auth.admin.deleteUser(o);
  });

  it('właścicielka przypisuje 20 firm jednym wywołaniem, a dziennik biura ma jeden wpis; ponowienie niczego nie zmienia', async () => {
    const wynik = await przypisz(sesje.wlascicielka, DWADZIESCIA, id.ola);
    expect(wynik).toEqual(DWADZIESCIA.map((tenant_id) => ({ tenant_id, wynik: 'zapisano', osoba: id.ola })));
    expect((await osoby(sesje.piotr)).find((o) => o.user_id === id.ola)?.firmy).toEqual(DWADZIESCIA);

    const wpisy = await dziennik();
    // Bez tenant_id: dziennik firmy, który czyta klient, tego nie pokazuje.
    expect(wpisy).toEqual([{
      tenant_id: null, user_id: id.wlascicielka, action: 'biuro.clients_assigned', entity_id: BIURO_A,
      metadata: { osoba_id: id.ola, firmy: DWADZIESCIA.map((firma_id) => ({ firma_id, poprzednia_osoba_id: null })) },
    }]);

    const drugi = await przypisz(sesje.wlascicielka, [...DWADZIESCIA, F1], id.ola);
    expect(drugi).toEqual(DWADZIESCIA.map((tenant_id) => ({ tenant_id, wynik: 'bez_zmian', osoba: id.ola })));
    expect(await dziennik()).toHaveLength(1);
  });

  it('właścicielka zmienia osobę na inną i zdejmuje ją', async () => {
    await przypisz(sesje.wlascicielka, [F1], id.ola);
    expect(await przypisz(sesje.wlascicielka, [F1], id.piotr)).toEqual([{ tenant_id: F1, wynik: 'zapisano', osoba: id.piotr }]);
    expect(await przypisz(sesje.wlascicielka, [F1], null)).toEqual([{ tenant_id: F1, wynik: 'zapisano', osoba: null }]);
    expect(await prowadzi(F1)).toBeNull();
  });

  it('pracownik bierze firmę bez osoby i oddaje swoją, a cudzej nie przejmuje i nie zwalnia', async () => {
    expect(await przypisz(sesje.ola, [F1], id.ola)).toEqual([{ tenant_id: F1, wynik: 'zapisano', osoba: id.ola }]);
    // Także gdy widział, że firma jest zajęta: pracownik nigdy nie przejmuje.
    expect(await przypisz(sesje.piotr, [F1, F2], id.piotr)).toEqual([
      { tenant_id: F1, wynik: 'zajete', osoba: id.ola },
      { tenant_id: F2, wynik: 'zapisano', osoba: id.piotr },
    ]);
    expect(await przypisz(sesje.piotr, [F1], null)).toEqual([{ tenant_id: F1, wynik: 'zajete', osoba: id.ola }]);
    expect(await przypisz(sesje.ola, [F1], null)).toEqual([{ tenant_id: F1, wynik: 'zapisano', osoba: null }]);
  });

  it('pracownik nie przypisze nikogo innego, także wolnej firmy i razem ze swoją', async () => {
    expect(await odmowa(sesje.ola, [F1], id.piotr)).toBe('42501');
    expect(await odmowa(sesje.ola, [F1], id.wlascicielka)).toBe('42501');
    expect(await prowadzi(F1)).toBeNull();
  });

  it('klient, osoba z innego biura, niezalogowany i sesja bez drugiego kroku dostają odmowę', async () => {
    expect(await odmowa(sesje.klient, [F1], id.klient)).toBe('42501');
    // Ma dostęp do F1 jako zwykłe konto, ale nie pracuje w jej biurze.
    expect(await odmowa(sesje['wlasciciel-b'], [F1], id['wlasciciel-b'])).toBe('42501');
    // Jedna obca firma na liście zatrzymuje całe wywołanie.
    expect(await odmowa(sesje['wlasciciel-b'], [FIRMA_B, F1], id['wlasciciel-b'])).toBe('42501');
    expect(await prowadzi(FIRMA_B)).toBeNull();
    const anonim = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    expect(await odmowa(anonim, [F1], null)).toBe('42501');
    expect((await anonim.rpc('biuro_osoby', {})).error?.code).toBe('42501');
    expect(await osoby(sesje.klient)).toEqual([]);
    expect((await osoby(sesje['wlasciciel-b'])).map((o) => o.user_id)).toEqual([id['wlasciciel-b']]);

    const krok = await sesje.piotr.auth.mfa.enroll({ factorType: 'totp' });
    if (krok.error) throw krok.error;
    try {
      const { error } = await sesje.piotr.auth.mfa.challengeAndVerify({ factorId: krok.data.id, code: totpCode(krok.data.totp.secret) });
      if (error) throw error;
      const bezKroku = await zaloguj('piotr');
      expect(await odmowa(bezKroku, [F1], id.piotr)).toBe('42501');
      expect(await osoby(bezKroku)).toEqual([]);
      expect(await przypisz(sesje.piotr, [F1], id.piotr)).toMatchObject([{ wynik: 'zapisano' }]);
    } finally {
      await sesje.piotr.auth.mfa.unenroll({ factorId: krok.data.id });
      sesje.piotr = await zaloguj('piotr');
    }
  });

  it('akcja panelu na tej samej bazie: co podrobione żądanie dostaje, a co się zapisuje', async () => {
    const wyslij = (o: Osoba, firmy: { tenantId: string; zastana: string | null }[], osoba: string | null) => {
      akcja.klient = sesje[o];
      return przypiszOsobeAction({ firmy, osoba });
    };
    const wolna = (tenantId: string) => ({ tenantId, zastana: null });
    const ODMOWA = { success: false, error: expect.stringContaining('Nie zapisano.') };
    // Pracownik przypisuje kogoś innego, właściciel innego biura sięga po obcą firmę, a do tego dokłada swoją.
    expect(await wyslij('ola', [wolna(F1)], id.piotr)).toEqual(ODMOWA);
    expect(await wyslij('wlasciciel-b', [wolna(F1)], id['wlasciciel-b'])).toEqual(ODMOWA);
    expect(await wyslij('wlasciciel-b', [wolna(FIRMA_B), wolna(F1)], id['wlasciciel-b'])).toEqual(ODMOWA);
    // Klient nie pracuje w biurze, więc nie dochodzi nawet do funkcji.
    expect(await wyslij('klient', [wolna(F1)], id.klient)).toEqual({ success: false, error: expect.stringContaining('Panel biura jest niedostępny') });
    // Osoba spoza biura i osoba bez dostępu do firmy: wynik przy firmie, bez zapisu.
    expect(await wyslij('wlascicielka', [wolna(F1)], id['wlasciciel-b'])).toEqual({ success: true, wyniki: [{ tenantId: F1, wynik: 'bez_dostepu', osoba: null }] });
    expect(await wyslij('wlascicielka', [wolna(BEZ_OLI)], id.ola)).toEqual({ success: true, wyniki: [{ tenantId: BEZ_OLI, wynik: 'bez_dostepu', osoba: null }] });
    expect([await prowadzi(F1), await prowadzi(BEZ_OLI), await prowadzi(FIRMA_B)]).toEqual([null, null, null]);
    expect(await dziennik()).toEqual([]);

    expect(await wyslij('ola', [wolna(F1)], id.ola)).toEqual({ success: true, wyniki: [{ tenantId: F1, wynik: 'zapisano', osoba: id.ola }] });
    expect(await wyslij('piotr', [{ tenantId: F1, zastana: id.ola }], id.piotr)).toEqual({ success: true, wyniki: [{ tenantId: F1, wynik: 'zajete', osoba: id.ola }] });
    expect(await dziennik()).toHaveLength(1);
    // Ekran czyta to samo, co jest w bazie, a osoba bez biura nikogo nie widzi.
    expect((await czytajOsobyBiura(sesje.piotr as unknown as KlientRpc))?.map((o) => [o.id, o.ja, o.wlasciciel, o.firmy])).toEqual([
      [id.piotr, true, false, []], [id.ola, false, false, [F1]], [id.wlascicielka, false, true, []],
    ]);
    expect(await czytajOsobyBiura(sesje.klient as unknown as KlientRpc)).toEqual([]);
  });

  it('nikt nie zapisze osoby wprost w tabeli', async () => {
    const zapis = await sesje.wlascicielka.from('biuro_klienci').update({ osoba: id.wlascicielka }).eq('tenant_id', F1).select('id');
    expect(zapis.error?.code).toBe('42501');
    // Klucz obcy: nawet klucz serwisowy nie wpisze osoby spoza tego biura.
    expect((await admin.from('biuro_klienci').update({ osoba: id['wlasciciel-b'] }).eq('tenant_id', F1)).error?.code).toBe('23503');
  });

  it('dwa „Biorę” naraz dają jedną osobę, a drugie wywołanie mówi, kto prowadzi', async () => {
    for (const firma of [F1, F2, F3]) {
      // Właścicielka może zmienić każdego, ale obie widziały klienta bez osoby.
      const [a, b] = await Promise.all([
        przypisz(sesje.wlascicielka, [firma], id.wlascicielka, [null]),
        przypisz(sesje.piotr, [firma], id.piotr, [null]),
      ]);
      expect([a[0]!.wynik, b[0]!.wynik].sort()).toEqual(['zajete', 'zapisano']);
      const wygral = await prowadzi(firma);
      expect([a[0]!.osoba, b[0]!.osoba]).toEqual([wygral, wygral]);
    }
  });

  it('kogo ktoś przypisał po otwarciu strony, ten zostaje, a reszta z tego wywołania się zapisuje', async () => {
    await przypisz(sesje.wlascicielka, [F2], id.piotr);
    // Na ekranie właścicielki F1 jest wolna, a F2 prowadzi Piotr. W międzyczasie F1 bierze Ola.
    await przypisz(sesje.ola, [F1], id.ola);
    expect(await przypisz(sesje.wlascicielka, [F2, F1], id.wlascicielka, [id.piotr, null])).toEqual([
      { tenant_id: F1, wynik: 'zajete', osoba: id.ola },
      { tenant_id: F2, wynik: 'zapisano', osoba: id.wlascicielka },
    ]);
    expect(await przypisz(sesje.wlascicielka, [F1], null, [null])).toEqual([{ tenant_id: F1, wynik: 'zajete', osoba: id.ola }]);
    // Kto oddał klienta, nikomu go nie blokuje.
    await przypisz(sesje.ola, [F1], null);
    expect(await przypisz(sesje.wlascicielka, [F1], id.piotr, [id.ola])).toEqual([{ tenant_id: F1, wynik: 'zapisano', osoba: id.piotr }]);
    // Listy różnej długości to błąd wywołania, a nie „nikogo nie widziano”.
    const krzywe = await sesje.wlascicielka.rpc('biuro_przypisz_osobe', { p_firmy: [F1, F2], p_zastane: [null], p_osoba: null });
    expect(krzywe.error?.code).toBe('22023');
  });

  it('osoby bez dostępu do firmy przypisać się nie da, a pozostałe firmy z tego wywołania się zapisują', async () => {
    expect(await przypisz(sesje.wlascicielka, [F1, BEZ_OLI], id.ola)).toEqual([
      { tenant_id: F1, wynik: 'zapisano', osoba: id.ola },
      { tenant_id: BEZ_OLI, wynik: 'bez_dostepu', osoba: null },
    ]);
    // Osoba spoza biura, choć ma dostęp do firmy.
    expect(await przypisz(sesje.wlascicielka, [F1], id['wlasciciel-b'])).toEqual([{ tenant_id: F1, wynik: 'bez_dostepu', osoba: id.ola }]);
  });

  it('przypisanie nie zmienia dostępu ani listy firm żadnej osoby', async () => {
    const wszyscy = ['wlascicielka', 'ola', 'piotr', 'wlasciciel-b', 'klient'] as const;
    const stan = async () => Promise.all(wszyscy.map(dostep));
    const przed = await stan();
    expect(przed.map((d) => d.firmy.length)).toEqual([21, 20, 21, 1, 0]);
    await przypisz(sesje.wlascicielka, FIRMY_A, id.piotr);
    expect(await stan()).toEqual(przed);
    await przypisz(sesje.wlascicielka, FIRMY_A, null);
    expect(await stan()).toEqual(przed);
  });

  it.each(['revoked', 'suspended', 'usunięte'] as const)('odebranie dostępu do jednej firmy (%s) zostawia ją bez osoby, a inne bez zmian', async (jak) => {
    await przypisz(sesje.wlascicielka, [F1, F2], id.ola);
    const wiersz = () => admin.from('memberships');
    const { error } = await (jak === 'usunięte' ? wiersz().delete() : wiersz().update({ status: jak })).eq('organization_id', F1).eq('user_id', id.ola);
    if (error) throw error;
    try {
      expect(await prowadzi(F1)).toBeNull();
      expect(await prowadzi(F2)).toBe(id.ola);
      // Klient jest dalej na liście pozostałych.
      expect((await dostep('piotr')).firmy).toContain(F1);
      expect(await przypisz(sesje.piotr, [F1], id.piotr, [null])).toMatchObject([{ wynik: 'zapisano' }]);
    } finally {
      await dajDostep('ola', [F1]);
    }
    // Przywrócony dostęp nie przywraca prowadzenia.
    expect(await prowadzi(F1)).toBe(id.piotr);
  });

  it('zmiana roli w firmie zostawia osobę', async () => {
    await przypisz(sesje.wlascicielka, [F1], id.ola);
    const rola = (role: string) => admin.from('memberships').update({ role }).eq('organization_id', F1).eq('user_id', id.ola);
    expect((await rola('owner')).error).toBeNull();
    expect(await prowadzi(F1)).toBe(id.ola);
    expect((await rola('accountant')).error).toBeNull();
  });

  it('odejście z biura i usunięcie konta zostawiają klientów bez osoby, widocznych u wszystkich', async () => {
    const zatrudnij = () => zapisz('biuro_pracownicy', [{ biuro_id: BIURO_A, user_id: id.odchodzi, rola: 'pracownik' }]);
    await dajDostep('odchodzi', [F1, F2]);
    await zatrudnij();
    await przypisz(sesje.wlascicielka, [F1, F2], id.odchodzi);
    const { error } = await admin.from('biuro_pracownicy').delete().eq('biuro_id', BIURO_A).eq('user_id', id.odchodzi);
    if (error) throw error;
    expect([await prowadzi(F1), await prowadzi(F2)]).toEqual([null, null]);
    // Sama osoba: biuro przy kliencie zostaje.
    expect((await dostep('ola')).firmy).toEqual(DWADZIESCIA);

    await zatrudnij();
    await przypisz(sesje.wlascicielka, [F1, F2], id.odchodzi);
    const konto = await admin.auth.admin.deleteUser(id.odchodzi);
    if (konto.error) throw konto.error;
    expect([await prowadzi(F1), await prowadzi(F2)]).toEqual([null, null]);
    expect((await dostep('ola')).firmy).toEqual(DWADZIESCIA);
  });

  it('osoby biura widać z nazwiskiem także bez wspólnej firmy, a firm tylko tyle, ile widzi pytający', async () => {
    await przypisz(sesje.wlascicielka, [F1, BEZ_OLI], id.piotr);
    const wedlugNazwy = (await osoby(sesje.ola)).sort((a, b) => a.nazwa!.localeCompare(b.nazwa!));
    expect(wedlugNazwy).toEqual([
      { biuro_id: BIURO_A, user_id: id.ola, nazwa: 'Osoba ola', rola: 'pracownik', ja: true, widok: null, firmy: [] },
      { biuro_id: BIURO_A, user_id: id.piotr, nazwa: 'Osoba piotr', rola: 'pracownik', ja: false, widok: null, firmy: [F1] },
      { biuro_id: BIURO_A, user_id: id.wlascicielka, nazwa: 'Osoba wlascicielka', rola: 'wlasciciel', ja: false, widok: null, firmy: [] },
    ]);
  });

  it('widok panelu zapisuje się tylko na własnym koncie i ma tylko dwie wartości', async () => {
    const zmien = (o: Osoba, biuro_widok: string) => sesje.ola.from('users').update({ biuro_widok }).eq('id', id[o]).select('id');
    expect(await zmien('ola', 'moi')).toMatchObject({ data: [{ id: id.ola }], error: null });
    expect(await zmien('piotr', 'moi')).toMatchObject({ data: [], error: null });
    expect((await zmien('ola', 'inny')).error?.code).toBe('23514');
    // Każdy czyta tylko swój wybór, a kolumny wprost nie czyta nikt.
    expect((await sesje.piotr.from('users').select('biuro_widok')).error?.code).toBe('42501');
    const widok = async (o: Osoba) => (await osoby(sesje[o])).map((w) => w.widok).filter((w) => w !== null);
    expect([await widok('ola'), await widok('piotr')]).toEqual([['moi'], []]);
  });

  // Ostatni: po nim nie ma już biura A.
  it('usunięcie firmy i całego biura z przypisanymi osobami się udaje, a firmy klientów zostają', async () => {
    await przypisz(sesje.wlascicielka, [F1, F2, F3], id.ola);
    expect((await admin.from('tenants').delete().eq('id', F3)).error).toBeNull();
    expect((await admin.from('biura').delete().eq('id', BIURO_A)).error).toBeNull();
    expect((await admin.from('biuro_klienci').select('id').eq('biuro_id', BIURO_A)).data).toEqual([]);
    expect((await admin.from('tenants').select('id').in('id', [F1, F2, F3])).data).toHaveLength(2);
  });
});
