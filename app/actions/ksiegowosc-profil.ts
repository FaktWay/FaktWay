'use server';

import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';

import { logAudit } from '@/lib/audit/log';
import {
  czytajWersjeProfilu,
  doWiersza,
  KOLUMNY_PROFILU,
  profilSchema,
  sprawdzZmianeFormy,
  wersjaNa,
  zWiersza,
  ZAKRES_V1_ODMOWA,
  type ZapisProfiluWejscie,
  type WersjaProfilu,
} from '@/lib/ksiegowosc/profil';
import {
  SKLADKI_BEZ_USTAWIEN,
  skladkiPrzedPierwszaWersja,
  sprawdzSkladkiZus,
  type SkladkiZusWejscie,
} from '@/lib/ksiegowosc/skladki-ksiegowej';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { ActionAuthError, requireOrgRole } from '@/lib/supabase/auth-context';

export type ZapisProfiluWynik =
  | { success: true; wersja: WersjaProfilu }
  | { success: false; error: string; pole?: string };

const NIEDOSTEPNE = 'Ustawienia podatkowe nie są jeszcze dostępne dla tej firmy.';
// Bez trybu rozkazującego (plan, sekcja 13); przy tym błędzie w bazie nic się nie zmieniło.
const BLAD_ZAPISU = 'Nie udało się zapisać ustawień podatkowych i nic się nie zmieniło. Można spróbować jeszcze raz.';

/**
 * Zapisuje wersję profilu podatkowego od `validFrom` (nowa albo poprawka
 * wersji z tym samym dniem). Tylko właściciel i administrator, klientem
 * z sesji (RLS z 00166 też to sprawdza), za wyłącznikiem modułu (obszar
 * `ustawienia`). Zmiana trafia do `audit_logs` z wersją przed i po.
 *
 * Ponowienie po każdym kroku: odczyt i walidacja nie mają efektów; zapis to
 * upsert po (`tenant_id`, `valid_from`), więc drugi taki sam zapis daje ten
 * sam wiersz; wpis audytu przy ponowieniu powtarza się z tym samym „przed
 * i po”, co jest prawdą o dwóch kliknięciach.
 */
export async function zapiszProfilPodatkowyAction(
  wejscie: ZapisProfiluWejscie,
  expectedTenantId: string,
): Promise<ZapisProfiluWynik> {
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin'], { expectedTenantId });
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }

  // Poza zakresem v1 (plan, D1) moduł dałby błędne kwoty po cichu, więc zapis
  // wymaga potwierdzenia; bez profilu moduł nie liczy.
  if (wejscie.zakresV1 !== true) return { success: false, error: ZAKRES_V1_ODMOWA, pole: 'zakresV1' };

  const parsed = profilSchema.safeParse(wejscie);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { success: false, error: issue?.message ?? 'Nieprawidłowe ustawienia podatkowe.', pole: issue?.path.join('.') };
  }
  const profil = parsed.data;

  let wersje: WersjaProfilu[];
  try {
    const werdykt = await czyKsiegowoscWlaczona(ctx.supabase, ctx.tenantId, 'ustawienia');
    if (!werdykt.wlaczony) return { success: false, error: NIEDOSTEPNE };
    wersje = await czytajWersjeProfilu(ctx.supabase, ctx.tenantId);
  } catch {
    // Wyjątek poza kontraktem { success:false } przewróciłby stronę w error.tsx.
    return { success: false, error: BLAD_ZAPISU };
  }

  const regula = sprawdzZmianeFormy(wersje, profil);
  if (regula) return { success: false, error: regula, pole: 'validFrom' };

  const przed = wersje.find((w) => w.validFrom === profil.validFrom) ?? null;

  // `tax_profiles` dojdzie do types/database.ts po wgraniu 00166 (typy z produkcji).
  const { data, error } = await (ctx.supabase as unknown as SupabaseClient)
    .from('tax_profiles')
    .upsert(doWiersza(ctx.tenantId, profil), { onConflict: 'tenant_id,valid_from' })
    .select(KOLUMNY_PROFILU)
    .single();

  if (error || !data) {
    // Wyzwalacz 00166 zwraca HINT. Sprawdzenie wyżej przeszło, więc wersje
    // zmieniły się w międzyczasie (np. zapis z drugiej karty).
    if (error?.hint === 'tax_profile_form_change') {
      return {
        success: false,
        error:
          'Forma opodatkowania zmienia się tylko od 1 stycznia, a ustawienia zmieniły się w międzyczasie. ' +
          'Po odświeżeniu strony widać aktualne wersje.',
        pole: 'validFrom',
      };
    }
    return { success: false, error: BLAD_ZAPISU };
  }

  const wersja = zWiersza(data as Parameters<typeof zWiersza>[0]);

  await logAudit({
    action: 'tax_profile.saved',
    tenantId: ctx.tenantId,
    userId: ctx.user.id,
    entityType: 'tax_profile',
    entityId: wersja.id,
    metadata: { validFrom: wersja.validFrom, zakresV1: true, przed, po: wersja },
  });

  revalidatePath('/reports/ustawienia-podatkowe');
  return { success: true, wersja };
}

