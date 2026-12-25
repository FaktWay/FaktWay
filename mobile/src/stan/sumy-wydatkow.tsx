/**
 * Wydatki i VAT do odliczenia miesiąca nad listą Kosztów (Z-143) z `GET /wydatki/podsumowanie`,
 * w magazynie odczytów (klucz konta i firmy: po zmianie firmy nie widać kwot poprzedniej).
 * Co z odpowiedzi wynika, mówi `lib/wydatek/podsumowanie.ts`. Importy względne, bo hook uruchamia
 * też `tests/unit/mobile-sumy-wydatkow-odswiezanie.test.tsx`.
 */
import type { WydatkiPodsumowanieOdpowiedz } from '../lib/api/kontrakt-wydatki-podsumowanie';
import { oznaczNieaktualne } from '../lib/odczyty';
import { SCIEZKA_PODSUMOWANIA, sumyMiesiaca, type SumyMiesiaca } from '../lib/wydatek/podsumowanie';
import { useKontoFirmy } from './dane';
import { useStanFaktur } from './faktury';
import { useOdczyt } from './odczyt';
import { useSwiezyPoPowrocie } from './swiezy';

/** `null` na danych przykładowych. */
export function useSumyWydatkow(): { sumy: SumyMiesiaca; odswiez: () => Promise<void> } | null {
  const k = useKontoFirmy();
  const { dane, dzis } = useStanFaktur();
  const odczyt = useOdczyt<WydatkiPodsumowanieOdpowiedz>(SCIEZKA_PODSUMOWANIA);
  const konto = k?.konto?.konto.id;
  const firma = k?.firma?.id;
  const odswiez = async () => {
    // Pytanie, które jeszcze idzie, mogło wyjść przed zapisem kosztu: jego odpowiedź się nie liczy.
    if (konto && firma) oznaczNieaktualne(konto, firma, (sciezka) => sciezka === SCIEZKA_PODSUMOWANIA);
    await odczyt?.odswiez();
  };
  // Koszt opisany na ekranie wydatku albo na stronie zmienia sumy, a zakładka zostaje otwarta.
  useSwiezyPoPowrocie(() => void odswiez(), dane.bezSieci);
  if (!odczyt) return null;
  return { sumy: sumyMiesiaca(odczyt, { dzis, maFirme: firma !== undefined, stan: dane.stan, blad: dane.blad, bezSieci: dane.bezSieci }), odswiez };
}
