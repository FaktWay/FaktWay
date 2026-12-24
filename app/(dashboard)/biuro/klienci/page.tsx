import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { monthLabel } from '@/lib/expenses/month';
import { createClient } from '@/lib/supabase/server';

import { BrakListy } from '../_components/brak-listy';
import { TablicaKlientow } from './_components/tablica-klientow';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Klienci' };

/** Klienci biura: tablica miesiąca (Z-028). */
export default async function KlienciBiuraPage({ searchParams }: { searchParams: Promise<{ miesiac?: string | string[] }> }) {
  // Bez `getPageContext`: panel nie potrzebuje firmy, a pracownik biura może nie mieć żadnej.
  await wymagajDostepuDoBiura();
  const [supabase, { miesiac }] = await Promise.all([createClient(), searchParams]);
  const wybrany = miesiacBiura(miesiac);
  const wynik = await czytajStanMiesiaca(supabase as unknown as KlientRpc, wybrany);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Klienci</h1>
        <p className="text-muted-foreground text-sm">Wszyscy klienci biura, {monthLabel(wybrany)}.</p>
      </div>
      <BrakListy wynik={wynik} />
      {wynik.ok && wynik.wiersze.length > 0 ? <TablicaKlientow wiersze={wynik.wiersze} miesiac={wybrany} /> : null}
    </div>
  );
}
