import { cache } from 'react';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { AuthServiceUnavailableError, isAuthServiceFailure, isAuthServiceUnavailable, logAuthServiceFailure } from '@/lib/auth/gotrue-errors';
import { getRequestPanelMfaState } from '@/lib/auth/panel-mfa-request';
import { maDostepDoBiura } from '@/lib/biuro/dostep';
import { czyWPaneluBiura, NAGLOWEK_SCIEZKI, PANEL_BIURA } from '@/lib/biuro/nawigacja';
import { createAdminClient, createClient } from '@/lib/supabase/server';
import { ACTIVE_ORG_COOKIE, adresWyboruFirmy, isUuid } from '@/lib/supabase/active-org';
import type { UserRole } from '@/lib/supabase/auth-context';
import { hasConfiguredKsefProof } from '@/lib/ksef/claim-environment';
import { LEGAL_GATE_PATH, needsTermsAcceptance } from '@/lib/legal/acceptance';

/** Kształt listy firm w menu profilu (`ProfileMenu`, „Moje firmy”). */
export interface DashboardOrgMembershipPreview {
  organizationId: string;
  name: string;
  nip: string;
  role: UserRole;
  isActive: boolean;
}

type MembershipTenantRow = {
  organization_id: string;
  role: string;
  tenants:
    | {
        name: string;
        nip: string;
        ksef_verified_at: string | null;
        ksef_verified_environment: string | null;
      }
    | Array<{
        name: string;
        nip: string;
        ksef_verified_at: string | null;
        ksef_verified_environment: string | null;
      }>
    | null;
};

/**
 * Jedno wywołanie `getUser()` na request RSC (deduplikacja z layoutem / listą org,
 * `getPageContext` i stronami, które potrzebują pełnego użytkownika).
 *
 * `null` tylko przy odmowie (brak albo nieważna sesja). Awaria albo limit
 * GoTrue rzuca `AuthServiceUnavailableError`: strona trafia na ekran błędu
 * z „spróbuj ponownie”, a nie na logowanie (plan skalowania 3000, sesja 7).
 *
 * Konto z drugim krokiem logowania przechodzi tu tę samą kontrolę co w proxy
 * i w akcjach, zanim ramka albo strona przeczytają firmy klientem administracyjnym.
 * Konto bez drugiego kroku nie płaci za to dodatkowym pytaniem do GoTrue.
 */
export const getDashboardSessionUser = cache(async () => {
  const supabase = await createClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();
  if (error && isAuthServiceFailure(error)) {
    logAuthServiceFailure('panel', error);
    throw new AuthServiceUnavailableError(error);
  }
  if (user?.factors?.some((factor) => factor.status === 'verified')) await wymagajDrugiegoKroku(supabase);
  return user;
});

/** Bez podanego kodu odsyła na ekran kodu i z powrotem; błąd kontroli rzuca, czyli nic nie pokazuje. */
async function wymagajDrugiegoKroku(supabase: Awaited<ReturnType<typeof createClient>>): Promise<void> {
  const stan = await getRequestPanelMfaState(supabase).catch((error: unknown) => {
    if (isAuthServiceUnavailable(error)) logAuthServiceFailure('panel', error);
    throw error;
  });
  if (stan.status === 'unauthenticated') redirect('/login');
  if (stan.status !== 'challenge_required') return;
  const powrot = (await headers()).get(NAGLOWEK_SCIEZKI) ?? '/dashboard';
  redirect(`/login/two-factor?redirect=${encodeURIComponent(powrot)}`);
}

async function fetchMembershipRowsWithTenantsFromAdmin(
  userId: string,
): Promise<MembershipTenantRow[]> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from('memberships')
    .select(
      'organization_id, role, status, tenants:organization_id(name, nip, ksef_verified_at, ksef_verified_environment)',
    )
    .eq('user_id', userId)
    .eq('status', 'active');

  if (error) {
    throw error;
  }

  return (data ?? []) as MembershipTenantRow[];
}

