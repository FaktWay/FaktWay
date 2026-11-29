import { logAuditSystem } from '@/lib/audit/log-system';
import { sendEmail } from '@/lib/email/send';
import { logger } from '@/lib/observability/logger';
import { readAllById } from '@/lib/pagination/keyset';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { czyRetencjaD40Wlaczona } from '@/lib/retention/wylacznik';
import { trescUprzedzenia, type FakturaDoUprzedzenia, type UprzedzeniaDeps } from '@/lib/retention/uprzedzenia';
import { readTenantOwnerContact } from '@/lib/supabase/admin-queries';
import { createAdminClient } from '@/lib/supabase/server';

/** Najwyżej tyle faktur uprzedzamy w jednym przebiegu; reszta w następnym (co noc). */
const LIMIT_PRZEBIEGU = 500;

/** Prawdziwe zależności uprzedzeń: baza (klucz serwisowy), Resend i `audit_logs`. */
export const uprzedzeniaZBazy: UprzedzeniaDeps = {
  czyWlaczone: czyRetencjaD40Wlaczona,

  async pobierz(granicaIso) {
    const supabase = createAdminClient();
    const faktury = await readAllById<{ id: string; tenant_id: string; internal_number: string | null; scheduled_deletion_at: string }>(
      'Retencja: faktury do uprzedzenia',
      (afterId, limit) => {
        let q = supabase
          .from('invoices')
          .select('id, tenant_id, internal_number, scheduled_deletion_at')
          .not('scheduled_deletion_at', 'is', null)
          .lt('scheduled_deletion_at', granicaIso);
        if (afterId) q = q.gt('id', afterId);
        return q.order('id', { ascending: true }).limit(limit);
      },
    );
    const zUprzedzeniem = new Set(
      (
        await readAllByIdInList<{ id: string; invoice_id: string }>(
          'Retencja: wysłane uprzedzenia',
          faktury.map((f) => f.id),
          (values, afterId, limit) => {
            let q = supabase.from('retention_notices').select('id, invoice_id').in('invoice_id', values);
            if (afterId) q = q.gt('id', afterId);
            return q.order('id', { ascending: true }).limit(limit);
          },
        )
      ).map((n) => n.invoice_id),
    );
    return faktury
      .filter((f) => !zUprzedzeniem.has(f.id))
      .sort((a, b) => a.scheduled_deletion_at.localeCompare(b.scheduled_deletion_at) || a.id.localeCompare(b.id))
      .slice(0, LIMIT_PRZEBIEGU)
      .map((f): FakturaDoUprzedzenia => ({ id: f.id, tenantId: f.tenant_id, numer: f.internal_number, terminUsuniecia: f.scheduled_deletion_at }));
  },

  async wyslij(paczka) {
    const { email } = await readTenantOwnerContact(paczka.tenantId);
    if (!email) {
      logger.warn('Retencja: firma bez adresu właściciela, uprzedzenie nie wyszło, faktury czekają', { tenantId: paczka.tenantId });
      return 'brak-adresu';
    }
    const { data: firma, error } = await createAdminClient().from('tenants').select('name').eq('id', paczka.tenantId).maybeSingle();
    if (error) throw new Error(`Retencja: nie można odczytać nazwy firmy: ${error.message}`);
    const najwczesniej = paczka.faktury.reduce((a, f) => (f.terminUsuniecia < a ? f.terminUsuniecia : a), paczka.faktury[0]!.terminUsuniecia);
    const tresc = trescUprzedzenia({
      nazwaFirmy: firma?.name ?? 'Twoja firma',
      liczba: paczka.faktury.length,
      najwczesniejszyTermin: najwczesniej,
      adresEksportu: `${process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000'}/reports/exports`,
    });
    const wynik = await sendEmail({ to: email, subject: tresc.temat, html: tresc.html, category: 'transactional', idempotencyKey: paczka.klucz });
    if (!wynik.sent) {
      // Brak konfiguracji poczty to nie uprzedzenie: bez zapisu usunięcie czeka.
      logger.warn('Retencja: mail z uprzedzeniem nie wyszedł (poczta nieskonfigurowana), faktury czekają', { tenantId: paczka.tenantId });
      return 'brak-adresu';
    }
    return 'wyslano';
  },

  async zapisz(paczka, wyslanoIso) {
    const wiersze = paczka.faktury.map((f) => ({
      tenant_id: paczka.tenantId,
      invoice_id: f.id,
      deletion_at: f.terminUsuniecia,
      sent_at: wyslanoIso,
      batch_key: paczka.klucz,
    }));
    const { error } = await createAdminClient().from('retention_notices').upsert(wiersze, { onConflict: 'invoice_id', ignoreDuplicates: true });
    if (error) throw new Error(`Retencja: zapis uprzedzenia nie powiódł się: ${error.message}`);
    await logAuditSystem({
      action: 'retention.notice_sent',
      tenantId: paczka.tenantId,
      entityType: 'tenant',
      entityId: paczka.tenantId,
      metadata: { invoices: paczka.faktury.length, earliestDeletion: paczka.faktury[0]!.terminUsuniecia, batchKey: paczka.klucz },
    });
  },
};
