import type { SupabaseClient } from '@supabase/supabase-js';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { adresKlienta, adresListy, adresNastepnego, filtryDoAdresu, filtryZAdresu, PARAMETR_PO, PARAMETR_WIDOKU, type ParametryAdresu } from '@/lib/biuro/adresy';
import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { PANEL_BIURA } from '@/lib/biuro/nawigacja';
import { czytajOsobyBiura, NIEZNANE_OSOBY, widokStrony, zWidoku } from '@/lib/biuro/osoby';
import { miesiacBiura, miesiacTrwa, PARAMETR_MIESIACA } from '@/lib/biuro/stan-miesiaca';
import { czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import { nastepnyGotowy } from '@/lib/biuro/stany-klientow';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { szukajFirm } from '@/lib/dashboard/szukaj-firm';
import { monthLabel } from '@/lib/expenses/month';
import { countLabel } from '@/lib/i18n/plural';
import { createClient } from '@/lib/supabase/server';

import { BrakListy } from '../../_components/brak-listy';
import { PrzyciskPonow } from '../../_components/dzis-odswiezanie';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Następny gotowy klient' };

const LINK = 'w-fit underline underline-offset-4';

/** `gdzie`: zawężenie listy, na której szukaliśmy, np. „ wśród Twoich klientów”. */
function zdanie(niesprawdzone: number, gdzie: string): string {
  if (niesprawdzone === 0) return `Nie ma więcej klientów gotowych do zatwierdzenia${gdzie}.`;
  const ile = niesprawdzone === 1 ? 'jednej firmy' : countLabel(niesprawdzone, ['firmy', 'firm', 'firm']);
  return `Nie ma więcej klientów gotowych do zatwierdzenia${gdzie}, ale ${ile} nie udało się sprawdzić.`;
}

/**
 * Przejście do następnej gotowej działalności (Z-173). Szuka dopiero po kliknięciu i tylko czyta. Zostaje w widoku
 * i w szukanej nazwie, z którymi opuszczono listę (Z-180). Gdy nie ma
 * dokąd iść, mówi to i prowadzi na całą listę (na niej jest „Wyślij klientom”) albo na „Dziś”.
 */
export default async function NastepnyGotowyPage({ searchParams }: { searchParams: Promise<ParametryAdresu> }) {
  await wymagajDostepuDoBiura();
  const [supabase, parametry] = await Promise.all([createClient(), searchParams]);
  const teraz = new Date();
  const miesiac = miesiacBiura(parametry.miesiac, teraz);
  const trwa = miesiacTrwa(miesiac, teraz);
  const po = typeof parametry[PARAMETR_PO] === 'string' ? parametry[PARAMETR_PO] : '';
  const szukaj = typeof parametry.szukaj === 'string' ? parametry.szukaj.trim() : '';
  const [lista, osoby] = trwa
    ? [null, []]
    : await Promise.all([czytajStanMiesiaca(supabase as unknown as KlientRpc, miesiac), czytajOsobyBiura(supabase as unknown as KlientRpc)]);
  const widok = widokStrony(osoby, parametry[PARAMETR_WIDOKU]);
  // „Moi” bez wiedzy, kto kogo prowadzi, to nie „wszyscy”: przejście po cichu otworzyłoby klienta innej osoby.
  const bezOsob = osoby === null && parametry[PARAMETR_WIDOKU] !== 'wszyscy';
  let wynik = null;
  if (lista?.ok && !bezOsob) {
    const zawezone = new Set(szukajFirm(zWidoku(lista.wiersze, osoby, widok), szukaj).map((w) => w.tenant_id));
    // Firma, od której szukamy, wyznacza miejsce na liście, także gdy sama do niej już nie pasuje.
    const kolejka = lista.wiersze.filter((w) => w.tenant_id === po || zawezone.has(w.tenant_id));
    wynik = await nastepnyGotowy(supabase as unknown as SupabaseClient, kolejka, miesiac, teraz, po);
  }
  const gdzie = `${widok === 'moi' ? ' wśród Twoich klientów' : ''}${szukaj ? ` pasujących do „${szukaj}”` : ''}`;
  if (wynik?.tenantId) redirect(adresKlienta(wynik.tenantId, miesiac, filtryZAdresu(parametry)));

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Następny gotowy klient</h1>
        <p className="text-muted-foreground text-sm">Zatwierdzanie miesiąca, {monthLabel(miesiac)}.</p>
      </div>
      {trwa ? <p>Miesiąc jeszcze trwa, więc nikt nie jest gotowy do zatwierdzenia.</p> : null}
      {lista?.ok === false ? <BrakListy wynik={lista} /> : null}
      {lista?.ok && bezOsob ? <p>{NIEZNANE_OSOBY}</p> : null}
      {wynik ? <p>{zdanie(wynik.niesprawdzone, gdzie)}</p> : null}
      {(wynik && wynik.niesprawdzone > 0) || (lista?.ok && bezOsob) ? <PrzyciskPonow /> : null}
      <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
        {wynik && gdzie ? (
          <Link href={adresNastepnego(po, miesiac, filtryDoAdresu({ widok: widok && 'wszyscy' }))} prefetch={false} className={LINK}>
            Szukaj wśród wszystkich klientów
          </Link>
        ) : null}
        <Link href={adresListy(miesiac, filtryDoAdresu({ widok }))} prefetch={false} className={LINK}>{widok === 'moi' ? 'Moi klienci' : 'Wszyscy klienci'}</Link>
        <Link href={`${PANEL_BIURA}?${PARAMETR_MIESIACA}=${miesiac}${filtryDoAdresu({ widok })}`} prefetch={false} className={LINK}>Dziś</Link>
      </div>
    </div>
  );
}
