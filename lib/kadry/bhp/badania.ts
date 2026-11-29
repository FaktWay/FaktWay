import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { KadryOdmowaError, wymagajWlaczonego, type KontekstKadr } from '@/lib/kadry/osoby';
import { czyDzien } from '@/lib/kadry/rachunek/data-przychodu';
import { dniMiedzy } from '@/lib/kadry/terminy/kalendarz';

/**
 * Badania lekarskie i szkolenia BHP w kartotece pracownika (plan kadr i płac,
 * K11, R2). Zapisujemy tylko rodzaj, datę wykonania i datę ważności z
 * zaświadczenia: żadnego wyniku ani orzeczenia (dane o zdrowiu dopiero po
 * pytaniu 11 do prawnika, I-11). Terminów ważności NIE liczymy z przepisów:
 * wpisuje je klient, a my tylko przypominamy (I-4, I-15). Każda funkcja
 * zaczyna od wyłącznika `kadry` (I-17). Audyt robi wyzwalacz bazy (00304),
 * tu nie ma logowania ani zdarzeń (test I-11).
 */
export type RodzajWpisuBhp =
  | 'badanie_wstepne'
  | 'badanie_okresowe'
  | 'badanie_kontrolne'
  | 'szkolenie_bhp_wstepne'
  | 'szkolenie_bhp_okresowe';

export const RODZAJE_BHP: readonly RodzajWpisuBhp[] = [
  'badanie_wstepne',
  'badanie_okresowe',
  'badanie_kontrolne',
  'szkolenie_bhp_wstepne',
  'szkolenie_bhp_okresowe',
];

/** Rodzaje, dla których data ważności jest wymagana (okresowe zawsze mają następny termin). */
const WYMAGAJA_WAZNOSCI: readonly RodzajWpisuBhp[] = ['badanie_okresowe', 'szkolenie_bhp_okresowe'];

/** Dni przed końcem ważności, w których wychodzi przypomnienie (0 = w dniu końca). Wybór produktowy, nie przepis. */
export const DNI_PRZED_WAZNOSCIA = [30, 7, 1, 0] as const;

const NAZWY: Record<RodzajWpisuBhp, string> = {
  badanie_wstepne: 'badania wstępnego',
  badanie_okresowe: 'badania okresowego',
  badanie_kontrolne: 'badania kontrolnego',
  szkolenie_bhp_wstepne: 'szkolenia BHP wstępnego',
  szkolenie_bhp_okresowe: 'szkolenia BHP okresowego',
};

const SCIEZKA_DANE = 'Operator: brak, to błąd danych wpisanych przez klienta.';
const SCIEZKA_BAZA =
  'Operator: sprawdź błąd w logach aplikacji i wiersze w tabeli kadry_badania_bhp (service_role), runbook docs/runbooks/wdrozenie-produkcji.md.';

export interface WejscieWpisuBhp {
  pracownikId: string;
  rodzaj: RodzajWpisuBhp;
  dataWykonania: string;
  /** Z zaświadczenia; wymagana dla badania i szkolenia okresowego. */
  wazneDo?: string;
}

export async function zapiszWpisBhp(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  wejscie: WejscieWpisuBhp,
): Promise<{ wpisId: string }> {
  await wymagajWlaczonego();
  const nazwa = NAZWY[wejscie.rodzaj];
  if (!RODZAJE_BHP.includes(wejscie.rodzaj)) {
    throw new KadryOdmowaError('zle_dane', 'Wybierz rodzaj wpisu z listy (badanie albo szkolenie BHP), potem zapisz ponownie.', SCIEZKA_DANE);
  }
  if (WYMAGAJA_WAZNOSCI.includes(wejscie.rodzaj) && !wejscie.wazneDo) {
    throw new KadryOdmowaError(
      'brak_daty_waznosci',
      `Przy wpisie ${nazwa} podaj datę ważności z zaświadczenia, bo na jej podstawie przypominamy o terminie. Uzupełnij datę i zapisz ponownie.`,
      SCIEZKA_DANE,
    );
  }
  const daty = [wejscie.dataWykonania, ...(wejscie.wazneDo ? [wejscie.wazneDo] : [])];
  if (!daty.every(czyDzien) || (wejscie.wazneDo && wejscie.wazneDo < wejscie.dataWykonania)) {
    throw new KadryOdmowaError(
      'zle_daty',
      `Daty przy wpisie ${nazwa} wpisz jako istniejące dni (rok-miesiąc-dzień); data ważności nie może być wcześniejsza niż data wykonania. Popraw daty i zapisz ponownie.`,
      SCIEZKA_DANE,
    );
  }
  const wpisId = randomUUID();
  const { error } = await klient.from('kadry_badania_bhp').insert({
    id: wpisId,
    tenant_id: kontekst.tenantId,
    pracownik_id: wejscie.pracownikId,
    rodzaj: wejscie.rodzaj,
    data_wykonania: wejscie.dataWykonania,
    wazne_do: wejscie.wazneDo ?? null,
  });
  if (error) {
    throw new KadryOdmowaError(
      'blad_bazy',
      `Nie udało się zapisać wpisu ${nazwa}. Sprawdź, czy pracownik jest w Twojej firmie, i spróbuj ponownie.`,
      SCIEZKA_BAZA,
    );
  }
  return { wpisId };
}

export type StatusBhp = 'ok' | 'wkrotce' | 'po_terminie' | 'bez_terminu';

export interface WpisBhpDoOceny {
  id: string;
  rodzaj: RodzajWpisuBhp;
  dataWykonania: string;
  wazneDo: string | null;
}

/** Próg „wkrótce” to największy próg przypomnień; dalej niż to wpis jest „ok”. */
export function ocenWpisBhp(
  wpis: WpisBhpDoOceny,
  dzis: string,
): { status: StatusBhp; dniDoKonca: number | null } {
  if (wpis.wazneDo === null) return { status: 'bez_terminu', dniDoKonca: null };
  const dni = dniMiedzy(dzis, wpis.wazneDo);
  if (dni < 0) return { status: 'po_terminie', dniDoKonca: dni };
  return { status: dni <= Math.max(...DNI_PRZED_WAZNOSCIA) ? 'wkrotce' : 'ok', dniDoKonca: dni };
}

const WSTEPNE: readonly RodzajWpisuBhp[] = ['badanie_wstepne', 'szkolenie_bhp_wstepne'];

/**
 * Wpisy wstępne, których nie ma w kartotece. To informacja o stanie kartoteki
 * („nie ma wpisu”), nie ocena, czy obowiązek istnieje (wyjątki zależą od
 * okoliczności, których nie znamy).
 */
export function brakiWKartotece(wpisy: readonly { rodzaj: RodzajWpisuBhp }[]): RodzajWpisuBhp[] {
  return WSTEPNE.filter((r) => !wpisy.some((w) => w.rodzaj === r));
}

/** Treść przypomnienia: bez danych osobowych (I-11) i bez porad (I-15). */
export function trescPrzypomnieniaBhp(rodzaj: RodzajWpisuBhp, wazneDo: string, dni: number): { tytul: string; tresc: string } {
  const nazwa = NAZWY[rodzaj];
  const kiedy = dni === 0 ? 'Dziś' : dni === 1 ? 'Jutro' : `Za ${dni} dni`;
  return {
    tytul: 'Kończy się ważność badania lub szkolenia BHP',
    tresc: `${kiedy} kończy się ważność wpisu ${nazwa} jednego z pracowników (data z kartoteki: ${wazneDo}). Sprawdź listę wpisów w module kadr i, jeśli trzeba, wpisz nowe zaświadczenie.`,
  };
}