/**
 * Jedno zapytanie memberships+tenants na request (layout + baner + `listMyOrganizations`).
 */
export const getCachedMembershipRowsWithTenants = cache(
  async (userId: string): Promise<MembershipTenantRow[]> =>
    fetchMembershipRowsWithTenantsFromAdmin(userId),
);

export function mapMembershipRowsToOrgSwitcher(
  rows: MembershipTenantRow[],
  activeOrg: string | null,
): DashboardOrgMembershipPreview[] {
  return rows.map((row) => {
    const t = Array.isArray(row.tenants) ? row.tenants[0] : row.tenants;
    return {
      organizationId: row.organization_id,
      name: t?.name ?? '(bez nazwy)',
      nip: t?.nip ?? '',
      role: row.role as UserRole,
      isActive: activeOrg !== null && row.organization_id === activeOrg,
    };
  });
}

function tenantFromActiveRow(
  row: MembershipTenantRow | undefined,
): { name: string; nip: string; ksef_verified_at: string | null; ksef_verified_environment: string | null } | null {
  if (!row) return null;
  const t = Array.isArray(row.tenants) ? row.tenants[0] : row.tenants;
  if (!t) return null;
  return {
    name: t.name,
    nip: t.nip,
    ksef_verified_at: t.ksef_verified_at ?? null,
    ksef_verified_environment: t.ksef_verified_environment ?? null,
  };
}

/**
 * Dokąd odesłać kogoś, kto nie ma aktywnej firmy (Z-056):
 * - ma inne firmy niż ta z ciasteczka (odebrany dostęp): wybór firmy w proxy
 *   i powrót na tę samą stronę, jak przy braku ciasteczka;
 * - nie ma żadnej i pracuje w biurze: panel biura, też przez proxy, bo
 *   przekierowanie z ramki panelu na `/biuro` w tej samej ramce zapętla Nexta;
 * - reszta: `/onboarding`.
 *
 * Lista członkostw ma ten sam warunek (`user_id`, `status = active`) co wybór
 * firmy w proxy (`wybierzFirme`), więc obie decyzje się zgadzają.
 * O biuro pyta dopiero przy pustej liście. Błąd odczytu członkostw albo biur
 * rzuca. Awaria odczytu samej flagi to flaga wyłączona, jak w całej aplikacji
 * (`getGlobalFlag` nie rzuca), więc wtedy zostaje `/onboarding`.
 */
export async function adresBezFirmy(
  rows: readonly MembershipTenantRow[],
  activeOrg: string | null | undefined,
): Promise<string> {
  if (rows.length === 0) return (await maDostepDoBiura()) ? adresWyboruFirmy(PANEL_BIURA) : '/onboarding';
  // Firma z ciasteczka jest na liście, tylko bez danych: ponowny wybór dałby ją znowu.
  if (rows.some((r) => r.organization_id === activeOrg)) return '/onboarding';
  return adresWyboruFirmy((await headers()).get(NAGLOWEK_SCIEZKI) ?? '/dashboard');
}

/**
 * Weryfikacja dostępu do segmentu `(dashboard)` — jedna ścieżka przed renderem stron.
 * Używa zcache’owanych odczytów; `getCachedMembershipRowsWithTenants` nie powtórzy zapytania
 * w tym samym requeście dla nagłówka / banera / `listMyOrganizations`.
 *
 * `maFirme: false` dostaje tylko pracownik biura bez żadnej firmy, na `/biuro`.
 * Spoza panelu, także bez adresu od proxy, jest tam odsyłany.
 */
