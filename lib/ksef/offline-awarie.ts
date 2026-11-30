/**
 * B2b-3 (plan „zero zgubionych faktur”): awarie KSeF ogłoszone przez MF (Latarnia,
 * `/messages`) i termin przesłania zwykłej faktury, który z nich wynika:
 *
 *   - faktura wystawiona w czasie awarii (art. 106nf ust. 1 i 4) albo wystawiona
 *     wcześniej, której awarię ogłoszono przed upływem terminu (art. 106nha
 *     pkt 1): 7 dni roboczych od dnia zakończenia awarii;
 *   - kolejna awaria ogłoszona w tym terminie: liczymy od jej końca (art. 106nf
 *     ust. 5);
 *   - awaria całkowita (art. 106nf ust. 7, 106nha pkt 2): bez przedłużenia.
 *     Zakazu wysyłki jeszcze nie egzekwujemy (ustalenie B2b-3-CALKOWITA w planie);
 *   - niedostępność (`MAINTENANCE`, art. 106nh) nie wchodzi do tej reguły.
 *
 * Przedłużenie tylko z komunikatu MF: bez danych obowiązuje krótszy termin
 * zwykły. Worker i aplikacja czytają ostatni udany odczyt Latarni z Redisa
 * (zapisuje go cron `ksef-health-check`); odczyt nigdy nie rzuca.
 */

import { cacheGet, cacheSet } from '@/lib/cache';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import type { KsefEnvironment } from '@/types/ksef';

import { calculateOfflineDeadline, lastBusinessDayBefore } from './idempotency';
import { fetchKsefMessages, type LatarniaMessage } from './latarnia';

export interface KsefOutage {
  kind: 'failure' | 'total';
  /** Dni w czasie polskim, `YYYY-MM-DD`. */
  startDay: string;
  announcedDay: string;
  /** `null` = awaria trwa. */
  endDay: string | null;
}

/** Termin, którego jeszcze nie ma: awaria trwa (7 dni roboczych liczy się od jej końca). */
export const OPEN_DEADLINE_DAY = '9999-12-31';

/** Zapis w Redisie: tyle, ile Latarnia trzyma komunikat po końcu zdarzenia. */
const SNAPSHOT_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Awarię „trwa” uznajemy tylko z odczytu młodszego niż doba — starszy niczego nie przedłuża. */
const OPEN_OUTAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const cacheKey = (env: KsefEnvironment) => `ksef:latarnia:outages:${env}`;

interface Snapshot {
  fetchedAt: string;
  outages: KsefOutage[];
}

const day = (instant: string | null | undefined): string | null => {
  const at = Date.parse(instant ?? '');
  return Number.isNaN(at) ? null : todayInWarsaw(new Date(at));
};

/**
 * Komunikaty Latarni → okresy awarii. Początek to `FAILURE_START` (najnowsza
 * wersja), koniec z niego samego albo z powiązanego `FAILURE_END`. `null` =
 * komunikatu o awarii nie umiemy odczytać, więc nie znamy obrazu.
 */
export function outagesFromMessages(messages: LatarniaMessage[]): KsefOutage[] | null {
  const failures = messages.filter((m) => m.category === 'FAILURE' || m.category === 'TOTAL_FAILURE');
  const latest = new Map<string, LatarniaMessage>();
  for (const message of failures) {
    const known = latest.get(message.id);
    if (!known || (message.version ?? 0) >= (known.version ?? 0)) latest.set(message.id, message);
  }
  const all = [...latest.values()];
  const ends = all.filter((m) => m.type === 'FAILURE_END');
  const starts = all.filter((m) => m.type !== 'FAILURE_END');
  // Koniec bez swojego początku (np. początek wypadł z listy) też opisuje okres.
  const linked = (start: LatarniaMessage, end: LatarniaMessage) =>
    start.category === end.category &&
    ((start.eventId != null && start.eventId === end.eventId) || (!!start.start && start.start === end.start));
  const orphans = ends.filter((end) => !starts.some((start) => linked(start, end)));

  const outages: KsefOutage[] = [];
  for (const message of [...starts, ...orphans]) {
    const startDay = day(message.start);
    const end = message.end ?? ends.find((candidate) => linked(message, candidate))?.end ?? null;
    const endDay = end ? day(end) : null;
    if (!startDay || (end && !endDay)) return null;
    outages.push({
      kind: message.category === 'TOTAL_FAILURE' ? 'total' : 'failure',
      startDay,
      announcedDay: day(message.published) ?? startDay,
      endDay,
    });
  }
  return outages;
}

