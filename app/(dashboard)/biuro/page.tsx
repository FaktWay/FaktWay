import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { czytajStanMiesiaca, miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { monthLabel } from '@/lib/expenses/month';
import { getPageContext } from '@/lib/supabase/page-context';

import { BrakListy } from './_components/brak-listy';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Dziś' };

/** „Dziś” biura: na razie nagłówek i brak listy; listę pracy dodaje Z-027. */
export default async function DzisPage({ searchParams }: { searchParams: Promise<{ miesiac?: string | string[] }> }) {
  await wymagajDostepuDoBiura();
  const [{ supabase }, { miesiac }] = await Promise.all([getPageContext(), searchParams]);
  const wybrany = miesiacBiura(miesiac);
  const wynik = await czytajStanMiesiaca(supabase as unknown as KlientRpc, wybrany);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Dziś</h1>
        <p className="text-muted-foreground text-sm">Sprawy klientów biura, {monthLabel(wybrany)}.</p>
      </div>
      <BrakListy wynik={wynik} />
      {wynik.ok && wynik.wiersze.length > 0 ? <p className="text-sm">Liczba klientów: {wynik.wiersze.length}</p> : null}
    </div>
  );
}
