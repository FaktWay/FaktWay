

import type { JobContext } from '@/lib/jobs/registry';
import { createAdminClient } from '@/lib/supabase/server';
import { logAuditSystem } from '@/lib/audit/log-system';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import {
  collectInvoiceStorageKeys,
  deleteInvoiceStorage,
  type RetainedInvoice,
} from '@/lib/retention/invoice-files';
import { blokadaKsef, planUsuniecia, type KorektaTrzymajaca, type PowodOdroczenia } from '@/lib/retention/plan-usuniecia';
import { wyslijUprzedzenia } from '@/lib/retention/uprzedzenia';
import { uprzedzeniaZBazy } from '@/lib/retention/uprzedzenia-baza';
import { wstepnyFiltr, type PowodD40 } from '@/lib/retention/warunki-d40';
import { czyRetencjaD40Wlaczona } from '@/lib/retention/wylacznik';

/**
 * Cron codziennie o 4:00 PL: usuwa faktury, których `scheduled_deletion_at`
 * już minął. Termin zapisuje archiwizacja: północ po dniu „archiwizacja plus
 * 8 lat”, czyli co najmniej 10 lat od wystawienia (`lib/retention/terminy.ts`).
 *
 * HARD DELETE — `invoice_line_items`, `ksef_submissions`, `xml_documents`
 * kasują się kaskadowo (FK ON DELETE CASCADE w schemacie). Najpierw pliki
 * w R2 i Glacier (`lib/retention/invoice-files.ts`), potem wiersz: odwrotna
 * kolejność zostawiała pliki bez śladu w bazie (AUD-45). Faktura, której
 * plików nie udało się usunąć, czeka do następnego przebiegu.
 *
 * FZ-005: korekta, koszt z KSeF, import płatności i strażnik cyklu KSeF
 * trzymają wiersz faktury w bazie (lista w `lib/retention/plan-usuniecia.ts`).
 * Plan rozstrzyga przed usunięciem plików: trzymana faktura zostaje z plikami
 * i dostaje nowy termin, reszta idzie po kolei (korekta przed oryginałem),
 * każda faktura osobnym DELETE, a wpis `retention.deletion_executed` dopiero
 * po usunięciu wiersza.
 *
 * O3: po fakturach job usuwa też dokumenty spoza KSeF (`usunDokumentySpozaKsef`, D60); faktury
 * wysłane do KSeF idą pod wyłącznikiem `retentionKsefInvoicesEnabled` (D42, `blokadaKsef`).
 */
/**
 * Runner joba (worker pg-boss).
 * Rejestracja pg-boss: lib/jobs/handlers/package-a.ts (kolejka cron.retention-delete).
 */
/** Powód odroczenia w `audit_logs` (`retention.deletion_postponed`). */
const POWODY: Readonly<Record<PowodOdroczenia | PowodD40, string>> = {
  cykl: 'recurring invoice template without its own copy (00239, D41)',
  rok: 'less than 10 years from end of issue year (D40)',
  uprzedzenie: 'no notice sent 90 days earlier (D40)',
  korekta: 'correction still retained',
  koszt: 'linked expense',
  platnosc: 'matched bank import',
  ksef: 'KSeF lifecycle guard (00132): in queue, offline queue or sending, or KSeF invoice while retentionKsefInvoicesEnabled is off',
};

