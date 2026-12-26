import { redirect } from 'next/navigation';

import { NotificationsSettings } from '@/components/pwa/notifications-settings';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Separator } from '@/components/ui/separator';
import { czytajBiuroKlienta } from '@/lib/biuro/biuro-klienta';
import { pracownicyBiuraFirmy } from '@/lib/biuro/widok-kwot';
import { readDisabledEmailCategories } from '@/lib/email/settings-toggle';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { getCachedMembershipRowsWithTenants, getDashboardSessionUser } from '@/lib/dashboard-shell-data';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { ODBIORCY_KSIEGOWOSCI } from '@/lib/push/odbiorcy';
import { getActiveOrgIdFromCookies } from '@/lib/supabase/active-org';
import { createClient } from '@/lib/supabase/server';
import type { Tables } from '@/types/database';

import { EmailPreferences } from './_components/email-preferences';

export const dynamic = 'force-dynamic';

/**
 * Przełącznik „Księgowość” dla firmy w pilotażu (K5) i dla firmy z biurem, która dostaje przypomnienia o składkach także
 * bez modułu (Z-138). Błąd odczytu to „nie”, ale nie chowa tego, co wiadomo z drugiego. Widzą go tylko osoby, które te
 * powiadomienia dostają (Z-154), według tej samej reguły co `sendPushToTenant`: gdy nie da się sprawdzić, czy właściciel albo administrator pracuje w biurze firmy,
 * przełącznik zostaje, bo klient straciłby jedyne miejsce, w którym je wyłącza.
 */
async function przelacznikKsiegowosci(
  supabase: Awaited<ReturnType<typeof createClient>>,
  orgId: string | null,
  userId: string,
): Promise<boolean | 'biuro'> {
  if (!orgId) return false;
  const rola = (await getCachedMembershipRowsWithTenants(userId)).find((w) => w.organization_id === orgId)?.role;
  if (!rola || !(ODBIORCY_KSIEGOWOSCI.role as readonly string[]).includes(rola)) return false;
  const zBiura = await pracownicyBiuraFirmy(orgId, [userId]).then((osoby) => osoby.has(userId), () => false);
  if (zBiura) return false;
  const [modul, biuro] = await Promise.all([
    czyKsiegowoscWlaczona(supabase, orgId, 'terminy').then((w) => w.wlaczony, () => false),
    czytajBiuroKlienta(supabase as unknown as KlientRpc, orgId).then((b) => b !== null, () => false),
  ]);
  return modul || (biuro && 'biuro');
}

/**
 * Zakładka „Powiadomienia” = Notifications z Finory (`views/settings/
 * notifications`): u góry push na urządzeniach, pod separatorem e-maile
 * (w Finorze w tym miejscu stoją „Quiet hours”).
 */
export default async function NotificationsPage() {
  // Ten sam użytkownik co w layoucie (`cache()` na żądanie) — bez drugiego wywołania GoTrue.
  const [supabase, user] = await Promise.all([createClient(), getDashboardSessionUser()]);
  if (!user) redirect('/login');

  const [{ data: subscriptions }, unsubscribedCategories, ksiegowosc] = await Promise.all([
    supabase
      .from('push_subscriptions')
      .select('*')
      .eq('user_id', user.id)
      .eq('is_active', true)
      .order('created_at', { ascending: false }),
    // Przełącznik jest włączony tylko przy zgodzie i bez wypisu, jak wysyłka (`canSendTo`).
    readDisabledEmailCategories(user.id),
    getActiveOrgIdFromCookies().then((orgId) => przelacznikKsiegowosci(supabase, orgId, user.id)).catch(() => false as const),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <NotificationsSettings
        subscriptions={
          (subscriptions ?? []) as Tables<'push_subscriptions'>[]
        }
        ksiegowosc={ksiegowosc}
      />

      <Separator />

      {unsubscribedCategories === null ? (
        <Alert variant="destructive">
          <AlertDescription>Nie udało się odczytać ustawień email. Odśwież stronę, zanim je zmienisz.</AlertDescription>
        </Alert>
      ) : (
        <EmailPreferences unsubscribedCategories={unsubscribedCategories} />
      )}
    </div>
  );
}
