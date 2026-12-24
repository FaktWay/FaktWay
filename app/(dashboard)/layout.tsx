import { Suspense } from 'react';
import { cookies } from 'next/headers';
import { after } from 'next/server';
import { assertDashboardShellAccess, getDashboardOrgSwitcherProps, getDashboardSessionUser } from '@/lib/dashboard-shell-data';
import DashboardProfileMenu from '@/app/(dashboard)/_components/dashboard-profile-menu';
import { FirmaKarty } from '@/components/dashboard/firma-karty';
import { DashboardRouteFlags } from '@/components/dashboard/dashboard-route-flags';
import { KsefHealthBanner } from '@/app/(dashboard)/_components/ksef-health-banner';
import { AppHeader } from '@/components/dashboard/app-header';
import { ProfileMenu } from '@/components/dashboard/profile-menu';
import { AppSidebar } from '@/components/dashboard/app-sidebar';
import { BottomNav } from '@/components/dashboard/bottom-nav';
import { Footer } from '@/components/dashboard/footer';
import { PrefetchDashboardRoutes } from '@/components/dashboard/prefetch-dashboard-routes';
import { ShellScrollMemory } from '@/components/dashboard/shell-scroll-memory';
import { OdczytZdjeciaBaner } from '@/components/dashboard/odczyt-zdjecia-baner';
import { WelcomeModal } from '@/components/dashboard/welcome-modal';
import { IdleWatcher } from '@/components/auth/idle-watcher';
import { PasskeyEnrollOfferGate } from '@/components/auth/passkey-enroll-offer-gate';
import { InstallPrompt } from '@/components/pwa/install-prompt-lazy';
import { AnalyticsIdentify } from '@/components/analytics/analytics-identify';
import { SupportWidget } from '@/components/support/support-widget';
import { PortalContainerProvider } from '@/components/ui/portal-container';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { REMEMBER_ME_COOKIE, REMEMBER_ME_VALUE } from '@/lib/auth/device-cookies';
import { biuroDemo, nazwaBiura, pokazPanelBiura } from '@/lib/biuro/dostep';
import type { RamkaBiura } from '@/lib/biuro/nawigacja';
import { getAllHelpArticles } from '@/lib/help/articles';
import { noteTenantActivityThrottled } from '@/lib/ksef/inbox-activity';
import { getActiveOrgIdFromCookies } from '@/lib/supabase/active-org';

/**
 * Ramka pracownika biura. Bez flagi nie pyta bazy, a osoba bez biura kosztuje
 * jedno `moje_biura`, to samo, które i tak czyta menu profilu (`cache`).
 */
async function ramkaBiura(maFirme: boolean): Promise<RamkaBiura | null> {
  if (!(await pokazPanelBiura())) return null;
  const [nazwa, firma, demo] = await Promise.all([
    nazwaBiura(),
    maFirme ? getDashboardOrgSwitcherProps().then(({ activeName }) => activeName) : null,
    biuroDemo(),
  ]);
  return { nazwa, firma, daneDemo: demo !== null };
}

/**
 * Dashboard layout dla wszystkich chronionych podstron `(dashboard)/...`.
 *
 * Decyzja "czy user może być na tej trasie" jest podejmowana DETERMINISTYCZNIE
 * przez admin client (omija RLS). Bezpieczeństwo:
 * - cookie `ksef.active_org` jest httpOnly (klient nie może go modyfikować
 *   z JS) — sfałszowanie wymaga przejęcia sesji,
 * - dane biznesowe (faktury, expenses, kontrahenci) i tak są chronione przez
 *   RLS na ich tabelach (`get_current_tenant_id() = is_member_of`), więc
 *   nawet sfałszowane cookie nie da dostępu do cudzych danych.
 *
 * Uzasadnienie admin client: query memberships/tenants przez user-context
 * Supabase z RLS jest niedeterministyczne tuż po INSERT przez admin (cache
 * PostgREST, propagacja). Skutkiem była pętla onboarding ↔ /invoices.
 *
 * Płynność: `assertDashboardShellAccess()` — jedno zapytanie memberships+tenants
 * na request (`cache`); nagłówek org i baner w `Suspense` z tym samym cache.
 */