async function usunFaktury({ step, logger }: JobContext) {
    const teraz = new Date();
    const nowIso = teraz.toISOString();

    // D40: wyłącznik czytany raz na przebieg; błąd odczytu rzuca (ponowienie), bo przy „nie wiem”
    // nie wolno usuwać według łagodniejszej reguły.
    const d40 = await step.run('flag-d40', async () => czyRetencjaD40Wlaczona());
    // D42 (O3): faktury wysłane do KSeF usuwamy tylko przy włączonym wyłączniku. Błąd odczytu
    // znaczy „wyłączone” (fail-closed: faktura wysłana zostaje), a reszta paczki idzie dalej.
    // D42 wymaga D40 (koniec roku wystawienia plus 10 lat i uprzedzenie 90 dni): przy wyłączonym
    // D40 faktury wysłane zostają, żeby wyłącznik D42 sam nie skracał terminu.
    const usuwajWyslane = await step.run('flag-ksef-invoices', async () => {
      try {
        const flaga = await getGlobalFlagForExecution('retentionKsefInvoicesEnabled');
        if (flaga && !d40) {
          logger.warn('Retencja: retentionKsefInvoicesEnabled jest włączony, ale retentionEndOfYearEnabled (D40) wyłączony, faktury wysłane do KSeF zostają', {});
          return false;
        }
        return flaga;
      } catch (e) {
        logger.warn('Retencja: nie udało się odczytać wyłącznika retentionKsefInvoicesEnabled, faktury wysłane do KSeF zostają', {
          error: e instanceof Error ? e.message : String(e),
        });
        return false;
      }
    });
    // Uprzedzenia (mail 90 dni przed) idą przed usuwaniem; bez wyłącznika zadanie nic nie robi.
    const uprzedzenia = await step.run('notices-d40', async () => wyslijUprzedzenia(uprzedzeniaZBazy, teraz));
    if (uprzedzenia.wyslane > 0 || uprzedzenia.bezAdresu > 0) {
      logger.info(`Retencja: uprzedzenia wysłane dla ${uprzedzenia.wyslane} firm, bez adresu ${uprzedzenia.bezAdresu}`);
    }

    const candidates = await step.run('find-candidates', async () => {
      const supabase = createAdminClient();
      const { data, error } = await supabase
        .from('invoices')
        .select('id, tenant_id, internal_number, issue_date, xml_storage_path, pdf_storage_path, archive_storage_path, outside_ksef_original_path, ksef_status, submitted_to_ksef_at, offline_idempotency_key')
        .not('scheduled_deletion_at', 'is', null)
        .lt('scheduled_deletion_at', nowIso)
        .limit(100);

      if (error) throw new Error(`Find candidates failed: ${error.message}`);
      return data ?? [];
    });

    if (candidates.length === 0) return { deleted: 0 };

    // D40 i D41: co czeka przed planem usunięcia (koniec roku, uprzedzenie, cykl bez kopii).
    const filtr = await step.run('filter-d40', async () => {
      const supabase = createAdminClient();
      const ids = candidates.map((c) => c.id as string);
      // D41: kopię cyklu uzupełnia baza (00239), dopiero potem sprawdzamy, które wzory jej nie mają.
      const { error: backfillError } = await supabase.rpc('recurring_snapshot_backfill', { p_template_invoice_ids: ids });
      if (backfillError) throw new Error(`Retencja: uzupełnienie kopii cykli nie powiodło się: ${backfillError.message}`);
      const { data: cykle, error: cykleError } = await supabase
        .from('recurring_invoices')
        .select('template_invoice_id')
        .in('template_invoice_id', ids)
        .is('template_snapshot', null);
      if (cykleError) throw new Error(`Retencja: odczyt cykli kandydatek nie powiódł się: ${cykleError.message}`);
      const uprz = new Map<string, string>();
      if (d40) {
        const { data: wiersze, error } = await supabase.from('retention_notices').select('invoice_id, sent_at').in('invoice_id', ids);
        if (error) throw new Error(`Retencja: odczyt uprzedzeń nie powiódł się: ${error.message}`);
        for (const w of wiersze ?? []) uprz.set(w.invoice_id as string, w.sent_at as string);
      }
      return wstepnyFiltr({
        kandydaci: candidates.map((c) => ({ id: c.id as string, issue_date: (c.issue_date as string | null) ?? null })),
        wlaczone: d40,
        uprzedzenia: uprz,
        cyklBezKopii: new Set((cykle ?? []).map((c) => c.template_invoice_id as string)),
        teraz,
      });
    });
    const poId0 = new Map(candidates.map((c) => [c.id as string, c]));
    for (const o of filtr.odroczone) {
      await step.run(`postpone-d40-${o.id}`, async () => {
        const invoice = poId0.get(o.id)!;
        const { error } = await createAdminClient().from('invoices').update({ scheduled_deletion_at: o.termin }).eq('id', o.id);
        if (error) throw new Error(`Postpone deletion failed for ${o.id}: ${error.message}`);
        await logAuditSystem({
          action: 'retention.deletion_postponed',
          tenantId: invoice.tenant_id,
          entityType: 'invoice',
          entityId: o.id,
          metadata: { internalNumber: invoice.internal_number, reason: POWODY[o.powod], until: o.termin },
        });
      });
    }
    if (filtr.odroczone.length > 0) logger.warn(`Retencja: ${filtr.odroczone.length} faktur czeka (D40: koniec roku, uprzedzenie; D41: cykl bez kopii)`);
    const dalej = new Set(filtr.dalej);
    const doPlanu = candidates.filter((c) => dalej.has(c.id as string));
    if (doPlanu.length === 0) return { deleted: 0, postponed: filtr.odroczone.length };

    // Przed usunięciem plików: co trzyma kandydatki kluczem bez kaskady.
    const plan = await step.run('plan', async () => {
      const supabase = createAdminClient();
      const ids = doPlanu.map((c) => c.id as string);
      const korekty = await readAllByIdInList<KorektaTrzymajaca>('Retencja: korekty kandydatek', ids, (values, afterId, limit) => {
        let query = supabase.from('invoices').select('id, parent_invoice_id, scheduled_deletion_at').in('parent_invoice_id', values);
        if (afterId) query = query.gt('id', afterId);
        return query.order('id', { ascending: true }).limit(limit);
      });
      const koszty = await readAllByIdInList<{ id: string; ksef_invoice_id: string }>('Retencja: koszty kandydatek', ids, (values, afterId, limit) => {
        let query = supabase.from('expenses').select('id, ksef_invoice_id').in('ksef_invoice_id', values);
        if (afterId) query = query.gt('id', afterId);
        return query.order('id', { ascending: true }).limit(limit);
      });
      // Płatności faktury znikają z nią kaskadą, ale import z banku trzyma płatność kluczem bez `ON DELETE`.
      const platnosci = await readAllByIdInList<{ id: string; invoice_id: string }>('Retencja: płatności kandydatek', ids, (values, afterId, limit) => {
        let query = supabase.from('payments').select('id, invoice_id').in('invoice_id', values);
        if (afterId) query = query.gt('id', afterId);
        return query.order('id', { ascending: true }).limit(limit);
      });
      const fakturaPlatnosci = new Map(platnosci.map((p) => [p.id, p.invoice_id]));
      const importy = await readAllByIdInList<{ id: string; matched_payment_id: string }>('Retencja: importy płatności', [...fakturaPlatnosci.keys()], (values, afterId, limit) => {
        let query = supabase.from('payment_imports').select('id, matched_payment_id').in('matched_payment_id', values);
        if (afterId) query = query.gt('id', afterId);
        return query.order('id', { ascending: true }).limit(limit);
      });
      const blokady: Array<{ id: string; powod: Exclude<PowodOdroczenia, 'korekta'> }> = [
        ...doPlanu.filter((c) => blokadaKsef(c, usuwajWyslane)).map((c) => ({ id: c.id as string, powod: 'ksef' as const })),
        ...koszty.map((k) => ({ id: k.ksef_invoice_id, powod: 'koszt' as const })),
        ...importy.map((i) => ({ id: fakturaPlatnosci.get(i.matched_payment_id)!, powod: 'platnosc' as const })),
      ];
      return planUsuniecia({ kandydaci: ids, korekty, blokady, teraz });
    });

    const poId = new Map(candidates.map((c) => [c.id as string, c]));

    for (const o of plan.odroczone) {
      await step.run(`postpone-${o.id}`, async () => {
        const invoice = poId.get(o.id)!;
        const { error } = await createAdminClient().from('invoices').update({ scheduled_deletion_at: o.termin }).eq('id', o.id);
        if (error) throw new Error(`Postpone deletion failed for ${o.id}: ${error.message}`);
        await logAuditSystem({
          action: 'retention.deletion_postponed',
          tenantId: invoice.tenant_id,
          entityType: 'invoice',
          entityId: o.id,
          metadata: { internalNumber: invoice.internal_number, reason: POWODY[o.powod], until: o.termin },
        });
      });
    }
    if (plan.odroczone.length > 0) logger.warn(`Retencja: ${plan.odroczone.length} faktur czeka (korekta, koszt, import płatności albo strażnik KSeF)`);

    logger.info(`Usuwam ${plan.kolejnosc.length} faktur (retencja)`);

    let deleted = 0;
    let bledyWierszy = 0;
    for (const id of plan.kolejnosc) {
      const invoice = poId.get(id)!;
      const result = await step.run(`purge-${id}`, async () => {
        let filesDeleted: number;
        let foreign: number;
        try {
          const keys = await collectInvoiceStorageKeys(createAdminClient(), invoice as RetainedInvoice);
          filesDeleted = await deleteInvoiceStorage(keys);
          foreign = keys.foreign;
        } catch (e) {
          logger.error('Retencja: pliki faktury nieusunięte — wiersz zostaje do następnego przebiegu', {
            invoiceId: invoice.id,
            error: e instanceof Error ? e.message : String(e),
          });
          return 'pliki' as const;
        }
        // Wiersz osobno: błąd jednej faktury nie zatrzymuje pozostałych.
        const { error } = await createAdminClient().from('invoices').delete().eq('id', invoice.id);
        if (error) {
          logger.error('Retencja: pliki usunięte, wiersz faktury został', { invoiceId: invoice.id, error: error.message });
          return 'wiersz' as const;
        }
        // Wpis po usunięciu wiersza: prawdziwy i jeden także przy ponowieniu.
        try {
          await logAuditSystem({
            action: 'retention.deletion_executed',
            tenantId: invoice.tenant_id,
            entityType: 'invoice',
            entityId: invoice.id,
            metadata: { internalNumber: invoice.internal_number, reason: '10-year retention expired', ksefSubmitted: invoice.submitted_to_ksef_at != null || invoice.offline_idempotency_key != null, filesDeleted, foreignKeysSkipped: foreign },
          });
        } catch (e) {
          logger.error('Retencja: faktura usunięta, wpis audytu nie zapisał się', { invoiceId: invoice.id, error: e instanceof Error ? e.message : String(e) });
        }
        return 'usunieta' as const;
      });
      if (result === 'usunieta') deleted++;
      if (result === 'wiersz') bledyWierszy++;
    }

    // Wiersz, którego baza nie dała usunąć po planie (nowa korekta albo koszt
    // w trakcie przebiegu): ponowienie zaplanuje go od nowa.
    if (bledyWierszy > 0) throw new Error(`Retencja: ${bledyWierszy} faktur bez usuniętego wiersza po usunięciu plików`);

    return { deleted, pending: plan.kolejnosc.length - deleted, postponed: plan.odroczone.length + filtr.odroczone.length };
}

