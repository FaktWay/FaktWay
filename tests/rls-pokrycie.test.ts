import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getRlsTestDatabaseUrl } from './helpers/rls-environment';

/**
 * Etap 0, B6 (`docs/budowa/etap-0.md`, zła zmiana nr 6): nowa tabela bez RLS
 * zatrzymuje CI. Po `supabase migration up` każda tabela w schematach, które
 * widzi PostgREST (`[api] schemas` w `supabase/config.toml`), i w schematach
 * tworzonych przez nasze migracje (`CREATE SCHEMA`) ma włączony RLS
 * (`pg_class.relrowsecurity`). Ta sama myśl co
 * `scripts/security/sql/01-rls-pokrycie.sql` na produkcji, tylko jako bramka.
 *
 * Co liczy się jako tabela:
 *  - `relkind = 'r'`: zwykła tabela, także partycja (`relispartition`).
 *    Partycja NIE dziedziczy RLS po rodzicu, a da się ją czytać wprost,
 *    z pominięciem polityk rodzica, więc każda partycja potrzebuje własnego
 *    `ENABLE ROW LEVEL SECURITY` i polityk;
 *  - `relkind = 'p'`: tabela partycjonowana (rodzic), polityki rodzica działają
 *    przy zapytaniach przez rodzica.
 *  - `relkind = 'f'`: tabela obca. PostgREST ją wystawia, a RLS się na niej
 *    nie włączy, więc każda musi być w `WYJATKI` z powodem (dziś żadnej nie ma).
 * Widoki (`v`, `m`) RLS nie mają; ich ryzyko opisuje plik 01 w sekcji 1.3.
 *
 * Tylko odczyt katalogu, bez danych. Wyjątki są jawne i z powodem
 * (`WYJATKI` niżej); wyjątek, który przestał być potrzebny, też barwi test
 * na czerwono, żeby lista nie obrastała martwymi wpisami.
 */

/**
 * Tabele, które celowo nie mają RLS, z powodem. Klucz: `schemat.tabela`.
 * Dziś pusta: każda tabela z migracji ma RLS. Wpis tylko z uzasadnieniem
 * (np. tabela bez danych firm, do której rola `anon` i `authenticated` nie ma
 * żadnych uprawnień) i za zgodą właściciela.
 */
const WYJATKI: Readonly<Record<string, string>> = {};

const REPO = process.cwd();

