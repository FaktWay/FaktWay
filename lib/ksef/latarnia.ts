/**
 * Latarnia: publiczne API MF o stanie KSeF, bez autoryzacji (CIRFMF/ksef-latarnia).
 * Publikuje przerwy i awarie, o których mowa w art. 106ne ustawy o VAT.
 *
 * Nasza sonda (`health-check.ts`) mierzy, czy KSeF odpowiada. Tylko Latarnia mówi, czy
 * MF ogłosiło awarię, a od tego zależą tryb prawny i termin dosłania faktur.
 *
 * Fail-open: brak odpowiedzi to brak wiedzy (`null`), nigdy wyjątek ani „awaria”.
 */

import { z } from 'zod';

import type { KsefEnvironment } from '@/types/ksef';

// Tylko produkcja. Testowa Latarnia (api-latarnia-test) trzyma od 31.01.2026
// demonstracyjne TOTAL_FAILURE, a ogłoszenia MF (art. 106ne) dotyczą
// produkcyjnego KSeF; przy KSEF_ENV=test baner pokazywałby fałszywą awarię.
const LATARNIA_URLS: Partial<Record<KsefEnvironment, string>> = {
  production: 'https://api-latarnia.ksef.mf.gov.pl',
};

const TIMEOUT_MS = 5000;

const statusSchema = z.object({
  status: z.enum(['AVAILABLE', 'MAINTENANCE', 'FAILURE', 'TOTAL_FAILURE']),
  messages: z
    .array(z.object({ category: z.string(), end: z.string().nullish() }))
    .nullish(),
});

const messagesSchema = z.array(
  z.object({
    id: z.string(),
    category: z.string(),
    type: z.string(),
    start: z.string().nullish(),
    end: z.string().nullish(),
    published: z.string().nullish(),
    eventId: z.number().nullish(),
    version: z.number().nullish(),
  }),
);

export type LatarniaMessage = z.infer<typeof messagesSchema>[number];

export type KsefOfficialStatusCode = z.infer<typeof statusSchema>['status'];

export interface KsefOfficialStatus {
  status: KsefOfficialStatusCode;
  /** Koniec z komunikatu tej samej kategorii; `null`, gdy MF go nie podało. */
  end: string | null;
}

export async function fetchKsefOfficialStatus(env: KsefEnvironment): Promise<KsefOfficialStatus | null> {
  const parsed = statusSchema.safeParse(await getLatarnia(env, '/status'));
  if (!parsed.success) return null;
  const { status, messages } = parsed.data;
  const end = messages?.find((message) => message.category === status)?.end ?? null;
  return { status, end };
}

/**
 * Komunikaty MF o przerwach i awariach (trzymane 30 dni po końcu zdarzenia);
 * `null` = brak odpowiedzi, `'unreadable'` = odpowiedź o nieznanym kształcie.
 */
export async function fetchKsefMessages(env: KsefEnvironment): Promise<LatarniaMessage[] | 'unreadable' | null> {
  const body = await getLatarnia(env, '/messages');
  if (body === null) return null;
  const parsed = messagesSchema.safeParse(body);
  return parsed.success ? parsed.data : 'unreadable';
}

/** Odpowiedź Latarni jako JSON; `null` przy każdym błędzie i poza produkcją. */
async function getLatarnia(env: KsefEnvironment, path: '/status' | '/messages'): Promise<unknown> {
  const baseUrl = LATARNIA_URLS[env];
  if (!baseUrl) return null;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
      redirect: 'error',
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}
