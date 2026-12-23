/**
 * Kto widzi kwoty modułu działalności (Z-018).
 *
 * Kwoty zależne od parametrów roku widzi tylko pracownik biura tej firmy,
 * w panelu biura. W firmie z biurem klient nie widzi też kwoty VAT: biuro
 * liczy ją w swoim programie.
 *
 * Czyta klient serwisowy, bo z tych odczytów wynika odmowa: RLS pokazuje
 * `biuro_klienci` tylko pracownikowi biura, więc sesja właściciela dostałaby
 * pustą listę i firma z biurem wyglądałaby na firmę bez biura. Oba pytania
 * oddają samo „tak” albo „nie”, a `tenantId` i `userId` podaje wołający
 * z sesji albo z zadania w tle, nigdy z treści żądania.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { BiuroKlientRow } from '@/lib/biuro/db-types';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { BrakEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { NAZWY_SEKCJI, type NazwaSekcji } from '@/lib/ksiegowosc/parametry';
import { createAdminClient } from '@/lib/supabase/admin';

/** `klient` (domyślnie): właściciel, telefon, zadania w tle. `biuro`: panel biura, z id zalogowanego. */
export type OdbiorcaKwot = 'klient' | { biuro: string };

/** Klient przy sekcji parametrów z podpisem księgowej: brak zamiast kwoty, jak przed podpisem. */
export const brakDlaKlienta = (sekcja: NazwaSekcji) =>
  `Kwoty z tej części (${NAZWY_SEKCJI[sekcja]}) pokazujemy tylko biuru rachunkowemu, które prowadzi firmę, więc tutaj ich nie pokazujemy.`;

/** Pozycja VAT u klienta w firmie z biurem. */
export const VAT_POLICZY_BIURO = 'VAT policzy biuro, więc kwoty VAT tutaj nie pokazujemy.';

/** Czy brak wynika z zasady „kwoty widzi biuro”, a nie z danych: nagłówek nie pisze wtedy „nie liczymy”. */
export const brakZasadyBiura = (brak: string) =>
  brak === VAT_POLICZY_BIURO || brak === VAT_BEZ_DOSTEPU || (Object.keys(NAZWY_SEKCJI) as NazwaSekcji[]).some((s) => brak === brakDlaKlienta(s));

/** Rozliczenia na ekran klienta (strona, telefon) bez wersji, których kwotę widzi tylko biuro (`Rozliczenie.tylkoBiuro`). */
export const rozliczeniaDlaKlienta = <T extends { tylkoBiuro?: true }>(rozliczenia: readonly T[]): T[] => rozliczenia.filter((r) => !r.tylkoBiuro);

/**
 * Zdanie dla klienta o zasłoniętych wierszach najmu (Z-018); `null`, gdy ich nie ma. Zasłonięta jest ewidencja z podziałem
 * na stawki, który robi moduł; lista wpisów ręcznych niżej dalej pokazuje to, co klient sam wpisał.
 */
export function zdanieZaslonietych(braki: readonly BrakEwidencji[]): string | null {
  const dokumenty = braki.filter((b) => b.zasloniety).map((b) => b.dokument);
  if (dokumenty.length === 0) return null;
  return (
    `Stawki przychodów z najmu (${dokumenty.join(', ')}) widzi na ekranie tylko biuro rachunkowe, jeśli prowadzi firmę, ` +
    'więc nie ma ich w tej ewidencji, a sum za ten miesiąc nie podajemy.'
  );
}

/** Pozycja VAT, gdy odbiorca `biuro` nie jest potwierdzonym pracownikiem biura tej firmy (także przy błędzie odczytu). */
export const VAT_BEZ_DOSTEPU = 'Nie potwierdziliśmy dostępu pracownika biura do tej firmy, więc kwoty VAT nie pokazujemy.';

/**
 * Biuro firmy; `null`, gdy panel biura jest wyłączony albo firma nie ma biura. Błąd odczytu rzuca.
 * Firma ma najwyżej jedno biuro, a osoba jeden wiersz w biurze (UNIQUE w 00243). Tabele nie mają
 * stanu: koniec współpracy to usunięty wiersz.
 */
async function biuroFirmy(tenantId: string): Promise<string | null> {
  if (!(await getGlobalFlagForExecution('biuroEnabled'))) return null;
  // Tabele biura dojdą do types/database.ts po wgraniu 00243 (typy z produkcji).
  const admin = createAdminClient() as unknown as SupabaseClient;
  const { data, error } = await admin.from('biuro_klienci').select('biuro_id').eq('tenant_id', tenantId).maybeSingle();
  if (error) throw new Error(`Nie udało się sprawdzić biura firmy: ${error.message}`);
  return (data as Pick<BiuroKlientRow, 'biuro_id'> | null)?.biuro_id ?? null;
}

/** Czy firma ma biuro. Błąd odczytu rzuca: „nie wiem” to nie „firma bez biura”. */
export async function firmaMaBiuro(tenantId: string): Promise<boolean> {
  return (await biuroFirmy(tenantId)) !== null;
}

/**
 * Czy użytkownik pracuje w biurze tej firmy i ma w niej aktywne członkostwo.
 * Fail-closed: błąd odczytu to brak kwot, z wpisem w Sentry.
 */
export async function widziKwotyBiura(tenantId: string, userId: string): Promise<boolean> {
  try {
    const biuroId = await biuroFirmy(tenantId);
    if (biuroId === null) return false;
    const admin = createAdminClient() as unknown as SupabaseClient;
    const [pracownik, czlonek] = await Promise.all([
      admin.from('biuro_pracownicy').select('id').eq('biuro_id', biuroId).eq('user_id', userId).maybeSingle(),
      admin.from('memberships').select('id').eq('organization_id', tenantId).eq('user_id', userId).eq('status', 'active').limit(1).maybeSingle(),
    ]);
    const blad = pracownik.error ?? czlonek.error;
    if (blad) throw new Error(`Nie udało się sprawdzić pracownika biura: ${blad.message}`);
    return pracownik.data !== null && czlonek.data !== null;
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'biuro.widok-kwot' }, extra: { tenantId, krok: 'pracownik-biura' } });
    return false;
  }
}
