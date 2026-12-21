/**
 * Dokumenty z żywej karty skrzynki (E1-W10-d). `createProposal` podmienia
 * `payload`, więc kolejny przebieg tego samego dnia musi je dołączyć sam,
 * inaczej karta pokazuje tylko ostatnią paczkę.
 */

import { floDb } from '@/lib/flo/db-types';
import type { ClassifiedDocument } from '@/lib/flo/functions/expense-inbox';
import { inListChunks } from '@/lib/pagination/in-list';
import { createAdminClient } from '@/lib/supabase/admin';

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * Kwoty czytamy z faktur, a decyzję bierzemy z karty: „znany sprzedawca” liczył
 * się przed tamtym przebiegiem i dziś wyszedłby inaczej. Błąd odczytu rzuca,
 * więc karta zostaje, jaka była. Powtórzone id wchodzi raz.
 */
export async function readCarriedInboxDocuments(
  tenantId: string,
  topicKey: string,
  freshIds: ReadonlySet<string>,
): Promise<ClassifiedDocument[]> {
  const card = await floDb()
    .from('flo_proposals')
    .select('payload')
    .eq('tenant_id', tenantId)
    .eq('topic_key', topicKey)
    .eq('status', 'open')
    .maybeSingle();
  if (card.error) throw new Error(card.error.message);

  const payload: Record<string, unknown> = card.data?.payload ?? {};
  const carried = [...new Set(ids(payload.documentIds))].filter((id) => !freshIds.has(id));
  const needsDecision = new Set(ids(payload.needsDecisionIds));
  const documents: ClassifiedDocument[] = [];
  for (const chunk of inListChunks(carried)) {
    const { data, error } = await createAdminClient()
      .from('invoices')
      .select('id, gross_total, seller_nip, issue_date')
      .eq('tenant_id', tenantId)
      .in('id', chunk);
    if (error) throw new Error(error.message);
    for (const row of data ?? []) {
      documents.push({
        id: row.id as string,
        sellerName: null,
        sellerNip: (row.seller_nip as string | null) ?? null,
        grossAmount: Number(row.gross_total ?? 0),
        issueDate: row.issue_date as string,
        decision: needsDecision.has(row.id as string) ? 'needs_decision' : 'recognized',
      });
    }
  }
  return documents;
}
