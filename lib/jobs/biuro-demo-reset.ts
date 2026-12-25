/**
 * Zlecenie resetu danych biura demo i jego stan dla ekranu (Z-041, ekran: Z-055).
 *
 * Uprawnień te funkcje nie sprawdzają: robi to akcja, która je woła (`biuroDemo()`
 * w `lib/biuro/dostep.ts`). Znacznik demo i środowisko sprawdza też samo zadanie.
 */

import { startBoss } from './boss';
import { getJobsSchema } from './config';
import { sendJobEvent } from './enqueue';
import { biuroDemoResetRequested } from './events';
import { queuesForEvent } from './queues';

const KOLEJKA = queuesForEvent(biuroDemoResetRequested.name)[0]!;

class ResetJuzTrwa extends Error {}

/**
 * Zleca reset. Gdy poprzedni czeka albo trwa, drugiego nie dokłada i zwraca `trwa`.
 * Zły zapis miesiąca rzuca `ZodError`, zanim cokolwiek trafi do kolejki.
 */
export async function zlecResetDemo(miesiac?: string): Promise<'zlecony' | 'trwa'> {
  const dane = biuroDemoResetRequested.parse({ miesiac });
  try {
    await sendJobEvent(biuroDemoResetRequested.create(dane), {
      inTransaction: async (tx) => {
        // Dwa kliknięcia naraz: drugie czeka tu na zapis pierwszego i dopiero wtedy pyta kolejkę.
        await tx.executeSql("SELECT pg_advisory_xact_lock(hashtext('biuro-demo-reset:zlecenie'))");
        const { rows } = await tx.executeSql(
          `SELECT 1 FROM ${getJobsSchema()}.job WHERE name = $1 AND state IN ('created', 'retry', 'active') LIMIT 1`,
          [KOLEJKA],
        );
        if (rows.length > 0) throw new ResetJuzTrwa();
      },
    });
    return 'zlecony';
  } catch (e) {
    if (e instanceof ResetJuzTrwa) return 'trwa';
    throw e;
  }
}

export type StanResetu =
  /** Nikt nie resetował albo minęło 7 dni, po których pg-boss usuwa zakończone zadania. */
  | { stan: 'brak' }
  | { stan: 'trwa'; od: string }
  | { stan: 'gotowe'; o: string }
  | { stan: 'blad'; o: string; powod: string };

export interface OstatniReset {
  /** Stan w kolejce. Błąd runnera też kończy zadanie jako `completed` (`run-job.ts`), stąd `wynik`. */
  state: string;
  utworzone: string | Date;
  zakonczone: string | Date | null;
  /** Ostatni wpis tego zadania w `inngest_run_log`. */
  wynik: string | null;
  powod: string | null;
}

const PRZERWANY = 'Reset został przerwany. Uruchom go jeszcze raz.';

export function ocenStanResetu(z: OstatniReset | undefined): StanResetu {
  if (!z) return { stan: 'brak' };
  const utworzone = new Date(z.utworzone).toISOString();
  if (['created', 'retry', 'active'].includes(z.state)) return { stan: 'trwa', od: utworzone };
  const o = z.zakonczone ? new Date(z.zakonczone).toISOString() : utworzone;
  // Bez wpisu o wyniku nie wiemy, czy zestaw jest pełny, więc nie mówimy „gotowe”.
  if (z.state === 'completed' && z.wynik === 'succeeded') return { stan: 'gotowe', o };
  return { stan: 'blad', o, powod: (z.state === 'completed' && z.wynik === 'failed' && z.powod) || PRZERWANY };
}

/** Stan ostatniego resetu. Błąd odczytu rzuca. */
export async function stanResetuDemo(): Promise<StanResetu> {
  const boss = await startBoss();
  const { rows } = await boss.getDb().executeSql(
    `SELECT j.state::text AS state, j.created_on AS utworzone, j.completed_on AS zakonczone, l.status AS wynik, l.error_message AS powod
       FROM ${getJobsSchema()}.job AS j
       LEFT JOIN LATERAL (
         SELECT status, error_message FROM public.inngest_run_log
          WHERE created_at >= j.created_on AND run_id = j.id::text AND event_name = j.name
          ORDER BY created_at DESC LIMIT 1
       ) AS l ON true
      WHERE j.name = $1
      ORDER BY j.created_on DESC LIMIT 1`,
    [KOLEJKA],
  );
  return ocenStanResetu((rows as OstatniReset[])[0]);
}
