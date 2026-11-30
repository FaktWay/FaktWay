/**
 * B2b-3: pobranie komunikatów Latarni (cron `ksef-health-check`) i ich odczyt
 * z Redisa (worker i aplikacja). Reguła terminu: `offline-awarie.ts`.
 *
 * Brak odpowiedzi nie nadpisuje ostatniego udanego odczytu. Bez danych
 * obowiązuje krótszy termin zwykły. Rzuca tylko `assertSendDeadline`, gdy
 * Redisa nie da się przeczytać po zwykłym terminie.
 */

import * as Sentry from '@sentry/nextjs';

import { cacheGet, cacheSet } from '@/lib/cache';
import { getRedis, isRedisConfigured } from '@/lib/cache/redis';
import type { KsefEnvironment } from '@/types/ksef';

import { fetchKsefMessages } from './latarnia';
import { outagesFromMessages, type KsefOutage } from './offline-awarie';
import { assertIssueDateSendable, issueDateSendable, type IssueDateRule } from './special-issue-date';

/** Zapis w Redisie: tyle, ile Latarnia trzyma komunikat po końcu zdarzenia. */
const SNAPSHOT_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Awarię „trwa” uznajemy tylko z odczytu młodszego niż doba — starszy niczego nie przedłuża. */
const OPEN_OUTAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const cacheKey = (env: KsefEnvironment) => `ksef:latarnia:outages:${env}`;

interface Snapshot {
  fetchedAt: string;
  outages: KsefOutage[];
}

/** Pobiera komunikaty MF i zapisuje je. */
export async function refreshKsefOutages(env: KsefEnvironment, now: Date = new Date()): Promise<void> {
  const messages = await fetchKsefMessages(env);
  if (!messages) return;
  const outages = messages === 'unreadable' ? null : outagesFromMessages(messages);
  if (!outages) {
    // MF coś ogłosiło, a my nie umiemy tego odczytać: terminy zostają krótkie.
    Sentry.captureMessage('Latarnia: komunikatu o awarii KSeF nie da się odczytać', {
      level: 'error',
      fingerprint: ['ksef-latarnia-nieczytelny-komunikat'],
      tags: { area: 'ksef.latarnia' },
    });
    return;
  }
  const snapshot: Snapshot = { fetchedAt: now.toISOString(), outages };
  await cacheSet(cacheKey(env), snapshot, SNAPSHOT_TTL_SECONDS);
}

/** Awarie z ostatniego udanego odczytu; `[]`, gdy go nie ma. Tylko produkcja ma Latarnię. */
export async function loadKsefOutages(env: KsefEnvironment | null, now: Date = new Date()): Promise<KsefOutage[]> {
  if (env !== 'production') return [];
  return usableOutages(await cacheGet<Snapshot>(cacheKey(env)), now);
}

function usableOutages(snapshot: Snapshot | null, now: Date): KsefOutage[] {
  if (!snapshot || !Array.isArray(snapshot.outages)) return [];
  const fresh = now.getTime() - Date.parse(snapshot.fetchedAt) <= OPEN_OUTAGE_MAX_AGE_MS;
  return snapshot.outages.filter((outage) => outage.endDay !== null || fresh);
}

/**
 * Bezpiecznik daty tuż przed wysyłką (runner i hak sesji). Po zwykłym terminie
 * decyzję daje tylko odczyt awarii, a odmowa jest ostateczna — dlatego błąd
 * Redisa rzuca zwykły błąd (ponowienie zadania), zamiast udawać „brak awarii”.
 */
export async function assertSendDeadline(
  rule: IssueDateRule,
  issueDate: string,
  env: KsefEnvironment,
  now: Date = new Date(),
): Promise<void> {
  let outages: KsefOutage[] = [];
  if (rule === 'regular' && env === 'production' && isRedisConfigured() && !issueDateSendable(rule, issueDate, now)) {
    outages = usableOutages(await getRedis().get<Snapshot>(cacheKey(env)), now);
  }
  assertIssueDateSendable(rule, issueDate, now, outages);
}
