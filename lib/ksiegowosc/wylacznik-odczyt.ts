import 'server-only';

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { czyKsiegowoscWlaczona, type ObszarModulu } from '@/lib/ksiegowosc/wylacznik';

/**
 * Wyłącznik Księgowości na ścieżkach zapisu i plików (KSW-01).
 *
 * `czyKsiegowoscWlaczona` rzuca przy błędzie odczytu flagi firmy albo
 * globalnego stopu, bo „nie wiem” to nie „nie” (RP-WYL-01, F11-B6). Akcje
 * łapały ten wyjątek i odpowiadały zdaniem o wyłączonym module („nie jest
 * jeszcze dostępne dla tej firmy”), bez śladu dla operatora. Tu błąd odczytu
 * zostaje odmową (nic się nie zapisuje i plik nie wychodzi), ale z osobnym
 * zdaniem dla klienta i zgłoszeniem w Sentry; wyłączony obszar ma swoje zdanie
 * jak dotąd.
 */
export const WYLACZNIK_BLAD_ODCZYTU =
  'Nie udało się sprawdzić, czy ta część Księgowości jest włączona dla firmy. To błąd odczytu po naszej stronie i nic się nie zmieniło; można spróbować za chwilę.';

/**
 * Zdanie odmowy albo `null`, gdy obszar działa dla firmy. `niedostepne` to
 * zdanie wołającego dla obszaru wyłączonego (odczyt udany, `wlaczony: false`).
 */
export async function odmowaWylacznika(
  client: SupabaseClient,
  tenantId: string,
  obszar: ObszarModulu,
  niedostepne: string,
): Promise<string | null> {
  try {
    return (await czyKsiegowoscWlaczona(client, tenantId, obszar)).wlaczony ? null : niedostepne;
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'ksiegowosc.wylacznik' }, extra: { tenantId, obszar } });
    return WYLACZNIK_BLAD_ODCZYTU;
  }
}