/** Odpowiedź `skladki_zus_zapisz` (00255, 00272, 00294). */
type OdpowiedzSkladek =
  | { status: 'saved' | 'exists'; wersja: Parameters<typeof zWiersza>[0] }
  | { status: 'refused'; code: 'no_settings' }
  | { status: 'refused'; code: 'before_first'; first_from: string };

/**
 * Księgowa firmy (także pracownik biura) zapisuje tylko część „Składki ZUS”
 * (Z-100). Formę, stawkę, najem i rachunek przepisuje baza z wersji
 * obowiązującej w `validFrom`, a ślad w `audit_logs` powstaje w tej samej
 * transakcji. Drugi taki sam zapis nie zmienia nic i nie dodaje śladu.
 */
export async function zapiszSkladkiZusAction(
  wejscie: SkladkiZusWejscie,
  expectedTenantId: string,
): Promise<ZapisProfiluWynik> {
  let ctx;
  try {
    ctx = await requireOrgRole('accountant', { expectedTenantId });
  } catch (e) {
    if (e instanceof ActionAuthError) return { success: false, error: e.message };
    throw e;
  }

  let odpowiedz: OdpowiedzSkladek;
  try {
    const werdykt = await czyKsiegowoscWlaczona(ctx.supabase, ctx.tenantId, 'ustawienia');
    if (!werdykt.wlaczony) return { success: false, error: NIEDOSTEPNE };

    // Od formy zależy pytanie o pensję (Z-111). Forma z tego odczytu nie idzie do bazy, a bez wersji w tym dniu odmawia baza.
    const obowiazuje = wersjaNa(await czytajWersjeProfilu(ctx.supabase, ctx.tenantId), wejscie.validFrom);
    const parsed = sprawdzSkladkiZus(wejscie, obowiazuje?.forma ?? 'skala');
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { success: false, error: issue?.message ?? 'Nieprawidłowe składki ZUS.', pole: issue?.path.join('.') };
    }
    // Ta sama postać wartości co w wierszu właściciela; do bazy idą z niej tylko składki.
    const skladki = doWiersza(ctx.tenantId, parsed.data);

    // `skladki_zus_zapisz` dojdzie do types/database.ts po wgraniu 00255 (typy z produkcji).
    const { data, error } = await (ctx.supabase as unknown as SupabaseClient).rpc('skladki_zus_zapisz', {
      p_od: skladki.valid_from,
      p_etap: skladki.zus_etap,
      p_etap_od: skladki.zus_od,
      p_chorobowe: skladki.chorobowe,
      p_inne_osoby: skladki.zus_inne_osoby,
      p_wylaczenie_ulg: skladki.zus_wylaczenie_ulg,
      p_wyzsza_podstawa: skladki.zus_wyzsza_podstawa,
      p_najnizsza_pensja: skladki.zus_najnizsza_pensja,
      p_inne_tytuly: skladki.zus_inne_tytuly,
      p_miesiac_wieku: skladki.zus_miesiac_wieku,
    });
    if (error || !data) return { success: false, error: BLAD_ZAPISU };
    odpowiedz = data as OdpowiedzSkladek;
  } catch {
    return { success: false, error: BLAD_ZAPISU };
  }

  if (odpowiedz.status === 'refused') {
    return odpowiedz.code === 'no_settings'
      ? { success: false, error: SKLADKI_BEZ_USTAWIEN }
      : { success: false, error: skladkiPrzedPierwszaWersja(odpowiedz.first_from), pole: 'validFrom' };
  }

  revalidatePath('/reports/ustawienia-podatkowe');
  return { success: true, wersja: zWiersza(odpowiedz.wersja) };
}
