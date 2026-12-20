import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import rlsConfig from '../vitest.rls.config';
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
 * Granice: lista schematów pochodzi z repo. Produkcja może wystawiać inne
 * schematy (ustawienie PostgREST na `db-1`), więc ta bramka nie zastępuje
 * kontroli `scripts/security/sql/01-rls-pokrycie.sql` na produkcji. Schemat
 * tworzony dynamicznie (`EXECUTE 'CREATE SCHEMA …'`) nie trafi na listę.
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

/**
 * Schematy tworzone przez migracje z repo (`CREATE SCHEMA [IF NOT EXISTS] nazwa`).
 * Nazwa w cudzysłowie zachowuje wielkość liter, bez cudzysłowu idzie małymi
 * (tak jak w Postgresie). `CREATE SCHEMA AUTHORIZATION rola` (nazwa = rola)
 * bierze nazwę roli. Pomyłka parsera kończy się czerwienią (schemat, którego
 * nie ma w bazie), nie zielenią.
 */
function schematyZMigracji(pliki: Array<{ nazwa: string; sql: string }>): string[] {
  const wynik = new Set<string>();
  for (const { sql } of pliki) {
    const bezKomentarzy = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, '');
    const wzor = /\bCREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:AUTHORIZATION\s+)?(?:"([^"]+)"|([A-Za-z_][\w$]*))/gi;
    for (const m of bezKomentarzy.matchAll(wzor)) {
      wynik.add(m[1] ?? m[2].toLowerCase());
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

  it('ten plik biegnie w jobie CI „RLS isolation” z bazą (include, setup, skrypt CI)', () => {
    // Bez tego bramka mogłaby być zielona tylko dlatego, że plik nie trafia do
    // przebiegu z bazą. Łańcuch: scripts/ci/rls-local.sh eksportuje
    // RLS_TEST_DATABASE_URL i woła `pnpm test:rls`, ten bierze
    // vitest.rls.config.ts, a jego include łapie ten plik.
    const include = rlsConfig.test?.include ?? [];
    const pasuje = include.some((wzorzec) =>
      new RegExp(`^${wzorzec.split('*').map((c) => c.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`).test(
        'tests/rls-pokrycie.test.ts',
      ),
    );
    expect(pasuje, `tests/rls-pokrycie.test.ts poza include vitest.rls.config.ts: ${include.join(', ')}`).toBe(true);
    expect(rlsConfig.test?.setupFiles).toContain('./tests/setup-rls.ts');

    const pakiet = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pakiet.scripts['test:rls']).toMatch(/--config vitest\.rls\.config\.ts/);

    const skrypt = readFileSync(join(REPO, 'scripts/ci/rls-local.sh'), 'utf8');
    const eksport = skrypt.search(/^export RLS_TEST_DATABASE_URL=/m);
    const uruchomienie = skrypt.search(/^pnpm test:rls\b/m);
    expect(eksport, 'scripts/ci/rls-local.sh nie eksportuje RLS_TEST_DATABASE_URL').toBeGreaterThanOrEqual(0);
    expect(uruchomienie, 'scripts/ci/rls-local.sh nie woła pnpm test:rls po eksporcie bazy').toBeGreaterThan(eksport);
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
    // Tylko połączenie: bez migracji i bez tworzenia schematu pg-boss (zrobił je
    // scripts/ci/rls-local.sh przed migracjami), więc test niczego w bazie nie zmienia.
    boss = new PgBoss({
      connectionString: getRlsTestDatabaseUrl(),
      schema: 'pgboss',
      schedule: false,
      supervise: false,
      migrate: false,
      createSchema: false,
    });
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
