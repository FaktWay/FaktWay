/**
 * Reset danych biura demo w workerze (Z-041).
 *
 * Bez naszych ponowień: osoba prowadząca pokaz ma od razu zobaczyć błąd i sama
 * uruchomić reset jeszcze raz. Zadanie przerwane razem z workerem (wdrożenie, brak
 * pamięci) wznawia pg-boss (`QUEUE_POLICY`), a runner zaczyna wtedy od zera.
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
