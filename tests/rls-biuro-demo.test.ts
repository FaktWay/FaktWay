import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { zalozBiuroDemo } from '@/lib/demo/biuro/zalozenie';
import { uruchom, usunBiuroDemo } from '@/scripts/demo/biuro-demo';
import { BIURO_ID, FIRMY_DEMO, KONTO_EMAIL, KONTO_ID, PRACOWNICY_DEMO, PROFIL_OD } from '@/lib/demo/biuro/dane';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';

/** Z-005 na prawdziwej bazie: zakładanie, ponowienie i usunięcie biura demo. */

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

const PASS = 'RlsBiuroDemoPass2026Aa!';
const OBCE_BIURO = '00500500-0000-4000-8000-00000000000a';
const OBCA_FIRMA = '00500500-0000-4000-8000-000000000001';
const FIRMY = FIRMY_DEMO.map((f) => f.id);

async function wiersze(tabela: string, kolumny: string, kolumna: string, wartosci: string[]) {
  const { data, error } = await admin.from(tabela).select(kolumny).in(kolumna, wartosci);
  if (error) throw new Error(`${tabela}: ${error.message}`);
  return data as unknown as Record<string, unknown>[];
}

/** Cały stan biura demo bez dat, uporządkowany, do porównania przed i po. */
async function stan() {
  const lista = async (...a: Parameters<typeof wiersze>) => (await wiersze(...a)).map((w) => JSON.stringify(w)).sort();
  return {
    biura: await lista('biura', 'id, nazwa, demo', 'id', [BIURO_ID]),
    pracownicy: await lista('biuro_pracownicy', 'id, user_id, rola', 'biuro_id', [BIURO_ID]),
    klienci: await lista('biuro_klienci', 'id, tenant_id, rodzaj, osoba', 'biuro_id', [BIURO_ID]),
    firmy: await lista('tenants', 'id, nip, name', 'id', FIRMY),
    profile: await lista('tax_profiles', 'id, tenant_id, forma, stawka_domyslna', 'tenant_id', FIRMY),
    dostep: await lista('memberships', 'id, organization_id, role, status', 'user_id', [KONTO_ID]),
  };
}

const zaloz = (nazwa?: string) => zalozBiuroDemo(admin, { nazwa });
const usun = () => usunBiuroDemo(getRlsTestDatabaseUrl());
/** Sprzątanie testu: także po przerwanym przebiegu z firmą dopisaną. */
const usunWszystko = () => usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });

async function usunObce() {
  await admin.from('biura').delete().eq('id', OBCE_BIURO);
  await admin.from('tenants').delete().eq('id', OBCA_FIRMA);
}

