import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

import { S3Client } from '@aws-sdk/client-s3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';
import { setStorageTimeoutsForTests, type StorageTimeouts } from '@/lib/storage/s3-timeouts';

/**
 * LIM-05, wyłącznik sprzątania kopii bazy (`cron.cleanup-old-backups`):
 * pierwszy limit czasu magazynu plików (`StorageTimeoutError`) kończy usuwanie
 * kopii w przebiegu. Do tej zmiany pętla łapała błąd każdej kopii osobno
 * i szła dalej, więc przy zawieszonym magazynie każda kopia czekała pełny
 * limit workera (do 3 × 60 s).
 *
 * Prawdziwa ścieżka: runner, `deleteSnapshot`
 * (`lib/backup/r2-backup-client.ts`), prawdziwy `S3Client` magazynu z limitami
 * w setnych sekundy i prawdziwe gniazda do atrapy magazynu na pętli zwrotnej
 * (`node:net`). Atrapy tylko dla bazy (`createAdminClient`) i Sentry.
 * Rozpoznanie limitu po `name` i `code` sprawdza osobny blok z atrapą `send`.
 */

type Row = { id: string; kind: 'daily' | 'weekly'; status: 'success' | 'failed'; r2_key: string | null; started_at: string };

/** Limity procesu w setnych sekundy, żeby milczący magazyn nie trzymał testu. */
const MALE: StorageTimeouts = { connectMs: 200, responseMs: 300, idleMs: 1_000, maxAttempts: 2 };
/** Jedno wywołanie do milczącego magazynu: wszystkie próby po limicie odpowiedzi. */
const JEDNO_WYWOLANIE_MS = MALE.maxAttempts * MALE.responseMs;
const TEST_TIMEOUT_MS = 30_000;
const KOMUNIKAT = 'Sprzątanie kopii bazy: magazyn plików nie odpowiedział w limicie czasu, kopie czekają na następny przebieg';

const m = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; kind: string; status: string; r2_key: string | null; started_at: string }>,
  usunieteWiersze: [] as string[],
  sentry: [] as Array<{ message: string; context?: unknown }>,
  wyjatki: [] as unknown[],
}));