/**
 * O3, D60: po fakturach dokumenty spoza KSeF (noty, proformy i oferty, potwierdzenia salda)
 * po końcu dziesiątego roku po roku wystawienia. Całość robi funkcja bazy
 * `retention_delete_outside_ksef_documents` (00240): wyłącznik `retentionOutsideKsefDocsEnabled`
 * sprawdza baza, wpis audytu `retention.document_deleted` powstaje w tej samej transakcji co
 * usunięcie, więc ponowienie od zera niczego nie dubluje. Błąd funkcji rzuca (ponowienie), ale
 * dopiero po fakturach, żeby błąd dokumentów nie zatrzymywał ich usuwania. Odwrotnie nie: wyjątek z faktur
 * (np. `bledyWierszy` po usunięciu plików) wstrzymuje usunięcie dokumentów na ten przebieg, do ponowienia.
 */
async function usunDokumentySpozaKsef({ step, logger }: JobContext) {
  return step.run('delete-outside-ksef-documents', async () => {
    const { data, error } = await createAdminClient().rpc('retention_delete_outside_ksef_documents', { p_limit: 200 });
    if (error) throw new Error(`Retencja: usunięcie dokumentów spoza KSeF nie powiodło się: ${error.message}`);
    const wynik = (data ?? {}) as { status?: string; deleted?: Record<string, number> };
    if (wynik.status === 'ok') {
      const razem = Object.values(wynik.deleted ?? {}).reduce((suma, n) => suma + n, 0);
      if (razem > 0) logger.info(`Retencja: usunięto ${razem} dokumentów spoza KSeF`, wynik.deleted);
    }
    return wynik;
  });
}

export async function runRetentionDelete(ctx: JobContext) {
  const faktury = await usunFaktury(ctx);
  const dokumenty = await usunDokumentySpozaKsef(ctx);
  return { ...faktury, documents: dokumenty };
}
