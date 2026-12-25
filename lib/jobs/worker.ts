/**
 * Entry point workera pg-boss (Etap 7 migracji Hetzner).
 *
 * Uruchomienie: `pnpm worker:dev` lokalnie / target `worker` w Dockerfile
 * na app-1 (drugi kontener z tego samego obrazu, obok apki Next).
 *
 * Co robi:
 *   1. startuje pg-boss (schemat `pgboss` w Postgresie na db-1),
 *   2. tworzy kolejki zarejestrowanych jobów (QUEUE_POLICY z boss.ts: siatka na
 *      joby zabite w trakcie; retry merytoryczny liczy run-job.ts),
 *   3. rejestruje handlery przez wrapper retry (parytet z Inngest, `run-job.ts`),
 *   4. planuje crony TYLKO dla zarejestrowanych kolejek cron.*,
 *   5. wystawia healthcheck HTTP (Coolify) na WORKER_HEALTH_PORT (def. 8080),
 *   6. graceful shutdown na SIGTERM/SIGINT.
 */

// G1-START: pierwszy import. Handler sygnałów musi istnieć, zanim wczytają się
// pg-boss, Sentry i paczki handlerów: PID 1 w kontenerze odrzuca sygnał bez handlera.
import { onShutdownSignal, receiveQueuedSignals, shutdownRequested } from './shutdown-signals';
import { createServer, type Server } from 'node:http';

import { trackActiveJobs } from './active-jobs';
import { ensureQueue, startBoss, stopBoss, enableWorkerRole } from './boss';
import { assertPgBossWorkerBackend, getWorkerCronAllowlist, getWorkerHealthPort } from './config';
import { createJobLogger } from './logger';
import { CRON_JOBS, RETIRED_CRON_QUEUES, RETIRED_QUEUES, SMOKE_QUEUE } from './queues';
import { getRegisteredJobs, registerJob } from './registry';
import { wrapHandler } from './run-job';
import { workOptionsFor } from './work-options';
import { startProcessMetrics } from '@/lib/observability/process-metrics';
import { enableWorkerStorageTimeouts } from '@/lib/storage/s3-timeouts';
import { enableWorkerSupabaseTimeouts } from '@/lib/supabase/fetch-timeout';
import {
  flushWorkerSentry,
  initWorkerSentry,
  reportWorkerStartupFailure,
} from './sentry';

// Rejestracje paczek (side-effect imports) — Etapy 3-6 planu.
import './handlers/package-a';
import './handlers/package-b';
import './handlers/package-c';
import './handlers/package-d';
import './handlers/flo-tick';
import './handlers/ops-heartbeat';
// Webhooki publicznego API (krok 7.1, część 3, 00187).
import './handlers/webhooks';
// Dzwonek w aplikacji (plan kompletnej aplikacji, krok 8.1, część 2, 00188).
import './handlers/app-notifications';
// Reset danych biura demo (Z-041).
import './handlers/biuro-demo';

const log = createJobLogger('worker');

/** Healthcheck HTTP; zamykanie wyłącza go, o ile start do niego doszedł. */
let healthServer: Server | null = null;

/**
 * Czy start pg-boss się udał. Jego błąd to prawdziwa awaria także po sygnale:
 * pg-boss nie przerywa trwającego startu, `stop()` na niego czeka. Dopiero
 * dalsze kroki mogą paść przez zamykanie, np. na zamkniętej puli połączeń.
 */
let pgBossStarted = false;

/** Kolejka smoke — weryfikacja fundamentu (Etap 1/2) i żywotności workera. */
registerJob<{ ping?: number }>({
  queue: SMOKE_QUEUE,
  handler: async (data, { logger }) => {
    logger.info('smoke: odebrano job', data);
    return { pong: data.ping ?? null, at: Date.now() };
  },
});

