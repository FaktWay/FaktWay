import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * Z-160: `scripts/ops/panel-biura.sh` razem z `panel-biura.sql` na prawdziwej bazie. Skrypt idzie
 * swoją drogą na produkcję, tylko `ssh` wykonuje polecenie na miejscu, a `docker` zamienia kontener
 * na psql z adresem bazy testowej. Lista migracji z `git ls-tree` też jest z atrapy.
 *
 * psql: `RLS_TEST_PSQL` (domyślnie `psql`).
 */

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim() &&
    process.env.RLS_TEST_DATABASE_URL?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment
  ? createClient(environment.url, environment.serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : (null as unknown as SupabaseClient);

const ROOT = process.cwd();
const MIGRACJE = readdirSync(join(ROOT, 'supabase/migrations')).filter((f) => /^\d{5}_.*\.sql$/.test(f));

const id = (n: number) => `00160160-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO, DEMO] = [id(1), id(2)];
/** Konto ma w niej tylko pracownik biura. */
const BEZ_KLIENTA = id(11);
const Z_KLIENTEM = id(12);
const CZESCIOWA = id(13);
const USUNIETA = id(14);
const POKAZOWA = id(15);
/** Nikt nie ustawiał jej pytań. */
const NIEUSTAWIONA = id(16);
const FIRMY = [BEZ_KLIENTA, Z_KLIENTEM, CZESCIOWA, USUNIETA, POKAZOWA, NIEUSTAWIONA];
const RODZAJE = ['expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle'];
const FLAGI = ['biuroEnabled', 'pytaniaKlientaEnabled'];
const KOD = 'ops.biuro.flags_changed';

let dir = '';
let flagiPrzed: Record<string, unknown>[] = [];
let start = '';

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
  const { data, error } = await admin.auth.admin.createUser({ email: adres, password: 'RlsPanelBiura2026Aa!', email_confirm: true });
  if (error || !data.user) throw error ?? new Error('createUser');
  return data.user.id;
}

function uruchom(args: string[], migracje: string[] = MIGRACJE) {
  writeFileSync(join(dir, 'migracje'), migracje.map((m) => `supabase/migrations/${m}\n`).join(''));
  const r = spawnSync('bash', [join(ROOT, 'scripts/ops/panel-biura.sh'), ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
      FAKTFLOW_INFRA_ENV: join(dir, 'infra.env'), FAKE_DIR: dir, FAKE_PATH: process.env.PATH ?? '',
      FAKE_PSQL: process.env.RLS_TEST_PSQL?.trim() || 'psql', FAKE_URL: getRlsTestDatabaseUrl(),
    },
  });
  return { status: r.status, stdout: r.stdout, wszystko: `${r.stdout}${r.stderr}` };
}

const flagi = async () =>
  (await ok(admin.from('global_feature_flags').select('flag, enabled, updated_by, note').in('flag', FLAGI).order('flag'))).data!;
const wlaczone = async () => Object.fromEntries((await flagi()).map((f) => [f.flag, f.enabled]));
const ustaw = async (flaga: string, enabled: boolean) => ok(admin.from('global_feature_flags').update({ enabled }).eq('flag', flaga));
const dziennik = async () =>
  (await ok(admin.from('audit_logs').select('tenant_id, user_id, entity_type, entity_id, metadata').eq('action', KOD).gte('created_at', start).order('created_at'))).data!;

async function sprzatnij() {
  await ok(admin.from('biura').delete().in('id', [BIURO, DEMO]));
  await ok(admin.from('flo_kind_flags').delete().in('tenant_id', FIRMY));
  await ok(admin.from('tenant_feature_flags').delete().in('tenant_id', FIRMY));
  await ok(admin.from('memberships').delete().in('organization_id', FIRMY));
}

describe.skipIf(!hasDatabase)('Z-160: panel-biura.sh na prawdziwej bazie', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'rls-panel-biura-'));
    mkdirSync(join(dir, 'bin'));
    const atrapa = (nazwa: string, linie: string[]) => {
      writeFileSync(join(dir, 'bin', nazwa), ['#!/usr/bin/env bash', ...linie, ''].join('\n'));
      chmodSync(join(dir, 'bin', nazwa), 0o755);
    };
    atrapa('ssh', ['exec bash -c "${@: -1}"']);
    // docker exec -i -e A -e B <kontener> psql -U postgres -d postgres <opcje>
    atrapa('docker', [
      'shift 2',
      'while [ "$1" = -e ]; do export "$2"; shift 2; done',
      '[ "$1 $2 $3 $4 $5 $6" = "pgc-test psql -U postgres -d postgres" ] || { echo "atrapa docker: $*" >&2; exit 97; }',
      'shift 6',
      'PATH=$FAKE_PATH exec $FAKE_PSQL "$@" "$FAKE_URL"',
    ]);
    atrapa('git', ['case "$*" in *fetch*) exit 0;; *ls-tree*) cat "$FAKE_DIR/migracje";; *) exit 1;; esac']);
    writeFileSync(join(dir, 'infra.env'), 'K=/nie/ma/klucza\nDB=db.example.test\nPGC=pgc-test\n');

    const [klient, pracownik] = [await konto('rls-panel-biura-klient@ksef-saas.test'), await konto('rls-panel-biura-pracownik@ksef-saas.test')];
    flagiPrzed = (await ok(admin.from('global_feature_flags').select('*').in('flag', [...FLAGI, 'killFloAgent']))).data!;
    await sprzatnij();
    await ok(admin.from('tenants').upsert(
      FIRMY.map((f, i) => ({ id: f, nip: '1234567890', name: `Firma 00160 nr ${i}`, deleted_at: f === USUNIETA ? '2026-11-01T10:00:00Z' : null })),
      { onConflict: 'id' },
    ));
    await ok(admin.from('users').upsert([{ id: klient, name: 'klient' }, { id: pracownik, name: 'pracownik' }], { onConflict: 'id' }));
    await ok(admin.from('memberships').insert([
      { organization_id: BEZ_KLIENTA, user_id: pracownik, role: 'accountant', status: 'active' },
      { organization_id: Z_KLIENTEM, user_id: klient, role: 'owner', status: 'active' },
      { organization_id: Z_KLIENTEM, user_id: pracownik, role: 'accountant', status: 'active' },
      { organization_id: CZESCIOWA, user_id: klient, role: 'owner', status: 'active' },
      { organization_id: NIEUSTAWIONA, user_id: klient, role: 'owner', status: 'active' },
    ]));
    await ok(admin.from('biura').insert([{ id: BIURO, nazwa: 'Biuro 00160', demo: false }, { id: DEMO, nazwa: 'Biuro Pokazowe 00160', demo: true }]));
    await ok(admin.from('biuro_pracownicy').insert({ biuro_id: BIURO, user_id: pracownik, rola: 'wlasciciel' }));
    await ok(admin.from('biuro_klienci').insert(
      FIRMY.map((f) => ({ biuro_id: f === POKAZOWA ? DEMO : BIURO, tenant_id: f, rodzaj: 'dzialalnosc' })),
    ));
    const rodzaje = (tenant_id: string, enabled: boolean, lista = RODZAJE) => lista.map((kind) => ({ tenant_id, kind, enabled, reason: 'test' }));
    await ok(admin.from('flo_kind_flags').insert([
      ...rodzaje(BEZ_KLIENTA, false), ...rodzaje(Z_KLIENTEM, true), ...rodzaje(CZESCIOWA, true, RODZAJE.slice(0, 2)),
    ]));
    await ok(admin.from('tenant_feature_flags').upsert({ tenant_id: Z_KLIENTEM, ksiegowosc_enabled: true }, { onConflict: 'tenant_id' }));
  }, 60_000);

  // Flagi są wspólne dla wszystkich plików testów bazy (a te biegną po kolei): każdy test zaczyna od wyłączonych.
  beforeEach(async () => {
    await ok(admin.from('global_feature_flags').upsert(
      [...FLAGI, 'killFloAgent'].map((flag) => ({ flag, enabled: false, updated_by: 'test', note: 'przed testem' })),
      { onConflict: 'flag' },
    ));
    start = (await ok(admin.from('global_feature_flags').upsert({ flag: 'killFloAgent', enabled: false, updated_at: new Date().toISOString() }, { onConflict: 'flag' }).select('updated_at').single())).data!.updated_at;
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    if (flagiPrzed.length) await ok(admin.from('global_feature_flags').upsert(flagiPrzed, { onConflict: 'flag' }));
    await sprzatnij();
    rmSync(dir, { recursive: true, force: true });
  });

  it('wlacz bez --tak niczego nie zmienia, a z --tak włącza obie flagi z jednym wpisem bez firmy', async () => {
    const podglad = uruchom(['wlacz']);
    expect(podglad.status, podglad.wszystko).toBe(0);
    expect(await wlaczone()).toEqual({ biuroEnabled: false, pytaniaKlientaEnabled: false });
    expect(await dziennik()).toEqual([]);

    const r = uruchom(['wlacz', '--tak']);
    expect(r.status, r.wszystko).toBe(0);
    expect(r.stdout).toContain('Panel biura i pytania do klienta: włączone\n');
    const po = await flagi();
    expect(po.map((f) => [f.flag, f.enabled, f.updated_by])).toEqual(FLAGI.map((f) => [f, true, 'operator: panel-biura.sh']));
    for (const f of po) expect(f.note).toMatch(/włączone razem skryptem panel-biura\.sh/);
    const wpis = {
      tenant_id: null, user_id: null, entity_type: 'global_feature_flag', entity_id: null,
      metadata: { wlaczone: true, poprzednio: { biuroEnabled: false, pytaniaKlientaEnabled: false }, source: 'panel-biura.sh' },
    };
    expect(await dziennik()).toEqual([wpis]);

    // Drugie takie samo uruchomienie zostawia flagi, notatki i dziennik bez zmian.
    const drugie = uruchom(['wlacz', '--tak']);
    expect(drugie.status, drugie.wszystko).toBe(0);
    expect(drugie.stdout).toContain('Obie flagi są już włączone');
    expect(await flagi()).toEqual(po);
    expect(await dziennik()).toEqual([wpis]);

    const wylacz = uruchom(['wylacz', '--tak']);
    expect(wylacz.status, wylacz.wszystko).toBe(0);
    expect(await wlaczone()).toEqual({ biuroEnabled: false, pytaniaKlientaEnabled: false });
    expect((await dziennik()).map((w) => w.metadata.wlaczone)).toEqual([true, false]);
    expect(uruchom(['wylacz', '--tak']).stdout).toContain('Obie flagi są już wyłączone');
    expect(await dziennik()).toHaveLength(2);
  }, 60_000);

  it.each([['wlacz', true], ['wylacz', false]])('jedna flaga zmieniona ręcznie: stan mówi „włączone niepełnie”, a %s --tak to wyrównuje', async (cmd, cel) => {
    await ustaw('biuroEnabled', true);
    expect(uruchom(['stan']).stdout).toContain('włączone niepełnie');
    const r = uruchom([cmd as string, '--tak']);
    expect(r.status, r.wszystko).toBe(0);
    expect(await wlaczone()).toEqual({ biuroEnabled: cel, pytaniaKlientaEnabled: cel });
    expect((await dziennik())[0]!.metadata.poprzednio).toEqual({ biuroEnabled: true, pytaniaKlientaEnabled: false });
  }, 60_000);

  it.each([
    ['brakująca migracja z repo', async () => {}, [...MIGRACJE, '99999_nowa.sql'], /brakuje migracji z repo: 99999\./],
    ['nieznana lista migracji', async () => {}, [], /Nie udało się odczytać listy migracji/],
    ['brak wiersza biuroEnabled', () => ok(admin.from('global_feature_flags').delete().eq('flag', 'biuroEnabled')), MIGRACJE, /Nie ma wiersza flagi biuroEnabled/],
    ['brak wiersza pytaniaKlientaEnabled', () => ok(admin.from('global_feature_flags').delete().eq('flag', 'pytaniaKlientaEnabled')), MIGRACJE, /Nie ma wiersza flagi pytaniaKlientaEnabled/],
    ['włączone killFloAgent', () => ustaw('killFloAgent', true), MIGRACJE, /killFloAgent, więc pytania do klienta by nie powstały/],
  ] as [string, () => Promise<unknown>, string[], RegExp][])('%s zatrzymuje włączenie z powodem, a wyłączenie działa', async (_opis, zepsuj, migracje, powod) => {
    await zepsuj();
    const przed = await flagi();
    const r = uruchom(['wlacz', '--tak'], migracje);
    expect(r.status).toBe(1);
    expect(r.wszystko).toMatch(powod);
    expect(await flagi()).toEqual(przed);
    expect(await dziennik()).toEqual([]);

    await ok(admin.from('global_feature_flags').update({ enabled: true }).in('flag', FLAGI));
    const wylacz = uruchom(['wylacz', '--tak'], migracje);
    expect(wylacz.status, wylacz.wszystko).toBe(0);
    expect(Object.values(await wlaczone())).toEqual(przed.map(() => false));
    expect(await dziennik()).toHaveLength(1);
  }, 60_000);

  it('stan wymienia firmy po id: bez konta klienta, z pytaniami nie w pełni włączonymi i z modułem składek', async () => {
    const r = uruchom(['stan']);
    expect(r.status, r.wszystko).toBe(0);
    const linie = r.stdout.split('\n');
    /** Wiersze pod tytułem, do następnego tytułu. */
    const pod = (tytul: RegExp) => {
      const od = linie.findIndex((l) => tytul.test(l));
      expect(od, r.stdout).toBeGreaterThan(-1);
      const dalej = linie.slice(od + 1);
      const koniec = dalej.findIndex((l) => !l.startsWith('    '));
      const wiersze = dalej.slice(0, koniec === -1 ? undefined : koniec).filter(Boolean);
      // Liczba przy tytule to liczba firm pod nim, także zero.
      expect(linie[od]).toMatch(new RegExp(`: ${wiersze.length}$`));
      return wiersze.map((l) => l.trim());
    };
    // Baza testów jest wspólna, więc liczą się tylko firmy tego pliku.
    const nasze = (wiersze: string[]) => wiersze.filter((w) => FIRMY.some((f) => w.startsWith(f)));
    expect(nasze(pod(/nikt nie ma konta/))).toEqual([BEZ_KLIENTA]);
    expect(nasze(pod(/pytania do klienta nie są włączone/))).toEqual([`${BEZ_KLIENTA} (wyłączone)`, `${CZESCIOWA} (ustawione częściowo)`, `${NIEUSTAWIONA} (nieustawione)`]);
    expect(nasze(pod(/włączony moduł składek/))).toEqual([Z_KLIENTEM]);
    await ok(admin.from('tenant_feature_flags').update({ ksiegowosc_enabled: false }).eq('tenant_id', Z_KLIENTEM));
    expect(uruchom(['stan']).stdout).not.toMatch(new RegExp(`moduł składek.*\\n {4}${Z_KLIENTEM}`));
    // Firma usunięta i firma biura demo się nie liczą, a nazw i NIP-ów nie ma nigdzie.
    expect(r.stdout).not.toContain(USUNIETA);
    expect(r.stdout).not.toContain(POKAZOWA);
    expect(r.stdout).not.toMatch(/Firma 00160|Biuro 00160|1234567890/);
  }, 60_000);
});
