import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { GlobalFlag } from '@/lib/feature-flags/types';
import { createAdminClient } from '@/lib/supabase/admin';

/**
 * Tryb tylko do odczytu po końcu abonamentu (krok 6.4, decyzja D38).
 *
 * WŁĄCZNIK, nie hamulec: flaga `readOnlyAfterCancelEnabled` w
 * `global_feature_flags`. Brak wiersza, `false` albo błąd odczytu = bramka
 * zapisu nie działa (zachowanie sprzed kroku). Klientów obejmuje dopiero
 * wiersz `enabled = true`, który zakłada operator po zmianie regulaminu
 * i potwierdzeniu definicji z D38 przez prawnika (migracji nie ma).
 * Ścieżka operatora: `INSERT`/`UPDATE` wiersza flagi kluczem serwisowym,
 * wyłączenie to `enabled = false` (działa od następnej akcji, odczyt bez cache).
 *
 * DECYZJA AGENTA zamiast prawnika (D38 pkt 1, pewność średnia): koniec abonamentu
 * to ostatnia subskrypcja firmy w stanie `canceled`, `unpaid`,
 * `incomplete_expired`, `paused` (Stripe pauzuje tylko po końcu triala bez karty)
 * albo `trialing` z `trial_end` w przeszłości. `past_due` daje pełny dostęp.
 * Firma bez żadnej subskrypcji i `incomplete` (checkout w toku) mają pełny dostęp,
 * bo nie ma jeszcze „końca”. Błąd odczytu subskrypcji przy włączonej fladze
 * odmawia z prośbą o ponowienie: „nie wiem” to nie „tak”.
 */
export const FLAGA_TRYB_ODCZYTU = 'readOnlyAfterCancelEnabled' as const satisfies GlobalFlag;

export interface StanSubskrypcjiDoOceny {
  status: string;
  trial_end: string | null;
}

const STANY_KONCA = new Set(['canceled', 'unpaid', 'incomplete_expired', 'paused']);

/** Czysta reguła D38 pkt 1: czy firma jest po końcu abonamentu (tylko odczyt). */
export function czyPoKoncuAbonamentu(
  sub: StanSubskrypcjiDoOceny | null,
  teraz: Date = new Date(),
): boolean {
  if (!sub) return false;
  if (STANY_KONCA.has(sub.status)) return true;
  if (sub.status === 'trialing' && sub.trial_end) {
    return new Date(sub.trial_end).getTime() <= teraz.getTime();
  }
  return false;
}

export const KOMUNIKAT_TYLKO_ODCZYT =
  'Abonament tej firmy się zakończył, więc konto jest tylko do odczytu: nie można '
  + 'wystawiać ani zmieniać dokumentów. Nadal możesz przeglądać dane, pobrać eksport '
  + 'i archiwum oraz paczkę na kontrolę. Aby znów zapisywać, wznów abonament w '
  + 'Ustawienia > Abonament albo napisz do nas.';

export const KOMUNIKAT_BLAD_ABONAMENTU =
  'Nie udało się sprawdzić abonamentu firmy. Spróbuj ponownie za chwilę.';

export class TrybOdczytuError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrybOdczytuError';
  }
}

async function bramkaWlaczona(): Promise<boolean> {
  try {
    return await getGlobalFlagForExecution(FLAGA_TRYB_ODCZYTU);
  } catch {
    return false;
  }
}

/**
 * Bramka zapisu dla firmy: rzuca `TrybOdczytuError`, gdy flaga włączona
 * i firma jest po końcu abonamentu. Przy wyłączonej fladze nie czyta subskrypcji.
 */
export async function wymagajDostepuDoZapisu(tenantId: string): Promise<void> {
  if (!(await bramkaWlaczona())) return;
  const { data, error } = await createAdminClient()
    .from('subscriptions')
    .select('status, trial_end')
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new TrybOdczytuError(KOMUNIKAT_BLAD_ABONAMENTU);
  if (czyPoKoncuAbonamentu(data as StanSubskrypcjiDoOceny | null)) {
    throw new TrybOdczytuError(KOMUNIKAT_TYLKO_ODCZYT);
  }
}
