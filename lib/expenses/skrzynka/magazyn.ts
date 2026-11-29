import 'server-only';

import { acceptExpenseDocument } from '@/lib/expenses/accept-upload';
import { checkRateLimit } from '@/lib/rate-limit';
import { createAdminClient } from '@/lib/supabase/admin';

import { newInboxToken } from './adres';
import type {
  ClaimHandle,
  ClaimResult,
  InboundMail,
  InboxDeps,
  MailOutcome,
  MailboxRow,
  RefusalReason,
} from './przyjecie';
import { czySkrzynkaKosztowWlaczona } from './wylacznik';
import { normalizeSender } from './adres';

/**
 * Prawdziwe zależności skrzynki na koszty (baza, limity, odczyt zdjęć).
 * Zapisy robi klient administracyjny: wiadomość przychodzi bez sesji, a
 * firmę wyznacza token adresu, nie nagłówki. Brak wołających poza trasą
 * `app/api/email/expense-inbox/route.ts`.
 */

/** Wznowienie po awarii: dzierżawa wiadomości, żeby dwa ponowienia nie szły naraz. */
const LEASE_SECONDS = 300;
const HOUR_SECONDS = 3600;

export function skrzynkaDomain(): string | null {
  const domain = process.env.EXPENSE_INBOX_DOMAIN?.trim().toLowerCase();
  return domain ? domain : null;
}

export function inboxDeps(domain: string): InboxDeps {
  const db = createAdminClient();
  return {
    domain,
    isEnabled: czySkrzynkaKosztowWlaczona,

    async findMailbox(token): Promise<MailboxRow | null> {
      const { data, error } = await db
        .from('expense_inbox_mailboxes')
        .select('tenant_id, owner_id, enabled')
        .eq('token', token)
        .maybeSingle();
      if (error) throw new Error('skrzynka koszty: odczyt skrzynki nieudany');
      return data ? { tenantId: data.tenant_id, ownerId: data.owner_id, enabled: data.enabled === true } : null;
    },

    async isSenderAllowed(tenantId, email) {
      const { data, error } = await db
        .from('expense_inbox_allowed_senders')
        .select('id')
        .eq('tenant_id', tenantId)
        .eq('email', email)
        .maybeSingle();
      if (error) throw new Error('skrzynka koszty: odczyt listy nadawców nieudany');
      return data !== null;
    },

    async allow(key, limit) {
      const r = await checkRateLimit({ bucket: 'expense_mailbox', identifier: key, limit, windowSeconds: HOUR_SECONDS });
      return r.allowed;
    },

    async claim(tenantId, messageId, sender): Promise<ClaimResult> {
      const insert = await db
        .from('expense_inbox_messages')
        .insert({
          tenant_id: tenantId,
          message_id: messageId,
          sender,
          status: 'received',
          lease_until: new Date(Date.now() + LEASE_SECONDS * 1000).toISOString(),
        })
        .select('id')
        .single();
      if (!insert.error && insert.data) {
        return { state: 'new', done: 0, handle: { id: insert.data.id, tenantId } };
      }
      if (insert.error?.code !== '23505') throw new Error('skrzynka koszty: zgłoszenie wiadomości nieudane');

      const existing = await db
        .from('expense_inbox_messages')
        .select('id, status, attachments_done')
        .eq('tenant_id', tenantId)
        .eq('message_id', messageId)
        .single();
      if (existing.error || !existing.data) throw new Error('skrzynka koszty: odczyt wiadomości nieudany');
      if (existing.data.status !== 'received') return { state: 'duplicate' };

      // Wznowienie tylko, gdy dzierżawa wygasła (poprzednia próba padła), i tylko jednemu ponowieniu.
      const now = new Date();
      const lease = await db
        .from('expense_inbox_messages')
        .update({ lease_until: new Date(now.getTime() + LEASE_SECONDS * 1000).toISOString() })
        .eq('id', existing.data.id)
        .eq('status', 'received')
        .or(`lease_until.is.null,lease_until.lt.${now.toISOString()}`)
        .select('id')
        .maybeSingle();
      if (lease.error) throw new Error('skrzynka koszty: dzierżawa wiadomości nieudana');
      // Ktoś inny jeszcze ją przetwarza: dla mostu to powtórka, nie błąd.
      if (!lease.data) return { state: 'duplicate' };
      return {
        state: 'resume',
        done: existing.data.attachments_done ?? 0,
        handle: { id: existing.data.id, tenantId },
      };
    },

    accept: async (tenantId, ownerId, file) => {
      const r = await acceptExpenseDocument({ userId: ownerId, tenantId, file });
      return r.success
        ? { success: true, ocrJobId: r.ocrJobId }
        : { success: false, status: r.status, error: r.error };
    },

    async progress(handle: ClaimHandle | undefined, done: number) {
      if (!handle) return;
      const { error } = await db
        .from('expense_inbox_messages')
        .update({ attachments_done: done, updated_at: new Date().toISOString() })
        .eq('id', handle.id);
      if (error) throw new Error('skrzynka koszty: zapis postępu nieudany');
    },

    async finish(handle: ClaimHandle | undefined, outcome: MailOutcome) {
      if (!handle || outcome.result !== 'accepted') return;
      const { error } = await db
        .from('expense_inbox_messages')
        .update({
          status: 'done',
          accepted: outcome.accepted,
          skipped: outcome.skipped,
          lease_until: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', handle.id);
      if (error) throw new Error('skrzynka koszty: zamknięcie wiadomości nieudane');
    },

    async refuseLog(tenantId: string, mail: InboundMail, reason: RefusalReason) {
      // Powtórka tej samej odmowy nie dubluje wpisu (unikalny klucz firma + messageId).
      const { error } = await db.from('expense_inbox_messages').upsert(
        {
          tenant_id: tenantId,
          message_id: mail.messageId.slice(0, 998) || 'brak',
          sender: normalizeSender(mail.from) ?? mail.from.slice(0, 254),
          status: 'refused',
          reason,
        },
        { onConflict: 'tenant_id,message_id', ignoreDuplicates: true },
      );
      if (error) throw new Error('skrzynka koszty: zapis odmowy nieudany');
    },
  };
}

/** Skrzynka firmy: istniejąca albo nowa (`token` z `newInboxToken`). Dla ustawień firmy (część 3). */
export async function ensureMailbox(tenantId: string, ownerId: string): Promise<{ token: string }> {
  const db = createAdminClient();
  const existing = await db.from('expense_inbox_mailboxes').select('token').eq('tenant_id', tenantId).maybeSingle();
  if (existing.error) throw new Error('skrzynka koszty: odczyt skrzynki nieudany');
  if (existing.data) return { token: existing.data.token };
  const token = newInboxToken();
  const insert = await db
    .from('expense_inbox_mailboxes')
    .insert({ tenant_id: tenantId, token, owner_id: ownerId })
    .select('token')
    .single();
  if (insert.error || !insert.data) {
    if (insert.error?.code === '23505') return ensureMailbox(tenantId, ownerId);
    throw new Error('skrzynka koszty: utworzenie skrzynki nieudane');
  }
  return { token: insert.data.token };
}