export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { maFirme } = await assertDashboardShellAccess();

  // Identity dla PostHog (Faza 31 Krok 5) i imię do menu. `assertDashboardShellAccess`
  // już potwierdziło sesję i aktywną org — tu ten sam użytkownik z `cache()`
  // na żądanie (bez drugiego wywołania GoTrue) i aktywna org z cookie.
  const [user, activeOrg, biuro] = await Promise.all([
    getDashboardSessionUser(),
    // Bez firmy ciasteczko jest nieaktualne: nie trafia do pomiarów ani harmonogramu.
    maFirme ? getActiveOrgIdFromCookies() : null,
    ramkaBiura(maFirme),
  ]);

  // Harmonogram skrzynki: ktoś z firmy jest aktywny (firma gorąca przez 24 h).
  // `assertDashboardShellAccess` potwierdziło członkostwo w tej firmie. Po odpowiedzi
  // i najwyżej raz na godzinę na firmę, więc wejście na panel za to nie płaci.
  if (activeOrg) {
    after(() => noteTenantActivityThrottled(activeOrg));
  }

  // Stan paska bocznego (rozwinięty / zwinięty do ikon) z ciasteczka, które
  // zapisuje `SidebarProvider` — bez tego pasek „skakałby" po hydracji.
  const cookieStore = await cookies();
  const sidebarOpen = cookieStore.get('sidebar_state')?.value !== 'false';
  // „Zapamiętaj mnie” (także logowanie biometrią): bez wylogowania po bezczynności.
  const rememberedDevice = cookieStore.get(REMEMBER_ME_COOKIE)?.value === REMEMBER_ME_VALUE;

  // Imię do menu avatara, jeśli GoTrue je ma (Google OAuth: `full_name`).
  const metaName: unknown =
    user?.user_metadata?.full_name ?? user?.user_metadata?.name;
  const userName =
    typeof metaName === 'string' && metaName.trim() ? metaName.trim() : undefined;

  // Mapa slug → tytuł dla chipsów cytowań w support widgecie.
  const helpArticleTitles: Record<string, string> = Object.fromEntries(
    getAllHelpArticles().map((a) => [a.slug, a.title]),
  );

  // `100dvh`, nie `100vh`: na iOS Safari `100vh` to wysokość okna BEZ pasków
  // przeglądarki, więc dolna krawędź szkieletu chowa się pod paskiem adresu.
  // `ff-app-shell` blokuje przewijanie samego dokumentu (`globals.css`, „Pasek
  // górny stoi w miejscu”) — przewija się tylko `.ff-shell-scroll`.
  // Wysokość nagłówka niesie `.ff-shell-header` (tokeny `--ff-header-h`
  // i `--ff-safe-t`), stąd brak `h-20` w `AppHeader`.
  //
  // SZKIELET FINORY (plan Finora P0, E2). `SidebarProvider` jest korzeniem
  // i nosi `ff-dashboard` (tokeny, skala SM, motyw). `PortalContainerProvider`
  // stoi w środku korzenia, ale POZA animowanym `.ff-route-template`, żeby
  // menu, okna i podpowiedzi Base UI dziedziczyły tokeny, a `transform`
  // animacji trasy nie przypinał ich do pudełka strony.
  //
  // STOPKA NA DOLE (poprawka Bartosza 21.10.2026): `.ff-shell-scroll` jest
  // kolumną flex, kontener treści rośnie (`grow`, bez `min-h-0` — nie może
  // skurczyć się poniżej treści i wjechać na stopkę), więc „Regulamin ·
  // Polityka · Pomoc” stoją przy dolnej krawędzi także na krótkiej stronie.
  // `ff-shell-content` niesie łańcuch „pełnego arkusza” list Faktur
  // (`globals.css`, `.ff-page-fill`).
  return (
    <TooltipProvider>
      <SidebarProvider
        defaultOpen={sidebarOpen}
        className="ff-dashboard ff-app-shell relative h-[100dvh] min-h-0 overflow-hidden text-[var(--ff-on-surface)]"
      >
        <PortalContainerProvider>
          <a
            href="#tresc"
            className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:bg-background focus:px-3 focus:py-2 focus:text-sm"
          >
            Przejdź do treści
          </a>
          <AppSidebar biuro={biuro} />

          <SidebarInset id="tresc" className="min-h-0 min-w-0 overflow-hidden">
            <AppHeader
              biuro={biuro}
              profile={
                user?.email ? (
                  // Do czasu wczytania firm menu działa bez nich (e‑mail,
                  // Ustawienia, Analiza, Wyloguj) — pasek nie czeka na bazę.
                  <Suspense
                    fallback={
                      <ProfileMenu email={user.email} name={userName} company={null} memberships={[]} biuro={biuro} />
                    }
                  >
                    <DashboardProfileMenu email={user.email} name={userName} biuro={biuro} />
                  </Suspense>
                ) : null
              }
            />

            <div className="ff-shell-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
              {/* Kontener treści 1:1 z `<main>` Finory (układ „compact”). */}
              <div className="ff-shell-content mx-auto w-full max-w-360 grow px-4 py-6 sm:px-6">
                <Suspense fallback={null}>
                  <KsefHealthBanner />
                </Suspense>
                {/* Krok 8.1: postęp odczytu zdjęcia udostępnionego z telefonu (`?paragon=`). */}
                <Suspense fallback={null}>
                  <OdczytZdjeciaBaner />
                </Suspense>
                {/* `key`: po zmianie firmy strona montuje się od nowa, więc wartości
                    wpisane w formularz firmy A nie zostają na ekranie firmy B. */}
                <FirmaKarty key={activeOrg ?? 'bez-firmy'} id={activeOrg ?? ''}>
                  {children}
                </FirmaKarty>
              </div>
              <Footer />
            </div>
          </SidebarInset>

          <BottomNav biuro={biuro} />
          {/* Za treścią: jego efekt układu biegnie po przewinięciu Nexta. */}
          <ShellScrollMemory />
          <DashboardRouteFlags />
          <InstallPrompt />
          <PrefetchDashboardRoutes />
          {!rememberedDevice && <IdleWatcher />}
          <PasskeyEnrollOfferGate />
          {user && activeOrg && (
            <AnalyticsIdentify
              userId={user.id}
              tenantId={activeOrg}
            />
          )}
          <SupportWidget articleTitles={helpArticleTitles} />
          <Suspense fallback={null}>
            <WelcomeModal />
          </Suspense>
        </PortalContainerProvider>
      </SidebarProvider>
    </TooltipProvider>
  );
}
