'use server';

import { revalidatePath } from 'next/cache';

import { dodajPracownika, zalozBiuro, zmienPracownika, type WynikZapisu } from '@/lib/admin/biura';
import type { AuditAction } from '@/lib/audit/log';
import { logAuditSystem } from '@/lib/audit/log-system';
import { requireAdmin, type AdminContext } from '@/lib/auth/admin-guard';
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
      tenantId: null,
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
