import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { miesiacBiura, miesiacTrwa } from '@/lib/biuro/stan-miesiaca';
import { czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { monthLabel } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { createClient } from '@/lib/supabase/server';

import { BrakListy } from './_components/brak-listy';
import { DzisLista } from './_components/dzis-lista';
import { OdswiezPoPowrocie } from './_components/dzis-odswiezanie';
import { DzisPodsumowanie } from './_components/dzis-podsumowanie';
import { DzisStarszePytania } from './_components/dzis-starsze-pytania';
import { DzisTerminy } from './_components/dzis-terminy';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Dziś' };

/** „Dziś” biura (Z-027): podsumowanie, lista pracy i terminy z jednego odczytu stanu miesiąca. */
export default async function DzisPage({ searchParams }: { searchParams: Promise<{ miesiac?: string | string[] }> }) {
  // Bez `getPageContext`: panel nie potrzebuje firmy, a pracownik biura może nie mieć żadnej.
  await wymagajDostepuDoBiura();
  const [supabase, { miesiac }] = await Promise.all([createClient(), searchParams]);
  // Jedna chwila na całą stronę: miesiąc, to, czy jeszcze trwa, i dzisiejsza data.
  const teraz = new Date();
  const wybrany = miesiacBiura(miesiac, teraz);
  const trwa = miesiacTrwa(wybrany, teraz);
  const dzis = todayInWarsaw(teraz);
  const wynik = await czytajStanMiesiaca(supabase as unknown as KlientRpc, wybrany);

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
          <div className="flex flex-col gap-1">
            <DzisPodsumowanie wiersze={wynik.wiersze} trwa={trwa} />
            <DzisStarszePytania wiersze={wynik.wiersze} />
          </div>
          {/* Terminy są w kodzie przed listą, a na szerokim ekranie stoją po jej prawej. */}
          <div className="flex flex-col gap-6 xl:flex-row-reverse xl:items-start">
            {wynik.wiersze.some((w) => w.rodzaj === 'dzialalnosc') ? <DzisTerminy dzis={dzis} /> : null}
            <DzisLista wiersze={wynik.wiersze} miesiac={wybrany} trwa={trwa} dzis={dzis} />
          </div>
        </>
      ) : null}
    </div>
  );
}
