import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import type { Widok } from '@/lib/biuro/adresy';
import { NIEZNANE_OSOBY, type OsobyBiura } from '@/lib/biuro/osoby';

import { LinkWszyscy, PrzelacznikWidoku } from './przelacznik-widoku';

/**
 * Nad „Dziś” i „Klientami” (Z-180): przełącznik, a w „Moi” liczba klientów bez osoby prowadzącej. W biurze
 * jednoosobowym nie rysuje nic, a po nieudanym odczycie osób mówi, czego nie wiadomo.
 */
export function WyborWidoku({ osoby, widok, bezOsoby }: { osoby: OsobyBiura; widok: Widok | null; bezOsoby: number }) {
  if (osoby === null) return <p className="text-sm">{NIEZNANE_OSOBY}</p>;
  if (widok === null) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <PrzelacznikWidoku widok={widok} />
      {widok === 'moi' && bezOsoby > 0 ? <p data-bez-osoby className="text-sm">Klienci bez osoby prowadzącej w widoku „Moi”: {bezOsoby}.</p> : null}
    </div>
  );
}

/** Są klienci, ale każdego, którego widzi zalogowany, prowadzi ktoś inny. */
export function PustyWidok() {
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyTitle>Nie prowadzisz żadnego klienta</EmptyTitle>
        <EmptyDescription>
          Klientów, do których masz dostęp, prowadzą inne osoby. <LinkWszyscy />
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
