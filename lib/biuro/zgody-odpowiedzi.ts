/**
 * Odpowiedź klienta na pytanie, czytana ze zgody zapisanej przy karcie
 * (`flo_approvals`). Zgoda powstaje przed zapisem odpowiedzi i żyje tak długo jak
 * karta; wpis w dzienniku może się nie udać i kasuje się po 12 miesiącach.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { FloApprovalRow, FloProposalRow } from '@/lib/flo/db-types';
import { wybranaOdpowiedz } from '@/lib/flo/functions/pytanie-klienta';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import type { FloAnswer, FloApproveInput } from '@/types/flo';

export type Zgoda = Pick<FloApprovalRow, 'id' | 'proposal_id' | 'user_id' | 'consumed_at'> & { input: FloApproveInput | null; odpowiedzi: unknown; /** Czy odpowiedziała osoba z biura, zapisane przy zgodzie (Z-161). Brak: zgoda sprzed zapisu albo nie udało się sprawdzić. */ zBiura?: unknown };

/** Wszystkie zgody podanych kart, także z prób, które karty nie zamknęły. */
export async function czytajZgody(client: SupabaseClient, tenantId: string, karty: string[]): Promise<Zgoda[]> {
  return readAllByIdInList<Zgoda>('zgody na odpowiedzi', karty, (ids, afterId, limit) => {
    let q = client
      .from('flo_approvals')
      .select('id, proposal_id, user_id, consumed_at, input:snapshot->input, odpowiedzi:snapshot->payload->odpowiedzi, zBiura:snapshot->zBiura')
      .eq('tenant_id', tenantId)
      .in('proposal_id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit) as unknown as PromiseLike<{ data: Zgoda[] | null; error: { message: string } | null }>;
  });
}

/** Zgoda, która zamknęła kartę: `executeProposal` zużywa ją i zamyka kartę z tym samym czasem, więc zgoda z innej próby nie pasuje. */
export function zgodaZamkniecia(karta: Pick<FloProposalRow, 'id' | 'executed_at'>, zgody: readonly Zgoda[]): Zgoda | undefined {
  if (karta.executed_at === null) return undefined;
  const chwila = Date.parse(karta.executed_at);
  return zgody.find((z) => z.proposal_id === karta.id && z.consumed_at !== null && Date.parse(z.consumed_at) === chwila);
}

/** Odpowiedź z listy, którą klient widział; `null`, gdy zgoda jej nie ma. */
export function odpowiedzZeZgody(zgoda: Zgoda | undefined): FloAnswer | null {
  return zgoda ? wybranaOdpowiedz({ odpowiedzi: zgoda.odpowiedzi }, zgoda.input ?? undefined) : null;
}