describe.skipIf(!hasDatabase)('biuro demo na prawdziwej bazie', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    process.env.BIURO_DEMO_HASLO = PASS;
    process.env.BIURO_DEMO_HASLO_KLIENTA = PASS;
    await usunWszystko();
    await usunObce();
    const zapisy = [
      await admin.from('biura').insert({ id: OBCE_BIURO, nazwa: 'Biuro obce', demo: true }),
      await admin.from('tenants').insert({ id: OBCA_FIRMA, nip: '9480000050', name: 'Firma spoza demo' }),
      await admin.from('biuro_klienci').insert({ biuro_id: OBCE_BIURO, tenant_id: OBCA_FIRMA, rodzaj: 'spolka' }),
    ];
    for (const { error } of zapisy) if (error) throw error;
  }, 60_000);

  afterAll(async () => {
    if (!hasDatabase) return;
    await usunWszystko();
    await usunObce();
    delete process.env.BIURO_DEMO_HASLO;
    delete process.env.BIURO_DEMO_HASLO_KLIENTA;
  }, 60_000);

  it('zakłada 1 biuro, 60 firm 25/12/8/15, 60 dostępów księgowego i trzy osoby w biurze', async () => {
    await zaloz();
    const biura = await wiersze('biura', 'nazwa, demo', 'id', [BIURO_ID]);
    expect(biura).toEqual([{ nazwa: 'Biuro Demo', demo: true }]);
    const sklad = await wiersze('biuro_pracownicy', 'user_id, rola', 'biuro_id', [BIURO_ID]);
    expect(sklad).toHaveLength(3);
    expect(sklad).toEqual(expect.arrayContaining([{ user_id: KONTO_ID, rola: 'wlasciciel' }, ...PRACOWNICY_DEMO.map((o) => ({ user_id: o.id, rola: 'pracownik' }))]));

    const klienci = await wiersze('biuro_klienci', 'tenant_id, rodzaj', 'biuro_id', [BIURO_ID]);
    const forma = new Map((await wiersze('tax_profiles', 'tenant_id, forma', 'tenant_id', FIRMY)).map((p) => [p.tenant_id, p.forma]));
    const podzial: Record<string, number> = {};
    for (const k of klienci) {
      const grupa = `${k.rodzaj}/${forma.get(k.tenant_id) ?? 'brak'}`;
      podzial[grupa] = (podzial[grupa] ?? 0) + 1;
    }
    expect(podzial).toEqual({ 'dzialalnosc/ryczalt': 25, 'dzialalnosc/skala': 12, 'dzialalnosc/liniowy': 8, 'spolka/brak': 15 });

    expect(await wiersze('tenants', 'id', 'id', FIRMY)).toHaveLength(60);
    const dostep = await wiersze('memberships', 'organization_id, role, status', 'user_id', [KONTO_ID]);
    expect(dostep.map((d) => d.organization_id).sort()).toEqual([...FIRMY].sort());
    expect(dostep.every((d) => d.role === 'accountant' && d.status === 'active')).toBe(true);
  });

  it('trzy osoby prowadzą 20, 20 i 15 firm, a 5 jest bez osoby; ponowne uruchomienie przywraca podział, dostęp i widok (Z-180)', async () => {
    const podzial = async () => {
      const ile = new Map<unknown, number>();
      for (const k of await wiersze('biuro_klienci', 'osoba', 'biuro_id', [BIURO_ID])) ile.set(k.osoba, (ile.get(k.osoba) ?? 0) + 1);
      return [KONTO_ID, ...PRACOWNICY_DEMO.map((o) => o.id), null].map((o) => ile.get(o) ?? 0);
    };
    expect(await podzial()).toEqual([20, 20, 15, 5]);
    const przed = await stan();

    // Na pokazie: ktoś przepisał firmy, jednej osobie odebrano dostęp, a widok został na „Moi”.
    const { error } = await admin.from('biuro_klienci').update({ osoba: KONTO_ID }).in('tenant_id', FIRMY.slice(0, 30));
    expect(error).toBeNull();
    expect((await admin.from('memberships').update({ status: 'revoked' }).eq('user_id', PRACOWNICY_DEMO[0].id)).error).toBeNull();
    expect((await admin.from('users').update({ biuro_widok: 'moi' }).eq('id', KONTO_ID)).error).toBeNull();
    expect(await podzial()).not.toEqual([20, 20, 15, 5]);

    await zaloz();
    expect(await stan()).toEqual(przed);
    expect(await podzial()).toEqual([20, 20, 15, 5]);
    expect(await wiersze('memberships', 'status', 'user_id', PRACOWNICY_DEMO.map((o) => o.id))).toEqual(Array.from({ length: 120 }, () => ({ status: 'active' })));
    expect(await wiersze('users', 'biuro_widok', 'id', [KONTO_ID])).toEqual([{ biuro_widok: null }]);
  });

  it('firmy są powiązane z biurem przed rokiem pokazu, także te z biura założonego wcześniej (Z-121)', async () => {
    const dni = async () => (await wiersze('biuro_klienci', 'created_at', 'biuro_id', [BIURO_ID])).map((k) => new Date(String(k.created_at)).toISOString().slice(0, 10));
    const dawne = await admin.from('biuro_klienci').update({ created_at: '2026-12-20T10:00:00Z' }).eq('biuro_id', BIURO_ID);
    expect(dawne.error).toBeNull();
    await zaloz();
    const po = await dni();
    expect(po).toHaveLength(60);
    expect(po.every((d) => d < PROFIL_OD)).toBe(true);
  });

  it('po zalogowaniu konto widzi 60 firm w „Moi klienci”', async () => {
    const sesja = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false } });
    const logowanie = await sesja.auth.signInWithPassword({ email: KONTO_EMAIL, password: PASS });
    expect(logowanie.error).toBeNull();
    const { data, error } = await sesja.rpc('my_organizations_summary', { p_ksef_environment: 'test' });
    expect(error).toBeNull();
    expect(data).toHaveLength(60);
  });

  it('drugie uruchomienie nic nie powiela, a nazwę zmienia tylko --nazwa', async () => {
    const przed = await stan();
    await zaloz();
    expect(await stan()).toEqual(przed);

    await zaloz('Biuro Próbne');
    await zaloz();
    expect(await stan()).toEqual({ ...przed, biura: [JSON.stringify({ id: BIURO_ID, nazwa: 'Biuro Próbne', demo: true })] });
  });

  it('ponowienie uzupełnia przerwane zakładanie', async () => {
    const { error } = await admin.from('tenants').delete().in('id', FIRMY.slice(40));
    expect(error).toBeNull();
    await zaloz();
    const s = await stan();
    expect([s.firmy.length, s.dostep.length, s.klienci.length, s.profile.length]).toEqual([60, 60, 60, 45]);
  });

  it('bez znacznika demo nie zakłada i nie usuwa', async () => {
    await admin.from('biura').update({ demo: false }).eq('id', BIURO_ID);
    try {
      const przed = await stan();
      await expect(zaloz('Inna nazwa')).rejects.toThrow('nie ma znacznika demo');
      await expect(usun()).rejects.toThrow('nie ma znacznika demo');
      expect(await stan()).toEqual(przed);
    } finally {
      await admin.from('biura').update({ demo: true }).eq('id', BIURO_ID);
    }
  });

  it.each([' ', 'A', '...', 'x'.repeat(121)])('zła nazwa %j: odmowa przed zapisem', async (nazwa) => {
    const przed = await stan();
    await expect(zaloz(nazwa)).rejects.toThrow('Nazwa biura musi mieć');
    expect(await stan()).toEqual(przed);
  });

  it('--reset przy fakturze w kolejce do KSeF nazywa firmę i fakturę i niczego nie usuwa', async () => {
    const id = '00500500-0000-4000-8000-0000000000f1';
    const { error } = await admin.from('invoices').insert({
      id, tenant_id: FIRMY[0], direction: 'outgoing', internal_number: 'FV/DEMO/1', invoice_type: 'VAT', ksef_status: 'draft',
      issue_date: '2026-12-01', net_total: 100, vat_total: 23, gross_total: 123, fa3_data: {}, seller_data: {}, buyer_data: {},
    });
    expect(error).toBeNull();
    const przed = await stan();
    expect((await admin.from('invoices').update({ ksef_status: 'queued' }).eq('id', id)).error).toBeNull();
    try {
      await expect(usun()).rejects.toThrow('Firma „Kawiarnia Morelin” ma fakturę FV/DEMO/1');
      expect(await stan()).toEqual(przed);
    } finally {
      await admin.from('invoices').update({ ksef_status: 'draft' }).eq('id', id);
    }
    expect((await admin.from('invoices').select('ksef_status').eq('id', id).single()).data).toEqual({ ksef_status: 'draft' });
  });

  it('--reset przy danych konta demo w obcej firmie podaje tabelę i niczego nie usuwa', async () => {
    const { error } = await admin.from('expense_inbox_mailboxes').insert({ tenant_id: OBCA_FIRMA, token: 'demabdemabdemabdemab', owner_id: KONTO_ID });
    expect(error).toBeNull();
    try {
      const przed = await stan();
      await expect(usun()).rejects.toThrow('expense_inbox_mailboxes.owner_id');
      expect(await stan()).toEqual(przed);
    } finally {
      await admin.from('expense_inbox_mailboxes').delete().eq('tenant_id', OBCA_FIRMA);
    }
  });

  it('--reset przy firmie dopisanej ręcznie odmawia, a z --takze-dopisane usuwa ją razem z biurem', async () => {
    const dopisana = '00500500-0000-4000-8000-000000000002';
    const zapisy = [
      await admin.from('tenants').insert({ id: dopisana, nip: '9480000067', name: 'Firma dopisana' }),
      await admin.from('biuro_klienci').insert({ biuro_id: BIURO_ID, tenant_id: dopisana, rodzaj: 'spolka' }),
    ];
    for (const { error } of zapisy) expect(error).toBeNull();
    const przed = await stan();
    await expect(usun()).rejects.toThrow('Firma dopisana');
    expect(await stan()).toEqual(przed);

    expect(await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true })).toEqual({ firmy: 61, logo: null });
    expect(await wiersze('tenants', 'id', 'id', [dopisana, OBCA_FIRMA])).toEqual([{ id: OBCA_FIRMA }]);
    await zaloz();
  });

  it('--logo zapisuje plik i klucz, nowe logo kasuje stary plik, a --reset ostatni', async () => {
    const katalog = mkdtempSync(path.join(tmpdir(), 'biuro-demo-logo-'));
    const pliki = new Set<string>();
    const magazyn = createServer((req, res) => {
      const klucz = decodeURIComponent(new URL(req.url!, 'http://x').pathname).replace(/^\/demo\//, '');
      req.resume().on('end', () => {
        if (req.method === 'PUT') pliki.add(klucz);
        if (req.method === 'DELETE') pliki.delete(klucz);
        res.writeHead(req.method === 'DELETE' ? 204 : 200).end();
      });
    });
    await new Promise<void>((ok) => magazyn.listen(0, '127.0.0.1', ok));
    const { port } = magazyn.address() as { port: number };
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', environment!.url);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', environment!.serviceRoleKey);
    vi.stubEnv('DATABASE_URL', getRlsTestDatabaseUrl());
    for (const nazwa of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME']) vi.stubEnv(nazwa, 'demo');
    vi.stubEnv('R2_ENDPOINT', `http://127.0.0.1:${port}`);
    vi.stubEnv('R2_FORCE_PATH_STYLE', 'true');
    const klucz = async () => (await wiersze('biura', 'logo_storage_key', 'id', [BIURO_ID]))[0]!.logo_storage_key as string;
    const logo = async (nazwa: string, background: string) => {
      const plik = path.join(katalog, nazwa);
      writeFileSync(plik, await sharp({ create: { width: 64, height: 32, channels: 3, background } }).png().toBuffer());
      await uruchom(['--logo', plik]);
      return klucz();
    };
    try {
      const pierwsze = await logo('a.png', 'red');
      expect([...pliki]).toEqual([pierwsze]);
      expect(await logo('a.png', 'red')).toBe(pierwsze);
      expect([...pliki]).toEqual([pierwsze]);
      const drugie = await logo('b.png', 'blue');
      expect(drugie).not.toBe(pierwsze);
      expect([...pliki]).toEqual([drugie]);

      const zly = path.join(katalog, 'zly.png');
      writeFileSync(zly, 'to nie obraz');
      await expect(uruchom(['--logo', zly])).rejects.toThrow('Logo:');
      expect(await klucz()).toBe(drugie);

      vi.stubEnv('R2_ENDPOINT', 'https://pliki.faktway.pl');
      await expect(uruchom(['--logo', path.join(katalog, 'a.png')])).rejects.toThrow('wskazuje produkcję');
      expect(await klucz()).toBe(drugie);
      vi.stubEnv('R2_ENDPOINT', `http://127.0.0.1:${port}`);

      expect(await uruchom(['--reset'])).toContain('firmy (60)');
      expect([...pliki]).toEqual([]);

      // Reset bez ustawień magazynu: dane znikają, a skrypt podaje klucz pliku, który został.
      await zaloz();
      const trzecie = await logo('a.png', 'red');
      vi.stubEnv('R2_ACCOUNT_ID', '');
      const bledy = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await uruchom(['--reset'])).toContain('firmy (60)');
      expect(bledy.mock.calls.flat().join(' ')).toContain(trzecie);
      bledy.mockRestore();
      await zaloz();
    } finally {
      vi.unstubAllEnvs();
      magazyn.close();
      rmSync(katalog, { recursive: true, force: true });
    }
  });

  it('--reset usuwa biuro demo także z wpisami dziennika, a obce biuro i firmę zostawia', async () => {
    // Taki wpis zostawia logowanie; bez flagi czyszczenia blokuje usunięcie firmy (00052).
    const wpis = await admin.from('audit_logs').insert({ tenant_id: FIRMY[0], user_id: KONTO_ID, action: 'auth.login' });
    expect(wpis.error).toBeNull();

    expect(await usun()).toEqual({ firmy: 60, logo: null });

    expect(await stan()).toEqual({ biura: [], pracownicy: [], klienci: [], firmy: [], profile: [], dostep: [] });
    expect((await admin.auth.admin.getUserById(KONTO_ID)).data.user).toBeNull();
    expect(await wiersze('audit_logs', 'id', 'tenant_id', FIRMY)).toEqual([]);
    expect(await wiersze('tenants', 'name', 'id', [OBCA_FIRMA])).toEqual([{ name: 'Firma spoza demo' }]);
    expect(await wiersze('biuro_klienci', 'tenant_id', 'biuro_id', [OBCE_BIURO])).toEqual([{ tenant_id: OBCA_FIRMA }]);

    // Drugi reset i ponowne założenie działają od zera.
    expect(await usun()).toEqual({ firmy: 0, logo: null });
    await zaloz();
    expect((await stan()).firmy).toHaveLength(60);
  });
});