/** Pobiera komunikaty MF i zapisuje je. Brak odpowiedzi nie nadpisuje ostatniego odczytu. Nie rzuca. */
export async function refreshKsefOutages(env: KsefEnvironment, now: Date = new Date()): Promise<void> {
  const messages = await fetchKsefMessages(env);
  const outages = messages && outagesFromMessages(messages);
  if (!outages) return;
  const snapshot: Snapshot = { fetchedAt: now.toISOString(), outages };
  await cacheSet(cacheKey(env), snapshot, SNAPSHOT_TTL_SECONDS);
}

/** Awarie z ostatniego udanego odczytu; `[]`, gdy go nie ma. Tylko produkcja ma Latarnię. */
export async function loadKsefOutages(env: KsefEnvironment | null, now: Date = new Date()): Promise<KsefOutage[]> {
  if (env !== 'production') return [];
  const snapshot = await cacheGet<Snapshot>(cacheKey(env));
  if (!snapshot || !Array.isArray(snapshot.outages)) return [];
  const fresh = now.getTime() - Date.parse(snapshot.fetchedAt) <= OPEN_OUTAGE_MAX_AGE_MS;
  return snapshot.outages.filter((outage) => outage.endDay !== null || fresh);
}

const sevenBusinessDaysAfter = (endDay: string) => todayInWarsaw(calculateOfflineDeadline(endDay, true));

/** Czy zdarzenie obejmuje fakturę z datą `issueDate`, której termin mija z końcem `deadline`. */
const reaches = (outage: KsefOutage, issueDate: string, deadline: string) =>
  (outage.endDay === null || outage.endDay >= issueDate) &&
  (outage.startDay <= issueDate || outage.announcedDay <= deadline);

/**
 * Ostatni dzień przesłania faktury z datą `issueDate` i terminem zwykłym
 * `regularDay` po uwzględnieniu awarii; `OPEN_DEADLINE_DAY`, gdy awaria trwa.
 */
export function deadlineWithOutages(issueDate: string, regularDay: string, outages: readonly KsefOutage[]): string {
  let deadline = regularDay;
  let extended = true;
  while (extended) {
    extended = false;
    for (const outage of outages) {
      if (outage.kind !== 'failure' || !reaches(outage, issueDate, deadline)) continue;
      const candidate = outage.endDay === null ? OPEN_DEADLINE_DAY : sevenBusinessDaysAfter(outage.endDay);
      if (candidate > deadline) {
        deadline = candidate;
        extended = true;
      }
    }
  }
  const total = outages.some((outage) => outage.kind === 'total' && reaches(outage, issueDate, deadline));
  return total ? regularDay : deadline;
}

/**
 * Dolna granica dat wystawienia dla zapytania crona, gdy któraś awaria jeszcze
 * przedłuża terminy; `null` = żadna. Celowo luźna: dokładną decyzję podejmuje
 * budowanie zdarzenia (`ksefResendFacts`).
 */
export function outageIssueDateFrom(outages: readonly KsefOutage[], today: string): string | null {
  const failures = outages.filter((outage) => outage.kind === 'failure');
  const live = failures.some((o) => o.endDay === null || sevenBusinessDaysAfter(o.endDay) >= today);
  if (!live) return null;
  const earliest = failures
    .map((o) => (o.announcedDay < o.startDay ? o.announcedDay : o.startDay))
    .sort()[0]!;
  return lastBusinessDayBefore(earliest);
}
