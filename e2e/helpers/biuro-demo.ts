import { randomBytes } from 'node:crypto';

import type { Page } from '@playwright/test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { PgBoss } from 'pg-boss';

import { domyslnyMiesiacBiura } from '../../lib/biuro/stan-miesiaca';
import type { GlobalFlag } from '../../lib/feature-flags/types';
import { createScriptAdminClient } from '../../scripts/_supabase';
// eslint-disable-next-line no-restricted-imports -- reguła pilnuje lib/demo; to skrypt danych biura demo
import { uruchom } from '../../scripts/demo/biuro-demo';
// eslint-disable-next-line no-restricted-imports -- jak wyżej
import { BIURO_ID, FIRMY_DEMO, KLIENT_EMAIL, KLIENT_ID, KONTO_EMAIL, KONTO_ID, PRACOWNICY_DEMO } from '../../lib/demo/biuro/dane';

/**
 * Biuro demo dla testów panelu biura (Z-097, Z-042): te same dane co na pokazie
 * (`scripts/demo/biuro-demo.ts`), flagi i sprzątanie po wszystkim.
 *
 *   demo = biuroDemoE2E();
 *   dane = await demo.gotowe;   // beforeAll
 *   await demo.sprzatnij();     // afterAll, także po nieudanym `gotowe`
 */

/** Klucze blokad `pg_advisory_xact_lock`: dowolna stała liczba tego pomocnika i klucz resetu w tle (`lib/jobs/runners/biuro-demo-reset.ts`). */
const PRZEBIEG_TESTU = '97005026';
const RESET_W_TLE = "hashtext('biuro-demo-reset:przebieg')";

export interface OpcjeBiuraDemo {
  /** Flagi włączane na czas testu; domyślnie sam panel biura. */
  flagi?: readonly GlobalFlag[];
  /** Miesiąc z dokumentami (RRRR-MM); domyślnie ten, na którym panel się otwiera. */
  miesiac?: string;
  /** Dokąd zapisać plik JPK_V7M spółki bez jednej faktury (`--plik-jpk`). */
  plikJpk?: string;
}

