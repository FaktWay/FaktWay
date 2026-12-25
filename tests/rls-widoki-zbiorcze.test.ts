import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient } from '@supabase/supabase-js';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';

/**
 * 00278: widoki zmaterializowane schematu `public` czyta tylko klucz serwisowy.
 * Lista idzie z katalogu bazy, więc obejmuje też widoki dodane później.
 */

const hasDatabase = Boolean(process.env.RLS_TEST_DATABASE_URL?.trim());
const WIDOKI = ['mv_tenant_dashboard_summary', 'mv_tenant_monthly_stats'];

interface Uprawnienie { widok: string; rola: string; czyta: boolean; zmienia: boolean }

describe.skipIf(!hasDatabase)('00278: uprawnienia widoków zmaterializowanych', () => {
  let boss: PgBoss;
  let uprawnienia: Uprawnienie[];

  beforeAll(async () => {
    boss = new PgBoss({ connectionString: getRlsTestDatabaseUrl(), schema: 'pgboss', schedule: false, supervise: false });
    await boss.start();
    const db = boss.getDb() as unknown as { executeSql(sql: string): Promise<{ rows: Uprawnienie[] }> };
    uprawnienia = (await db.executeSql(`
      SELECT c.relname AS widok, r.rola,
             has_table_privilege(r.rola, c.oid, 'SELECT') AS czyta,
             has_table_privilege(r.rola, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS zmienia
        FROM pg_catalog.pg_class AS c
        JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY['anon', 'authenticated', 'service_role']) AS r(rola)
       WHERE n.nspname = 'public' AND c.relkind = 'm'
       ORDER BY 1, 2`)).rows;
  }, 60_000);

  afterAll(async () => {
    await boss?.stop({ graceful: false, close: true });
  });

  it('role klienta nie mają do nich żadnych praw, a klucz serwisowy czyta', () => {
    // Widok dodany później też przechodzi tę kontrolę; tu tylko pewność, że lista z katalogu nie jest pusta.
    expect(uprawnienia.map((u) => u.widok)).toEqual(expect.arrayContaining(WIDOKI));
    const klient = uprawnienia.filter((u) => u.rola !== 'service_role');
    expect(klient.filter((u) => u.czyta || u.zmienia)).toEqual([]);
    expect(uprawnienia.filter((u) => u.rola === 'service_role' && !u.czyta)).toEqual([]);
  });

  it.each(WIDOKI)('%s: PostgREST odmawia roli klienta, a kluczowi serwisowemu odpowiada', async (widok) => {
    const { url, anonKey, serviceRoleKey } = getRlsTestEnvironment();
    const opcje = { auth: { persistSession: false, autoRefreshToken: false } };
    expect((await createClient(url, anonKey, opcje).from(widok).select('tenant_id')).error?.code).toBe('42501');
    expect((await createClient(url, serviceRoleKey, opcje).from(widok).select('tenant_id')).error).toBeNull();
  });
});
