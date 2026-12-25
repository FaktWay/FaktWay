import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getRlsTestDatabaseUrl } from './helpers/rls-environment';

/**
 * Z-084: `scripts/ops/ksef-historia.sh odblokuj` na prawdziwej bazie. Pozycja dawnego importu
 * z numerem „FV&#47;1” wraca jako naprawa z powiązaniem: bez niego klasyfikacja uznałaby
 * fakturę za „już w FaktWay” i zostawiła ją bez adnotacji na zawsze. Każda inna pozycja jest
 * pobierana od nowa, jak dotąd. SQL jest wycięty ze skryptu, więc test sprawdza to, co działa.
 *
 * psql: `RLS_TEST_PSQL` (domyślnie `psql`).
 */

const hasDatabase = Boolean(process.env.RLS_TEST_DATABASE_URL?.trim());
const databaseUrl = hasDatabase ? getRlsTestDatabaseUrl() : '';
const PSQL = (process.env.RLS_TEST_PSQL?.trim() || 'psql').split(/\s+/);

function sqlOdblokuj(): string {
  const skrypt = readFileSync(join(process.cwd(), 'scripts/ops/ksef-historia.sh'), 'utf8').split('\r').join('');
  const galaz = skrypt.slice(skrypt.indexOf('\n  odblokuj)\n'), skrypt.indexOf('\n  wznow)\n'));
  const [, sql] = /<<'SQL'\n([\s\S]+?)\nSQL\n/.exec(galaz) ?? [];
  if (!sql) throw new Error('Nie znaleziono SQL polecenia odblokuj w scripts/ops/ksef-historia.sh');
  return `${sql}\n`;
}

const ORG = '00840000-0000-4000-8000-00000000000a';
const INNA = '00840000-0000-4000-8000-00000000000b';
const NIP = '9480000014';
const fakturaId = (n: number) => `00840000-1111-4000-8000-${String(n).padStart(12, '0')}`;
const numerKsef = (n: number) => `${NIP}-20260910-${String(n).padStart(12, '0')}-00`;

let boss: PgBoss;

async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const { rows } = await boss.getDb().executeSql(text, params);
  return rows as T[];
}

function odblokuj(reason: string, tak: boolean) {
  const [cmd, ...prefix] = PSQL;
  const wynik = spawnSync(
    cmd!,
    [...prefix, '-X', '-q', '-v', `tenant=${ORG}`, '-v', 'env=test', '-v', `reason=${reason}`, '-v', `tak=${tak ? 1 : 0}`, '-f', '-', databaseUrl],
    { input: sqlOdblokuj(), encoding: 'utf8' },
  );
  if (wynik.error) throw wynik.error;
  expect(wynik.status, wynik.stderr).toBe(0);
}

/** Faktura w bazie i zablokowana pozycja dziennika, która na nią wskazuje. */
async function para(n: number, o: { numer?: string; origin?: string; ksef?: string; powod?: string; org?: string; srodowisko?: string } = {}) {
  const org = o.org ?? ORG;
  const numer = o.numer ?? `FV&#47;${n}`;
  await sql(
    `INSERT INTO public.invoices (
       id, tenant_id, direction, origin, internal_number, invoice_type, invoice_kind, issue_date, seller_nip, buyer_nip,
       gross_total, net_total, vat_total, currency, ksef_status, ksef_environment, ksef_number, fa3_data, seller_data, buyer_data)
     VALUES ($1, $2, 'outgoing', $3, $4::text, 'VAT', 'regular', '2026-09-10', '${NIP}', '1234567890',
       123, 100, 23, 'PLN', 'accepted', 'test', $5, '{}'::jsonb, '{"nip":"${NIP}"}', '{"nip":"1234567890"}')`,
    [fakturaId(n), org, o.origin ?? 'ksef_import', numer, o.ksef ?? numerKsef(n)],
  );
  await pozycja(n, { ...o, org, faktura: fakturaId(n) });
}

async function pozycja(n: number, o: { powod?: string; org?: string; srodowisko?: string; faktura?: string | null } = {}) {
  await sql(
    `INSERT INTO public.ksef_history_items (
       tenant_id, environment, direction, ksef_number, invoice_number, issue_date, status, reason_code, detail, attempts, invoice_id, resolved_at)
     VALUES ($1, $2, 'outgoing', $3, $4, '2026-09-10', 'blocked', $5, 'plik: inny numer', 3, $6, now())`,
    [o.org ?? ORG, o.srodowisko ?? 'test', numerKsef(n), `FV/${n}`, o.powod ?? 'metadata_mismatch', o.faktura ?? null],
  );
}

async function stan(n: number, org = ORG) {
  const [r] = await sql(
    'SELECT status, reason_code, invoice_id, attempts, detail FROM public.ksef_history_items WHERE tenant_id = $1 AND ksef_number = $2',
    [org, numerKsef(n)],
  );
  return r;
}

