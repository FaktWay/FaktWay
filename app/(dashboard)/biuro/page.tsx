import { Suspense, use } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { czytajPojazdyBiura } from '@/lib/biuro/pojazdy-z-ue';
import { miesiacBiura, miesiacTrwa, NIEZNANY, type StanyKlientow } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { czytajKlientowBezDostepu, czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import { czytajStanyKlientow } from '@/lib/biuro/stany-klientow';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { monthLabel } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { createClient } from '@/lib/supabase/server';

import { BrakListy } from './_components/brak-listy';
import { DzisLiczymy, DzisLista } from './_components/dzis-lista';
import { OdswiezPoPowrocie } from './_components/dzis-odswiezanie';
import { DzisPodsumowanie } from './_components/dzis-podsumowanie';
import { DzisPojazdy } from './_components/dzis-pojazdy';
import { DzisStarszePytania } from './_components/dzis-starsze-pytania';
import { DzisTerminy, KwotyPoTerminie, KwotyPrzyTerminie, minionyTerminSkladek } from './_components/dzis-terminy';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Dziś' };

type Firmy = { wiersze: readonly BiuroStanMiesiacaRow[]; stany: Promise<StanyKlientow>; trwa: boolean };

/** Dopiero po policzeniu stanów; do tego czasu `Suspense` pokazuje same firmy. */
const useFirmyZeStanem = ({ wiersze, stany }: Firmy) => {
  const policzone = use(stany);
  return wiersze.map((w) => ({ ...w, s: policzone[w.tenant_id] ?? NIEZNANY }));
};
const Podsumowanie = ({ miesiac, ...p }: Firmy & { miesiac: string }) => <DzisPodsumowanie firmy={useFirmyZeStanem(p)} miesiac={miesiac} trwa={p.trwa} />;
const Lista = ({ miesiac, dzis, inneSprawy, ...p }: Firmy & { miesiac: string; dzis: string; inneSprawy: boolean }) => (
  <DzisLista firmy={useFirmyZeStanem(p)} miesiac={miesiac} trwa={p.trwa} dzis={dzis} inneSprawy={inneSprawy} />
);

const StarszeMiesiace = (p: Firmy) => <DzisStarszePytania firmy={useFirmyZeStanem(p)} />;
const PrzyTerminie = (p: Firmy) => <KwotyPrzyTerminie firmy={useFirmyZeStanem(p)} />;
const PoTerminie = ({ miesiac, termin, ...p }: Firmy & { miesiac: string; termin: string }) => (
  <KwotyPoTerminie firmy={useFirmyZeStanem(p)} miesiac={miesiac} termin={termin} />
);

/** „Dziś” biura (Z-027): lista firm z jednego odczytu, a po chwili podsumowanie i lista pracy ze stanów (Z-117). */
export default async function DzisPage({ searchParams }: { searchParams: Promise<{ miesiac?: string | string[] }> }) {
  // Bez `getPageContext`: panel nie potrzebuje firmy, a pracownik biura może nie mieć żadnej.
  await wymagajDostepuDoBiura();
  const [supabase, { miesiac }] = await Promise.all([createClient(), searchParams]);
  // Jedna chwila na całą stronę: miesiąc, to, czy jeszcze trwa, i dzisiejsza data.
  const teraz = new Date();
  const wybrany = miesiacBiura(miesiac, teraz);
  const dzis = todayInWarsaw(teraz);
  const [wynik, pojazdy] = await Promise.all([
    czytajStanMiesiaca(supabase as unknown as KlientRpc, wybrany),
    czytajPojazdyBiura(supabase as unknown as KlientRpc),
  ]);
  const wiersze = wynik.ok ? wynik.wiersze : [];
  // Pusta lista to biuro bez klientów albo osoba bez dostępu do żadnego: rozstrzyga ta sama liczba i ten sam `BrakListy` co na „Klientach” (Z-080); `null` to „nie wiadomo”.
  const bezDostepu = wynik.ok && wiersze.length === 0 ? await czytajKlientowBezDostepu(supabase as unknown as KlientRpc) : 0;
  // Bez `await`: strona pokazuje firmy, zanim policzą się stany. Ta obietnica nigdy się nie odrzuca: cała awaria to `nieznany` przy każdej firmie.
  const firmy: Firmy = { wiersze, stany: czytajStanyKlientow(supabase as unknown as SupabaseClient, wiersze, wybrany, teraz), trwa: miesiacTrwa(wybrany, teraz) };
  const saDzialalnosci = wiersze.some((w) => w.rodzaj === 'dzialalnosc');
  const minionyTermin = minionyTerminSkladek(wybrany, dzis);

  return (
    <div className="flex flex-col gap-6">
      <OdswiezPoPowrocie />
      <div>
        <h1 className="text-2xl font-semibold">Dziś</h1>
        <p className="text-muted-foreground text-sm">Sprawy klientów biura, {monthLabel(wybrany)}.</p>
      </div>
      {/* Po terminie składek to zdanie jest pierwsze, także przed samochodami (Z-146). */}
      {saDzialalnosci && minionyTermin !== null ? (
        <Suspense key={wybrany} fallback={null}>
          <PoTerminie {...firmy} miesiac={wybrany} termin={minionyTermin} />
        </Suspense>
      ) : null}
      <DzisPojazdy pojazdy={pojazdy} />
      <BrakListy wynik={wynik} bezDostepu={bezDostepu} />
      {wiersze.length > 0 ? (
        <>
          <div className="flex flex-col gap-1">
            {/* Klucz: inny miesiąc zaczyna od samych firm, a odświeżenie zostawia poprzednie stany do czasu nowych. */}
            <Suspense key={wybrany} fallback={<p role="status">Liczymy stan klientów…</p>}>
              <Podsumowanie {...firmy} miesiac={wybrany} />
              <StarszeMiesiace {...firmy} />
            </Suspense>
          </div>
          {/* Terminy są w kodzie przed listą, a na szerokim ekranie stoją po jej prawej. */}
          <div className="flex flex-col gap-6 xl:flex-row-reverse xl:items-start">
            {saDzialalnosci ? (
              <DzisTerminy
                miesiac={wybrany}
                dzis={dzis}
                kwoty={<Suspense key={wybrany} fallback={null}><PrzyTerminie {...firmy} /></Suspense>}
              />
            ) : null}
            <Suspense key={wybrany} fallback={<DzisLiczymy wiersze={wiersze} miesiac={wybrany} />}>
              <Lista {...firmy} miesiac={wybrany} dzis={dzis} inneSprawy={pojazdy === null || pojazdy.length > 0} />
            </Suspense>
          </div>
        </>
      ) : null}
    </div>
  );
}
