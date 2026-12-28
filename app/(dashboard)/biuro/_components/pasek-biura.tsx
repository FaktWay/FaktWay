'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';

import MonthSelector from '@/components/expenses/finora/month-selector';
import { filtryZPrzegladarki } from '@/lib/biuro/adresy';
import { pozycjeBiura } from '@/lib/biuro/nawigacja';
import { PARAMETR_MIESIACA, miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { cn } from '@/lib/utils';

/**
 * Zakładki i miesiąc panelu biura. Zakładki są poniżej `lg`, czyli tam, gdzie nie ma
 * menu po lewej (`AppSidebar`), które ma te same pozycje. Ramka nie zna parametrów adresu, więc czyta
 * je przeglądarka. Zakładka zawsze niesie miesiąc wprost: przejście
 * między zakładkami na przełomie miesiąca go nie zmienia. Strona i tak pisze,
 * który miesiąc czyta, bo ramka nie odświeża się razem z nią. Inny miesiąc zostawia filtry listy klientów (Z-177), a zakładka ich nie niesie.
 */
export function PasekBiura({ biezacy, teraz, daneDemo }: { biezacy: string; teraz: string; daneDemo?: boolean }) {
  const pathname = usePathname();
  const parametry = useSearchParams();
  const zAdresu = parametry.getAll(PARAMETR_MIESIACA);
  const miesiac = miesiacBiura(zAdresu.length === 1 ? zAdresu[0] : zAdresu, new Date(teraz));

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <nav aria-label="Panel biura" className="bg-muted text-muted-foreground inline-flex w-fit max-w-full items-center overflow-x-auto p-1 lg:hidden dark:bg-card">
        {pozycjeBiura(daneDemo).map(({ href, label }) => {
          const otwarta = pathname === href;
          return (
            <Link
              key={href}
              href={`${href}?${PARAMETR_MIESIACA}=${miesiac}`}
              prefetch={false}
              aria-current={otwarta ? 'page' : undefined}
              className={cn(
                'inline-flex min-h-[44px] items-center justify-center px-3 text-sm font-medium whitespace-nowrap transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-4',
                otwarta && 'bg-card text-foreground dark:bg-input',
              )}
            >
              {label}
            </Link>
          );
        })}
      </nav>
      <MonthSelector month={miesiac} currentMonth={biezacy} basePath={pathname} query={PARAMETR_MIESIACA} dodatek={filtryZPrzegladarki(parametry).slice(1)} ariaLabel="Miesiąc rozliczenia" />
    </div>
  );
}
