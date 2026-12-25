'use server';

import type { SupabaseClient } from '@supabase/supabase-js';
import { revalidatePath } from 'next/cache';

import { toggleTenantFlagAction } from '@/app/admin/flags/actions';
import { dodajPracownika, odmowa, zalozBiuro, zmienPracownika, type WynikZapisu } from '@/lib/admin/biura';
import { odepnijFirme, podepnijFirme, przeszkodaModulu, szukajFirm, type FirmaDoWyboru } from '@/lib/admin/biuro-firmy';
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

/** Włącza moduł składek zapisem z `/admin/flags` (z jego wpisem w dzienniku); włączonego nie rusza. */
async function wlaczModul(tenantId: string, biuroId: string): Promise<'byl' | 'wlaczony' | 'blad'> {
  try {
    const wlaczony = () => czytajFlageFirmy(createAdminClient() as unknown as SupabaseClient, tenantId);
    if (await wlaczony()) return 'byl';
    let zapis = await toggleTenantFlagAction(tenantId, 'ksiegowosc_enabled', true);
    // Zapis wszedł, a zginęła odpowiedź: ten sam zapis drugi raz nic nie zmienia, a dopisuje dziennik i czyści pamięć podręczną.
    if (!zapis.success && (await wlaczony())) zapis = await toggleTenantFlagAction(tenantId, 'ksiegowosc_enabled', true);
    if (zapis.success) {
      revalidatePath(`/admin/biura/${biuroId}`);
      return 'wlaczony';
    }
    console.error('[admin/biura] moduł składek:', zapis.error);
  } catch (e) {
    console.error('[admin/biura] moduł składek:', e instanceof Error ? e.message : e);
  }
  return 'blad';
}

/**
 * Podpina firmę, a działalności włącza moduł składek. Ponowienie jest
 * bezpieczne: powiązanie jest jedno (UNIQUE), a gdy zabrakło modułu, druga
 * próba tylko go włącza.
 */
export async function podepnijFirmeAction(biuroId: string, tenantId: string, rodzaj: string): Promise<WynikAkcji> {
  const operator = await requireAdmin();
  const wynik = await podepnijFirme(createAdminClient(), biuroId, tenantId, rodzaj);
  if (!wynik.ok) return { success: false, error: wynik.error };
  if (wynik.nowe) await zakoncz(operator, 'admin.biuro.client_attached', wynik, '');
  if (rodzaj === 'spolka') return { success: true, message: 'Firma podpięta' };

  const modul = await wlaczModul(tenantId, biuroId);
  if (modul === 'blad') return { success: false, error: odmowa('niepelne').error };
  if (modul === 'byl' && !wynik.nowe) return { success: false, error: odmowa('juzPodpieta').error };
  return { success: true, message: 'Firma podpięta, moduł składek włączony' };
}

export async function odepnijFirmeAction(biuroId: string, tenantId: string): Promise<WynikAkcji> {
  const operator = await requireAdmin();
  const wynik = await odepnijFirme(createAdminClient(), biuroId, tenantId);
  return zakoncz(operator, 'admin.biuro.client_detached', wynik, 'Firma odpięta od biura');
}

export async function wlaczModulAction(biuroId: string, tenantId: string): Promise<WynikAkcji> {
  await requireAdmin();
  const przeszkoda = await przeszkodaModulu(createAdminClient(), biuroId, tenantId);
  if (przeszkoda) return { success: false, error: przeszkoda.error };
  const modul = await wlaczModul(tenantId, biuroId);
  if (modul === 'wlaczony') return { success: true, message: 'Moduł składek włączony' };
  return { success: false, error: odmowa(modul === 'byl' ? 'modulJuz' : 'modulBlad').error };
}