/** `[api] schemas` z `supabase/config.toml`: schematy, które PostgREST wystawia. */
function schematyApi(configToml: string): string[] {
  const linie = configToml.split(/\r?\n/);
  const start = linie.findIndex((l) => l.trim() === '[api]');
  if (start < 0) throw new Error('supabase/config.toml: brak sekcji [api]');
  const koniec = linie.findIndex((l, i) => i > start && /^\s*\[/.test(l));
  const sekcja = linie.slice(start + 1, koniec < 0 ? undefined : koniec).join('\n');
  const linia = /^\s*schemas\s*=\s*\[([^\]]*)\]/m.exec(sekcja);
  if (!linia) throw new Error('supabase/config.toml: brak `schemas = [...]` w sekcji [api]');
  const schematy = [...linia[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  if (schematy.length === 0) throw new Error('supabase/config.toml: pusta lista `schemas` w sekcji [api]');
  return schematy;
}

/** Schematy tworzone przez migracje z repo (`CREATE SCHEMA [IF NOT EXISTS] nazwa`). */
function schematyZMigracji(pliki: Array<{ nazwa: string; sql: string }>): string[] {
  const wynik = new Set<string>();
  for (const { sql } of pliki) {
    const bezKomentarzy = sql.replace(/--[^\n]*/g, '');
    for (const m of bezKomentarzy.matchAll(/\bCREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z_][\w$]*)"?/gi)) {
      wynik.add(m[1].toLowerCase());
    }
  }
  return [...wynik].sort();
}

function sprawdzaneSchematy(): string[] {
  const api = schematyApi(readFileSync(join(REPO, 'supabase/config.toml'), 'utf8'));
  const katalog = join(REPO, 'supabase/migrations');
  const pliki = readdirSync(katalog)
    .filter((nazwa) => nazwa.endsWith('.sql'))
    .map((nazwa) => ({ nazwa, sql: readFileSync(join(katalog, nazwa), 'utf8') }));
  return [...new Set([...api, ...schematyZMigracji(pliki)])].sort();
}

const hasDatabase = Boolean(process.env.RLS_TEST_DATABASE_URL?.trim());
/** Przebieg `pnpm test:rls`: `tests/setup-rls.ts` wymaga tego potwierdzenia, więc jest tylko tam. */
const wPrzebieguRls = process.env.RLS_TEST_ALLOW_DESTRUCTIVE === 'isolated-local-database';

interface SqlRunner {
  executeSql(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

describe('B6: pokrycie RLS, warunki przebiegu', () => {
  it('w przebiegu RLS (pnpm test:rls) baza do sprawdzenia jest podana, więc test nie jest pomijany po cichu', () => {
    // Poza `pnpm test:rls` (zwykłe `pnpm vitest run`) zestaw z bazą jest widocznie
    // pominięty. W przebiegu RLS brak RLS_TEST_DATABASE_URL to błąd konfiguracji
    // CI, a nie zielone światło.
    expect(
      !wPrzebieguRls || hasDatabase,
      'Przebieg RLS bez RLS_TEST_DATABASE_URL: sprawdzenie pokrycia RLS by nie ruszyło. Ustaw zmienną w scripts/ci/rls-local.sh.',
    ).toBe(true);
  });

  it('lista schematów do sprawdzenia zawiera public i schematy z migracji', () => {
    const schematy = sprawdzaneSchematy();
    expect(schematy).toContain('public');
    expect(schematy).toContain('ops');
  });
});

let boss: PgBoss;
const db = () => boss.getDb() as unknown as SqlRunner;

describe.skipIf(!hasDatabase)('B6: każda tabela widoczna dla API ma włączony RLS', () => {
  beforeAll(async () => {
    boss = new PgBoss({ connectionString: getRlsTestDatabaseUrl(), schema: 'pgboss', schedule: false, supervise: false });
    await boss.start();
  }, 60_000);

  afterAll(async () => {
    await boss?.stop({ graceful: false, close: true });
  });

  it('żadnej tabeli bez RLS poza jawnymi wyjątkami, a każdy wyjątek jest nadal potrzebny', async () => {
    const schematy = sprawdzaneSchematy();

    const { rows: istniejace } = await db().executeSql(
      'SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = ANY($1::text[])',
      [schematy],
    );
    const brakujace = schematy.filter((s) => !istniejace.some((r) => r.nspname === s));
    expect(brakujace, 'schematy z config.toml albo migracji, których nie ma w bazie').toEqual([]);

    const { rows } = await db().executeSql(
      `SELECT n.nspname AS schemat, c.relname AS tabela, c.relkind AS rodzaj,
              c.relispartition AS partycja, c.relrowsecurity AS rls
         FROM pg_catalog.pg_class AS c
         JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1::text[])
          AND c.relkind IN ('r', 'p', 'f')
        ORDER BY 1, 2`,
      [schematy],
    );

    // Ochrona przed fałszywą zielenią: zapytanie, które nic nie znajduje (zły
    // schemat, pusta baza bez migracji), nie może przejść jako „wszystko ma RLS”.
    const nazwy = new Set(rows.map((r) => `${String(r.schemat)}.${String(r.tabela)}`));
    expect(rows.length, 'za mało tabel: czy migracje są wgrane?').toBeGreaterThan(50);
    expect(nazwy.has('public.tenants') && nazwy.has('public.invoices'), 'brak public.tenants albo public.invoices').toBe(true);

    const bezRls = rows
      .filter((r) => r.rls !== true)
      .map((r) => ({
        nazwa: `${String(r.schemat)}.${String(r.tabela)}`,
        opis:
          r.partycja === true
            ? 'partycja'
            : r.rodzaj === 'p'
              ? 'tabela partycjonowana'
              : r.rodzaj === 'f'
                ? 'tabela obca (RLS niemożliwy, tylko wyjątek z powodem albo usunięcie)'
                : 'tabela',
      }));

    const nowe = bezRls
      .filter((t) => !(t.nazwa in WYJATKI))
      .map(
        (t) =>
          `${t.opis} ${t.nazwa} nie ma RLS. W migracji dopisz ` +
          `\`ALTER TABLE ${t.nazwa} ENABLE ROW LEVEL SECURITY;\` i polityki (CREATE POLICY) ` +
          'ograniczające dostęp do firmy użytkownika (wzór: polityki po tenant_id w istniejących migracjach). ' +
          'Tabela bez polityk jest zamknięta dla wszystkich poza service_role; wyjątek tylko w WYJATKI w tests/rls-pokrycie.test.ts, z powodem.',
      );
    expect(nowe, 'tabele bez RLS').toEqual([]);

    const nieaktualne = Object.keys(WYJATKI)
      .filter((nazwa) => !bezRls.some((t) => t.nazwa === nazwa))
      .map((nazwa) =>
        nazwy.has(nazwa)
          ? `wyjątek ${nazwa} ma już RLS: usuń go z WYJATKI w tests/rls-pokrycie.test.ts`
          : `wyjątek ${nazwa} nie istnieje w bazie: usuń go z WYJATKI w tests/rls-pokrycie.test.ts`,
      );
    expect(nieaktualne, 'nieaktualne wyjątki').toEqual([]);
  });
});