const NAPRAWA = (n: number) => ({ status: 'pending', reason_code: 'repair_content', invoice_id: fakturaId(n), attempts: 0, detail: null });
const OD_NOWA = { status: 'pending', reason_code: null, invoice_id: null, attempts: 0, detail: null };
const BEZ_ZMIAN = { status: 'blocked', reason_code: 'metadata_mismatch', attempts: 3 };

async function cleanup() {
  // Wyzwalacze blokują usuwanie przyjętych faktur: baza testowa, rola replica.
  await boss.getDb().executeSql(
    `BEGIN;
     SET LOCAL session_replication_role = replica;
     DELETE FROM public.audit_logs WHERE tenant_id IN ('${ORG}', '${INNA}');
     DELETE FROM public.ksef_history_items WHERE tenant_id IN ('${ORG}', '${INNA}');
     DELETE FROM public.invoices WHERE tenant_id IN ('${ORG}', '${INNA}');
     COMMIT;`,
  );
}

describe.skipIf(!hasDatabase)('Z-084: ksef-historia.sh odblokuj', () => {
  beforeAll(async () => {
    boss = new PgBoss({ connectionString: databaseUrl, schema: 'pgboss', schedule: false, supervise: false });
    await boss.start();
    await sql(`INSERT INTO public.tenants (id, nip, name) VALUES ($1, '${NIP}', 'Firma Z-084'), ($2, '9480000021', 'Inna Z-084') ON CONFLICT (id) DO NOTHING`, [ORG, INNA]);
  });

  beforeEach(cleanup);

  afterAll(async () => {
    if (!hasDatabase) return;
    await cleanup();
    await sql('DELETE FROM public.tenants WHERE id IN ($1, $2)', [ORG, INNA]);
    await boss.stop({ graceful: false, close: true });
  });

  it('dawny import z „&#” w numerze wraca jako naprawa z powiązaniem, z audytem', async () => {
    await para(1);
    await para(2, { numer: 'FV&#x2F;2' });
    odblokuj('metadata_mismatch', true);
    expect(await stan(1)).toMatchObject(NAPRAWA(1));
    expect(await stan(2)).toMatchObject(NAPRAWA(2));
    const audyt = await sql<{ metadata: Record<string, unknown> }>("SELECT metadata FROM public.audit_logs WHERE tenant_id = $1 AND action = 'ksef.history.operator'", [ORG]);
    expect(audyt).toHaveLength(1);
    expect(audyt[0]!.metadata).toMatchObject({ command: 'odblokuj', reason: 'metadata_mismatch', rows: 2 });
  });

  it('Z-108: numer poprawiony już w bazie też wraca jako naprawa, ale tylko równy numerowi z KSeF', async () => {
    await para(12, { numer: 'FV/12' });
    await para(13, { numer: 'FV/inny' });
    for (const n of [12, 13]) {
      await sql(`UPDATE public.invoices SET fa3_data = '{"import":{"dawnyNumer":{"numer":"FV&#47;${n}","od":"2026-12-24T04:20:00.000Z"}}}' WHERE id = $1`, [fakturaId(n)]);
    }
    odblokuj('metadata_mismatch', true);
    expect(await stan(12)).toMatchObject(NAPRAWA(12));
    expect(await stan(13)).toMatchObject(OD_NOWA);
  });

  it('każda inna pozycja jest pobierana od nowa', async () => {
    await para(3, { numer: 'FV/3' });
    await para(4, { origin: 'file_import' });
    await para(5, { ksef: numerKsef(500) });
    await pozycja(6);
    odblokuj('metadata_mismatch', true);
    for (const n of [3, 4, 5, 6]) expect(await stan(n), `pozycja ${n}`).toMatchObject(OD_NOWA);
  });

  it('repair_failed zostaje naprawą także przy zwykłym numerze', async () => {
    await para(7, { numer: 'FV/7', powod: 'repair_failed' });
    odblokuj('repair_failed', true);
    expect(await stan(7)).toMatchObject(NAPRAWA(7));
  });

  it('podgląd, inna firma, inne środowisko i inny powód: bez zmian', async () => {
    await para(8);
    odblokuj('metadata_mismatch', false);
    expect(await stan(8)).toMatchObject(BEZ_ZMIAN);
    await para(9, { org: INNA });
    await para(10, { srodowisko: 'production' });
    odblokuj('metadata_mismatch', true);
    expect(await stan(8)).toMatchObject(NAPRAWA(8));
    expect(await stan(9, INNA)).toMatchObject(BEZ_ZMIAN);
    expect(await stan(10)).toMatchObject(BEZ_ZMIAN);
    await para(11);
    odblokuj('parse_failed', true);
    expect(await stan(11)).toMatchObject(BEZ_ZMIAN);
  });
});
