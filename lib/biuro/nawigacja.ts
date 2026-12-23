import { RiBarChart2Line, RiGroupLine, RiImageEditLine, RiTodoLine } from '@remixicon/react';

import type { DashboardNavItem } from '@/lib/dashboard-nav-config';

/** Co szkielet aplikacji wie o pracowniku biura; osoba bez biura ma `null`. */
export interface RamkaBiura {
  /** `null`: biur jest kilka albo nazwy nie udało się wczytać. */
  nazwa: string | null;
  /** Nazwa aktywnej firmy; `null`: osoba nie należy do żadnej firmy (Z-056). */
  firma: string | null;
  /** Czy pokazać „Dane demo” (`biuroDemo` w `dostep.ts`); brak pola znaczy: nie. */
  daneDemo?: boolean;
}

export const PANEL_BIURA = '/biuro';
export const DANE_DEMO = '/biuro/dane-demo';

/**
 * Adres strony (ścieżka z parametrami) z proxy dla ramki panelu, która sama go nie zna. Proxy ustawia
 * go w każdym żądaniu z bramką sesji, czyli na każdej stronie panelu, więc
 * wartość z przeglądarki tam nie dochodzi. Służy tylko
 * do wyboru przekierowania, nigdy do decyzji o dostępie.
 */
export const NAGLOWEK_SCIEZKI = 'x-faktway-sciezka';

/** Ekrany panelu, które ma każdy pracownik biura. Bez pobierania z góry, bo każdy czyta dane biura. */
export const POZYCJE_BIURA: readonly DashboardNavItem[] = [
  { href: PANEL_BIURA, label: 'Dziś', icon: RiTodoLine, prefetch: false },
  { href: '/biuro/klienci', label: 'Klienci', icon: RiGroupLine, prefetch: false },
  { href: '/biuro/statystyki', label: 'Statystyki', icon: RiBarChart2Line, prefetch: false },
];

/** Ekrany panelu: menu po lewej, zakładki na telefonie i ⌘K. `daneDemo` liczy serwer (`biuroDemo` w `dostep.ts`). */
export function pozycjeBiura(daneDemo = false): readonly DashboardNavItem[] {
  if (!daneDemo) return POZYCJE_BIURA;
  return [...POZYCJE_BIURA, { href: DANE_DEMO, label: 'Dane demo', icon: RiImageEditLine, prefetch: false }];
}

export function czyWPaneluBiura(pathname: string): boolean {
  return pathname === PANEL_BIURA || pathname.startsWith(`${PANEL_BIURA}/`);
}
