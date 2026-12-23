import { RiPieChartLine } from '@remixicon/react';

import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { monthLabel } from '@/lib/expenses/month';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Statystyki' };

/** Statystyki biura: na razie nagłówek i pusty stan; liczby dodaje Z-039. */
export default async function StatystykiBiuraPage({ searchParams }: { searchParams: Promise<{ miesiac?: string | string[] }> }) {
  await wymagajDostepuDoBiura();
  const { miesiac } = await searchParams;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Statystyki</h1>
        <p className="text-muted-foreground text-sm">Praca biura, {monthLabel(miesiacBiura(miesiac))}.</p>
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
