import { RiPieChartLine } from '@remixicon/react';

import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { statystykiBiura } from '@/lib/demo/tryb-danych';
import { monthLabel } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { createClient } from '@/lib/supabase/server';

import { StatystykiPrzykladowe } from './_components/statystyki-przykladowe';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Statystyki' };

/** Statystyki biura (Z-039): biuro demo widzi liczby przykładowe, każde inne informację, że pomiaru jeszcze nie ma. */
export default async function StatystykiBiuraPage({ searchParams }: { searchParams: Promise<{ miesiac?: string | string[] }> }) {
  await wymagajDostepuDoBiura();
  const [supabase, { miesiac }] = await Promise.all([createClient(), searchParams]);
  const dane = await statystykiBiura(supabase, todayInWarsaw());

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Statystyki</h1>
        <p className="text-muted-foreground text-sm">Praca biura, {monthLabel(miesiacBiura(miesiac))}.</p>
      </div>
      {dane ? (
        <StatystykiPrzykladowe dane={dane} />
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <RiPieChartLine aria-hidden />
            </EmptyMedia>
            <EmptyTitle>Nie ma jeszcze statystyk</EmptyTitle>
            <EmptyDescription>Statystyki pojawią się po uruchomieniu pomiaru.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </div>
  );
}
