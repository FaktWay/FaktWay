import { logAuditSystem } from '@/lib/audit/log-system';
import type { BiuroPracownikRow } from '@/lib/biuro/db-types';
import type { BiuroPoKoncie } from '@/lib/gdpr/zapowiedz-biura';
import { readAllById } from '@/lib/pagination/keyset';
import { usunLogaBiura } from '@/lib/storage/logo-biura';
import type { createAdminClient, createClient } from '@/lib/supabase/server';

/**
 * Kroki usunięcia konta, wspólne dla ścieżki
 * samoobsługowej (`executeGdprRequest`, lib/gdpr/deletion.ts) i panelu
 * admina (`deleteUserGdprAction`). Ścieżka samoobsługowa woła te same RPC
 * u siebie; obie muszą zachować kolejność: sprawdzenia → kroki odwracalne →
 * rozmowy z pomocą → biura bez nikogo → anonimizacja → deleteUser.
 */

type AdminClient = ReturnType<typeof createAdminClient>;
type RpcResult = { data: unknown; error: { message: string } | null };

/**
 * Klucze obce bez ON DELETE, które dalej wskazują konto (00113, AUD-41) —
 * lista „tabela.kolumna”. Niepusta = deleteUser padnie, więc wołać PRZED
 * pierwszym nieodwracalnym krokiem. Rzuca `deletion_blockers_check_failed`,
 * gdy odpowiedzi nie da się odczytać.
 */
export async function findUserDeletionForeignKeyBlockers(admin: AdminClient, userId: string): Promise<string[]> {
  const result = await (
    admin.rpc as unknown as (fn: 'gdpr_user_deletion_blockers', args: { p_user_id: string }) => Promise<RpcResult>
  )('gdpr_user_deletion_blockers', { p_user_id: userId });
  if (result.error || !Array.isArray(result.data)) throw new Error('deletion_blockers_check_failed');
  return result.data.map(String);
}

/**
 * Anonimizacja dziennika zdarzeń (00052): wpisy z `user_id` konta tracą
 * `user_id`, IP, przeglądarkę i metadane; samo zdarzenie zostaje. We wpisie o usunięciu
 * kosztu za samochód z UE znika też „kto zamknął sprawę” (00282). Polityka
 * prywatności: „po usunięciu Konta wpisy są anonimizowane”. Nieodwracalne —
 * wołać tuż przed deleteUser. Rzuca `audit_anonymize_failed`.
 */
export async function anonymizeUserAuditLogs(admin: AdminClient, userId: string): Promise<void> {
  const result = await (
    admin.rpc as unknown as (fn: 'anonymize_user_audit_logs', args: { p_user_id: string }) => Promise<RpcResult>
  )('anonymize_user_audit_logs', { p_user_id: userId });
  if (result.error) throw new Error('audit_anonymize_failed');
}

/** Co usunięcie konta zrobi z biurem rachunkowym, w którym ta osoba pracuje. */
export interface SkutekDlaBiura {
  biuroId: string;
  /** `zniknie`: nie zostaje nikt. `bez_wlasciciela`: zostają sami pracownicy, następcę wyznacza operator. */
  skutek: 'zniknie' | 'bez_wlasciciela';
}

type KlientBiur = AdminClient | Awaited<ReturnType<typeof createClient>>;
type WierszSkladu = Pick<BiuroPracownikRow, 'id' | 'biuro_id' | 'user_id' | 'rola'>;

/** Stronami: PostgREST ucina odpowiedź do 1000 wierszy bez błędu, a niewidoczny pracownik skasowałby biuro. */
function czytajPracownikow(klient: KlientBiur, kolumna: 'user_id' | 'biuro_id', wartosc: string): Promise<WierszSkladu[]> {
  return readAllById<WierszSkladu>('biuro_pracownicy: odczyt', (poId, limit) => {
    let pytanie = klient.from('biuro_pracownicy').select('id, biuro_id, user_id, rola').eq(kolumna, wartosc);
    if (poId) pytanie = pytanie.gt('id', poId);
    return pytanie.order('id', { ascending: true }).limit(limit);
  });
}

const inniWBiurze = async (klient: KlientBiur, biuroId: string, userId: string): Promise<WierszSkladu[]> =>
  (await czytajPracownikow(klient, 'biuro_id', biuroId)).filter((p) => p.user_id !== userId);

