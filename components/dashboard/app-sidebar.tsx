'use client'

// Plan Finora §4/P0 (E2): pasek boczny z `src/components/layout/Sidebar.tsx`
// szablonu. Stałe z D2: wariant `inset`, zwijanie do ikon. Pozycje menu
// z `lib/dashboard-nav-config.ts` (bez `Collapsible` — nasze menu jest płaskie).

// React Imports
import { memo, useCallback, useMemo, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'

// Next Imports
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'

// Third-party Imports
import { RiBriefcase4Line } from '@remixicon/react'

// Component Imports
import { FaktWayLogo, FaktWayMark } from '@/components/brand/faktway-logo'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem
} from '@/components/ui/sidebar'

// Config Imports
import { PANEL_BIURA, czyWPaneluBiura, pozycjeBiura, type RamkaBiura } from '@/lib/biuro/nawigacja'
import { PARAMETR_MIESIACA } from '@/lib/biuro/stan-miesiaca'
import {
  dashboardNavSections,
  dashboardNewInvoiceAction,
  dashboardSettingsNavItem,
  isActiveNavPath,
  type DashboardNavItem
} from '@/lib/dashboard-nav-config'

const SIDEBAR_VARIANT = 'inset'
const SIDEBAR_COLLAPSIBLE = 'icon'

/**
 * Klasy aktywnej pozycji jak w Finorze (pigułka w kolorze `primary`). Tekst:
 * jasny `chart-3` (`primary` na własnym 10% miał 4,20:1), ciemny `primary`.
 */
const ACTIVE_ITEM_CLASS =
  'data-active:bg-primary/10! dark:data-active:bg-primary/20! data-active:text-chart-3 hover:data-active:text-chart-3 dark:data-active:text-primary dark:hover:data-active:text-primary'

/**
 * Przycisk „Nowa faktura” (poprawka Bartosza 11.11.2026). Pełny kolor
 * `primary` z cienkim jasnym brzegiem u góry i cieniem, żeby stał nad listą jak
 * przycisk, a nie jak kolejna pozycja. Wykrzykniki (`!`) przebijają tło i tekst
 * `hover`/`active` z `SidebarMenuButton`. Zwinięty pasek: kwadrat 2rem z plusem
 * i podpowiedzią (rozmiar narzuca `SidebarMenuButton`).
 */
const NEW_INVOICE_CLASS =
  'h-10 justify-center gap-2 bg-primary text-sm font-semibold text-primary-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_1px_2px_rgb(0_0_0/0.12),0_4px_12px_-4px_color-mix(in_oklch,var(--primary)_55%,transparent)] transition-[background-color,box-shadow,width,height,padding] hover:bg-primary/90! hover:text-primary-foreground! active:bg-primary/85! active:text-primary-foreground! focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar [&_svg]:size-4.5'

function shouldHandlePrimaryInAppNav(e: ReactPointerEvent): boolean {
  return e.pointerType !== 'mouse' || (e.button === 0 && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey)
}

interface NavItemProps {
  item: DashboardNavItem
  /** Parametry doklejane do adresu pozycji (`?miesiac=` w panelu biura). */
  search?: string
  active: boolean
  /** Bieżąca strona (nie to samo co podświetlenie oczekującego celu). */
  current: boolean
  onPrimaryDown: (href: string) => void
  onPrefetchHover: (href: string) => void
}

/**
 * Pojedyncza pozycja menu — `memo` po stricte równych propsach. Zmiana
 * `pendingHref` w rodzicu przerysowuje wyłącznie dwie pozycje (poprzednią
 * aktywną i nową), a nie całe menu.
 */
