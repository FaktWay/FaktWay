import { RiPieChartLine } from '@remixicon/react';

import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Statystyki' };

/** Statystyki biura: na razie nagłówek i pusty stan; liczby dodaje Z-039. */
export default async function StatystykiBiuraPage() {
  await wymagajDostepuDoBiura();

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Statystyki</h1>
        <p className="text-muted-foreground text-sm">Praca biura w wybranym miesiącu.</p>
      </div>
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <RiPieChartLine aria-hidden />
          </EmptyMedia>
          <EmptyTitle>Nie ma jeszcze statystyk</EmptyTitle>
          <EmptyDescription>Statystyki pojawią się po uruchomieniu pomiaru.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  );
}
