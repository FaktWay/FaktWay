import { MUTE_AFTER_DISMISSALS, MUTE_DAYS, type DecisionState } from '@/lib/flo/decisions';
import { floDb, type FloDbClient, type FloDecisionRow } from '@/lib/flo/db-types';

/**
 * Zapis decyzji FLO sprzed Z-067, przeniesiony z `lib/flo/decisions.ts` bez zmian.
 *
 * Od 00247 decyzje zapisuje funkcja `flo_close_proposal` w bazie. Ten plik jest
 * wzorcem: `tests/rls-flo-zamkniecie-karty.test.ts` porównuje z nim liczniki
 * i daty ciszy z bazy, a testy jednostkowe przygotowują nim pamięć decyzji.
 */

export type FloDecision = 'accepted' | 'dismissed';

export function nextDecisionState(
  current: DecisionState | null,
  decision: FloDecision,
  now: Date = new Date(),
): DecisionState {
  const state: DecisionState = current ?? {
    accepted: 0,
    dismissed: 0,
    mutedUntil: null,
  };

  if (decision === 'accepted') {
    return {
      accepted: state.accepted + 1,
      // Seria odrzuceń przerwana — licznik od zera.
      dismissed: 0,
      // Skoro klient właśnie z tego skorzystał, cisza traci sens.
      mutedUntil: null,
    };
  }

  const dismissed = state.dismissed + 1;
  const shouldMute = dismissed >= MUTE_AFTER_DISMISSALS;

  return {
    accepted: state.accepted,
    dismissed,
    mutedUntil: shouldMute
      ? new Date(now.getTime() + MUTE_DAYS * 86_400_000).toISOString()
      : state.mutedUntil,
  };
}

export async function recordDecision(
  tenantId: string,
  kind: string,
  decision: FloDecision,
  now: Date = new Date(),
  db: FloDbClient = floDb(),
): Promise<DecisionState> {
  const current = await readState(tenantId, kind, db);
  const next = nextDecisionState(current, decision, now);

  const { error } = await db.from('flo_decisions').upsert(
    {
      tenant_id: tenantId,
      kind,
      accepted: next.accepted,
      dismissed: next.dismissed,
      muted_until: next.mutedUntil,
      last_at: now.toISOString(),
    },
    { onConflict: 'tenant_id,kind' },
  );

  if (error) throw new Error(error.message);
  return next;
}

/**
 * Wyciszenie na życzenie — przycisk „nigdy więcej takich”.
 *
 * Osobne od `recordDecision`, bo to nie jest drugie odrzucenie z rzędu,
 * tylko jasna prośba. Czekanie z ciszą do kolejnego razu byłoby ignorowaniem
 * tego, co człowiek właśnie powiedział.
 */
export async function muteKind(
  tenantId: string,
  kind: string,
  now: Date = new Date(),
  db: FloDbClient = floDb(),
): Promise<void> {
  const current = await readState(tenantId, kind, db);
  const { error } = await db.from('flo_decisions').upsert(
    {
      tenant_id: tenantId,
      kind,
      accepted: current?.accepted ?? 0,
      dismissed: Math.max(current?.dismissed ?? 0, MUTE_AFTER_DISMISSALS),
      muted_until: new Date(
        now.getTime() + MUTE_DAYS * 86_400_000,
      ).toISOString(),
      last_at: now.toISOString(),
    },
    { onConflict: 'tenant_id,kind' },
  );
  if (error) throw new Error(error.message);
}

/**
 * Zapis odpowiedzi „nie" — na poziomie SPRAWY, nie rodzaju.
 *
 * Klucz tematu identyfikuje sprawę (faktura, sprzedawca, miesiąc), więc
 * dwa „nie" o tej samej sprawie uciszają właśnie ją. Odpowiedzi o różnych
 * sprawach zbiera dopiero reguła tłumu.
 */
export async function recordSubjectDismissal(
  tenantId: string,
  topicKey: string,
  now: Date = new Date(),
  db: FloDbClient = floDb(),
): Promise<DecisionState> {
  return recordDecision(tenantId, topicKey, 'dismissed', now, db);
}

/**
 * Cisza w jednej sprawie na życzenie — bez czekania na drugie „nie".
 *
 * To samo co `muteKind`, tylko kluczem jest temat karty. Osobna nazwa, bo
 * `muteKind(tenant, 'expense.rule:Adobe')` czytałoby się jak pomyłka.
 */
export async function muteSubject(
  tenantId: string,
  topicKey: string,
  now: Date = new Date(),
  db: FloDbClient = floDb(),
): Promise<void> {
  return muteKind(tenantId, topicKey, now, db);
}

async function readState(
  tenantId: string,
  kind: string,
  db: FloDbClient,
): Promise<DecisionState | null> {
  const { data, error } = await db
    .from('flo_decisions')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('kind', kind)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) return null;

  const row = data as FloDecisionRow;
  return {
    accepted: row.accepted,
    dismissed: row.dismissed,
    mutedUntil: row.muted_until,
  };
}
