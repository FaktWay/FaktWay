/**
 * B2b-3: pobranie komunikatów Latarni (cron `ksef-health-check`) i ich odczyt
 * z Redisa (worker i aplikacja). Reguła terminu: `offline-awarie.ts`.
 *
 * Brak odpowiedzi nie nadpisuje ostatniego udanego odczytu. Nic tu nie rzuca:
 * bez danych obowiązuje krótszy termin zwykły.
 */

import * as Sentry from '@sentry/nextjs';

import { cacheGet, cacheSet } from '@/lib/cache';
import type { KsefEnvironment } from '@/types/ksef';

import { fetchKsefMessages } from './latarnia';
import { outagesFromMessages, type KsefOutage } from './offline-awarie';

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
  const outages = outagesFromMessages(messages);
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
  const snapshot = await cacheGet<Snapshot>(cacheKey(env));
  if (!snapshot || !Array.isArray(snapshot.outages)) return [];
  const fresh = now.getTime() - Date.parse(snapshot.fetchedAt) <= OPEN_OUTAGE_MAX_AGE_MS;
  return snapshot.outages.filter((outage) => outage.endDay !== null || fresh);
}
