/**
 * Reset danych biura demo w workerze (Z-041).
 *
 * Bez naszych ponowień (`maxRetries` liczy `run-job.ts`, a nie pg-boss): osoba prowadząca pokaz ma od razu zobaczyć błąd i sama
 * uruchomić reset jeszcze raz. Zadanie przerwane razem z workerem (wdrożenie, brak
 * pamięci) wznawia pg-boss: limit każdej kolejki to 2 razy (`QUEUE_POLICY` w `boss.ts`), a runner zaczyna wtedy od zera.
 */

import { BiuroDemoResetSchema } from '../events';
import { registerJob } from '../registry';
import { runBiuroDemoReset } from '../runners/biuro-demo-reset';

registerJob({
  queue: 'biuro.demo-reset.requested',
  schema: BiuroDemoResetSchema,
  maxRetries: 0,
  handler: (dane) => runBiuroDemoReset(dane),
});
