import { randomBytes } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';
import { PgBoss } from 'pg-boss';

import { domyslnyMiesiacBiura } from '../../lib/biuro/stan-miesiaca';
import type { GlobalFlag } from '../../lib/feature-flags/types';
import { createScriptAdminClient } from '../../scripts/_supabase';
// eslint-disable-next-line no-restricted-imports -- reguła pilnuje lib/demo; to skrypt danych biura demo
import { uruchom } from '../../scripts/demo/biuro-demo';
// eslint-disable-next-line no-restricted-imports -- jak wyżej
import { BIURO_ID, FIRMY_DEMO, KLIENT_ID, KONTO_EMAIL, KONTO_ID } from '../../scripts/demo/biuro-demo-dane';

/**
 * Biuro demo dla testów panelu biura (Z-097): te same dane co na pokazie
 * (`scripts/demo/biuro-demo.ts`), flaga `biuroEnabled` i sprzątanie po wszystkim.
 *
 *   demo = biuroDemoE2E();
 *   dane = await demo.gotowe;   // beforeAll
 *   await demo.sprzatnij();     // afterAll, także po nieudanym `gotowe`
 */

const FLAGA: GlobalFlag = 'biuroEnabled';
/** Dowolna stała liczba: klucz blokady `pg_advisory_xact_lock` tego pomocnika. */
const KLUCZ_BLOKADY = 97_005_026;

export interface DaneBiuraDemo {
  email: string;
  /** Losowe przy każdym przebiegu. Nie podawaj go do `fill`: Playwright wpisuje wartość do raportu i logu. */
  haslo: string;
  /** Miesiąc z dokumentami (RRRR-MM), ten sam, na którym panel się otwiera. */
  miesiac: string;
}

export interface BiuroDemoE2E {
  gotowe: Promise<DaneBiuraDemo>;
  sprzatnij: () => Promise<void>;
}

interface PulaSql {
  open(): Promise<void>;
  close(): Promise<void>;
  withTransaction<T>(praca: (tx: { executeSql(text: string, values?: unknown[]): Promise<unknown> }) => Promise<T>): Promise<T>;
}

function sprawdzZapis(krok: string, error: { message: string } | null): void {
  if (error) throw new Error(`E2E biuro demo, ${krok}: ${error.message}`);
}

/**
 * Biuro demo ma stałe identyfikatory, a flaga jest jedna na bazę, więc dwa przebiegi
 * naraz (`--repeat-each`, drugi projekt, druga sesja) psułyby się nawzajem. Drugi czeka.
 * Blokada żyje w transakcji: znika razem z procesem, także zabitym.
 */
async function zajmijBaze(databaseUrl: string): Promise<() => Promise<void>> {
  const pula = new PgBoss({ connectionString: databaseUrl }).getDb() as unknown as PulaSql;
  await pula.open();
  let oddaj = () => {};
  const koniec = new Promise<void>((gotowe) => { oddaj = gotowe; });
  let transakcja: Promise<void> = Promise.resolve();
  try {
    await new Promise<void>((zajete, blad) => {
      transakcja = pula.withTransaction(async (tx) => {
        await tx.executeSql('SELECT pg_advisory_xact_lock($1)', [KLUCZ_BLOKADY]);
        zajete();
        await koniec;
      });
      transakcja.catch(blad);
    });
  } catch (e) {
    await pula.close();
    throw e;
  }
  return async () => {
    oddaj();
    try {
      await transakcja;
    } finally {
      await pula.close();
    }
  };
}

/** Co z biura demo jest w bazie; pusta lista znaczy: nic. */
async function slady(admin: SupabaseClient): Promise<string[]> {
  const [biura, firmy, ...konta] = await Promise.all([
    admin.from('biura').select('id').eq('id', BIURO_ID),
    admin.from('tenants').select('id').in('id', FIRMY_DEMO.map((f) => f.id)),
    admin.auth.admin.getUserById(KONTO_ID),
    admin.auth.admin.getUserById(KLIENT_ID),
  ]);
  sprawdzZapis('odczyt biura', biura.error);
  sprawdzZapis('odczyt firm', firmy.error);
  for (const { error } of konta) if (error && error.status !== 404) sprawdzZapis('odczyt konta', error);
  return [
    ...(biura.data!.length > 0 ? ['biuro'] : []),
    ...(firmy.data!.length > 0 ? [`firmy (${firmy.data!.length})`] : []),
    ...(konta.some((k) => k.data.user) ? ['konto'] : []),
  ];
}