/**
 * Biura, w których odejście tej osoby coś zmienia, według składu z tej chwili.
 * Działa też na kliencie sesji: pracownik widzi przez RLS cały skład swojego
 * biura. Błąd odczytu rzuca, bo „nie wiem” nie może znaczyć „nie zostaje nikt”.
 */
export async function skutkiDlaBiur(klient: KlientBiur, userId: string): Promise<SkutekDlaBiura[]> {
  const skutki: SkutekDlaBiura[] = [];
  for (const moj of await czytajPracownikow(klient, 'user_id', userId)) {
    const inni = await inniWBiurze(klient, moj.biuro_id, userId);
    if (inni.length === 0) skutki.push({ biuroId: moj.biuro_id, skutek: 'zniknie' });
    else if (moj.rola === 'wlasciciel' && !inni.some((p) => p.rola === 'wlasciciel')) {
      skutki.push({ biuroId: moj.biuro_id, skutek: 'bez_wlasciciela' });
    }
  }
  return skutki;
}

/**
 * Biura, z którymi usunięcie konta coś zrobi, z nazwami do zapowiedzi na stronie i w aplikacji (Z-059,
 * Z-047). `null`: nie udało się sprawdzić; ekran mówi to wprost, bo usunięcie konta nie czeka na biuro.
 */
export async function biuraPoKoncie(klient: KlientBiur, userId: string): Promise<BiuroPoKoncie[] | null> {
  try {
    const skutki = await skutkiDlaBiur(klient, userId);
    if (skutki.length === 0) return [];
    const { data, error } = await klient.from('biura').select('id, nazwa').in('id', skutki.map((s) => s.biuroId));
    if (error) throw new Error(error.message);
    const nazwy = new Map((data as { id: string; nazwa: string }[]).map((b) => [b.id, b.nazwa]));
    return skutki.map(({ biuroId, skutek }) => ({ nazwa: nazwy.get(biuroId) ?? 'bez nazwy', skutek }));
  } catch (e) {
    console.error('[ustawienia/konto] biura po usunięciu konta:', e instanceof Error ? e.message : 'nieznany błąd');
    return null;
  }
}

/**
 * Z-059: usuwa biura, w których po tej osobie nie zostaje nikt. Pozostałe
 * działają dalej, a wiersz osoby zabiera kaskada razem z kontem. Baza sama
 * czyści powiązania (00243-00245, 00271): `biuro_klienci` znika, a firmy klientów,
 * `biuro_miesiace`, `biuro_kwoty` i `biuro_kwoty_wpisane` zostają z pustym `biuro_id`.
 * `biuro_kontrole_jpk` (00274) to notatki biura, więc znikają razem z nim.
 *
 * Nieodwracalne: wołać po wszystkich sprawdzeniach, tuż przed anonimizacją
 * i deleteUser. Pliki logo idą przed wierszem biura: gdy magazyn zawiedzie,
 * ponowienie dalej wie, czyje pliki skasować. Rzuca `office_lookup_failed`
 * albo `office_delete_failed`.
 */
export async function usunBiuraBezNikogo(admin: AdminClient, userId: string): Promise<void> {
  const nieOdczytano = () => {
    throw new Error('office_lookup_failed');
  };
  const skutki = await skutkiDlaBiur(admin, userId).catch(nieOdczytano);
  for (const { biuroId, skutek } of skutki) {
    if (skutek !== 'zniknie') continue;
    try {
      await usunLogaBiura(biuroId);
    } catch {
      throw new Error('office_delete_failed');
    }
    // Magazyn mógł odpowiadać długo, a operator w tym czasie dodać kogoś do biura: wtedy zostaje (bez logo).
    if ((await inniWBiurze(admin, biuroId, userId).catch(nieOdczytano)).length > 0) continue;
    const { error } = await admin.from('biura').delete().eq('id', biuroId);
    if (error) throw new Error('office_delete_failed');
    // Bez osoby i nazwy biura: konto zaraz zniknie, a wpis zostaje.
    await logAuditSystem({
      action: 'biuro.deleted', tenantId: null, entityType: 'biuro', entityId: biuroId,
      metadata: { reason: 'last_member_account_deleted' },
    });
  }
}
