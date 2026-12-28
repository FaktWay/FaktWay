import { PutObjectCommand } from '@aws-sdk/client-s3';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { czegoBrakuje } from '@/app/(dashboard)/biuro/klienci/_components/braki';
import { potwierdzKwotyProgramu, zatwierdzMiesiacKlienta } from '@/lib/biuro/kwoty-zapis';
import { czytajMiesiacKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { klienciPaczki, type KlientPaczkiRow, type PaczkaRow } from '@/lib/biuro/paczka-miesiaca';
import { kwotyDoZapisu } from '@/lib/biuro/zatwierdzenie';
import { FIRMY_DEMO, KONTO_EMAIL, KONTO_ID } from '@/lib/demo/biuro/dane';
import { stanDocelowy } from '@/lib/demo/biuro/dokumenty';
import type { JobContext } from '@/lib/jobs/registry';
import { uruchom, usunBiuroDemo } from '@/scripts/demo/biuro-demo';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';
import { dokumentyEkranu, klientFirmyZSesji, stanyBiura } from './helpers/stany-biura';

/**
 * Paczka miesiąca biura (Z-181) na danych pokazu: od stanu na liście, przez zatwierdzenie 31 działalności, do pliku ZIP.
 * Czas, rozmiar i liczby wypisuje w dzienniku przebiegu, a postęp zadania je podaje. Atrapą są magazyn, flaga i sesja.
 */

const m = vi.hoisted(() => ({ klient: null as unknown as (firma: string) => Promise<unknown>, zapisy: [] as unknown[] }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/server', async (oryginal) => ({ ...(await oryginal<object>()), createClientForOrg: (firma: string) => m.klient(firma) }));
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => {
  const modul = await oryginal<typeof import('@/lib/feature-flags/global-flags')>();
  return { ...modul, getGlobalFlagForExecution: async (flaga: Parameters<typeof modul.getGlobalFlagForExecution>[0]) => flaga === 'biuroEnabled' || modul.getGlobalFlagForExecution(flaga) };
});
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Config: () => ({ bucketName: 'faktury-rls' }),
  getR2Client: () => ({
    send: async (polecenie: unknown) => {
      if (!(polecenie instanceof PutObjectCommand)) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      m.zapisy.push(polecenie);
      return {};
    },
  }),
}));

import { runBiuroMonthPackage } from '@/lib/jobs/runners/biuro-month-package';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim() &&
    process.env.RLS_TEST_DATABASE_URL?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, { auth: { persistSession: false } })
  : (null as unknown as SupabaseClient);
const PASS = 'RlsPaczkaDemo2026Aa!';
const MIESIAC = '2026-11';
const TERAZ = new Date('2026-12-23T12:00:00Z');
const ctx = { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, attempt: 0 } as unknown as JobContext;

/** Foldery najwyższego poziomu z katalogu centralnego ZIP. */
function folderyZip(zip: Buffer): string[] {
  let cd = zip.readUInt32LE(zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 16);
  const foldery = new Set<string>();
  while (zip.readUInt32LE(cd) === 0x02014b50) {
    const dlugosc = zip.readUInt16LE(cd + 28);
    const nazwa = zip.subarray(cd + 46, cd + 46 + dlugosc).toString('utf8');
    if (nazwa.includes('/')) foldery.add(nazwa.split('/')[0]!);
    cd += 46 + dlugosc + zip.readUInt16LE(cd + 30) + zip.readUInt16LE(cd + 32);
  }
  return [...foldery];
}

