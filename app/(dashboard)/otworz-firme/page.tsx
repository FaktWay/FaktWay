import Link from 'next/link';
import { redirect } from 'next/navigation';

import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { safeRedirectPath } from '@/lib/auth/safe-redirect';
import { getCachedMembershipRowsWithTenants, getDashboardSessionUser, mapMembershipRowsToOrgSwitcher } from '@/lib/dashboard-shell-data';
import { adresWFirmie, OTWORZ_FIRME } from '@/lib/push/odbiorcy';
import { getActiveOrgIdFromCookies } from '@/lib/supabase/active-org';

import { PrzelaczFirme } from './_components/przelacz-firme';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Otwieranie firmy' };

const PULPIT = '/dashboard';

/** Cel tylko w aplikacji i nigdy ta sama strona, bo wróciłaby do siebie. */
function bezpiecznyCel(cel: unknown): string {
  const sciezka = safeRedirectPath(typeof cel === 'string' ? cel : null);
  return sciezka.split(/[?#]/)[0] === OTWORZ_FIRME ? PULPIT : sciezka;
}

/**
 * Adres z powiadomienia i maila dla osoby z kilkoma firmami (Z-154, `adresWFirmie`): zna firmę i cel.
 * Wybraną już firmę otwiera od razu. Inną przełącza dopiero skrypt (`PrzelaczFirme`), bo sam adres potrafi pobrać
 * program pocztowy albo podgląd linku. O dostępie decyduje lista aktywnych członkostw, a przy przełączeniu
 * jeszcze raz `setActiveOrganizationAction`.
 */
export default async function OtworzFirmePage({ searchParams }: {
  searchParams: Promise<{ firma?: string | string[]; cel?: string | string[] }>;
}) {
  const { firma, cel: podanyCel } = await searchParams;
  // Adres bez firmy (ucięty albo wpisany ręcznie) o niczyim dostępie nie mówi.
  if (typeof firma !== 'string' || !firma) redirect(PULPIT);
  const user = await getDashboardSessionUser();
  // Zwykle odsyła już proxy. Gdy sesja zniknie dopiero tutaj, cel też zostaje.
  if (!user) redirect(`/login?${new URLSearchParams({ redirect: adresWFirmie(bezpiecznyCel(podanyCel), firma, true) })}`);

  const [wybrana, wiersze] = await Promise.all([getActiveOrgIdFromCookies(), getCachedMembershipRowsWithTenants(user.id)]);
  const dostepna = mapMembershipRowsToOrgSwitcher(wiersze, wybrana).find((f) => f.organizationId === firma);

  if (!dostepna) {
    return (
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={1}>Nie masz dostępu do tej firmy</CardTitle>
          <CardDescription>Ta wiadomość dotyczy firmy, do której Twoje konto nie ma teraz dostępu.</CardDescription>
        </CardHeader>
        <CardContent>Jeśli dostęp jest Ci potrzebny, poproś właściciela tej firmy o zaproszenie.</CardContent>
        <CardFooter>
          <Link href={PULPIT} className={buttonVariants()}>Przejdź na Pulpit</Link>
        </CardFooter>
      </Card>
    );
  }

  const cel = bezpiecznyCel(podanyCel);
  if (dostepna.isActive) redirect(cel);
  return <PrzelaczFirme firma={dostepna.organizationId} nazwa={dostepna.name} cel={cel} />;
}
