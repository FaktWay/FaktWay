/**
 * Wydatki wprost z bazy: lista 200 najnowszych (M9) i jeden wydatek po id (Z-153). Oba zapytania mają wspólny początek, więc
 * koszt doczytany po id ma te same kolumny, tę samą firmę i to samo RLS co na liście. Klienta i token podaje
 * `lib/dane/zapytania.ts`; bez React Native, bo zapytania sprawdza `tests/unit/mobile-starszy-koszt.test.ts`.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { Koszt } from '../../dane-przykladowe';
import type { OdpowiedzBazy, Wynik } from '../api/rdzen';
import { KOLUMNY_WYDATKU, LIMIT_LISTY, wydatekZBazy, type WierszWydatku } from '../dane/mapowanie';

/** Nagłówek firmy dla PostgREST (`ACTIVE_ORG_HEADER` strony, małymi literami jak w `lib/supabase/active-org.ts`). */
export const NAGLOWEK_FIRMY = 'x-active-org';

type Baza = {
  klient: () => Pick<SupabaseClient, 'from'>;
  czytaj: (zapytanie: (token: string, sygnal: AbortSignal) => PromiseLike<OdpowiedzBazy<WierszWydatku[]>>) => Promise<Wynik<WierszWydatku[]>>;
};

export function odczytyWydatkow({ klient, czytaj }: Baza) {
  const wydatkiFirmy = (firma: string, token: string, sygnal: AbortSignal) =>
    klient()
      .from('expenses')
      .select(KOLUMNY_WYDATKU)
      .eq('tenant_id', firma)
      .setHeader('Authorization', `Bearer ${token}`)
      .setHeader(NAGLOWEK_FIRMY, firma)
      .abortSignal(sygnal);

  return {
    /** Najnowsze według daty dokumentu, jak lista kosztów strony, wszystkie źródła (zdjęcie, KSeF, ręcznie, import). */
    async pobierzWydatki(firma: string): Promise<Wynik<{ lista: Koszt[]; pelna: boolean }>> {
      const wynik = await czytaj((token, sygnal) =>
        wydatkiFirmy(firma, token, sygnal)
          .order('issue_date', { ascending: false })
          .order('created_at', { ascending: false })
          .limit(LIMIT_LISTY)
          .returns<WierszWydatku[]>(),
      );
      if (!wynik.ok) return wynik;
      return { ok: true, status: wynik.status, dane: { lista: wynik.dane.map(wydatekZBazy), pelna: wynik.dane.length < LIMIT_LISTY } };
    },
    /** `null`: w tej firmie nie ma takiego wydatku (usunięty, z innej firmy albo bez dostępu; baza nie mówi, który to przypadek). */
    async pobierzWydatek(firma: string, id: string): Promise<Wynik<Koszt | null>> {
      // Klient czeka na formularz: bez trzech cichych prób `supabase-js` (7 s), bo ekran ma „Spróbuj ponownie”.
      const wynik = await czytaj((token, sygnal) => wydatkiFirmy(firma, token, sygnal).eq('id', id).limit(1).retry(false).returns<WierszWydatku[]>());
      if (!wynik.ok) return wynik;
      const wiersz = wynik.dane[0];
      return { ok: true, status: wynik.status, dane: wiersz ? wydatekZBazy(wiersz) : null };
    },
  };
}