/** Włącza flagę i oddaje funkcję, która przywraca poprzedni wiersz albo jego brak. */
async function wlaczFlage(admin: SupabaseClient): Promise<() => Promise<void>> {
  const kolumny = 'flag, enabled, updated_at, updated_by';
  const przed = await admin.from('global_feature_flags').select(kolumny).eq('flag', FLAGA).maybeSingle();
  sprawdzZapis('odczyt flagi', przed.error);
  const przywroc = async () => {
    const tabela = admin.from('global_feature_flags');
    const { error } = przed.data ? await tabela.upsert(przed.data, { onConflict: 'flag' }) : await tabela.delete().eq('flag', FLAGA);
    sprawdzZapis('przywrócenie flagi', error);
    const po = await admin.from('global_feature_flags').select(kolumny).eq('flag', FLAGA).maybeSingle();
    sprawdzZapis('odczyt flagi po teście', po.error);
    if (po.data?.enabled !== przed.data?.enabled) throw new Error(`E2E biuro demo: flaga ${FLAGA} nie wróciła do poprzedniej wartości.`);
  };
  const { error } = await admin.from('global_feature_flags').upsert({ flag: FLAGA, enabled: true }, { onConflict: 'flag' });
  if (error) {
    await przywroc();
    sprawdzZapis('włączenie flagi', error);
  }
  return przywroc;
}

export function biuroDemoE2E(): BiuroDemoE2E {
  /** W kolejności zakładania; sprzątanie idzie od końca. */
  const doSprzatniecia: Array<() => Promise<void>> = [];
  let przerwane = false;

  const zaloz = async (): Promise<DaneBiuraDemo> => {
    const databaseUrl = process.env.DATABASE_URL?.trim();
    // Przed pierwszym zapisem: bez tego adresu nie da się potem niczego usunąć.
    if (!databaseUrl) throw new Error('E2E biuro demo: brak DATABASE_URL (adres Postgresa tej samej bazy).');
    const admin = createScriptAdminClient();
    doSprzatniecia.push(await zajmijBaze(databaseUrl));
    // Blokada mogła przyjść już po limicie czasu testu: wtedy niczego nie zakładamy.
    if (przerwane) throw new Error('E2E biuro demo: przerwane w czasie czekania na inny przebieg.');

    // Cudzego biura demo nie kasujemy: ktoś mógł je przygotować na pokaz, a jego hasła nie znamy.
    const zastane = await slady(admin);
    if (zastane.length > 0) {
      throw new Error(`E2E biuro demo: w bazie jest już ${zastane.join(', ')}. Usuń je: pnpm tsx scripts/demo/biuro-demo.ts --reset`);
    }

    doSprzatniecia.push(await wlaczFlage(admin));

    const losowe = () => `E2e!${randomBytes(18).toString('base64url')}`;
    const haslo = losowe();
    const miesiac = domyslnyMiesiacBiura();
    doSprzatniecia.push(async () => {
      await uruchom(['--reset']);
      const zostalo = await slady(admin);
      if (zostalo.length > 0) throw new Error(`E2E biuro demo: po sprzątaniu zostało: ${zostalo.join(', ')}.`);
    });
    // Skrypt czyta je ze środowiska. Serwer testów ma KSEF_ENV=test (`playwright.config.ts`, `scripts/ci/e2e-dymny.sh`).
    const { KSEF_ENV, BIURO_DEMO_HASLO, BIURO_DEMO_HASLO_KLIENTA } = process.env;
    const srodowisko = { KSEF_ENV, BIURO_DEMO_HASLO, BIURO_DEMO_HASLO_KLIENTA };
    // Na konto klienta demo nikt się tu nie loguje, ale skrypt wymaga obu haseł.
    Object.assign(process.env, { KSEF_ENV: 'test', BIURO_DEMO_HASLO: haslo, BIURO_DEMO_HASLO_KLIENTA: losowe() });
    try {
      await uruchom(['--miesiac', miesiac]);
    } finally {
      for (const [nazwa, wartosc] of Object.entries(srodowisko)) {
        if (wartosc === undefined) delete process.env[nazwa];
        else process.env[nazwa] = wartosc;
      }
    }
    return { email: KONTO_EMAIL, haslo, miesiac };
  };

  const gotowe = zaloz();
  return {
    gotowe,
    sprzatnij: async () => {
      // Zakładanie przerwane limitem czasu biegnie dalej: bez tego czekania dopisałoby dane po sprzątaniu.
      przerwane = true;
      await gotowe.catch(() => {});
      const bledy: unknown[] = [];
      for (const krok of doSprzatniecia.splice(0).reverse()) await krok().catch((e: unknown) => bledy.push(e));
      if (bledy.length > 0) throw new Error(bledy.map((e) => (e instanceof Error ? e.message : String(e))).join('\n'));
    },
  };
}
