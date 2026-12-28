import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import ExcelJS from 'exceljs';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { czytajWyslaneKlientow } from '@/lib/biuro/kwoty-zapis';
import { kluczPliku, type KlientDoZlecenia, type KlientPaczkiRow, type PaczkaRow } from '@/lib/biuro/paczka-miesiaca';
import { wyslijZadaniePaczki } from '@/lib/jobs/biuro-month-package';
import { ensureQueue, startBoss, stopBoss } from '@/lib/jobs/boss';
import { biezacyMiesiac } from '@/lib/biuro/stan-miesiaca';
import type { JobContext } from '@/lib/jobs/registry';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';
import { totpCode } from './helpers/totp';

/**
 * 00298 na prawdziwej bazie i prawdziwym PostgREST (Z-181): kto zleca i pobiera paczkę miesiąca, a w pliku każdy klient
 * ma tylko swoje dokumenty. Zadanie i sprzątanie są prawdziwe, kluczem serwisowym; atrapą jest sam magazyn (S3).
 */

const m = vi.hoisted(() => ({ client: null as unknown, polecenia: [] as unknown[], poZapisie: null as null | (() => Promise<void>) }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Config: () => ({ bucketName: 'faktury-rls' }),
  getR2Client: () => ({ send: async (polecenie: unknown) => { m.polecenia.push(polecenie); await m.poZapisie?.(); return {}; } }),
}));
/** Zdjęcie kosztu z samym rozmiarem: od niego zależy podział na pliki. */
vi.mock('@/lib/storage/expenses', () => ({ downloadExpensePhoto: async () => ({ buffer: Buffer.alloc(5000), mimeType: 'image/jpeg' }) }));

import { runBiuroMonthPackage } from '@/lib/jobs/runners/biuro-month-package';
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
const [BIURO, INNE_BIURO, JAN, EWA, SPOLKA, OTWARTA, CUDZA] = [uuid(901), uuid(902), uuid(1), uuid(2), uuid(3), uuid(4), uuid(5)] as const;
/** CUDZA to klient innego biura, a `pracownik` ma w niej dostęp jak wszędzie. */
const FIRMY = [JAN, EWA, SPOLKA, OTWARTA, CUDZA];
const NAZWY: Record<string, string> = { [JAN]: 'Warsztat Jeden', [EWA]: 'Pracownia Dwa', [SPOLKA]: 'Spolka Trzy', [OTWARTA]: 'Sklep Cztery', [CUDZA]: 'Firma Innego Biura' };
const NIP = (firma: string) => `945000010${FIRMY.indexOf(firma)}`;
const FOLDER = (firma: string) => `${NAZWY[firma]!.replaceAll(' ', '_')}_${NIP(firma)}`;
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
  await ok(admin.from('biuro_paczki').update({ stan: 'gotowa', pliki: [{ nr: 1, klucz, nazwa, rozmiar: 1 }] }).eq('id', p));
  return klucz;
}
function rozpakuj(zip: Buffer): Map<string, string | Buffer> {
  let cd = zip.readUInt32LE(zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 16);
  const pliki = new Map<string, Buffer>();
  while (zip.readUInt32LE(cd) === 0x02014b50) {
    const [rozmiar, nazwa, lokalny] = [zip.readUInt32LE(cd + 20), zip.readUInt16LE(cd + 28), zip.readUInt32LE(cd + 42)];
    const start = lokalny + 30 + zip.readUInt16LE(lokalny + 26) + zip.readUInt16LE(lokalny + 28);
    pliki.set(zip.subarray(cd + 46, cd + 46 + nazwa).toString('utf8'), inflateRawSync(zip.subarray(start, start + rozmiar)));
    cd += 46 + nazwa + zip.readUInt16LE(cd + 30) + zip.readUInt16LE(cd + 32);
  }
  return pliki;
}
const zapisane = () => m.polecenia.filter((p): p is PutObjectCommand => p instanceof PutObjectCommand);
const usuniete = () => m.polecenia.filter((p): p is DeleteObjectCommand => p instanceof DeleteObjectCommand).map((p) => p.input.Key);

