/**
 * Kwoty od biura (Z-036) z `GET /biuro/kwoty` w magazynie odczytów (`stan/odczyt.tsx`):
 * „Ten miesiąc”, arkusz przelewu, VAT i Pulpit widzą tę samą odpowiedź. Co z niej
 * wynika, mówi `lib/kwoty-biura.ts`. Tylko prawdziwe konto: na danych przykładowych
 * odczytu nie ma i ekrany tego nie używają.
 */
import type { KwotyBiuraOdpowiedz } from '@/lib/api/kontrakt-kwoty-biura';
import { drogaVat, miesiacDoDopytania, sciezkaKwot, widokKwot, zeZmienionaZaplata, type WidokKwot } from '@/lib/kwoty-biura';
import { oznaczNieaktualne, zmienOdczyt } from '@/lib/odczyty';
import { useStanFaktur } from '@/stan/faktury';
import { useTenMiesiac } from '@/stan/ksiegowosc';
import { useOdczyt } from '@/stan/odczyt';

/** `miesiac`: RRRR-MM z menu albo z linku; bez niego ostatni miesiąc z wysłanymi kwotami. */
export function useKwotyBiura(miesiac?: string): { widok: WidokKwot; odswiez: () => Promise<void> } {
  const { dzis } = useStanFaktur();
  const glowny = useOdczyt<KwotyBiuraOdpowiedz>(sciezkaKwot());
  const inny = miesiacDoDopytania(glowny?.dane, miesiac, dzis);
  const dokladny = useOdczyt<KwotyBiuraOdpowiedz>(inny === null ? null : sciezkaKwot(inny));
  return {
    widok: widokKwot(glowny, dokladny, miesiac, dzis),
    odswiez: async () => {
      await Promise.all([glowny?.odswiez(), dokladny?.odswiez()]);
    },
  };
}

/**
 * Czy moduł księgowości firmy jest włączony; do odpowiedzi i po błędzie `false`. Kwoty biura od niego
 * nie zależą (mają własną flagę): mówi tylko, które wejścia nie skończą się zdaniem o wyłączonym module.
 */
export function useModulKsiegowosci(): { wlaczony: boolean; odswiez: () => Promise<void> } {
  const ten = useTenMiesiac();
  return { wlaczony: ten?.dane?.wlaczona === true, odswiez: async () => ten?.odswiez() };
}

/** Bramka ekranu VAT: sam odczyt, czy firma ma biuro. */
export function useDrogaVat() {
  const glowny = useOdczyt<KwotyBiuraOdpowiedz>(sciezkaKwot());
  return { droga: drogaVat(glowny), odswiez: async () => glowny?.odswiez() };
}

/** Po zapisie: lista i arkusz pokazują nowy stan od razu, a serwer potwierdza go w tle. */
export function zapiszZaplateKwoty(konto: string, firma: string, miesiac: string, id: string, zaplacone: boolean): void {
  const zaplaconoO = zaplacone ? new Date().toISOString() : null;
  for (const sciezka of [sciezkaKwot(), sciezkaKwot(miesiac)]) zmienOdczyt<KwotyBiuraOdpowiedz>(konto, firma, sciezka, (d) => zeZmienionaZaplata(d, id, zaplaconoO));
}

/** Serwer mówi, że kwoty są inne: każdy miesiąc pobierze się od nowa. */
export function oznaczKwotyNieaktualne(konto: string, firma: string): void {
  oznaczNieaktualne(konto, firma, (sciezka) => sciezka.startsWith(sciezkaKwot()));
}
