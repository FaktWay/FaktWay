'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';

import MonthSelector from '@/components/expenses/finora/month-selector';
import { PARAMETR_MIESIACA, miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { cn } from '@/lib/utils';

const ZAKLADKI = [
  { href: '/biuro', nazwa: 'Dziś' },
  { href: '/biuro/klienci', nazwa: 'Klienci' },
  { href: '/biuro/statystyki', nazwa: 'Statystyki' },
] as const;

/**
 * Zakładki i miesiąc panelu biura. Ramka nie zna parametrów adresu, więc czyta
 * je przeglądarka. Zakładka zawsze niesie miesiąc wprost: przejście
 * między zakładkami na przełomie miesiąca go nie zmienia. Strona i tak pisze,
 * który miesiąc czyta, bo ramka nie odświeża się razem z nią.
 */
export function PasekBiura({ biezacy, teraz }: { biezacy: string; teraz: string }) {
  const pathname = usePathname();
  const parametry = useSearchParams().getAll(PARAMETR_MIESIACA);
  const miesiac = miesiacBiura(parametry.length === 1 ? parametry[0] : parametry, new Date(teraz));

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <nav aria-label="Panel biura" className="bg-muted text-muted-foreground inline-flex h-9 w-fit items-center p-1 dark:bg-card">
        {ZAKLADKI.map(({ href, nazwa }) => {
          const otwarta = pathname === href;
          return (
            <Link
              key={href}
              href={`${href}?${PARAMETR_MIESIACA}=${miesiac}`}
              prefetch={false}
              aria-current={otwarta ? 'page' : undefined}
              className={cn(
                'inline-flex h-full items-center justify-center px-3 text-sm font-medium whitespace-nowrap transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-4',
                otwarta && 'bg-card text-foreground dark:bg-input',
              )}
            >
              {nazwa}
            </Link>
          );
        })}
      </nav>
      <MonthSelector month={miesiac} currentMonth={biezacy} basePath={pathname} query={PARAMETR_MIESIACA} ariaLabel="Miesiąc rozliczenia" />
    </div>
  );
}