async function sprzatnij() {
  await ok(admin.from('biuro_paczki').delete().eq('miesiac', MIESIAC).in('biuro_id', [BIURO, INNE_BIURO]));
  await ok(admin.from('biura').delete().in('id', [BIURO, INNE_BIURO]));
  for (const t of ['expenses', 'biuro_miesiace']) await ok(admin.from(t).delete().in('tenant_id', FIRMY));
  await ok(admin.from('memberships').delete().in('organization_id', FIRMY));
}

describe.skipIf(!hasDatabase)('00298: paczka miesiąca biura na prawdziwej bazie', () => {
  beforeAll(async () => {
    vi.stubEnv('KSEF_ENV', 'test');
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
    await ok(admin.from('biuro_klienci').insert(FIRMY.map((tenant_id) => ({ biuro_id: tenant_id === CUDZA ? INNE_BIURO : BIURO, tenant_id, rodzaj: tenant_id === SPOLKA ? 'spolka' : 'dzialalnosc' }))));
    await ok(admin.from('biuro_miesiace').insert([
      ...[JAN, EWA, CUDZA].map((tenant_id) => ({ biuro_id: tenant_id === CUDZA ? INNE_BIURO : BIURO, tenant_id, miesiac: MIESIAC, zatwierdzono_o: '2026-12-10T10:00:00Z', dokumenty_komplet_o: null })),
      { biuro_id: BIURO, tenant_id: SPOLKA, miesiac: MIESIAC, zatwierdzono_o: null, dokumenty_komplet_o: '2026-12-10T10:00:00Z' },
    ]));
    await ok(admin.from('expenses').insert(FIRMY.map((tenant_id) => ({
      tenant_id, created_by: id.pracownik, source: 'manual', seller_name: `Dostawca firmy ${NAZWY[tenant_id]}`, document_number: `K/${tenant_id.slice(-1)}`,
      issue_date: '2026-11-10', net_amount: 100, vat_amount: 23, gross_amount: 123,
    }))));

    for (const o of OSOBY) sesje[o] = await zaloguj(o);
    const enroll = await sesje.pracownik.auth.mfa.enroll({ factorType: 'totp' });
    if (enroll.error) throw enroll.error;
    await ok(sesje.pracownik.auth.mfa.challengeAndVerify({ factorId: enroll.data.id, code: totpCode(enroll.data.totp.secret) }));
    sesje['bez-kroku'] = await zaloguj('pracownik');
  }, 60_000);

  beforeEach(async () => {
    m.polecenia = [];
    m.poZapisie = null;
    await ok(admin.from('biuro_paczki').delete().eq('biuro_id', BIURO));
    for (const f of FIRMY) await dostep(f, 'active');
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    await sprzatnij();
    for (const o of Object.values(id)) await admin.auth.admin.deleteUser(o);
    vi.unstubAllEnvs();
  });

  it.each(['klient', 'obcy', 'bez-kroku'] as const)('zlecić nie może: %s', async (kto) => {
    expect((await zlec(kto, wchodzi(JAN))).error?.code).toBe('42501');
    expect((await ok(admin.from('biuro_paczki').select('id').eq('biuro_id', BIURO))).data).toEqual([]);
  });

  it.each<[string, () => ReturnType<typeof zlec>, string, string]>([
    ['firma, która nie jest klientem żadnego biura', () => zlec('pracownik', wchodzi(JAN, uuid(77))), '42501', 'insufficient_role'],
    ['klient innego biura, mimo członkostwa w tej firmie', () => zlec('pracownik', wchodzi(JAN, CUDZA)), '42501', 'insufficient_role'],
    ['nie pierwszy dzień miesiąca', () => zlec('pracownik', wchodzi(JAN), '2026-11-02'), '22023', 'invalid_month'],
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

  it('zatwierdzenie poprzedniego biura nie wystarcza, a komplet dokumentów spółki zostaje, tak jak na liście', async () => {
    const biuroMiesiaca = (biuro_id: string) => ok(admin.from('biuro_miesiace').update({ biuro_id }).in('tenant_id', [JAN, SPOLKA]).eq('miesiac', MIESIAC));
    await biuroMiesiaca(INNE_BIURO);
    try {
      expect((await zlec('pracownik', wchodzi(JAN))).error?.message).toBe('month_not_approved');
      const lista = await ok(sesje.pracownik.rpc('biuro_stan_miesiaca', { p_miesiac: MIESIAC, p_ksef_environment: 'test' }));
      expect((lista.data as { tenant_id: string; dokumenty_komplet_o: string | null }[]).find((w) => w.tenant_id === SPOLKA)!.dokumenty_komplet_o).not.toBeNull();
      expect((await zlec('pracownik', wchodzi(SPOLKA))).error).toBeNull();
    } finally {
      await biuroMiesiaca(BIURO);
    }
  });

  it.each(['blad', 'gotowa'] as const)('zadanie, które rusza po końcu zlecenia (%s), nie zapisze klucza ani stanu, więc nie zostawi pliku', async (stan) => {
    const p = await zlecona(wchodzi(JAN));
    if (stan === 'gotowa') await zloz(p);
    else await ok(sesje.pracownik.rpc('biuro_zamknij_paczke', { p_paczka: p }));
    const przed = await paczka(p);
    const klucz = kluczPliku(BIURO, p, 'Paczka_2026-11_2.zip');
    const pozniej = new Date(Date.parse(przed.wygasa_o!) + 1000).toISOString();
    for (const zmiana of [
      { stan: 'trwa', blad: null, zakonczono_o: null, wygasa_o: null }, { pliki: [...przed.pliki, { nr: 2, klucz, nazwa: 'x', rozmiar: null }] },
      // Ponowienie z tą samą listą plików i próba przedłużenia pobrania.
      { pliki: przed.pliki }, { wygasa_o: pozniej },
    ]) {
      expect((await admin.from('biuro_paczki').update(zmiana).eq('id', p)).error?.message).toBe('package_closed');
    }
    expect(await paczka(p)).toEqual(przed);
  });

  it('osoba z dwóch biur: jedna paczka nie miesza ich klientów, a każde biuro dostaje swoją', async () => {
    await ok(admin.from('biuro_pracownicy').insert({ biuro_id: INNE_BIURO, user_id: id.pracownik, rola: 'pracownik' }));
    try {
      const { error } = await zlec('pracownik', wchodzi(JAN, CUDZA));
      expect([error?.code, error?.message]).toEqual(['22023', 'many_offices']);
      const p = await zlecona(wchodzi(CUDZA));
      expect((await paczka(p)).biuro_id).toBe(INNE_BIURO);
      // Drugie zlecenie w trakcie pierwszego oddaje pierwsze i mówi, za który jest miesiąc.
      const drugie = await ok(zlec('pracownik', wchodzi(JAN), '2026-10-01'));
      expect(drugie.data).toEqual([{ paczka_id: p, nowa: false, za_miesiac: MIESIAC }]);
    } finally {
      await ok(admin.from('biuro_paczki').delete().eq('biuro_id', INNE_BIURO));
      await ok(admin.from('biuro_pracownicy').delete().eq('biuro_id', INNE_BIURO).eq('user_id', id.pracownik));
    }
  });

  it('gotowe zlecenie ma w magazynie każdy swój plik: bez rozmiaru nie da się go oznaczyć', async () => {
    const p = await zlecona(wchodzi(JAN));
    const plik = (rozmiar: number | null) => ({ nr: 1, klucz: kluczPliku(BIURO, p, 'x.zip'), nazwa: 'x.zip', rozmiar });
    const oznacz = (pliki: unknown[]) => admin.from('biuro_paczki').update({ stan: 'gotowa', pliki }).eq('id', p);
    for (const pliki of [[], [plik(1), { ...plik(null), nr: 2 }], [{ nr: 1 }], [{ ...plik(1), rozmiar: '1' }]]) expect((await oznacz(pliki)).error?.code).toBe('23514');
    expect((await oznacz([plik(1)])).error).toBeNull();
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
    const lista = [...wchodzi(JAN, EWA), { tenant_id: OTWARTA, powod: 'Brakuje.' }];
    const p = await zlecona(lista);
    await zloz(p);
    await dostep(firma, 'revoked');
    const { error } = await pobierz('pracownik', p);
    expect([error?.code, error?.message]).toEqual(['42501', 'package_access_lost']);
    expect((await zlec('pracownik', [...wchodzi(JAN), { tenant_id: firma, powod: 'Brakuje.' }])).error?.code).toBe('42501');
    // Firma, której zadanie już nie włożyło, bo dostępu nie było, pobrania nie zamyka.
    // Tego stanu nie da się już dopisać po końcu zlecenia, żeby otworzyć gotowy plik.
    const bezDostepu = (q: string) => admin.from('biuro_paczki_klienci').update({ stan: 'bez_dostepu', powod: 'x', plik: null }).eq('paczka_id', q).eq('tenant_id', firma);
    expect((await bezDostepu(p)).error?.message).toBe('package_clients_closed');
    await dostep(firma, 'active');
    const druga = await zlecona(lista);
    await dostep(firma, 'revoked');
    await ok(bezDostepu(druga));
    await zloz(druga);
    expect((await pobierz('pracownik', druga)).error).toBeNull();
  });

  it('zadanie pyta o dostęp osoby ze zlecenia, a nie swój', async () => {
    const p = await zlecona(wchodzi(JAN, EWA));
    const pytaj = async (firma: string) => (await ok(admin.rpc('biuro_paczka_dostep', { p_paczka: p, p_tenant: firma }))).data;
    /** Ten sam warunek stoi w dwóch funkcjach, więc obie mają dać tę samą listę firm biura. */
    const zgodne = async () => {
      const zSesji = (await ok(sesje.pracownik.rpc('moi_klienci_biura', {}))).data as { tenant_id: string }[];
      const zZadania = [];
      for (const f of FIRMY) if (await pytaj(f)) zZadania.push(f);
      expect(zZadania.sort()).toEqual(zSesji.map((k) => k.tenant_id).sort());
    };
    await zgodne();
    await ok(admin.from('tenants').update({ deleted_at: new Date().toISOString() }).eq('id', SPOLKA));
    try {
      await zgodne();
    } finally {
      await ok(admin.from('tenants').update({ deleted_at: null }).eq('id', SPOLKA));
    }
    expect([await pytaj(JAN), await pytaj(EWA), await pytaj(uuid(77))]).toEqual([true, true, false]);
    await dostep(EWA, 'revoked');
    expect([await pytaj(JAN), await pytaj(EWA)]).toEqual([true, false]);
    await zgodne();
    await ok(admin.from('biuro_pracownicy').delete().eq('biuro_id', BIURO).eq('user_id', id.pracownik));
    try {
      expect(await pytaj(JAN)).toBe(false);
    } finally {
      await ok(admin.from('biuro_pracownicy').insert({ biuro_id: BIURO, user_id: id.pracownik, rola: 'pracownik' }));
    }
  });

  it('w folderze klienta są tylko jego dokumenty', async () => {
    const p = await zlecona([...wchodzi(JAN, EWA, SPOLKA), { tenant_id: OTWARTA, powod: 'Brakuje: odpowiedzi na 1 pytanie.' }]);
    await runBiuroMonthPackage({ paczkaId: p }, ctx);

    const [zapis] = zapisane();
    const klucz = `biura/${BIURO}/paczki/${p}/Paczka_2026-11.zip`;
    expect(zapisane().map((z) => z.input.Key)).toEqual([klucz]);
    const pliki = rozpakuj(zapis!.input.Body as Buffer);
    expect(new Set([...pliki.keys()].map((n) => n.split('/')[0]))).toEqual(new Set([...[JAN, EWA, SPOLKA].map(FOLDER), 'zestawienie.xlsx']));
    for (const firma of [JAN, EWA, SPOLKA]) {
      const tresc = [...pliki].filter(([n]) => n.startsWith(`${FOLDER(firma)}/`)).map(([, t]) => t.toString()).join('\n');
      expect(tresc).toContain(`Dostawca firmy ${NAZWY[firma]}`);
      expect(tresc).toContain(`NIP ${NIP(firma)}`);
      for (const inna of FIRMY.filter((f) => f !== firma)) {
        expect(tresc).not.toContain(NAZWY[inna]);
        expect(tresc).not.toContain(NIP(inna));
      }
    }
    const skoroszyt = new ExcelJS.Workbook();
    await skoroszyt.xlsx.load(pliki.get('zestawienie.xlsx') as unknown as ArrayBuffer);
    expect([2, 3, 4, 5].map((nr) => ['A', 'C', 'E'].map((k) => skoroszyt.getWorksheet('Klienci')!.getCell(`${k}${nr}`).value))).toEqual([
      [NAZWY[JAN], 'tak', ''], [NAZWY[EWA], 'tak', ''], [NAZWY[SPOLKA], 'tak', ''], [NAZWY[OTWARTA], 'nie', 'Brakuje: odpowiedzi na 1 pytanie.'],
    ]);
    expect((await pobierz('pracownik', p)).error).toBeNull();
  });

  it('kwoty w zestawieniu są te same, które pracownik biura widzi na liście, także po zmianie biura; innej firmy nie ma', async () => {
    const wersja = (tenant_id: string, biuro_id: string, nr: number, gr: number, wyslano: string | null) => (['zus_spoleczne', 'zdrowotna'] as const).map((rodzaj, i) => ({
      tenant_id, biuro_id, miesiac: MIESIAC, wersja: nr, rodzaj, kwota_gr: gr + i, termin: '2026-12-21', zatwierdzono_o: '2026-12-10T10:00:00Z', wyslano_o: wyslano,
    }));
    try {
      await ok(admin.from('biuro_kwoty').insert([
        // Klient ma kwoty od poprzedniego biura, a nowe biuro zatwierdziło swoje i jeszcze ich nie wysłało.
        ...wersja(JAN, INNE_BIURO, 1, 10_000, '2026-12-10T11:00:00Z'), ...wersja(JAN, BIURO, 2, 20_000, null),
        ...wersja(EWA, BIURO, 1, 30_000, '2026-12-10T11:00:00Z'), ...wersja(CUDZA, INNE_BIURO, 1, 90_000, '2026-12-10T11:00:00Z'),
      ]));
      const p = await zlecona(wchodzi(JAN, EWA));
      await runBiuroMonthPackage({ paczkaId: p }, ctx);
      const skoroszyt = new ExcelJS.Workbook();
      await skoroszyt.xlsx.load(rozpakuj(zapisane()[0]!.input.Body as Buffer).get('zestawienie.xlsx') as unknown as ArrayBuffer);
      const arkusz = skoroszyt.getWorksheet('Klienci')!;
      const wPliku = [2, 3].map((nr) => ['G', 'J'].map((k) => arkusz.getCell(`${k}${nr}`).value));
      expect(wPliku).toEqual([[100, 100.01], [300, 300.01]]);
      const lista = await czytajWyslaneKlientow(sesje.pracownik, '2026-11');
      if (!lista.ok) throw new Error(lista.powod);
      expect([JAN, EWA].map((f) => lista.firmy.get(f)!.map((k) => k.kwota_gr / 100).sort((a, b) => a - b))).toEqual(wPliku);
      expect(arkusz.rowCount).toBe(3);
    } finally {
      await ok(admin.from('biuro_kwoty').delete().in('tenant_id', FIRMY));
    }
  });

  it('dostęp odebrany między zleceniem a składaniem: firmy nie ma w pliku, a pozostałe da się pobrać', async () => {
    const p = await zlecona(wchodzi(JAN, EWA));
    await dostep(EWA, 'revoked');
    await runBiuroMonthPackage({ paczkaId: p }, ctx);
    const pliki = rozpakuj(zapisane()[0]!.input.Body as Buffer);
    expect([...pliki.keys()].some((n) => n.startsWith(FOLDER(EWA)))).toBe(false);
    expect((await klienci(p)).map((k) => k.stan)).toEqual(['gotowy', 'bez_dostepu']);
    expect((await pobierz('pracownik', p)).error).toBeNull();
  });

  it('dostęp odebrany po zapisie pierwszego pliku: żadnego pliku nie da się pobrać, bo pierwszy wymienia tę firmę', async () => {
    const zdjecie = (firma: string, sciezka: string | null) =>
      ok(admin.from('expenses').update({ source_file_path: sciezka, source_file_mime: sciezka && 'image/jpeg' }).eq('tenant_id', firma));
    try {
      for (const f of [JAN, EWA]) await zdjecie(f, `tenants/${f}/expenses/k.jpg`);
      const p = await zlecona(wchodzi(JAN, EWA, SPOLKA));
      m.poZapisie = async () => { m.poZapisie = null; await dostep(SPOLKA, 'revoked'); };
      await runBiuroMonthPackage({ paczkaId: p }, ctx, 9000);
      expect((await paczka(p)).pliki.map((x) => x.nr)).toEqual([1, 2]);
      expect((await klienci(p)).map((k) => k.stan)).toEqual(['gotowy', 'gotowy', 'blad']);
      for (const nr of [1, 2]) expect((await pobierz('pracownik', p, nr)).error?.message).toBe('package_access_lost');
      const drugi = new ExcelJS.Workbook();
      await drugi.xlsx.load(rozpakuj(zapisane()[1]!.input.Body as Buffer).get('zestawienie.xlsx') as unknown as ArrayBuffer);
      expect(drugi.getWorksheet('Klienci')!.getCell('A4').value).toBe('Klient bez dostępu');
    } finally {
      for (const f of [JAN, EWA]) await zdjecie(f, null);
    }
  });

  it('po 24 godzinach pobrania nie ma, a sprzątanie usuwa dokładnie ten plik i zostawia wiersz', async () => {
    const p = await zlecona(wchodzi(JAN));
    await zloz(p);
    const swieza = await zlecona(wchodzi(JAN));
    await zloz(swieza);
    const gotowa = await paczka(p);
    // Termin ustala baza, a zapis zadania go nie zmienia.
    expect(Date.parse(gotowa.wygasa_o!) - Date.parse(gotowa.zakonczono_o!)).toBe(24 * 3600 * 1000);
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
    for (const kto of ['wspolpracownik', 'bez-kroku'] as const) await ok(sesje[kto].rpc('biuro_zamknij_paczke', { p_paczka: p }));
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
    const zacznij = (godzinTemu: number) =>
      ok(admin.from('biuro_paczki').update({ stan: 'trwa', utworzono_o: new Date(Date.now() - godzinTemu * 3600 * 1000).toISOString() }).eq('id', p));
    // Trzy próby po 4 godziny: to zadanie może jeszcze zapisać plik.
    await zacznij(13);
    expect(await zlecona(wchodzi(JAN))).toBe(p);
    await zacznij(25);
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

  it.each([['firmie z paczki', 'tenant_id'], ['osobie, która zleciła', 'user_id']])('po usuniętej %s wiersz zostaje z kluczami, a pobrania nie ma', async (_opis, kolumna) => {
    const p = await zlecona(wchodzi(JAN));
    await zloz(p);
    // Tyle zostawia ON DELETE SET NULL; samej firmy z wpisem w dzienniku baza nie da skasować (00052).
    const wiersz = kolumna === 'tenant_id' ? admin.from('biuro_paczki_klienci').update({ tenant_id: null }).eq('paczka_id', p) : admin.from('biuro_paczki').update({ user_id: null }).eq('id', p);
    await ok(wiersz);
    expect((await pobierz('pracownik', p)).error?.code).toBe('42501');
    expect((await paczka(p)).pliki).toHaveLength(1);
    await ok(admin.from('biuro_paczki').delete().eq('id', p));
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

describe.skipIf(!hasDatabase || !process.env.RLS_TEST_DATABASE_URL?.trim())('kolejka paczki biura na prawdziwym pg-boss', { timeout: 60_000 }, () => {
  const SCHEMAT = 'pgboss_paczka_biura';
  const KOLEJKA = 'biuro.month-package.requested';
  afterAll(async () => {
    const boss = await startBoss();
    await boss.getDb().executeSql(`DROP SCHEMA IF EXISTS ${SCHEMAT} CASCADE`);
    await stopBoss().catch(() => undefined);
    vi.unstubAllEnvs();
  });

  it('trzy wysłania naraz to jedno zadanie, także gdy ono już trwa; inne zlecenie i skończone nie przeszkadzają', async () => {
    vi.stubEnv('DATABASE_URL', getRlsTestDatabaseUrl());
    vi.stubEnv('JOBS_PGBOSS_SCHEMA', SCHEMAT);
    const boss = await startBoss();
    await ensureQueue(KOLEJKA);
    expect((await Promise.all([1, 2, 3].map(() => wyslijZadaniePaczki(uuid(700))))).sort()).toEqual([false, false, true]);
    expect(await wyslijZadaniePaczki(uuid(701))).toBe(true);
    const [zadanie] = await boss.fetch<{ paczkaId: string }>(KOLEJKA);
    expect(await wyslijZadaniePaczki(zadanie!.data.paczkaId)).toBe(false);
    await boss.complete(KOLEJKA, zadanie!.id);
    expect(await wyslijZadaniePaczki(zadanie!.data.paczkaId)).toBe(true);
  });
});