export async function assertDashboardShellAccess(): Promise<{ maFirme: boolean }> {
  const [user, cookieStore] = await Promise.all([
    getDashboardSessionUser(),
    cookies(),
  ]);
  if (!user) redirect('/login');

  // Bramka dokumentów prawnych: aktywna dopiero, gdy dane usługodawcy są
  // kompletne (do tego czasu `needsTermsAcceptance` zwraca false). Odczyt
  // z `getUser()` — bez dodatkowego zapytania do bazy.
  if (needsTermsAcceptance(user.app_metadata)) redirect(LEGAL_GATE_PATH);

  const activeOrg = cookieStore.get(ACTIVE_ORG_COOKIE)?.value;
  const rows = await getCachedMembershipRowsWithTenants(user.id);
  if (tenantFromActiveRow(rows.find((r) => r.organization_id === activeOrg))) return { maFirme: true };

  const adres = (await headers()).get(NAGLOWEK_SCIEZKI) ?? '';
  const wPanelu = czyWPaneluBiura(adres.split('?')[0]!);
  if (rows.length > 0 || !wPanelu || !(await maDostepDoBiura())) redirect(await adresBezFirmy(rows, activeOrg));
  return { maFirme: false };
}

/**
 * Dane do menu profilu („Moje firmy”) — wywołanie po `assertDashboardShellAccess()`; zero dodatkowych
 * zapytań do bazy dzięki `getCachedMembershipRowsWithTenants`.
 */
export async function getDashboardOrgSwitcherProps(): Promise<{
  memberships: DashboardOrgMembershipPreview[];
  activeOrgId: string;
  activeName: string;
  activeNip: string;
}> {
  const [user, cookieStore] = await Promise.all([
    getDashboardSessionUser(),
    cookies(),
  ]);
  if (!user) redirect('/login');

  const activeOrg = cookieStore.get(ACTIVE_ORG_COOKIE)?.value;
  const rows = await getCachedMembershipRowsWithTenants(user.id);
  const activeRow = rows.find((r) => r.organization_id === activeOrg);
  const tenant = tenantFromActiveRow(activeRow);
  if (!activeOrg || !tenant) redirect(await adresBezFirmy(rows, activeOrg));

  return {
    memberships: mapMembershipRowsToOrgSwitcher(rows, activeOrg),
    activeOrgId: activeOrg,
    activeName: tenant.name,
    activeNip: tenant.nip,
  };
}

/**
 * Dowód KSeF firmy `tenantId` — tej samej, z której strona czyta dane
 * (`getPageContext().tenantId`, PLAN-PRAWDZIWE-DANE §4 „Uwaga do F”), a nie
 * firmy z cookie. Z wierszy członkostwa użytkownika (`cache()` na żądanie —
 * layout albo `getPageContext` już je przeczytał, więc bez nowego zapytania). `null`: firmy nie ma
 * w aktywnych członkostwach. Interpretuje go `lib/demo/tryb-danych.ts`.
 */
export async function getTenantKsefProof(
  userId: string,
  tenantId: string,
): Promise<{ verifiedAt: string | null; verifiedEnvironment: string | null } | null> {
  const rows = await getCachedMembershipRowsWithTenants(userId);
  const tenant = tenantFromActiveRow(rows.find((r) => r.organization_id === tenantId));
  if (!tenant) return null;
  return { verifiedAt: tenant.ksef_verified_at, verifiedEnvironment: tenant.ksef_verified_environment };
}

/**
 * Czy aktywna organizacja ma zweryfikowany KSeF (puste stany kart: „Podłącz KSeF”).
 */
export async function getDashboardActiveOrgVerified(): Promise<boolean> {
  const [user, cookieStore] = await Promise.all([
    getDashboardSessionUser(),
    cookies(),
  ]);
  if (!user) return true;

  const activeOrg = cookieStore.get(ACTIVE_ORG_COOKIE)?.value;
  if (!isUuid(activeOrg)) return true;

  const rows = await getCachedMembershipRowsWithTenants(user.id);
  const activeRow = rows.find((r) => r.organization_id === activeOrg);
  const tenant = tenantFromActiveRow(activeRow);
  if (!tenant) return true;

  return hasConfiguredKsefProof(tenant.ksef_verified_at, tenant.ksef_verified_environment);
}
