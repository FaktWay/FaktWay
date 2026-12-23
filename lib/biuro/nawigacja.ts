import { RiBarChart2Line, RiGroupLine, RiTodoLine } from '@remixicon/react';

import type { DashboardNavItem } from '@/lib/dashboard-nav-config';

/** Co szkielet aplikacji wie o pracowniku biura; osoba bez biura ma `null`. */
export interface RamkaBiura {
  /** `null`: biur jest kilka albo nazwy nie udało się wczytać. */
  nazwa: string | null;
  /** Nazwa aktywnej firmy. */
  firma: string;
}

export const PANEL_BIURA = '/biuro';

/** Ekrany panelu: menu po lewej, zakładki na telefonie i ⌘K. Bez pobierania z góry, bo każdy czyta dane biura. */
export const POZYCJE_BIURA: readonly DashboardNavItem[] = [
  { href: PANEL_BIURA, label: 'Dziś', icon: RiTodoLine, prefetch: false },
  { href: '/biuro/klienci', label: 'Klienci', icon: RiGroupLine, prefetch: false },
  { href: '/biuro/statystyki', label: 'Statystyki', icon: RiBarChart2Line, prefetch: false },
];

export function czyWPaneluBiura(pathname: string): boolean {
  return pathname === PANEL_BIURA || pathname.startsWith(`${PANEL_BIURA}/`);
}