describe.skipIf(!hasDatabase)('paczka miesiąca na danych pokazu', { timeout: 240_000 }, () => {
  let sesja: SupabaseClient;

  beforeAll(async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', environment!.url);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', environment!.serviceRoleKey);
    vi.stubEnv('DATABASE_URL', getRlsTestDatabaseUrl());
    vi.stubEnv('KSEF_ENV', 'test');
    vi.stubEnv('BIURO_DEMO_HASLO', PASS);
    vi.stubEnv('BIURO_DEMO_HASLO_KLIENTA', PASS);
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    await uruchom(['--miesiac', MIESIAC], TERAZ);
    sesja = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    const { error } = await sesja.auth.signInWithPassword({ email: KONTO_EMAIL, password: PASS });
    if (error) throw error;
    m.klient = await klientFirmyZSesji(sesja, environment!);
  }, 120_000);

  afterAll(async () => {
    if (!hasDatabase) return;
    await admin.from('biuro_paczki').delete().eq('user_id', KONTO_ID);
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    vi.unstubAllEnvs();
  }, 60_000);

  const lista = async () => {
    const { wiersze, stany } = await stanyBiura(sesja, MIESIAC, TERAZ);
    return klienciPaczki(wiersze, stany, czegoBrakuje);
  };

  it('po resecie wchodzi 12 spółek z 15, a po zatwierdzeniu także 31 działalności; plik ma folder każdego z nich', async () => {
    const spolki = new Set(FIRMY_DEMO.filter((f) => f.rodzaj === 'spolka').map((f) => f.id));
    const poResecie = (await lista()).filter((k) => k.powod === null);
    expect(poResecie).toHaveLength(12);
    expect(poResecie.every((k) => spolki.has(k.tenant_id))).toBe(true);

    for (const f of FIRMY_DEMO.filter((f, nr) => f.rodzaj === 'dzialalnosc' && stanDocelowy(nr) === 'gotowy')) {
      const wynik = await czytajMiesiacKlienta(f.id, MIESIAC, TERAZ);
      if (!wynik.ok) throw new Error(`${f.nazwa}: ${wynik.powod}`);
      const kwoty = await potwierdzKwotyProgramu(admin, { userId: KONTO_ID, tenantId: f.id, miesiac: MIESIAC }, kwotyDoZapisu(wynik.dane));
      if (!kwoty.ok) throw new Error(kwoty.powod);
      const zatwierdzenie = await zatwierdzMiesiacKlienta((await m.klient(f.id)) as SupabaseClient, f.id, MIESIAC, kwoty.kwoty, dokumentyEkranu(wynik.dane));
      expect(zatwierdzenie.ok, f.nazwa).toBe(true);
    }

    const klienci = await lista();
    expect(klienci.filter((k) => k.powod === null)).toHaveLength(43);
    const zlecenie = await sesja.rpc('biuro_zlec_paczke', { p_miesiac: `${MIESIAC}-01`, p_klienci: klienci });
    if (zlecenie.error) throw zlecenie.error;
    const paczkaId = (zlecenie.data as { paczka_id: string }[])[0]!.paczka_id;

    const start = Date.now();
    await runBiuroMonthPackage({ paczkaId }, ctx);
    const sekundy = (Date.now() - start) / 1000;

    const paczka = (await admin.from('biuro_paczki').select('*').eq('id', paczkaId).single()).data as PaczkaRow;
    const wiersze = (await admin.from('biuro_paczki_klienci').select('*').eq('paczka_id', paczkaId).order('lp')).data as KlientPaczkiRow[];
    expect(paczka).toMatchObject({ stan: 'gotowa', pliki: [{ nr: 1 }] });
    expect(wiersze.filter((k) => k.stan === 'gotowy')).toHaveLength(43);
    expect(wiersze.filter((k) => k.stan === 'pominiety')).toHaveLength(17);
    // Pokaz nie ma plików w magazynie: brak XML to jeden wiersz u klienta, a nie jeden na fakturę.
    for (const k of wiersze.filter((w) => w.stan === 'gotowy')) {
      expect(new Set(k.braki.map((b) => `${b.plik}|${b.powod}`)).size).toBe(k.braki.length);
      // Powód z numerem dokumentu dałby wiersz na każdą fakturę.
      expect(k.braki.filter((b) => b.plik === 'PDF').length, String(k.lp)).toBeLessThanOrEqual(1);
      expect(k.braki.filter((b) => b.plik === 'KPiR'), String(k.lp)).toEqual([]);
    }
    expect(wiersze.some((k) => k.braki.some((b) => b.plik === 'XML z KSeF' && b.liczba > 1))).toBe(true);
    expect(m.zapisy).toHaveLength(1);
    const zip = (m.zapisy[0] as PutObjectCommand).input.Body as Buffer;
    const nip = new Map(FIRMY_DEMO.map((f) => [f.id, f.nip]));
    expect(folderyZip(zip).map((f) => f.slice(-10)).sort()).toEqual(wiersze.filter((k) => k.stan === 'gotowy').map((k) => nip.get(k.tenant_id!)!).sort());

    const nazwy = new Map(FIRMY_DEMO.map((f) => [f.id, f.nazwa]));
    console.log(`[paczka demo] ${sekundy.toFixed(1)} s, ${(paczka.pliki[0]!.rozmiar! / 1024 / 1024).toFixed(1)} MB, dokumentów ${wiersze.reduce((n, k) => n + (k.dokumentow ?? 0), 0)}`);
    for (const k of wiersze) console.log(`[paczka demo] ${JSON.stringify([nazwy.get(k.tenant_id!), k.stan, k.powod, k.dokumentow, k.braki.map((b) => [b.plik, b.liczba, b.powod.slice(0, 60)])])}`);
  });
});
