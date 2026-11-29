/**
 * `cron.eksport-dowody` (krok 2.3, PR3b; RP-EX-01): codziennie o 08:30 przypomina w dzwonku o fakturach
 * eksportowych bez dowodów wywozu: tydzień i dzień przed terminem, przy przesunięciu na następny okres
 * (ust. 7) i przy stawce krajowej (ust. 7a). Tylko za wyłącznikiem `eksportDowodyEnabled`.
 *
 * Ponowienie od zera: wpis w dzwonku ma klucz `eksport-dowody:<faktura>:<etap>` (UNIQUE rodzaj+klucz, 00188),
 * a etap zależy od stanu, nie od dnia, więc drugi przebieg niczego nie dubluje. Błąd odczytu rzuca (pg-boss
 * ponowi). Błąd jednego wiersza nie zatrzymuje pozostałych, a zadanie kończy się błędem po przejściu całości.
 *
 * Rejestracja pg-boss: lib/jobs/handlers/package-b.ts
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { publishAppNotification } from '@/lib/app-notifications/publish';
import { czyDowodyEksportuWlaczone } from '@/lib/invoices/eksport-dowody-baza';
import type { RozliczenieVat } from '@/lib/invoices/eksport-dowody';
import { etapPrzypomnienia, ocenWierszEksportu, trescPrzypomnieniaEksportu } from '@/lib/invoices/eksport-dowody-faktury';
import { todayInWarsaw } from '@/lib/format/warsaw-date';

interface WierszBazy {
  id: string;
  tenant_id: string;
  invoice_id: string;
  delivery_date: string;
  vat_settlement: string;
  invoices: { number: string | null } | { number: string | null }[] | null;
}

function numerFaktury(w: WierszBazy): string | null {
  const f = Array.isArray(w.invoices) ? w.invoices[0] : w.invoices;
  return f?.number ?? null;
}

export async function przypomnijOEksporcie(
  admin: Pick<SupabaseClient, 'from'>,
  dzis: string,
): Promise<{ sprawdzone: number; wyslane: number; wylaczone?: true }> {
  if (!(await czyDowodyEksportuWlaczone())) return { sprawdzone: 0, wyslane: 0, wylaczone: true };

  const { data, error } = await admin
    .from('invoice_export_proofs')
    .select('id, tenant_id, invoice_id, delivery_date, vat_settlement, invoices(number)')
    .is('proof_date', null);
  if (error) throw new Error(`Nie udało się odczytać dowodów wywozu: ${error.message}`);

  const wiersze = (data ?? []) as unknown as WierszBazy[];
  let wyslane = 0;
  let bledy = 0;
  for (const w of wiersze) {
    try {
      const rozliczenie: RozliczenieVat = w.vat_settlement === 'kwartalne' ? 'kwartalne' : 'miesieczne';
      const wynik = ocenWierszEksportu({ dataDostawy: w.delivery_date, rozliczenie, dataDowodow: null }, dzis);
      const etap = etapPrzypomnienia(wynik, dzis);
      if (!etap) continue;
      const tresc = trescPrzypomnieniaEksportu({
        etap: etap.etap,
        numerFaktury: numerFaktury(w),
        invoiceId: w.invoice_id,
        terminDowodow: etap.terminDowodow,
      });
      await publishAppNotification(
        {
          tenantId: w.tenant_id,
          kind: 'tax_deadline',
          objectKey: `eksport-dowody:${w.invoice_id}:${etap.etap}`,
          title: tresc.tytul,
          body: tresc.tresc,
          link: tresc.adres,
        },
        { db: admin as SupabaseClient },
      );
      wyslane += 1;
    } catch {
      bledy += 1;
    }
  }
  if (bledy > 0) throw new Error(`Przypomnienia o dowodach wywozu: ${bledy} wierszy nie udało się przetworzyć`);
  return { sprawdzone: wiersze.length, wyslane };
}

export async function runEksportDowody() {
  return przypomnijOEksporcie((await import('@/lib/supabase/admin')).createAdminClient(), todayInWarsaw());
}
