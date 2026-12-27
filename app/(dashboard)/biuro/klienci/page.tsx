import type { SupabaseClient } from '@supabase/supabase-js';

import { filtrZAdresu, PARAMETR_WIDOKU, WIDOKI, type ParametryAdresu, type Widok } from '@/lib/biuro/adresy';
import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { czytajWyslaneKlientow } from '@/lib/biuro/kwoty-zapis';
import { czytajOsobyBiura, prowadzacy, widokStrony, zWidoku } from '@/lib/biuro/osoby';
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
import { PustyWidok, WyborWidoku } from '../_components/widok-moi';
import { TablicaKlientow } from './_components/tablica-klientow';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Klienci' };

/** Kogo pokazuje lista. „Wszyscy” tylko wtedy, gdy baza potwierdziła, że nikogo nie brakuje (Z-080). */
function KtoJestNaLiscie({ bezDostepu, miesiac, widok }: { bezDostepu: number | null; miesiac: string; widok: Widok | null }) {
  const moi = widok === 'moi' ? 'Twoi klienci' : null;
  if (bezDostepu === 0) return <p>{moi ?? 'Wszyscy klienci biura'}, {miesiac}.</p>;
  if (bezDostepu === null) {
    return (
      <>
        <p>{moi ?? 'Klienci biura'}, {miesiac}.</p>
        <p>Nie udało się sprawdzić, czy to wszyscy klienci, więc lista może być niepełna.</p>
      </>
    );
  }
  return (
    <>
      <p>{moi ?? 'Klienci, do których masz dostęp'}, {miesiac}.</p>
      <p>
        Na liście brakuje {countLabel(bezDostepu, ['klienta', 'klientów', 'klientów'])} biura, do{' '}
        {plural(bezDostepu, ['którego', 'których', 'których'])} nie masz dostępu. Dostęp daje właściciel firmy zaproszeniem.
      </p>
    </>
  );
}

/** Klienci biura: tablica miesiąca (Z-028). */
export default async function KlienciBiuraPage({ searchParams }: { searchParams: Promise<ParametryAdresu> }) {
  // Bez `getPageContext`: panel nie potrzebuje firmy, a pracownik biura może nie mieć żadnej.
  await wymagajDostepuDoBiura();
  const [supabase, parametry] = await Promise.all([createClient(), searchParams]);
  // Jedna chwila na całą stronę: tablica w przeglądarce dostaje gotową odpowiedź, czy miesiąc trwa.
  const teraz = new Date();
  const wybrany = miesiacBiura(parametry.miesiac, teraz);
  const klient = supabase as unknown as KlientRpc;
  const [wynik, bezDostepu, wyslane, osoby] = await Promise.all([
    czytajStanMiesiaca(klient, wybrany),
    czytajKlientowBezDostepu(klient),
    czytajWyslaneKlientow(supabase as unknown as SupabaseClient, wybrany),
    czytajOsobyBiura(klient),
  ]);
  const wszystkie = wynik.ok ? wynik.wiersze : [];
  // Lista, liczby i stany są tylko dla wybranego widoku (Z-180).
  const widok = widokStrony(osoby, parametry[PARAMETR_WIDOKU]);
  const wiersze = zWidoku(wszystkie, osoby, widok);
  const kto = prowadzacy(osoby);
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
          {wynik.ok ? <KtoJestNaLiscie bezDostepu={bezDostepu} widok={widok} miesiac={monthLabel(wybrany)} /> : <p>Klienci biura, {monthLabel(wybrany)}.</p>}
        </div>
      </div>
      <BrakListy wynik={wynik} bezDostepu={bezDostepu} />
      {wszystkie.length > 0 ? <WyborWidoku osoby={osoby} widok={widok} bezOsoby={wiersze.filter((w) => !kto.has(w.tenant_id)).length} /> : null}
      {wszystkie.length > 0 && wiersze.length === 0 ? <PustyWidok /> : null}
      {wiersze.length > 0 ? (
        <TablicaKlientow
          wiersze={wiersze}
          // Bez `await`: tablica pokazuje firmy, zanim policzą się stany (Z-117).
          stany={czytajStanyKlientow(supabase as unknown as SupabaseClient, wiersze, wybrany, teraz)}
          uKlientow={uKlientow}
          osoby={osoby}
          widok={widok}
          // Gdy nie wiadomo, kto kogo prowadzi, wysłanie z „Moi” ma odmówić, a nie pójść do wszystkich.
          widokWysylki={osoby === null ? filtrZAdresu(WIDOKI, parametry[PARAMETR_WIDOKU]) : widok}
          miesiac={wybrany}
          trwa={miesiacTrwa(wybrany, teraz)}
        />
      ) : null}
    </div>
  );
}
