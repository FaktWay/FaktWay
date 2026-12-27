import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { kluczPliku, type KlientDoZlecenia, type KlientPaczkiRow, type PaczkaRow } from '@/lib/biuro/paczka-miesiaca';
import { biezacyMiesiac } from '@/lib/biuro/stan-miesiaca';
import type { JobContext } from '@/lib/jobs/registry';

import { getRlsTestEnvironment } from './helpers/rls-environment';
import { totpCode } from './helpers/totp';

/**
 * 00298 na prawdziwej bazie i prawdziwym PostgREST (Z-181): kto zleca i pobiera paczkę miesiąca. Sprzątanie jest
 * prawdziwe, kluczem serwisowym; atrapą jest sam magazyn (S3).
 */

const m = vi.hoisted(() => ({ client: null as unknown, polecenia: [] as unknown[] }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Config: () => ({ bucketName: 'faktury-rls' }),
  getR2Client: () => ({ send: async (polecenie: unknown) => { m.polecenia.push(polecenie); return {}; } }),
}));

import { sprzatnijPaczkiBiur } from '@/lib/jobs/runners/biuro-package-cleanup';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const opcje = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey, opcje) : (null as unknown as SupabaseClient);
m.client = admin;

const uuid = (n: number) => `00298181-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO, INNE_BIURO, JAN, EWA, SPOLKA, OTWARTA] = [uuid(901), uuid(902), uuid(1), uuid(2), uuid(3), uuid(4)] as const;
const FIRMY = [JAN, EWA, SPOLKA, OTWARTA];
const NAZWY: Record<string, string> = { [JAN]: 'Warsztat Jeden', [EWA]: 'Pracownia Dwa', [SPOLKA]: 'Spolka Trzy', [OTWARTA]: 'Sklep Cztery' };
const NIP = (firma: string) => `945000010${FIRMY.indexOf(firma)}`;
const MIESIAC = '2026-11-01';
const RUN = Date.now().toString(36);
const PASS = 'RlsBiuroPaczka2026Aa!';
const OSOBY = ['pracownik', 'wspolpracownik', 'obcy', 'klient'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const sesje = {} as Record<Osoba | 'bez-kroku', SupabaseClient>;
const email = (o: Osoba) => `rls-biuro-paczka-${o}-${RUN}@ksef-saas.test`;
const ctx = { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, attempt: 0 } as unknown as JobContext;

async function ok<T extends { error: { message: string } | null }>(wynik: PromiseLike<T>): Promise<T> {
  const w = await wynik;
  if (w.error) throw new Error(w.error.message);
  return w;
}
async function zaloguj(osoba: Osoba): Promise<SupabaseClient> {
  const c = createClient(environment!.url, environment!.anonKey, { ...opcje, global: { headers: { 'x-active-org': JAN } } });
  await ok(c.auth.signInWithPassword({ email: email(osoba), password: PASS }));
  return c;
}

const wchodzi = (...firmy: string[]): KlientDoZlecenia[] => firmy.map((tenant_id) => ({ tenant_id, powod: null }));
const zlec = (kto: keyof typeof sesje, klienci: unknown, miesiac = MIESIAC) =>
  sesje[kto].rpc('biuro_zlec_paczke', { p_miesiac: miesiac, p_klienci: klienci });
async function zlecona(klienci: KlientDoZlecenia[]): Promise<string> {
  const { data } = await ok(zlec('pracownik', klienci));
  return (data as { paczka_id: string }[])[0]!.paczka_id;
}
const pobierz = (kto: keyof typeof sesje, paczka: string, nr = 1) => sesje[kto].rpc('biuro_pobierz_paczke', { p_paczka: paczka, p_nr: nr });
const paczka = async (p: string) => (await ok(admin.from('biuro_paczki').select('*').eq('id', p).single())).data as PaczkaRow;
const klienci = async (p: string) => (await ok(admin.from('biuro_paczki_klienci').select('*').eq('paczka_id', p).order('lp'))).data as KlientPaczkiRow[];
/** Dziennika nie da się czyścić, więc liczymy wpisy tej osoby: jej konto jest nowe w każdym przebiegu. */
async function dziennik(akcja: string): Promise<string[]> {
  const { data } = await ok(admin.from('audit_logs').select('tenant_id').eq('user_id', id.pracownik).eq('action', akcja));
  return data!.map((w) => w.tenant_id as string).sort();
}
const dostep = (firma: string, status: 'active' | 'revoked') =>
  ok(admin.from('memberships').update({ status }).eq('organization_id', firma).eq('user_id', id.pracownik));

/** Zapisuje to, co zadanie zapisuje na końcu: wszyscy czekający są w pliku nr 1. */
async function zloz(p: string): Promise<string> {
  const nazwa = 'Paczka_2026-11.zip';
  const klucz = kluczPliku(BIURO, p, nazwa);
  await ok(admin.from('biuro_paczki_klienci').update({ stan: 'gotowy', plik: 1, dokumentow: 1 }).eq('paczka_id', p).eq('stan', 'czeka'));
  const teraz = Date.now();
  await ok(admin.from('biuro_paczki').update({
    stan: 'gotowa', pliki: [{ nr: 1, klucz, nazwa, rozmiar: 1 }], zakonczono_o: new Date(teraz).toISOString(), wygasa_o: new Date(teraz + 24 * 3600 * 1000).toISOString(),
  }).eq('id', p));
  return klucz;
}
const usuniete = () => m.polecenia.filter((p): p is DeleteObjectCommand => p instanceof DeleteObjectCommand).map((p) => p.input.Key);

async function sprzatnij() {
  await ok(admin.from('biuro_paczki').delete().eq('miesiac', MIESIAC).in('biuro_id', [BIURO, INNE_BIURO]));
  await ok(admin.from('biura').delete().in('id', [BIURO, INNE_BIURO]));
  await ok(admin.from('biuro_miesiace').delete().in('tenant_id', FIRMY));
  await ok(admin.from('memberships').delete().in('organization_id', FIRMY));
}

describe.skipIf(!hasDatabase)('00298: paczka miesiąca biura na prawdziwej bazie', () => {
  beforeAll(async () => {
    await sprzatnij();
    for (const o of OSOBY) {
      const { data } = await ok(admin.auth.admin.createUser({ email: email(o), password: PASS, email_confirm: true }));
      id[o] = data.user!.id;
    }
    await ok(admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' }));
    await ok(admin.from('tenants').upsert(FIRMY.map((f) => ({ id: f, nip: NIP(f), name: NAZWY[f] })), { onConflict: 'id' }));
    const czlonek = (organization_id: string, osoba: Osoba, role: string) => ({ organization_id, user_id: id[osoba], role, status: 'active' });
    await ok(admin.from('memberships').insert([
      ...FIRMY.flatMap((f) => [czlonek(f, 'pracownik', 'accountant'), czlonek(f, 'wspolpracownik', 'accountant')]),
      czlonek(JAN, 'klient', 'owner'),
      // Pracownik innego biura, któremu nikt nie odebrał dostępu do firmy.
      czlonek(JAN, 'obcy', 'accountant'),
    ]));
    await ok(admin.from('biura').insert([{ id: BIURO, nazwa: 'Biuro testowe' }, { id: INNE_BIURO, nazwa: 'Inne biuro testowe' }]));
    await ok(admin.from('biuro_pracownicy').insert([
      { biuro_id: BIURO, user_id: id.pracownik, rola: 'pracownik' }, { biuro_id: BIURO, user_id: id.wspolpracownik, rola: 'wlasciciel' },
      { biuro_id: INNE_BIURO, user_id: id.obcy, rola: 'wlasciciel' },
    ]));
    await ok(admin.from('biuro_klienci').insert(FIRMY.map((tenant_id) => ({ biuro_id: BIURO, tenant_id, rodzaj: tenant_id === SPOLKA ? 'spolka' : 'dzialalnosc' }))));
    await ok(admin.from('biuro_miesiace').insert([
      ...[JAN, EWA].map((tenant_id) => ({ biuro_id: BIURO, tenant_id, miesiac: MIESIAC, zatwierdzono_o: '2026-12-10T10:00:00Z', dokumenty_komplet_o: null })),
      { biuro_id: BIURO, tenant_id: SPOLKA, miesiac: MIESIAC, zatwierdzono_o: null, dokumenty_komplet_o: '2026-12-10T10:00:00Z' },
    ]));

    for (const o of OSOBY) sesje[o] = await zaloguj(o);
    const enroll = await sesje.pracownik.auth.mfa.enroll({ factorType: 'totp' });
    if (enroll.error) throw enroll.error;
    await ok(sesje.pracownik.auth.mfa.challengeAndVerify({ factorId: enroll.data.id, code: totpCode(enroll.data.totp.secret) }));
    sesje['bez-kroku'] = await zaloguj('pracownik');
  }, 60_000);

  beforeEach(async () => {
    m.polecenia = [];
    await ok(admin.from('biuro_paczki').delete().eq('biuro_id', BIURO));
    for (const f of FIRMY) await dostep(f, 'active');
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    await sprzatnij();
    for (const o of Object.values(id)) await admin.auth.admin.deleteUser(o);
  });

  it.each(['klient', 'obcy', 'bez-kroku'] as const)('zlecić nie może: %s', async (kto) => {
    expect((await zlec(kto, wchodzi(JAN))).error?.code).toBe('42501');
    expect((await ok(admin.from('biuro_paczki').select('id').eq('biuro_id', BIURO))).data).toEqual([]);
  });

  it.each<[string, () => ReturnType<typeof zlec>, string, string]>([
    ['firma, która nie jest klientem biura', () => zlec('pracownik', wchodzi(JAN, uuid(77))), '42501', 'insufficient_role'],
    ['miesiąc niezatwierdzony, choć serwer twierdzi inaczej', () => zlec('pracownik', wchodzi(JAN, OTWARTA)), 'P0001', 'month_not_approved'],
    ['sami pominięci', () => zlec('pracownik', [{ tenant_id: OTWARTA, powod: 'Brakuje.' }]), '22023', 'nothing_to_pack'],
    ['pusta lista', () => zlec('pracownik', []), '22023', 'invalid_clients'],
    ['zły kształt', () => zlec('pracownik', { tenant_id: JAN }), '22023', 'invalid_clients'],
    ['ta sama firma dwa razy', () => zlec('pracownik', wchodzi(JAN, JAN)), '23505', 'biuro_paczki_klienci_raz'],
    ['miesiąc, który trwa', () => zlec('pracownik', wchodzi(JAN), `${biezacyMiesiac()}-01`), '22023', 'month_not_finished'],
  ])('odmowa: %s', async (_opis, wywolaj, kod, tresc) => {
    const { error } = await wywolaj();
    expect(error?.code).toBe(kod);
    expect(error?.message).toContain(tresc);
    expect((await ok(admin.from('biuro_paczki').select('id').eq('biuro_id', BIURO))).data).toEqual([]);
  });

  it('dwa kliknięcia naraz to jedno zlecenie, a dziennik ma każda firma z paczki i tylko ona', async () => {
    const przed = await dziennik('biuro.package_requested');
    const lista = [...wchodzi(JAN, EWA, SPOLKA), { tenant_id: OTWARTA, powod: 'Brakuje: odpowiedzi na 1 pytanie.' }];
    const wyniki = await Promise.all([ok(zlec('pracownik', lista)), ok(zlec('pracownik', lista))]);
    const wiersze = wyniki.map((w) => (w.data as { paczka_id: string; nowa: boolean }[])[0]!);
    expect(wiersze[0]!.paczka_id).toBe(wiersze[1]!.paczka_id);
    expect(wiersze.map((w) => w.nowa).sort()).toEqual([false, true]);
    expect((await klienci(wiersze[0]!.paczka_id)).map((k) => [k.tenant_id, k.stan, k.powod])).toEqual([
      [JAN, 'czeka', null], [EWA, 'czeka', null], [SPOLKA, 'czeka', null], [OTWARTA, 'pominiety', 'Brakuje: odpowiedzi na 1 pytanie.'],
    ]);
    expect((await dziennik('biuro.package_requested')).length - przed.length).toBe(3);
  });

  it('pobiera osoba, która zleciła, i nikt inny, a dziennik ma każda firma z pliku', async () => {
    const p = await zlecona([...wchodzi(JAN, EWA, SPOLKA), { tenant_id: OTWARTA, powod: 'Brakuje: odpowiedzi na 1 pytanie.' }]);
    expect((await pobierz('pracownik', p)).error?.message).toBe('package_not_ready');
    const klucz = await zloz(p);

    for (const kto of ['klient', 'obcy', 'wspolpracownik', 'bez-kroku'] as const) {
      expect((await pobierz(kto, p)).error?.code, kto).toBe('42501');
      expect((await ok(sesje[kto].from('biuro_paczki').select('id'))).data, kto).toEqual([]);
      expect((await ok(sesje[kto].from('biuro_paczki_klienci').select('id'))).data, kto).toEqual([]);
    }
    expect(await dziennik('biuro.package_downloaded')).toEqual([]);
    expect((await ok(pobierz('pracownik', p))).data).toEqual([{ klucz, nazwa: 'Paczka_2026-11.zip' }]);
    expect(await dziennik('biuro.package_downloaded')).toEqual([JAN, EWA, SPOLKA].sort());
    expect((await pobierz('pracownik', p, 2)).error?.code).toBe('42501');
    expect((await ok(sesje.pracownik.from('biuro_paczki_klienci').select('stan').eq('paczka_id', p))).data).toHaveLength(4);
  });

  it.each([['firmy z pliku', EWA], ['firmy pominiętej, którą zestawienie wymienia', OTWARTA]])('po odebraniu dostępu do %s pobrania nie ma, a nowe zlecenie jej nie przyjmie', async (_opis, firma) => {
    const p = await zlecona([...wchodzi(JAN, EWA), { tenant_id: OTWARTA, powod: 'Brakuje.' }]);
    await zloz(p);
    await dostep(firma, 'revoked');
    const { error } = await pobierz('pracownik', p);
    expect([error?.code, error?.message]).toEqual(['42501', 'package_access_lost']);
    expect((await zlec('pracownik', [...wchodzi(JAN), { tenant_id: firma, powod: 'Brakuje.' }])).error?.code).toBe('42501');
    // Firma, której zadanie już nie włożyło, bo dostępu nie było, pobrania nie zamyka.
    await ok(admin.from('biuro_paczki_klienci').update({ stan: 'bez_dostepu', powod: 'x', plik: null }).eq('paczka_id', p).eq('tenant_id', firma));
    expect((await pobierz('pracownik', p)).error).toBeNull();
  });

  it('zadanie pyta o dostęp osoby ze zlecenia, a nie swój', async () => {
    const p = await zlecona(wchodzi(JAN, EWA));
    const pytaj = async (firma: string) => (await ok(admin.rpc('biuro_paczka_dostep', { p_paczka: p, p_tenant: firma }))).data;
    expect([await pytaj(JAN), await pytaj(EWA), await pytaj(uuid(77))]).toEqual([true, true, false]);
    await dostep(EWA, 'revoked');
    expect([await pytaj(JAN), await pytaj(EWA)]).toEqual([true, false]);
    await ok(admin.from('biuro_pracownicy').delete().eq('biuro_id', BIURO).eq('user_id', id.pracownik));
    try {
      expect(await pytaj(JAN)).toBe(false);
    } finally {
      await ok(admin.from('biuro_pracownicy').insert({ biuro_id: BIURO, user_id: id.pracownik, rola: 'pracownik' }));
    }
  });

  it('po 24 godzinach pobrania nie ma, a sprzątanie usuwa dokładnie ten plik i zostawia wiersz', async () => {
    const p = await zlecona(wchodzi(JAN));
    await zloz(p);
    const swieza = await zlecona(wchodzi(JAN));
    await zloz(swieza);
    const gotowa = await paczka(p);
    const wczoraj = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    await ok(admin.from('biuro_paczki').update({ wygasa_o: wczoraj }).eq('id', p));
    expect((await pobierz('pracownik', p)).error?.message).toBe('package_expired');

    await sprzatnijPaczkiBiur(admin, ctx.logger, 3600 * 1000);
    expect(usuniete().filter((k) => k!.startsWith(`biura/${BIURO}/`))).toEqual([gotowa.pliki[0]!.klucz]);
    expect((await paczka(p)).pliki_usunieto_o).not.toBeNull();
    expect((await paczka(swieza)).pliki_usunieto_o).toBeNull();
  });

  it('zlecenie, które nie weszło do kolejki, zamyka osoba, która je założyła; inni i zaczętego nie', async () => {
    const p = await zlecona(wchodzi(JAN));
    await ok(sesje.wspolpracownik.rpc('biuro_zamknij_paczke', { p_paczka: p }));
    expect((await paczka(p)).stan).toBe('czeka');
    await ok(sesje.pracownik.rpc('biuro_zamknij_paczke', { p_paczka: p }));
    expect(await paczka(p)).toMatchObject({ stan: 'blad', blad: expect.stringContaining('Zleć ją ponownie') });
    const druga = await zlecona(wchodzi(JAN));
    await ok(admin.from('biuro_paczki').update({ stan: 'trwa' }).eq('id', druga));
    await ok(sesje.pracownik.rpc('biuro_zamknij_paczke', { p_paczka: druga }));
    expect((await paczka(druga)).stan).toBe('trwa');
  });

  it('utknięte zlecenie nie blokuje następnego', async () => {
    const p = await zlecona(wchodzi(JAN));
    await ok(admin.from('biuro_paczki').update({ stan: 'trwa', utworzono_o: new Date(Date.now() - 7 * 3600 * 1000).toISOString() }).eq('id', p));
    expect(await zlecona(wchodzi(JAN))).not.toBe(p);
    expect((await paczka(p)).stan).toBe('blad');
  });

  it('sesja nie zapisuje tabel wprost i nie woła funkcji zadania', async () => {
    const p = await zlecona(wchodzi(JAN));
    const pracownik = sesje.pracownik;
    expect((await pracownik.from('biuro_paczki').insert({ biuro_id: BIURO, user_id: id.pracownik, miesiac: MIESIAC })).error?.code).toBe('42501');
    expect((await pracownik.from('biuro_paczki').update({ stan: 'gotowa' }).eq('id', p)).error?.code).toBe('42501');
    expect((await pracownik.from('biuro_paczki_klienci').insert({ paczka_id: p, tenant_id: OTWARTA, lp: 9, stan: 'czeka' })).error?.code).toBe('42501');
    expect((await pracownik.rpc('biuro_paczka_dostep', { p_paczka: p, p_tenant: JAN })).error?.code).toBe('42501');
  });

  it('usunięte biuro zostawia wiersz z kluczami, żeby sprzątanie znalazło plik, ale pobrać go już nie można', async () => {
    const p = await zlecona(wchodzi(JAN));
    await zloz(p);
    const biuro = (await ok(admin.from('biura').select('*').eq('id', BIURO).single())).data!;
    const [pracownicy, klienciBiura] = await Promise.all([ok(admin.from('biuro_pracownicy').select('*').eq('biuro_id', BIURO)), ok(admin.from('biuro_klienci').select('*').eq('biuro_id', BIURO))]);
    await ok(admin.from('biura').delete().eq('id', BIURO));
    try {
      expect(await paczka(p)).toMatchObject({ biuro_id: null, stan: 'gotowa', pliki: [{ nr: 1 }] });
      expect((await pobierz('pracownik', p)).error?.code).toBe('42501');
    } finally {
      await ok(admin.from('biuro_paczki').delete().eq('id', p));
      await ok(admin.from('biura').insert(biuro));
      await ok(admin.from('biuro_pracownicy').insert(pracownicy.data!));
      await ok(admin.from('biuro_klienci').insert(klienciBiura.data!));
    }
  });
});