async function main(): Promise<void> {
  // Fail-closed (krok 5): bez jawnego pgboss worker nie startuje wcale —
  // błąd trafia do Sentry przez reportWorkerStartupFailure niżej.
  assertPgBossWorkerBackend();
  log.info('Worker startuje (JOBS_BACKEND=pgboss)');
  if (initWorkerSentry()) {
    log.info('Sentry: alerty z jobów włączone');
  } else {
    log.warn('Sentry: alerty z jobów WYŁĄCZONE (brak SENTRY_DSN albo NODE_ENV≠production)');
  }
  startProcessMetrics({ process: 'worker' });

  // Harmonogram i nadzór pg-boss prowadzi TYLKO worker (AUD-88).
  enableWorkerRole();
  // Dłuższe limity czasu Supabase niż w żądaniach (plan skalowania, sesja 5).
  enableWorkerSupabaseTimeouts();
  // To samo dla magazynu plików i archiwum (LIM-05): kopie i paczki archiwum.
  enableWorkerStorageTimeouts();
  // Sygnał z czasu wczytywania modułów dociera tu, zanim worker połączy się z bazą.
  // Dalej start sprawdza zatrzymanie przed każdym work(), schedule(), zdjęciem
  // harmonogramu, usunięciem kolejki i healthcheckiem; krok w toku, np. zapytanie
  // do bazy, kończy się normalnie (G1-START).
  await receiveQueuedSignals();
  if (shutdownRequested()) return;
  const boss = await startBoss();
  pgBossStarted = true;
  boss.on('error', (err) => log.error('pg-boss error', err));
  if (shutdownRequested()) return;

  const defs = getRegisteredJobs();
  const registeredQueues = new Set(defs.map((d) => d.queue));

  for (const def of defs) {
    await ensureQueue(def.queue);
    // Kolejka założona po zatrzymaniu wzięłaby joby w zamykanym procesie.
    if (shutdownRequested()) return;
    // trackActiveJobs: lista do logu przerwanych jobów przy zamykaniu (G1, stopBoss).
    await boss.work(def.queue, workOptionsFor(def), trackActiveJobs(def.queue, wrapHandler(def)));
    log.info(`kolejka aktywna: ${def.queue}`);
  }

  // Wycofane crony zdejmujemy zawsze — inaczej wpis w `pgboss.schedule`
  // z poprzedniego startu dalej produkuje joby bez workera (AUD-118).
  for (const queue of RETIRED_CRON_QUEUES) {
    if (shutdownRequested()) return;
    await boss.unschedule(queue);
  }

  // Martwe kolejki (PR 4b cyklu życia): nikt nie wysyła, nikt nie czyta —
  // usuwamy, żeby nie mylić przy przeglądzie `pgboss.queue`. Fail-soft:
  // brak kolejki albo błąd nie zatrzymuje startu workera.
  for (const queue of RETIRED_QUEUES) {
    if (shutdownRequested()) return;
    if (registeredQueues.has(queue)) continue;
    try {
      await boss.deleteQueue(queue);
      log.info(`usunięto martwą kolejkę: ${queue}`);
    } catch (err) {
      log.warn(`nie usunięto kolejki ${queue}`, err);
    }
  }

  let scheduled = 0;
  // WORKER_DISABLE_SCHEDULES=true: tryb testowy (lokalny worker przez tunel)
  // oraz pierwsza faza cutoveru — worker obsługuje kolejki, ale nie prowadzi
  // cronów, bo w tym czasie robi to jeszcze poprzedni backend.
  //
  // Samo pominięcie `schedule()` NIE wystarcza: wpisy z wcześniejszego startu
  // zostają w tabeli `pgboss.schedule` i pg-boss podejmie je natychmiast po
  // starcie dowolnej instancji, niezależnie od tej flagi. Dlatego przy
  // wyłączonych cronach kasujemy je jawnie — inaczej flaga daje złudzenie
  // bezpieczeństwa. (Sprawdzone bólem: przypadkowo uruchomiony worker
  // przepracował noc na cronach, mimo że nikt ich nie planował świadomie.)
  const schedulesDisabled = process.env.WORKER_DISABLE_SCHEDULES === 'true';
  if (schedulesDisabled) {
    for (const cron of CRON_JOBS) {
      if (shutdownRequested()) return;
      await boss.unschedule(cron.queue);
    }
    log.warn(
      `WORKER_DISABLE_SCHEDULES=true — crony wyłączone, wyczyszczono ${CRON_JOBS.length} wpisów harmonogramu`,
    );
  }
  const cronAllowlist = getWorkerCronAllowlist();
  if (cronAllowlist) {
    log.warn(`WORKER_ONLY_CRONS: tylko ${[...cronAllowlist].join(', ')} (test poza produkcją)`);
  }
  for (const cron of CRON_JOBS) {
    if (schedulesDisabled) break;
    if (shutdownRequested()) return;
    if (!registeredQueues.has(cron.queue)) continue;
    if (cronAllowlist && !cronAllowlist.has(cron.queue)) continue;
    await boss.schedule(cron.queue, cron.cron, {}, cron.tz ? { tz: cron.tz } : {});
    scheduled++;
  }
  if (shutdownRequested()) return;
  log.info(
    `Gotowy: ${defs.length} kolejek, ${scheduled}/${CRON_JOBS.length} cronów zaplanowanych`,
  );

  const startedAt = Date.now();
  const server = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
          queues: defs.length,
          crons: scheduled,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  healthServer = server;
  server.listen(getWorkerHealthPort(), () =>
    log.info(`healthcheck: http://0.0.0.0:${getWorkerHealthPort()}/health`),
  );
}

/**
 * Zamykanie na SIGTERM/SIGINT; drugi sygnał woła je znowu, a `stopBoss()` oddaje to samo zamykanie.
 * `process.exit()` bez argumentu: kod 0, chyba że start naprawdę padł (`process.exitCode` niżej).
 */
async function shutdown(signal: string): Promise<void> {
  log.info(`${signal} — graceful shutdown...`);
  healthServer?.close();
  try {
    await stopBoss();
  } finally {
    await flushWorkerSentry();
    process.exit();
  }
}

// Przed main(): sygnał z czasu wczytywania modułów czeka w shutdown-signals.ts (G1-START).
onShutdownSignal((signal) => void shutdown(signal));

main().catch((err) => {
  if (shutdownRequested() && pgBossStarted) {
    // Krok po starcie pg-boss padł przez zamykanie; shutdown() kończy kodem 0.
    log.info('start przerwany zatrzymaniem workera', err);
    return;
  }
  log.error('Worker padł przy starcie', err);
  reportWorkerStartupFailure(err);
  // Kod 1 także wtedy, gdy pierwszy wyjdzie shutdown() po sygnale z tego czasu.
  process.exitCode = 1;
  void flushWorkerSentry().finally(() => process.exit());
});
