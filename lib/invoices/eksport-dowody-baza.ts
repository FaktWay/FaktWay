import type { SupabaseClient } from '@supabase/supabase-js';

import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import {
  EKSPORT_DOWODY_FLAG,
  walidujDowodyEksportu,
  type RodzajDowoduEksportu,
} from '@/lib/invoices/eksport-dowody-faktury';
import type { RozliczenieVat } from '@/lib/invoices/eksport-dowody';

/**
 * Baza dowodów wywozu (krok 2.3, PR3b; migracja 00246, tabela `invoice_export_proofs`). Za wyłącznikiem
 * `eksportDowodyEnabled` (bez migracji wiersza): brak wiersza, `false` albo błąd odczytu = wyłączone.
 * Zapis pyta o wyłącznik rozstrzygająco (`czyDowodyEksportuWlaczone` rzuca przy błędzie).
 */
export async function czyDowodyEksportuWlaczone(): Promise<boolean> {
  return getGlobalFlagForExecution(EKSPORT_DOWODY_FLAG);
}

export interface ZapisDowodowEksportu {
  tenantId: string;
  invoiceId: string;
  dataDostawy: string;
  rozliczenie: RozliczenieVat;
  rodzaj: RodzajDowoduEksportu | null;
  dataDowodow: string | null;
  dzis: string;
}

export type WynikZapisuDowodow = { ok: true } | { ok: false; komunikat: string };

/** Upsert po `invoice_id` (ponowienie daje ten sam wiersz). Wyłącznik wyłączony i błędna data to odmowa z komunikatem. */
export async function zapiszDowodyEksportu(db: Pick<SupabaseClient, 'from'>, w: ZapisDowodowEksportu): Promise<WynikZapisuDowodow> {
  if (!(await czyDowodyEksportuWlaczone())) {
    return { ok: false, komunikat: 'Dowody wywozu przy fakturze nie są jeszcze włączone dla Twojej firmy.' };
  }
  const walidacja = walidujDowodyEksportu({ dataDostawy: w.dataDostawy, rodzaj: w.rodzaj, dataDowodow: w.dataDowodow, dzis: w.dzis });
  if (!walidacja.ok) return walidacja;
  const { error } = await db.from('invoice_export_proofs').upsert(
    {
      tenant_id: w.tenantId,
      invoice_id: w.invoiceId,
      delivery_date: w.dataDostawy,
      vat_settlement: w.rozliczenie,
      proof_kind: w.rodzaj,
      proof_date: w.dataDowodow,
    },
    { onConflict: 'invoice_id' },
  );
  if (error) return { ok: false, komunikat: 'Nie udało się zapisać dowodu wywozu. Spróbuj ponownie za chwilę.' };
  return { ok: true };
}
