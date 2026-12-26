import type { SupabaseClient } from '@supabase/supabase-js';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { adresKlienta, adresListy, filtryZAdresu, PARAMETR_PO, type ParametryAdresu } from '@/lib/biuro/adresy';
import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { PANEL_BIURA } from '@/lib/biuro/nawigacja';
import { miesiacBiura, miesiacTrwa, PARAMETR_MIESIACA } from '@/lib/biuro/stan-miesiaca';
import { czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import { nastepnyGotowy } from '@/lib/biuro/stany-klientow';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { monthLabel } from '@/lib/expenses/month';
import { countLabel } from '@/lib/i18n/plural';
import { createClient } from '@/lib/supabase/server';

import { BrakListy } from '../../_components/brak-listy';
import { PrzyciskPonow } from '../../_components/dzis-odswiezanie';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Następny gotowy klient' };

const LINK = 'w-fit underline underline-offset-4';

function zdanie(niesprawdzone: number): string {
  if (niesprawdzone === 0) return 'Nie ma więcej klientów gotowych do zatwierdzenia.';
  const ile = niesprawdzone === 1 ? 'jednej firmy' : countLabel(niesprawdzone, ['firmy', 'firm', 'firm']);
  return `Nie ma więcej klientów gotowych do zatwierdzenia, ale ${ile} nie udało się sprawdzić.`;
}

/**
 * Przejście do następnej gotowej działalności (Z-173). Szuka dopiero po kliknięciu i tylko czyta. Gdy nie ma
 * dokąd iść, mówi to i prowadzi na całą listę (na niej jest „Wyślij klientom”) albo na „Dziś”.
 */
export default async function NastepnyGotowyPage({ searchParams }: { searchParams: Promise<ParametryAdresu> }) {
  await wymagajDostepuDoBiura();
  const [supabase, parametry] = await Promise.all([createClient(), searchParams]);
  const teraz = new Date();
  const miesiac = miesiacBiura(parametry.miesiac, teraz);
  const trwa = miesiacTrwa(miesiac, teraz);
  const lista = trwa ? null : await czytajStanMiesiaca(supabase as unknown as KlientRpc, miesiac);
  const wynik = lista?.ok ? await nastepnyGotowy(supabase as unknown as SupabaseClient, lista.wiersze, miesiac, teraz, parametry[PARAMETR_PO]) : null;
  if (wynik?.tenantId) redirect(adresKlienta(wynik.tenantId, miesiac, filtryZAdresu(parametry)));

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Następny gotowy klient</h1>
        <p className="text-muted-foreground text-sm">Zatwierdzanie miesiąca, {monthLabel(miesiac)}.</p>
      </div>
      {trwa ? <p>Miesiąc jeszcze trwa, więc nikt nie jest gotowy do zatwierdzenia.</p> : null}
      {lista?.ok === false ? <BrakListy wynik={lista} /> : null}
      {wynik ? <p>{zdanie(wynik.niesprawdzone)}</p> : null}
      {wynik && wynik.niesprawdzone > 0 ? <PrzyciskPonow /> : null}
      <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
        <Link href={adresListy(miesiac)} prefetch={false} className={LINK}>Wszyscy klienci</Link>
        <Link href={`${PANEL_BIURA}?${PARAMETR_MIESIACA}=${miesiac}`} prefetch={false} className={LINK}>Dziś</Link>
      </div>
    </div>
  );
}