export interface DaneBiuraDemo {
  email: string;
  /** Losowe przy każdym przebiegu. Nie podawaj go do `fill`: Playwright wpisuje wartość do raportu i logu. */
  haslo: string;
  /** Konto klienta: właściciel jednej działalności. Hasło też jest losowe. */
  klient: { email: string; haslo: string };
  /** Miesiąc z dokumentami (RRRR-MM). */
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
async function zajmij(databaseUrl: string, klucz: typeof PRZEBIEG_TESTU | typeof RESET_W_TLE): Promise<() => Promise<void>> {
  const pula = new PgBoss({ connectionString: databaseUrl }).getDb() as unknown as PulaSql;
  await pula.open();
  let oddaj = () => {};
  const koniec = new Promise<void>((gotowe) => { oddaj = gotowe; });
  let transakcja: Promise<void> = Promise.resolve();
  try {
    await new Promise<void>((zajete, blad) => {
      transakcja = pula.withTransaction(async (tx) => {
        // Reset trwa sekundy. Zawieszony worker nie może zatrzymać sprzątania: po minucie to błąd testu.
        if (klucz === RESET_W_TLE) await tx.executeSql("SET LOCAL lock_timeout = '60s'");
        await tx.executeSql(`SELECT pg_advisory_xact_lock(${klucz})`);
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
    ...[KONTO_ID, KLIENT_ID, ...PRACOWNICY_DEMO.map((o) => o.id)].map((id) => admin.auth.admin.getUserById(id)),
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
async function wlaczFlage(admin: SupabaseClient, flaga: GlobalFlag): Promise<() => Promise<void>> {
  const kolumny = 'flag, enabled, updated_at, updated_by';
  const przed = await admin.from('global_feature_flags').select(kolumny).eq('flag', flaga).maybeSingle();
  sprawdzZapis('odczyt flagi', przed.error);
  const przywroc = async () => {
    const tabela = admin.from('global_feature_flags');
    const { error } = przed.data ? await tabela.upsert(przed.data, { onConflict: 'flag' }) : await tabela.delete().eq('flag', flaga);
    sprawdzZapis('przywrócenie flagi', error);
    const po = await admin.from('global_feature_flags').select(kolumny).eq('flag', flaga).maybeSingle();
    sprawdzZapis('odczyt flagi po teście', po.error);
    if (po.data?.enabled !== przed.data?.enabled) throw new Error(`E2E biuro demo: flaga ${flaga} nie wróciła do poprzedniej wartości.`);
  };
  const { error } = await admin.from('global_feature_flags').upsert({ flag: flaga, enabled: true }, { onConflict: 'flag' });
  if (error) {
    await przywroc();
    sprawdzZapis('włączenie flagi', error);
  }
  return przywroc;
}

/** Dopisuje do `bledy` wyjątki strony i błędy konsoli, bez błędów obcych stron (nocny zestaw rysuje na /login widżet Cloudflare). */
export function zbierajBledy(page: Page, baseURL: string | undefined, bledy: string[]): void {
  page.on('pageerror', (e) => bledy.push(`wyjątek: ${e.message}`));
  const origin = new URL(baseURL ?? 'http://localhost:3100').origin;
  page.on('console', (m) => {
    const { url } = m.location();
    if (m.type() === 'error' && (!url || url.startsWith(origin))) bledy.push(`konsola: ${m.text()} (${url})`);
  });
}

export function biuroDemoE2E(opcje: OpcjeBiuraDemo = {}): BiuroDemoE2E {
  /** W kolejności zakładania; sprzątanie idzie od końca. */
  const doSprzatniecia: Array<() => Promise<void>> = [];
  let przerwane = false;

  const zaloz = async (): Promise<DaneBiuraDemo> => {
    const databaseUrl = process.env.DATABASE_URL?.trim();
    // Przed pierwszym zapisem: bez tego adresu nie da się potem niczego usunąć.
    if (!databaseUrl) throw new Error('E2E biuro demo: brak DATABASE_URL (adres Postgresa tej samej bazy).');
    const admin = createScriptAdminClient();
    doSprzatniecia.push(await zajmij(databaseUrl, PRZEBIEG_TESTU));
    // Blokada mogła przyjść już po limicie czasu testu: wtedy niczego nie zakładamy.
    if (przerwane) throw new Error('E2E biuro demo: przerwane w czasie czekania na inny przebieg.');

    // Cudzego biura demo nie kasujemy: ktoś mógł je przygotować na pokaz, a jego hasła nie znamy.
    const zastane = await slady(admin);
    if (zastane.length > 0) {
      throw new Error(`E2E biuro demo: w bazie jest już ${zastane.join(', ')}. Usuń je: pnpm tsx scripts/demo/biuro-demo.ts --reset`);
    }

    const losowe = () => `E2e!${randomBytes(18).toString('base64url')}`;
    const haslo = losowe();
    const klient = { email: KLIENT_EMAIL, haslo: losowe() };
    const miesiac = opcje.miesiac ?? domyslnyMiesiacBiura();
    doSprzatniecia.push(async () => {
      // Test przerwany w trakcie resetu z ekranu: worker dopisałby firmy po ich usunięciu. Czekamy, aż skończy,
      // a reset, który dopiero ruszy, odmówi, bo blokada jest zajęta, a potem nie ma już biura.
      const oddajReset = await zajmij(databaseUrl, RESET_W_TLE);
      try {
        await uruchom(['--reset']);
      } finally {
        await oddajReset();
      }
      const zostalo = await slady(admin);
      if (zostalo.length > 0) throw new Error(`E2E biuro demo: po sprzątaniu zostało: ${zostalo.join(', ')}.`);
    });
    // Po danych na liście, więc przy sprzątaniu flagi wracają pierwsze, także gdy usunięcie danych się nie uda.
    for (const flaga of opcje.flagi ?? ['biuroEnabled' as const]) doSprzatniecia.push(await wlaczFlage(admin, flaga));

    // Skrypt czyta je ze środowiska. Serwer testów ma KSEF_ENV=test (`playwright.config.ts`, `scripts/ci/e2e-dymny.sh`).
    const { KSEF_ENV, BIURO_DEMO_HASLO, BIURO_DEMO_HASLO_KLIENTA } = process.env;
    const srodowisko = { KSEF_ENV, BIURO_DEMO_HASLO, BIURO_DEMO_HASLO_KLIENTA };
    Object.assign(process.env, { KSEF_ENV: 'test', BIURO_DEMO_HASLO: haslo, BIURO_DEMO_HASLO_KLIENTA: klient.haslo });
    try {
      await uruchom(['--miesiac', miesiac, ...(opcje.plikJpk ? ['--plik-jpk', opcje.plikJpk] : [])]);
    } finally {
      for (const [nazwa, wartosc] of Object.entries(srodowisko)) {
        if (wartosc === undefined) delete process.env[nazwa];
        else process.env[nazwa] = wartosc;
      }
    }
    return { email: KONTO_EMAIL, haslo, klient, miesiac };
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
