import type { SupabaseClient } from '@supabase/supabase-js';

import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { czytajWyslaneKlientow } from '@/lib/biuro/kwoty-zapis';
import { czytajOsobyBiura } from '@/lib/biuro/osoby';
import { miesiacBiura, miesiacTrwa } from '@/lib/biuro/stan-miesiaca';
import { czytajKlientowBezDostepu, czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import { czytajStanyKlientow } from '@/lib/biuro/stany-klientow';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { monthLabel } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { countLabel, plural } from '@/lib/i18n/plural';
import { createClient } from '@/lib/supabase/server';

import { BrakListy } from '../_components/brak-listy';
import { zdanieOKwotachKlienta } from '../_components/co-ma-klient';
import { TablicaKlientow } from './_components/tablica-klientow';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Klienci' };

/** Kogo pokazuje lista. „Wszyscy” tylko wtedy, gdy baza potwierdziła, że nikogo nie brakuje (Z-080). */
function KtoJestNaLiscie({ bezDostepu, miesiac }: { bezDostepu: number | null; miesiac: string }) {
  if (bezDostepu === 0) return <p>Wszyscy klienci biura, {miesiac}.</p>;
  if (bezDostepu === null) {
    return (
      <>
        <p>Klienci biura, {miesiac}.</p>
        <p>Nie udało się sprawdzić, czy to wszyscy klienci, więc lista może być niepełna.</p>
      </>
    );
  }
  return (
    <>
      <p>Klienci, do których masz dostęp, {miesiac}.</p>
      <p>
        Na liście brakuje {countLabel(bezDostepu, ['klienta', 'klientów', 'klientów'])} biura, do{' '}
        {plural(bezDostepu, ['którego', 'których', 'których'])} nie masz dostępu. Dostęp daje właściciel firmy zaproszeniem.
      </p>
    </>
  );
}

/** Klienci biura: tablica miesiąca (Z-028). */
export default async function KlienciBiuraPage({ searchParams }: { searchParams: Promise<{ miesiac?: string | string[] }> }) {
  // Bez `getPageContext`: panel nie potrzebuje firmy, a pracownik biura może nie mieć żadnej.
  await wymagajDostepuDoBiura();
  const [supabase, { miesiac }] = await Promise.all([createClient(), searchParams]);
  // Jedna chwila na całą stronę: tablica w przeglądarce dostaje gotową odpowiedź, czy miesiąc trwa.
  const teraz = new Date();
  const wybrany = miesiacBiura(miesiac, teraz);
  const klient = supabase as unknown as KlientRpc;
  const [wynik, bezDostepu, wyslane, osoby] = await Promise.all([
    czytajStanMiesiaca(klient, wybrany),
    czytajKlientowBezDostepu(klient),
    czytajWyslaneKlientow(supabase as unknown as SupabaseClient, wybrany),
    czytajOsobyBiura(klient),
  ]);
  const wiersze = wynik.ok ? wynik.wiersze : [];
  const dzis = todayInWarsaw(teraz);
  // Zdania układa serwer: dzień w Polsce i jedna chwila na całą stronę. Spółce kwot się nie wysyła.
  const uKlientow = wyslane.ok
    ? Object.fromEntries(
        wiersze.flatMap((w) => {
          const zdanie = w.rodzaj === 'spolka' ? null : zdanieOKwotachKlienta(wyslane.firmy.get(w.tenant_id) ?? [], w.kwoty_wyslano_o === null, dzis);
          return zdanie === null ? [] : [[w.tenant_id, zdanie]];
        }),
      )
    : null;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Klienci</h1>
        <div className="text-muted-foreground text-sm">
          {/* Bez listy nie ma o czym pisać, kogo na niej brakuje. */}
          {wynik.ok ? <KtoJestNaLiscie bezDostepu={bezDostepu} miesiac={monthLabel(wybrany)} /> : <p>Klienci biura, {monthLabel(wybrany)}.</p>}
        </div>
      </div>
      <BrakListy wynik={wynik} bezDostepu={bezDostepu} />
      {wiersze.length > 0 ? (
        <TablicaKlientow
          wiersze={wiersze}
          // Bez `await`: tablica pokazuje firmy, zanim policzą się stany (Z-117).
          stany={czytajStanyKlientow(supabase as unknown as SupabaseClient, wiersze, wybrany, teraz)}
          uKlientow={uKlientow}
          osoby={osoby}
          miesiac={wybrany}
          trwa={miesiacTrwa(wybrany, teraz)}
        />
      ) : null}
    </div>
  );
}
