import type { SupabaseClient } from '@supabase/supabase-js';

import { KadryOdmowaError, wymagajWlaczonego, type KontekstKadr } from '@/lib/kadry/osoby';
import { czyDzien } from '@/lib/kadry/rachunek/data-przychodu';
import type { StatusPpk } from './typy';

/**
 * Deklaracja PPK pracownika w kartotece (plan kadr i płac, K12). Zapisujemy
 * tylko status, daty i dodatkowe stopy wpisane przez klienta: żadnych danych
 * osobowych, kwot ani nazwy instytucji finansowej (umowa o prowadzenie PPK to
 * sprawa klienta). Granice stóp sprawdza silnik z rejestru (I-4), baza pilnuje
 * tylko dodatniości. Każda funkcja zaczyna od wyłącznika `kadry` (I-17). Audyt
 * robi wyzwalacz bazy (00305), tu nie ma logowania ani zdarzeń (I-11).
 */
export const STATUSY_PPK: readonly StatusPpk[] = ['zapisany', 'zrezygnowal', 'nie_objety'];

const SCIEZKA_DANE = 'Operator: brak, to błąd danych wpisanych przez klienta.';
const SCIEZKA_BAZA =
  'Operator: sprawdź błąd w logach aplikacji i wiersz w tabeli kadry_ppk_deklaracje (service_role), runbook docs/runbooks/wdrozenie-produkcji.md.';

export interface WejscieDeklaracjiPpk {
  pracownikId: string;
  status: StatusPpk;
  wplatyOd: string | null;
  dataRezygnacji: string | null;
  dodatkowaPracownikaPb: number;
  dodatkowaPracodawcyPb: number;
  obnizonaPracownikaPb: number | null;
}

const calkowitaNieujemna = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

export async function zapiszDeklaracjePpk(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  wejscie: WejscieDeklaracjiPpk,
): Promise<void> {
  await wymagajWlaczonego();
  if (!STATUSY_PPK.includes(wejscie.status)) {
    throw new KadryOdmowaError('zle_dane', 'Wybierz status PPK z listy (zapisany, zrezygnował albo nie objęty), potem zapisz deklarację PPK ponownie.', SCIEZKA_DANE);
  }
  if (wejscie.status !== 'nie_objety' && !wejscie.wplatyOd) {
    throw new KadryOdmowaError('zle_daty', 'Przy deklaracji PPK podaj datę, od której naliczamy wpłaty, potem zapisz ponownie.', SCIEZKA_DANE);
  }
  if (wejscie.status === 'zrezygnowal' && !wejscie.dataRezygnacji) {
    throw new KadryOdmowaError('zle_daty', 'Przy rezygnacji z PPK podaj datę złożenia deklaracji rezygnacji, potem zapisz ponownie.', SCIEZKA_DANE);
  }
  const daty = [wejscie.wplatyOd, wejscie.dataRezygnacji].filter((d): d is string => d !== null);
  if (!daty.every(czyDzien)) {
    throw new KadryOdmowaError('zle_daty', 'Daty w deklaracji PPK wpisz jako istniejące dni (rok-miesiąc-dzień), potem zapisz ponownie.', SCIEZKA_DANE);
  }
  const stopy = [wejscie.dodatkowaPracownikaPb, wejscie.dodatkowaPracodawcyPb, ...(wejscie.obnizonaPracownikaPb === null ? [] : [wejscie.obnizonaPracownikaPb])];
  if (!stopy.every(calkowitaNieujemna)) {
    throw new KadryOdmowaError('zla_kwota', 'Stopy wpłat PPK podaj w punktach bazowych jako liczby całkowite, bez ułamków i wartości ujemnych, potem zapisz deklarację PPK ponownie.', SCIEZKA_DANE);
  }
  const { error } = await klient.from('kadry_ppk_deklaracje').upsert(
    {
      tenant_id: kontekst.tenantId,
      pracownik_id: wejscie.pracownikId,
      status: wejscie.status,
      wplaty_od: wejscie.wplatyOd,
      data_rezygnacji: wejscie.dataRezygnacji,
      wplata_dod_pracownika_pb: wejscie.dodatkowaPracownikaPb,
      wplata_dod_pracodawcy_pb: wejscie.dodatkowaPracodawcyPb,
      obnizona_pracownika_pb: wejscie.obnizonaPracownikaPb,
    },
    { onConflict: 'pracownik_id' },
  );
  if (error) {
    throw new KadryOdmowaError(
      'blad_bazy',
      'Nie udało się zapisać deklaracji PPK. Sprawdź, czy pracownik jest w Twojej firmie, i spróbuj ponownie.',
      SCIEZKA_BAZA,
    );
  }
}
