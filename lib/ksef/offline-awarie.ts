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
 * zwykły. Ten plik jest czysty (bez efektów); pobranie i zapis komunikatów:
 * `offline-awarie-odczyt.ts`.
 */

import { todayInWarsaw } from '@/lib/format/warsaw-date';

import { calculateOfflineDeadline, lastBusinessDayBefore } from './idempotency';
import type { LatarniaMessage } from './latarnia';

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

/** Dzień w Polsce; znacznik bez strefy czasowej odrzucamy (przy północy przesunąłby dzień). */
const day = (instant: string | null | undefined): string | null => {
  const at = /(Z|[+-]\d{2}:?\d{2})$/.test(instant ?? '') ? Date.parse(instant!) : Number.NaN;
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
  const linked = (start: LatarniaMessage, end: LatarniaMessage) =>
    (start.eventId != null && start.eventId === end.eventId) ||
    (start.category === end.category && !!start.start && start.start === end.start);
  // Koniec bez swojego początku (np. początek wypadł z listy) też opisuje okres,
  // ale tylko z datą końca: inaczej powstałaby awaria bez końca.
  const orphans = ends.filter((end) => !!end.end && !starts.some((start) => linked(start, end)));
  // Powiązany koniec; zwykłej awarii bez powiązania — pierwszy koniec tej kategorii
  // po starcie (krótsza awaria = nie przedłużamy po cichu). Awarii całkowitej tak
  // nie skracamy: ona przedłużenie znosi, więc tu krócej znaczyłoby dłuższy termin.
  const endOf = (start: LatarniaMessage) =>
    ends.find((end) => !!end.end && linked(start, end))?.end ??
    (start.category === 'FAILURE'
      ? ends
          .filter((end) => end.category === 'FAILURE' && Date.parse(end.end ?? '') >= Date.parse(start.start ?? ''))
          .map((end) => end.end!)
          .sort((a, b) => Date.parse(a) - Date.parse(b))[0]
      : undefined) ??
    null;

  const outages: KsefOutage[] = [];
  for (const message of [...starts, ...orphans]) {
    const startDay = day(message.start);
    const end = message.end ?? endOf(message);
    const endDay = end ? day(end) : null;
    if (!startDay || (end && !endDay)) return null;
    // Powiązany koniec w cięższej kategorii = awaria stała się całkowita.
    const total =
      message.category === 'TOTAL_FAILURE' ||
      ends.some((candidate) => candidate.category === 'TOTAL_FAILURE' && linked(message, candidate));
    const published = message.published ? day(message.published) : startDay;
    if (!published) return null;
    outages.push({
      kind: total ? 'total' : 'failure',
      startDay,
      // Nowsza wersja komunikatu może mieć późniejsze `published`; awarii całkowitej to nie odsuwa.
      announcedDay: total && startDay < published ? startDay : published,
      endDay,
    });
  }
  return outages;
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
 * przedłuża terminy; `null` = żadna. Liczą się awarie żywe i wcześniejsze, które
 * łączą się z nimi w łańcuch (art. 106nf ust. 5); wygasłe i niepołączone nie
 * cofają granicy, żeby przeterminowane faktury nie zajmowały paczek (A5).
 * Celowo luźna: dokładną decyzję podejmuje budowanie zdarzenia (`ksefResendFacts`).
 */
export function outageIssueDateFrom(outages: readonly KsefOutage[], today: string): string | null {
  const reachesDay = (o: KsefOutage, until: string) =>
    o.endDay === null || sevenBusinessDaysAfter(o.endDay) >= until;
  const announced = (o: KsefOutage) => (o.announcedDay < o.startDay ? o.announcedDay : o.startDay);
  const newestFirst = outages
    .filter((outage) => outage.kind === 'failure')
    .sort((a, b) => announced(b).localeCompare(announced(a)));
  let earliest: string | null = null;
  for (const outage of newestFirst) {
    const live = reachesDay(outage, today);
    const chained = earliest !== null && reachesDay(outage, earliest);
    if ((live || chained) && (earliest === null || announced(outage) < earliest)) earliest = announced(outage);
  }
  return earliest === null ? null : lastBusinessDayBefore(earliest);
}
