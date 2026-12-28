/**
 * Zadanie paczki miesiąca biura w kolejce (Z-181): na jedno zlecenie najwyżej jedno, które czeka albo trwa. Dwa naraz
 * składałyby te same pliki w dwóch procesach workera. `singletonKey` na naszych kolejkach nie deduplikuje (`enqueue.ts`).
 * Uprawnień tu nie ma: sprawdza je akcja, która to woła.
 */

import { getJobsSchema } from './config';
import { sendJobEvent } from './enqueue';
import { biuroMonthPackageRequested } from './events';
import { queuesForEvent } from './queues';

const KOLEJKA = queuesForEvent(biuroMonthPackageRequested.name)[0]!;

class JuzWKolejce extends Error {}

/** `false`: zadanie tego zlecenia już czeka albo trwa, więc drugie nie trafiło do kolejki. */
export async function wyslijZadaniePaczki(paczkaId: string): Promise<boolean> {
  try {
    await sendJobEvent(biuroMonthPackageRequested.create({ paczkaId }), {
      inTransaction: async (tx) => {
        // Dwa kliknięcia naraz: drugie czeka tu na zapis pierwszego i dopiero wtedy pyta kolejkę.
        await tx.executeSql("SELECT pg_advisory_xact_lock(hashtextextended('biuro-month-package:' || $1, 0))", [paczkaId]);
        const { rows } = await tx.executeSql(
          `SELECT 1 FROM ${getJobsSchema()}.job WHERE name = $1 AND state IN ('created', 'retry', 'active') AND data ->> 'paczkaId' = $2 LIMIT 1`,
          [KOLEJKA, paczkaId],
        );
        if (rows.length > 0) throw new JuzWKolejce();
      },
    });
    return true;
  } catch (e) {
    if (e instanceof JuzWKolejce) return false;
    throw e;
  }
}
