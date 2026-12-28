'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';

import { zapiszWidokAction } from '@/app/actions/biuro-osoba';
import { PARAMETR_WIDOKU, WIDOKI, type Widok } from '@/lib/biuro/adresy';
import { cn } from '@/lib/utils';

/** Adres tej samej strony z innym widokiem; filtry i miesiąc zostają. */
function useAdresWidoku() {
  const pathname = usePathname();
  const parametry = useSearchParams();
  return (widok: Widok) => {
    const p = new URLSearchParams(parametry);
    p.set(PARAMETR_WIDOKU, widok);
    return `${pathname}?${p.toString()}`;
  };
}

/** „Moi” i „Wszyscy” na „Dziś” i „Klientach” (Z-180). Widok stoi w adresie obok filtrów, a wybór zapisuje się przy koncie. */
export function PrzelacznikWidoku({ widok }: { widok: Widok }) {
  const adres = useAdresWidoku();
  return (
    <nav aria-label="Czyi klienci" className="bg-muted text-muted-foreground dark:bg-card inline-flex w-fit p-1">
      {WIDOKI.map(({ value, label }) => (
        <Link
          key={value}
          href={adres(value)}
          prefetch={false}
          scroll={false}
          aria-current={value === widok ? 'page' : undefined}
          onClick={() => void zapiszWidokAction(value)}
          className={cn(
            'focus-visible:ring-ring inline-flex min-h-8 items-center px-4 text-sm font-medium outline-none focus-visible:ring-2 max-lg:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]',
            value === widok && 'bg-card text-foreground dark:bg-input',
          )}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}

/** Przejście do „Wszyscy” z pustego widoku „Moi”; zapamiętuje wybór tak samo jak przełącznik. */
export function LinkWszyscy() {
  const adres = useAdresWidoku();
  return (
    <Link href={adres('wszyscy')} prefetch={false} onClick={() => void zapiszWidokAction('wszyscy')}>
      Pokaż wszystkich klientów
    </Link>
  );
}
