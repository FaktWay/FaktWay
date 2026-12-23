import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { czytajStanMiesiaca, miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { monthLabel } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { getPageContext } from '@/lib/supabase/page-context';

import { BrakListy } from './_components/brak-listy';
import { DzisLista } from './_components/dzis-lista';
import { OdswiezPoPowrocie } from './_components/dzis-odswiezanie';
import { DzisPodsumowanie } from './_components/dzis-podsumowanie';
import { DzisTerminy } from './_components/dzis-terminy';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Dziś' };

/** „Dziś” biura (Z-027): podsumowanie, lista pracy i terminy z jednego odczytu stanu miesiąca. */
export default async function DzisPage({ searchParams }: { searchParams: Promise<{ miesiac?: string | string[] }> }) {
  await wymagajDostepuDoBiura();
  const [{ supabase }, { miesiac }] = await Promise.all([getPageContext(), searchParams]);
  const wybrany = miesiacBiura(miesiac);
  const wynik = await czytajStanMiesiaca(supabase as unknown as KlientRpc, wybrany);

  const dzis = todayInWarsaw();

  return (
    <div className="flex flex-col gap-6">
      <OdswiezPoPowrocie />
      <div>
        <h1 className="text-2xl font-semibold">Dziś</h1>
        <p className="text-muted-foreground text-sm">Sprawy klientów biura, {monthLabel(wybrany)}.</p>
      </div>
      <BrakListy wynik={wynik} />
      {wynik.ok && wynik.wiersze.length > 0 ? (
        <>
          <DzisPodsumowanie wiersze={wynik.wiersze} />
          <DzisLista wiersze={wynik.wiersze} miesiac={wybrany} dzis={dzis} />
          {wynik.wiersze.some((w) => w.rodzaj === 'dzialalnosc') ? <DzisTerminy dzis={dzis} /> : null}
        </>
      ) : null}
    </div>
  );
}