const NavItem = memo(function NavItem({ item, search = '', active, current, onPrimaryDown, onPrefetchHover }: NavItemProps) {
  const Icon = item.icon
  const prefetchable = item.prefetch !== false

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        tooltip={item.label}
        isActive={active}
        aria-current={current ? 'page' : undefined}
        className={ACTIVE_ITEM_CLASS}
        // Z góry pobiera tylko `PrefetchDashboardRoutes` (cele dolnego paska),
        // pozycja menu: po najechaniu albo fokusie (plan skalowania 3000, sesja 10).
        render={<Link href={`${item.href}${search}`} prefetch={false} />}
        onPointerDown={e => {
          if (!shouldHandlePrimaryInAppNav(e)) return
          onPrimaryDown(item.href)
        }}
        onPointerEnter={prefetchable ? () => onPrefetchHover(item.href) : undefined}
        onFocus={prefetchable ? () => onPrefetchHover(item.href) : undefined}
      >
        <Icon aria-hidden />
        <span>{item.label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
})

/**
 * „Nowa faktura” pod logo, nad menu. Prowadzi do wyboru rodzaju faktury;
 * celowo bez `isActive` (to akcja, nie miejsce), na kreatorze ma `aria-current`.
 */
function NewInvoiceButton({ current, onPrefetchHover }: { current: boolean; onPrefetchHover: (href: string) => void }) {
  const { href, label, icon: Icon } = dashboardNewInvoiceAction

  return (
    <div className='flex justify-center px-3 pt-1 pb-3 group-data-[collapsible=icon]:px-2'>
      <SidebarMenuButton
        tooltip={label}
        aria-current={current ? 'page' : undefined}
        data-testid='nowa-faktura'
        className={NEW_INVOICE_CLASS}
        render={<Link href={href} />}
        onPointerEnter={() => onPrefetchHover(href)}
        onFocus={() => onPrefetchHover(href)}
      >
        <Icon aria-hidden />
        <span>{label}</span>
      </SidebarMenuButton>
    </div>
  )
}

type RysujPozycje = (item: DashboardNavItem, search?: string) => ReactNode

const PANEL_BIURA_POZYCJA: DashboardNavItem = {
  href: PANEL_BIURA,
  label: 'Panel biura',
  icon: RiBriefcase4Line,
  prefetch: false
}

/**
 * Ekrany panelu biura z miesiącem przepisanym z adresu. Bez miesiąca w adresie
 * (albo z powtórzonym) link go nie dokłada: strona sama bierze domyślny.
 */
function PozycjeBiura({ daneDemo, pozycja }: { daneDemo?: boolean; pozycja: RysujPozycje }) {
  const miesiace = useSearchParams().getAll(PARAMETR_MIESIACA)
  const search = miesiace.length === 1 ? `?${new URLSearchParams({ [PARAMETR_MIESIACA]: miesiace[0]! })}` : ''

  return pozycjeBiura(daneDemo).map(item => pozycja(item, search))
}

/** Nad menu poza panelem: w czyjej firmie jest pracownik biura i droga z powrotem. */
function AktywnaFirma({ firma, pozycja }: { firma: string | null; pozycja: RysujPozycje }) {
  return (
    <div className='flex flex-col gap-1 px-2 pt-1 pb-2'>
      {firma !== null ? (
        <div className='px-2 group-data-[collapsible=icon]:hidden'>
          <p className='text-muted-foreground text-xs'>Firma</p>
          <p className='truncate text-sm font-semibold' title={firma}>
            {firma}
          </p>
        </div>
      ) : null}
      <SidebarMenu>{pozycja(PANEL_BIURA_POZYCJA)}</SidebarMenu>
    </div>
  )
}

/** Kliknięty cel i adres, z którego go kliknięto. */
interface PendingNav {
  href: string
  fromPath: string
}

/**
 * Podświetlenie menu odłączone od momentu, w którym Next dokończy RSC:
 * `pointerdown` ustawia „cel” natychmiast, a kolejne szybkie kliknięcia go
 * nadpisują. Cel świeci tylko, dopóki adres się nie zmieni — każda zmiana
 * adresu (dotarcie do celu albo przekierowanie gdzie indziej) go unieważnia,
 * bez efektu zerującego stan.
 *
 * Pracownik biura (`biuro`) na `/biuro` ma menu biura bez pozycji firmy, a poza
 * panelem nad menu nazwę firmy, w której właśnie jest.
 */
export function AppSidebar({ biuro = null }: { biuro?: RamkaBiura | null }) {
  const pathname = usePathname()
  const wPanelu = biuro !== null && czyWPaneluBiura(pathname)
  const adresLogo = wPanelu ? PANEL_BIURA : '/dashboard'
  const router = useRouter()
  const [pending, setPending] = useState<PendingNav | null>(null)
  const [seenPath, setSeenPath] = useState(pathname)

  // Każda zmiana adresu unieważnia oczekujący cel (reset w renderze, bez
  // efektu) — inaczej po A → B → Wstecz do A „fromPath” znów by pasował.
  if (seenPath !== pathname) {
    setSeenPath(pathname)
    setPending(null)
  }

  const beginNavTo = useCallback(
    (href: string) => {
      setPending(isActiveNavPath(pathname, href) ? null : { href, fromPath: pathname })
    },
    [pathname]
  )

  const armPrefetch = useCallback(
    (href: string) => {
      void router.prefetch(href)
    },
    [router]
  )

  /** Obecnie podświetlana trasa: pending wygrywa, dopóki URL nie dogoni. */
  const highlightedHref = useMemo(() => {
    if (pending !== null && pending.fromPath === pathname && !isActiveNavPath(pathname, pending.href)) {
      return pending.href
    }

    return null
  }, [pathname, pending])

  const isHrefActive = useCallback(
    (href: string) => {
      if (highlightedHref !== null) return href === highlightedHref

      return isActiveNavPath(pathname, href)
    },
    [pathname, highlightedHref]
  )

  const pozycja: RysujPozycje = (item, search) => (
    <NavItem
      key={item.href}
      item={item}
      search={search}
      active={isHrefActive(item.href)}
      current={isActiveNavPath(pathname, item.href)}
      onPrimaryDown={beginNavTo}
      onPrefetchHover={armPrefetch}
    />
  )

  return (
    <Sidebar variant={SIDEBAR_VARIANT} collapsible={SIDEBAR_COLLAPSIBLE}>
      <SidebarHeader className='h-(--ff-header-h) flex-row items-center px-3 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0'>
        {/* Rozwinięty: logo. Zwinięty do ikon: sam znak (logo nie mieści się w 3rem). */}
        <Link
          href={adresLogo}
          className='min-w-0 transition-opacity hover:opacity-80 group-data-[collapsible=icon]:hidden'
        >
          <FaktWayLogo className='h-7' />
        </Link>
        <Link
          href={adresLogo}
          className='hidden size-8 shrink-0 items-center justify-center transition-opacity group-data-[collapsible=icon]:flex hover:opacity-80'
        >
          <FaktWayMark className='size-7' />
        </Link>
      </SidebarHeader>

      {wPanelu ? (
        <nav aria-label='Panel biura' className='flex min-h-0 flex-1 flex-col'>
          <SidebarContent className='group-data-[collapsible=icon]:overflow-y-auto'>
            <SidebarGroup>
              <p
                className='truncate px-2 pb-2 text-sm font-semibold group-data-[collapsible=icon]:hidden'
                title={biuro.nazwa ?? undefined}
              >
                {biuro.nazwa ?? 'Panel biura'}
              </p>
              <SidebarGroupContent>
                <SidebarMenu className='gap-0.5'>
                  <PozycjeBiura daneDemo={biuro.daneDemo} pozycja={pozycja} />
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          </SidebarContent>
        </nav>
      ) : (
        <>
          {biuro !== null ? <AktywnaFirma firma={biuro.firma} pozycja={pozycja} /> : null}
          <NewInvoiceButton
            current={isActiveNavPath(pathname, dashboardNewInvoiceAction.href)}
            onPrefetchHover={armPrefetch}
          />

          <nav aria-label='Nawigacja główna' className='flex min-h-0 flex-1 flex-col'>
          <SidebarContent className='group-data-[collapsible=icon]:overflow-y-auto'>
            {dashboardNavSections.map(section => (
              <SidebarGroup key={section.title}>
                <SidebarGroupLabel className='tracking-wider uppercase'>
                  {section.title}
                </SidebarGroupLabel>
                <SidebarGroupContent>
                  <SidebarMenu className='gap-0.5'>
                    {section.items.map(item => pozycja(item))}
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
            ))}
          </SidebarContent>

          <SidebarFooter>
            <SidebarMenu>
              {pozycja(dashboardSettingsNavItem)}
            </SidebarMenu>
          </SidebarFooter>
          </nav>
        </>
      )}
    </Sidebar>
  )
}