vi.mock('@sentry/nextjs', () => ({
  captureMessage: vi.fn((message: string, context?: unknown) => {
    m.sentry.push({ message, context });
  }),
  captureException: vi.fn((error: unknown) => {
    m.wyjatki.push(error);
  }),
  addBreadcrumb: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({
  createAdminClient: () => ({
    from: () => {
      const predicates: Array<(r: Record<string, unknown>) => boolean> = [];
      let isDelete = false;
      let limit = Infinity;
      const run = () => {
        const trafione = m.rows.filter((r) => predicates.every((p) => p(r)));
        if (isDelete) {
          m.usunieteWiersze.push(...trafione.map((r) => r.id));
          m.rows = m.rows.filter((r) => !trafione.includes(r));
          return { data: null, error: null };
        }
        return { data: trafione.slice(0, limit).map((r) => ({ ...r })), error: null };
      };
      const q = {
        select: () => q,
        delete: () => {
          isDelete = true;
          return q;
        },
        eq: (k: string, v: unknown) => {
          predicates.push((r) => r[k] === v);
          return q;
        },
        lt: (k: string, v: string) => {
          predicates.push((r) => String(r[k]) < v);
          return q;
        },
        order: () => {
          // Lista „ostatnich dobrych”: w tych testach żadna kopia nie jest udana.
          return q;
        },
        limit: (n: number) => {
          limit = n;
          return q;
        },
        then: (ok: (v: unknown) => unknown) => Promise.resolve(run()).then(ok),
      };
      return q;
    },
  }),
}));

import { runCleanupOldBackups } from '@/lib/jobs/runners/cleanup-old-backups';

type Zachowanie = 'odpowiada' | 'milczy' | 'zrywa';

/**
 * Atrapa magazynu: usunięcie obiektu dostaje 204. `zachowanie` decyduje po
 * ścieżce: odpowiada, milczy (przyjmuje połączenie i nic nie wysyła) albo
 * zrywa połączenie.
 */
const atrapa = {
  serwer: null as Server | null,
  port: 0,
  zadania: [] as Array<{ metoda: string; sciezka: string }>,
  gniazda: new Set<Socket>(),
  zachowanie: (_sciezka: string): Zachowanie => 'odpowiada',
};

beforeAll(async () => {
  const serwer = createServer((socket) => {
    atrapa.gniazda.add(socket);
    socket.on('close', () => atrapa.gniazda.delete(socket));
    // Klient po limicie zrywa połączenie; to oczekiwane.
    socket.on('error', () => {});
    let bufor = Buffer.alloc(0);
    let przyjete = false;
    socket.on('data', (chunk: Buffer) => {
      if (przyjete) return;
      bufor = Buffer.concat([bufor, chunk]);
      const koniecNaglowkow = bufor.indexOf('\r\n\r\n');
      if (koniecNaglowkow === -1) return;
      przyjete = true;
      const [linia = ''] = bufor.subarray(0, koniecNaglowkow).toString('latin1').split('\r\n');
      const [metoda = '', sciezka = ''] = linia.split(' ');
      atrapa.zadania.push({ metoda, sciezka });
      const zachowanie = atrapa.zachowanie(sciezka);
      if (zachowanie === 'milczy') return;
      if (zachowanie === 'zrywa') {
        socket.destroy();
        return;
      }
      socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
    });
  });
  atrapa.serwer = serwer;
  await new Promise<void>((resolve) => serwer.listen(0, '127.0.0.1', resolve));
  atrapa.port = (serwer.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const socket of atrapa.gniazda) socket.destroy();
  const serwer = atrapa.serwer;
  if (serwer) await new Promise<void>((resolve) => serwer.close(() => resolve()));
});

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const ctx = {
  attempt: 0,
  logger,
  step: { run: async (_n: string, fn: () => unknown) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
} as unknown as JobContext;

const dni = (n: number) => new Date(Date.now() - n * 86400_000).toISOString();
/** Stara, nieudana kopia dzienna: po retencji, poza ochroną „ostatnich dobrych”. */
const kopia = (n: number, z: Partial<Row> = {}): Row => ({
  id: `kopia-${n}`,
  kind: 'daily',
  status: 'failed',
  r2_key: `db/2026/01/plik-${n}.json.gz`,
  started_at: dni(40 + n),
  ...z,
});
const kopie = (...numery: number[]) => numery.map((n) => kopia(n));
const zadaniaKopii = (n: number) => atrapa.zadania.filter((z) => z.sciezka.includes(`plik-${n}.json.gz`));
const zostaly = () => m.rows.map((r) => r.id);

beforeEach(() => {
  vi.clearAllMocks();
  atrapa.zadania = [];
  atrapa.zachowanie = () => 'odpowiada';
  m.rows = [];
  m.usunieteWiersze = [];
  m.sentry = [];
  m.wyjatki = [];
  vi.stubEnv('R2_ACCOUNT_ID', 'konto-testowe');
  vi.stubEnv('R2_ACCESS_KEY_ID', 'klucz-testowy');
  vi.stubEnv('R2_SECRET_ACCESS_KEY', 's'.repeat(40));
  vi.stubEnv('R2_BUCKET_NAME', 'faktury');
  vi.stubEnv('R2_BACKUPS_BUCKET', 'kopie');
  vi.stubEnv('R2_ENDPOINT', `http://127.0.0.1:${atrapa.port}`);
  vi.stubEnv('R2_FORCE_PATH_STYLE', 'true');
  // Nowy obiekt limitów to nowy klient magazynu (pełna pula ponowień) w każdym teście.
  setStorageTimeoutsForTests({ ...MALE });
});

afterEach(() => {
  setStorageTimeoutsForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('LIM-05: wyłącznik sprzątania kopii po limicie czasu magazynu plików', () => {
  it('magazyn milczy: jedno wywołanie z limitem na przebieg zamiast jednego na kopię, wiersze zostają', { timeout: TEST_TIMEOUT_MS }, async () => {
    const N = 10;
    m.rows = Array.from({ length: N }, (_, i) => kopia(i + 1));
    atrapa.zachowanie = () => 'milczy';

    const start = performance.now();
    const wynik = await runCleanupOldBackups(ctx);
    const ms = Math.round(performance.now() - start);

    expect(atrapa.zadania.map((z) => z.metoda), `przebieg ${ms} ms, żądań ${atrapa.zadania.length}`).toEqual(
      Array(MALE.maxAttempts).fill('DELETE'),
    );
    // Bez wyłącznika N wywołań po limicie (ok. N × 0,6 s), z wyłącznikiem jedno (ok. 0,6 s).
    expect(ms, `przebieg ${ms} ms`).toBeLessThan((N * JEDNO_WYWOLANIE_MS) / 2);
    expect(m.usunieteWiersze).toEqual([]);
    expect(zostaly()).toHaveLength(N);
    expect(wynik).toEqual({ removed: 0, failed: 1, total: N, storageTimeoutSkipped: N - 1 });
  });

  it('kopie usunięte przed limitem zostają usunięte; po limicie reszta nie dotyka magazynu ani bazy, także wiersz bez pliku', { timeout: TEST_TIMEOUT_MS }, async () => {
    m.rows = [kopia(1), kopia(2), kopia(3), kopia(4), kopia(5, { r2_key: null })];
    atrapa.zachowanie = (sciezka) => (sciezka.includes('plik-3.') ? 'milczy' : 'odpowiada');

    const wynik = await runCleanupOldBackups(ctx);

    expect(zadaniaKopii(4)).toEqual([]);
    expect(m.usunieteWiersze).toEqual(['kopia-1', 'kopia-2']);
    expect(zostaly()).toEqual(['kopia-3', 'kopia-4', 'kopia-5']);
    expect(wynik).toEqual({ removed: 2, failed: 1, total: 5, storageTimeoutSkipped: 2 });
  });

  it('operator widzi liczby w logu workera i w jednym zgłoszeniu Sentry, bez kluczy plików', { timeout: TEST_TIMEOUT_MS }, async () => {
    m.rows = kopie(1, 2, 3, 4);
    atrapa.zachowanie = () => 'milczy';

    await runCleanupOldBackups(ctx);

    const liczby = { skipped: 3, pending: 4, removed: 0, failed: 1, operation: 'DeleteObject', attempts: MALE.maxAttempts, attempt: 0 };
    expect(m.sentry).toEqual([
      { message: KOMUNIKAT, context: { level: 'error', tags: { job: 'cleanup-old-backups' }, extra: liczby } },
    ]);
    expect(m.wyjatki).toEqual([]);
    expect(logger.error.mock.calls).toEqual([
      [
        `Sprzątanie kopii bazy: magazyn plików nie odpowiedział w limicie czasu (DeleteObject, prób: ${MALE.maxAttempts}). ` +
          'Wyłącznik: pominięte kopie: 3, czeka razem: 4; wiersze zostają, następny przebieg ponowi',
        { backupId: 'kopia-1', ...liczby },
      ],
    ]);
    expect(JSON.stringify([logger.error.mock.calls, m.sentry])).not.toContain('plik-');
  });

  it('następny przebieg przy zdrowym magazynie usuwa te same kopie', { timeout: TEST_TIMEOUT_MS }, async () => {
    m.rows = kopie(1, 2, 3);
    atrapa.zachowanie = () => 'milczy';
    await runCleanupOldBackups(ctx);

    atrapa.zachowanie = () => 'odpowiada';
    await expect(runCleanupOldBackups(ctx)).resolves.toEqual({ removed: 3, failed: 0, total: 3, storageTimeoutSkipped: 0 });
    expect(m.usunieteWiersze).toEqual(['kopia-1', 'kopia-2', 'kopia-3']);
  });

  it('zerwane połączenie (ECONNRESET) to nie limit czasu: czeka tylko ta kopia, następne idą jak dotąd', { timeout: TEST_TIMEOUT_MS }, async () => {
    m.rows = kopie(1, 2, 3);
    atrapa.zachowanie = (sciezka) => (sciezka.includes('plik-1.') ? 'zrywa' : 'odpowiada');

    const wynik = await runCleanupOldBackups(ctx);

    expect(m.usunieteWiersze).toEqual(['kopia-2', 'kopia-3']);
    expect(zostaly()).toEqual(['kopia-1']);
    expect(wynik).toEqual({ removed: 2, failed: 1, total: 3, storageTimeoutSkipped: 0 });
    expect(m.sentry).toEqual([]);
    expect(m.wyjatki).toHaveLength(1);
  });
});

describe('LIM-05: limit czasu rozpoznany po typie albo po name i code, nie po treści', () => {
  function sendRzucaDlaPierwszej(blad: () => Error) {
    return vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: { input: { Key?: string } }) => {
      if (command.input.Key?.includes('plik-1.')) throw blad();
      return {};
    }) as never);
  }

  it.each([
    ['name „TimeoutError” i code „ETIMEDOUT” z innej instancji modułu', { name: 'TimeoutError', code: 'ETIMEDOUT' }, []],
    ['zerwane połączenie nazwane „TimeoutError” (code ECONNRESET)', { name: 'TimeoutError', code: 'ECONNRESET' }, ['kopia-2', 'kopia-3']],
    ['sama treść komunikatu limitu, bez name i code', {}, ['kopia-2', 'kopia-3']],
  ])('%s', async (_opis, pola, usuniete) => {
    m.rows = kopie(1, 2, 3);
    sendRzucaDlaPierwszej(() =>
      Object.assign(new Error('Magazyn plików nie odpowiedział w limicie czasu (DeleteObject, prób: 3)'), pola),
    );

    await runCleanupOldBackups(ctx);

    expect(m.usunieteWiersze).toEqual(usuniete);
  });
});
