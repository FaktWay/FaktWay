'use server';

import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';

import { toggleTenantFlagAction } from '@/app/admin/flags/actions';
import { dodajPracownika, odmowa, zalozBiuro, zmienPracownika, type WynikZapisu } from '@/lib/admin/biura';
import { odepnijFirme, podepnijFirme, przeszkodaModulu, przeszkodaPytan, szukajFirm, type FirmaDoWyboru } from '@/lib/admin/biuro-firmy';
import { przelaczPytania } from '@/lib/admin/biuro-pytania';
import type { AuditAction } from '@/lib/audit/log';
import { logAuditSystem } from '@/lib/audit/log-system';
import { requireAdmin, type AdminContext } from '@/lib/auth/admin-guard';
import { czytajFlageFirmy } from '@/lib/ksiegowosc/wylacznik';
import { createAdminClient } from '@/lib/supabase/admin';

export type WynikAkcji = { success: true; message: string } | { success: false; error: string };

/** Dziennik i odświeżenie stron. W dzienniku jest identyfikator osoby, nigdy jej adres. */
async function zakoncz(
  operator: AdminContext,
  action: AuditAction,
  wynik: WynikZapisu,
  message: string,
): Promise<WynikAkcji> {
  if (wynik.slad) {
    await logAuditSystem({
      action,
      tenantId: wynik.slad.firmaId ?? null,
      userId: operator.userId,
      entityType: 'biuro',
      entityId: wynik.slad.biuroId,
      metadata: wynik.slad.dane,
    });
    revalidatePath('/admin/biura');
    revalidatePath(`/admin/biura/${wynik.slad.biuroId}`);
  }
  return wynik.ok ? { success: true, message } : { success: false, error: wynik.error };
}

export async function zalozBiuroAction(nazwa: string, email: string): Promise<WynikAkcji> {
  const operator = await requireAdmin();
  return zakoncz(operator, 'admin.biuro.created', await zalozBiuro(createAdminClient(), nazwa, email), 'Biuro założone');
}

export async function dodajPracownikaAction(biuroId: string, email: string, rola: string): Promise<WynikAkcji> {
  const operator = await requireAdmin();
  const wynik = await dodajPracownika(createAdminClient(), biuroId, email, rola);
  return zakoncz(operator, 'admin.biuro.member_added', wynik, 'Osoba dodana do biura');
}

export async function zmienRoleAction(biuroId: string, pracownikId: string, rola: string): Promise<WynikAkcji> {
  const operator = await requireAdmin();
  // `null` znaczy w `zmienPracownika` usunięcie, a tę akcję można wywołać z dowolną wartością.
  const wynik = await zmienPracownika(createAdminClient(), biuroId, pracownikId, rola ?? '');
  return zakoncz(operator, 'admin.biuro.member_role_changed', wynik, 'Rola zmieniona');
}

export async function usunPracownikaAction(biuroId: string, pracownikId: string): Promise<WynikAkcji> {
  const operator = await requireAdmin();
  const wynik = await zmienPracownika(createAdminClient(), biuroId, pracownikId, null);
  return zakoncz(operator, 'admin.biuro.member_removed', wynik, 'Osoba usunięta z biura');
}

// ─── Firmy klientów biura (Z-058) ───────────────────────────────

export type WynikSzukania = { success: true; firmy: FirmaDoWyboru[] } | { success: false; error: string };

export async function szukajFirmyAction(biuroId: string, nip: string): Promise<WynikSzukania> {
  await requireAdmin();
  const wynik = await szukajFirm(createAdminClient(), biuroId, nip);
  return wynik.ok ? { success: true, firmy: wynik.firmy } : { success: false, error: wynik.error };
}

/** Sam wiersz powiązania. Modułu składek podpięcie nie rusza: komu wolno go włączyć, mówi brama z sekcji 11 planu księgowości. */
export async function podepnijFirmeAction(biuroId: string, tenantId: string, rodzaj: string): Promise<WynikAkcji> {
  const operator = await requireAdmin();
  const wynik = await podepnijFirme(createAdminClient(), biuroId, tenantId, rodzaj);
  return zakoncz(operator, wynik.ok ? 'admin.biuro.client_attached' : 'admin.biuro.questions_changed', wynik, 'Firma podpięta do biura');
}

