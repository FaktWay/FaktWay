import { RiCheckboxCircleFill, RiCircleLine, RiErrorWarningLine } from '@remixicon/react';
import Link from 'next/link';

import type { IdWiersza, StanWiersza, WierszListy } from '@/lib/biuro/lista-kontrolna';
import { cn } from '@/lib/utils';

/** Stan widać po kształcie i po słowie, nie po samym kolorze. */
const STANY: Readonly<Record<StanWiersza, { nazwa: string; Ikona: typeof RiCircleLine }>> = {
  ok: { nazwa: 'w porządku', Ikona: RiCheckboxCircleFill },
  uwaga: { nazwa: 'uwaga', Ikona: RiErrorWarningLine },
  brak: { nazwa: 'brak danych', Ikona: RiCircleLine },
};

export function ListaKontrolna({ tytul, wiersze, linki = {} }: {
  tytul: string;
  wiersze: readonly WierszListy[];
  linki?: Partial<Record<IdWiersza, { href: string; tekst: string }>>;
}) {
  return (
    <section aria-labelledby="lista-kontrolna" className="flex flex-col gap-2">
      <h2 id="lista-kontrolna" className="text-sm font-medium">{tytul}</h2>
      <ul aria-labelledby="lista-kontrolna" className="bg-card divide-y border text-sm">
        {wiersze.map(({ id, nazwa, stan, zdanie }) => {
          const { nazwa: slowo, Ikona } = STANY[stan];
          const link = linki[id];
          return (
            <li key={id} data-wiersz={id} className="grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[11rem_1fr_8rem]">
              <span className="font-medium">{nazwa}</span>
              <span>
                {zdanie}
                {link ? (
                  <>
                    {' '}
                    <Link href={link.href} prefetch={false} className="underline underline-offset-4">{link.tekst}</Link>
                  </>
                ) : null}
              </span>
              <span className="inline-flex items-center gap-1.5 md:justify-self-end">
                <Ikona aria-hidden className={cn('size-4 shrink-0', stan === 'brak' && 'text-muted-foreground')} />
                {slowo}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