export async function odepnijFirmeAction(biuroId: string, tenantId: string): Promise<WynikAkcji> {
  const operator = await requireAdmin();
  const wynik = await odepnijFirme(createAdminClient(), biuroId, tenantId);
  // Gdy odpięcie się przerwało, dziennik firmy mówi tylko o jej pytaniach, bo firma jest dalej podpięta.
  return zakoncz(operator, wynik.ok ? 'admin.biuro.client_detached' : 'admin.biuro.questions_changed', wynik, 'Firma odpięta od biura');
}

/**
 * Przełącznik „Licz składki w FaktWay”: zapis flagi z `/admin/flags`, razem z jego wpisem w dzienniku.
 * `bramaSpelniona`: operator potwierdza, że brama z sekcji 11 docs/koordynacja/PLAN-KSIEGOWOSC-JDG.md jest
 * spełniona dla tej firmy. Program jej nie ocenia. Wyłączenie potwierdzenia nie wymaga.
 */
export async function przelaczModulAction(
  biuroId: string,
  tenantId: string,
  wlacz: boolean,
  bramaSpelniona: boolean,
): Promise<WynikAkcji> {
  await requireAdmin();
  const blad = (powod: Parameters<typeof odmowa>[0]): WynikAkcji => ({ success: false, error: odmowa(powod).error });
  // Akcję można wywołać z dowolną wartością, a tylko `false` ma wyłączać.
  if (wlacz !== false && bramaSpelniona !== true) return blad('brama');
  const nowy = wlacz !== false;

  const klient = createAdminClient();
  const przeszkoda = await przeszkodaModulu(klient, biuroId, tenantId);
  if (przeszkoda) return { success: false, error: przeszkoda.error };
  let powodBledu: 'modulBlad' | 'modulNieznany' = 'modulBlad';
  try {
    const stan = () => czytajFlageFirmy(klient as unknown as SupabaseClient, tenantId);
    if ((await stan()) === nowy) return blad('modulBezZmiany');
    let zapis = await toggleTenantFlagAction(tenantId, 'ksiegowosc_enabled', nowy);
    // Zapis wszedł, a zginęła odpowiedź: ten sam zapis drugi raz nic nie zmienia, a dopisuje dziennik i czyści pamięć podręczną.
    if (!zapis.success) {
      powodBledu = 'modulNieznany';
      if ((await stan()) === nowy) zapis = await toggleTenantFlagAction(tenantId, 'ksiegowosc_enabled', nowy);
      else powodBledu = 'modulBlad';
    }
    if (zapis.success) {
      revalidatePath(`/admin/biura/${biuroId}`);
      return { success: true, message: nowy ? 'FaktWay liczy składki tej firmy' : 'Moduł składek wyłączony' };
    }
    console.error('[admin/biura] moduł składek:', zapis.error);
  } catch (e) {
    console.error('[admin/biura] moduł składek:', e instanceof Error ? e.message : e);
  }
  return blad(powodBledu);
}

/** Przełącznik „Pytania do klienta” (Z-127): pięć rodzajów pytań razem, jednej firmie, z powodem. Wyłączenie zamyka też pytania, które już czekają (Z-152). */
export async function przelaczPytaniaAction(biuroId: string, tenantId: string, wlacz: boolean, powod: string): Promise<WynikAkcji> {
  const operator = await requireAdmin();
  const klient = createAdminClient();
  const wynik = (await przeszkodaPytan(klient, biuroId, tenantId)) ?? (await przelaczPytania(klient, biuroId, tenantId, wlacz, powod));
  return zakoncz(operator, 'admin.biuro.questions_changed', wynik, wlacz ? 'Pytania do klienta włączone' : 'Pytania do klienta wyłączone');
}
